/**
 * followups.js — the daily worklist engine.
 *
 * Design (approved): the list is AUTO-GENERATED from signals the system
 * already has — humans only dispose of items. Nothing requires clerical
 * work, which is what makes a worklist survive past week one.
 *
 * Suggestion sources (trailing 7 days):
 *   missed_call          — inbound missed, never connected since
 *   unbooked_estimate    — verdict estimate_requested, no conversion, >20h old
 *   callback_promised    — outcomeDetail mentions calling back
 *   price_shopper        — verdict price_shopping, no conversion, >20h old
 *
 * Noise never suggests (spam/wrong_number/vendor/booked/status_check).
 * Suggestions are VIRTUAL — disposing one materializes a WehowareFollowup
 * row so the disposition persists. Manual additions are rows from birth.
 *
 * Auto-resolution is LAZY, computed at read time: if the person converted
 * or connected on a newer inbound call after the item arose, the item is
 * done — no sync hooks, nothing to wire, impossible to stale-chase.
 */
import { prisma } from "@/lib/prisma";
import { groupInteractions } from "@/lib/leads/group";
import { lineForCall } from "@/lib/call-tracking/lines";

const NOISE = new Set(["spam", "wrong_number", "vendor"]);
const WINDOW_DAYS = 7;
const MIN_AGE_HOURS = 4; // enough time to convert naturally — end-of-day review still same-day actionable

const eff = (c) => c.aiDetails?.verdictOverride || c.aiVerdict || null;

// Graceful degradation: table may not exist yet (manual db push pending) —
// the feature simply reports itself dormant instead of erroring the page.
async function tableMissing(err) {
  return String(err?.message || "").includes("wehoware_followups") || String(err?.code || "") === "P2021";
}

export async function computeFollowups(clientId, opts = {}) {
  const since = opts.from ? new Date(opts.from) : new Date(Date.now() - WINDOW_DAYS * 864e5);
  const until = opts.to ? new Date(opts.to) : null;
  const timeWhere = { gte: since };
  if (until) timeWhere.lte = until;
  const calls = await prisma.wehowareCallEvent.findMany({
    where: { clientId, startTime: timeWhere },
    orderBy: { startTime: "asc" },
    include: { matchedClick: { select: { utmCampaign: true, utmTerm: true, utmSource: true, utmMedium: true, gclid: true } } },
  });
  const merged = calls.map((c) => ({ kind: "call", time: c.startTime, ...c }));
  let groups = groupInteractions(merged);

  // Filter parity with the leads feed — the worklist describes exactly the
  // scope the owner is viewing. Person-level semantics throughout.
  for (const g of groups) {
    for (const r of g.interactions || []) {
      if (r.kind === "call" && !r.line) r.line = lineForCall(r)?.key || "other";
    }
  }
  const { direction, line, source, campaign, keyword, type } = opts;
  if (type === "form") groups = []; // follow-ups are phone-work — forms have none
  if (direction === "Outbound") groups = groups.filter((g) => g.pureOutbound);
  else if (direction === "Inbound") groups = groups.filter((g) => !g.pureOutbound);
  if (line && line !== "all") {
    groups = groups.filter((g) => (g.interactions || []).some((r) => r.kind === "call" && (r.line || "other") === line));
  }
  if (source && source !== "all") groups = groups.filter((g) => (g.displaySource || "") === source);
  if (campaign) groups = groups.filter((g) => (g.utmCampaign || "").toLowerCase().includes(String(campaign).toLowerCase()));
  if (keyword) groups = groups.filter((g) => (g.utmTerm || "").toLowerCase().includes(String(keyword).toLowerCase()));

  let rows = [];
  let dormant = false;
  try {
    rows = await prisma.wehowareFollowup.findMany({
      where: { clientId },
      orderBy: { dueDate: "asc" },
    });
  } catch (err) {
    if (await tableMissing(err)) dormant = true;
    else throw err;
  }
  const tracked = rows.filter((t) => t.status === "pending");
  // Dispositions are memory: a closed item suppresses regeneration of the
  // trigger it closed — keyed on TIME, not just person. Dismissing today's
  // missed call must not silence a genuinely new call from the same person
  // next week; the trigger timestamp is what gets suppressed, forever.
  const closedRows = rows.filter((t) => t.status !== "pending");
  const trackedKeys = new Set(tracked.map((t) => t.favKey));

  const now = Date.now();
  const items = [];

  for (const g of groups) {
    if (!g.favKey || !g.favKey.startsWith("phone:")) continue; // follow-ups are phone-work
    const rows = (g.interactions || []).filter((r) => r.kind === "call");
    if (!rows.length) continue;

    // Resolution facts about the person as a whole.
    const converted = rows.some((r) => r.converted);
    const lastConnect = [...rows].reverse().find((r) => !r.missedCall);

    // Candidate selection — the strongest signal wins, one item per person.
    let candidate = null;
    const inbound = rows.filter((r) => r.direction !== "Outbound");
    const lastInbound = inbound[inbound.length - 1];
    const missedOpen = inbound.some((r) => r.missedCall) && !(lastConnect && !lastConnect.missedCall && new Date(lastConnect.time) > new Date(Math.max(...inbound.filter((r) => r.missedCall).map((r) => new Date(r.time)))));
    const verdicted = [...rows].reverse().find((r) => eff(r));
    const v = verdicted ? eff(verdicted) : null;
    const ageH = verdicted ? (now - new Date(verdicted.time).getTime()) / 36e5 : 0;
    const detail = (verdicted?.aiDetails?.outcomeDetail || "").toLowerCase();

    if (missedOpen && !converted) {
      const m = [...inbound].reverse().find((r) => r.missedCall);
      candidate = { reason: "missed_call", call: m, label: "missed call — never connected" };
    } else if (!converted && verdicted && ageH >= MIN_AGE_HOURS && !NOISE.has(v)) {
      if (v === "estimate_requested") {
        candidate = { reason: "unbooked_estimate", call: verdicted, label: "estimate given, never booked" };
      } else if (/call back|callback|will call/.test(detail)) {
        candidate = { reason: "callback_promised", call: verdicted, label: "customer promised to call back" };
      } else if (v === "price_shopping") {
        candidate = { reason: "price_shopper", call: verdicted, label: "price shopper — worth one attempt" };
      }
    }
    if (!candidate) continue;

    // Lazy auto-resolution — converted or re-connected after the trigger.
    const triggerTime = new Date(candidate.call.time).getTime();
    if (converted && rows.some((r) => r.converted)) {
      // conversion anywhere in the window after the trigger closes the loop
      continue;
    }
    if (lastConnect && !lastConnect.missedCall && new Date(lastConnect.time).getTime() > triggerTime && candidate.reason === "missed_call") {
      continue;
    }

    if (trackedKeys.has(g.favKey)) continue; // tracked row represents this person
    if (closedRows.some((r) => r.favKey === g.favKey && new Date(r.updatedAt).getTime() >= triggerTime)) continue; // this trigger already disposed

    items.push({
      favKey: g.favKey,
      virtual: true,
      reason: candidate.reason,
      label: candidate.label,
      sourceCallId: candidate.call.id,
      name: g.displayName || null,
      phone: g.displayPhone || null,
      lastTime: candidate.call.time,
      verdict: eff(candidate.call),
      summary: candidate.call.aiSummary || null,
      dueDate: new Date(triggerTime).toISOString(), // due since the trigger itself
    });
  }

  // Attach person context to tracked rows and lazy-resolve them too.
  const byKey = new Map(groups.map((g) => [g.favKey, g]));
  const trackedOut = [];
  for (const t of tracked) {
    const g = byKey.get(t.favKey);
    const rows = (g?.interactions || []).filter((r) => r.kind === "call");
    const convertedAfter = rows.some((r) => r.converted && new Date(r.time).getTime() >= new Date(t.createdAt).getTime() - 864e5);
    if (convertedAfter) {
      prisma.wehowareFollowup.update({ where: { id: t.id }, data: { status: "done", outcome: "auto_converted" } }).catch(() => {});
      continue;
    }
    trackedOut.push({
      ...t,
      virtual: false,
      label: { missed_call: "missed call — never connected", unbooked_estimate: "estimate given, never booked", callback_promised: "customer promised to call back", price_shopper: "price shopper — worth one attempt", manual: "manually added" }[t.reason] || t.reason,
      name: g?.displayName || null,
      phone: g?.displayPhone || t.favKey.replace("phone:", ""),
      summary: g?.interactions?.find((r) => r.aiSummary)?.aiSummary || null,
    });
  }

  const all = [...trackedOut, ...items].sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));
  return { items: all, dormant, dueNow: all.filter((i) => new Date(i.dueDate) <= new Date()).length };
}
