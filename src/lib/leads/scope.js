/**
 * leads/scope.js — THE single source of truth for "the leads dataset in a
 * filtered window". Both /api/v1/leads (the feed) and /api/v1/leads/report
 * (the AI report) consume this, so the numbers the owner sees and the
 * numbers the AI describes can never drift apart again.
 *
 * What it does:
 *  1. fetches call + form rows inside the window (cap-honest: reports when
 *     the cap bit instead of silently lying)
 *  2. resolves first-ever-interaction per person via a pre-window identity
 *     lookup — the difference between a genuinely new lead and a returning
 *     customer who merely happens to call inside the window
 *  3. groups rows into people and applies every person-level filter with
 *     ONE implementation (multi-select aware: comma lists OR within a
 *     section, AND across sections)
 *  4. derives group-level funnel stats + the daily series
 *
 * Web stats (visitors/pageviews/clicks) are NOT here — they are events, not
 * people, and stay in the feed route where they belong.
 */
import { prisma } from "@/lib/prisma";
import { groupInteractions } from "@/lib/leads/group";
import { lineForCall, LINE_REGISTRY } from "@/lib/call-tracking/lines";

const FETCH_CAP = 8000; // rows per table inside the window — see `truncated`
const PREWINDOW_CAP = 40000; // distinct-identity scan depth before the window

const SHOP_TZ = "America/Toronto";

function last10(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length < 7) return null;
  return digits.slice(-10);
}

/** Identity key for a call row — must match group.js keyOf exactly. */
function callKey(c) {
  const num = c.direction === "Inbound" ? c.fromNumber : c.toNumber;
  const digits = last10(num);
  return digits ? `phone:${digits}` : null;
}
function formKey(f) {
  const digits = last10(f.phone);
  if (digits) return `phone:${digits}`;
  const email = (f.email || "").toLowerCase().trim();
  return email ? `email:${email}` : null;
}

/**
 * Identity keys of everyone who interacted BEFORE the window — the test
 * that separates "new lead" from "returning customer". Distinct-scan via
 * groupBy keeps the transfer tiny even over all-time history.
 */
async function preWindowKeys(clientId, fromDate) {
  if (!fromDate || isNaN(fromDate)) return new Set();
  const keys = new Set();
  // Raw DISTINCT scans — prisma groupBy rejects this shape on MySQL, and a
  // silent failure here would mark everyone new (the worst possible lie).
  // Throwing instead of swallowing keeps failure loud and debuggable.
  const [preCalls, preForms] = await Promise.all([
    prisma.$queryRaw`
      SELECT DISTINCT from_number AS fromNumber, to_number AS toNumber, direction
      FROM wehoware_call_events
      WHERE client_id = ${clientId} AND start_time < ${fromDate}
      LIMIT ${PREWINDOW_CAP}
    `,
    prisma.$queryRaw`
      SELECT DISTINCT phone, email
      FROM wehoware_lead_events
      WHERE client_id = ${clientId} AND submitted_at < ${fromDate}
      LIMIT ${PREWINDOW_CAP}
    `,
  ]);
  for (const c of preCalls) {
    const k = callKey(c);
    if (k) keys.add(k);
  }
  for (const f of preForms) {
    const k = formKey(f);
    if (k) keys.add(k);
  }
  return keys;
}

const dayKeyInShopTz = (d) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: SHOP_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

const CLICK_SELECT = {
  clickedAt: true, landingPage: true, referrer: true, href: true,
  gclid: true, utmSource: true, utmMedium: true, utmCampaign: true,
  utmTerm: true, utmContent: true,
};

/**
 * @param {string} clientId
 * @param {object} o — from/to Dates + filter values (multi-select comma lists)
 * @returns {Promise<{groups, stats, daily, truncated, funnel}>}
 */
export async function loadLeadScope(clientId, o = {}) {
  const { from, to } = o;
  const timeFilter = {};
  if (from && !isNaN(from)) timeFilter.gte = from;
  if (to && !isNaN(to)) timeFilter.lte = to;

  const wantCalls = o.type !== "form";
  const wantForms = o.type !== "call";

  const callWhere = { clientId };
  if (Object.keys(timeFilter).length) callWhere.startTime = timeFilter;
  const formWhere = { clientId };
  if (Object.keys(timeFilter).length) formWhere.submittedAt = timeFilter;

  // Search stays row-level in SQL — it IS a row matcher (phone fragments,
  // names). Grouping then reassembles the person around the hit.
  const q = (o.q || "").trim();
  if (q) {
    callWhere.OR = [
      { fromNumber: { contains: q } },
      { toNumber: { contains: q } },
      { callerName: { contains: q } },
    ];
    formWhere.OR = [
      { name: { contains: q } },
      { email: { contains: q } },
      { phone: { contains: q } },
      { service: { contains: q } },
      { message: { contains: q } },
    ];
  }

  const [calls, forms, preKeys] = await Promise.all([
    wantCalls
      ? prisma.wehowareCallEvent.findMany({
          where: callWhere,
          orderBy: { startTime: "desc" },
          take: FETCH_CAP + 1, // +1 = the truncation canary
          include: { matchedClick: { select: CLICK_SELECT } },
        })
      : Promise.resolve([]),
    wantForms
      ? prisma.wehowareLeadEvent.findMany({
          where: formWhere,
          orderBy: { submittedAt: "desc" },
          take: FETCH_CAP + 1,
        })
      : Promise.resolve([]),
    preWindowKeys(clientId, from),
  ]);

  const truncated = calls.length > FETCH_CAP || forms.length > FETCH_CAP;
  const windowCalls = calls.slice(0, FETCH_CAP);
  const windowForms = forms.slice(0, FETCH_CAP);

  // Line + channel derivation — identical to what the feed has always done.
  for (const c of windowCalls) {
    const entry = lineForCall(c);
    c.line = entry?.key || "other";
    c.effectiveVerdict = c.aiDetails?.verdictOverride || c.aiVerdict || null;
    const mc = c.matchedClick;
    const gbpUtm = /gbp|business.?profile/i.test(`${mc?.utmSource || ""} ${mc?.utmMedium || ""}`);
    c.channel = mc?.gclid ? "google-ads"
      : gbpUtm ? "gbp"
      : /google/i.test(mc?.utmSource || "") ? "google-ads"
      : mc ? "web-click"
      : entry?.channel || "unknown";
  }

  const merged = [
    ...windowCalls.map((c) => ({ kind: "call", time: c.startTime, ...c })),
    ...windowForms.map((f) => ({ kind: "form", time: f.submittedAt, ...f })),
  ];
  let groups = groupInteractions(merged);

  // ---- first-ever resolution --------------------------------------------
  // isNew = no recorded interaction before the window. The table shows
  // everyone (operations needs returning customers); the funnel and daily
  // series count only the new — that is what "today's leads" means.
  for (const g of groups) {
    g.isNew = !preKeys.has(g.key);
  }

  // ---- person-level filters, ONE implementation --------------------------
  if (o.direction === "Outbound") groups = groups.filter((g) => g.pureOutbound);
  else if (o.direction === "Inbound") groups = groups.filter((g) => !g.pureOutbound);

  if (o.type === "call") groups = groups.filter((g) => g.counts.calls > 0);
  else if (o.type === "form") groups = groups.filter((g) => g.counts.forms > 0);

  if (["ext110", "ext111", "other"].includes(o.line)) {
    groups = groups.filter((g) => g.interactions.some((r) => r.kind === "call" && (r.line || "other") === o.line));
  }

  const statusSel = String(o.status || "").split(",").filter(Boolean);
  if (statusSel.length) {
    groups = groups.filter((g) => statusSel.some((s) =>
      s === "missed" ? g.counts.missed > 0 : s === "answered" ? g.counts.inbound > g.counts.missed : false
    ));
  }

  const flagSel = String(o.flag || "").split(",").filter(Boolean);
  if (flagSel.length) {
    groups = groups.filter((g) => flagSel.some((f) =>
      f === "qualified" ? g.qualified : f === "converted" ? g.converted : false
    ));
  }

  const verdictSel = String(o.verdict || "").split(",").filter(Boolean);
  if (verdictSel.length) {
    const wanted = new Set(verdictSel);
    groups = groups.filter((g) =>
      (g.interactions || []).some((r) => r.kind === "call" && wanted.has(r.effectiveVerdict || r.aiVerdict))
    );
  }

  // Source is GROUP-level here — the feed used to filter rows in SQL, which
  // could never match the line-fallback buckets (offline/gbp) at all and
  // tore people's timelines apart. displaySource is the one honest key.
  if (o.source && o.source !== "all") {
    if (o.source === "pending") groups = groups.filter((g) => !g.displaySource);
    else if (o.source === "utm") groups = groups.filter((g) => (g.displaySource || "").startsWith("utm:"));
    else groups = groups.filter((g) => (g.displaySource || "") === o.source);
  }

  if (o.campaign) {
    const needle = String(o.campaign).toLowerCase();
    groups = groups.filter((g) => (g.utmCampaign || "").toLowerCase().includes(needle));
  }
  if (o.keyword) {
    const needle = String(o.keyword).toLowerCase();
    groups = groups.filter((g) => (g.utmTerm || "").toLowerCase().includes(needle));
  }

  if (o.favorite === true || o.favorite === "true") {
    const favRow = await prisma.wehowareSetting.findUnique({
      where: { clientId_settingKey: { clientId, settingKey: "lead_favorites" } },
    }).catch(() => null);
    let favs = [];
    try { favs = JSON.parse(favRow?.settingValue || "[]"); } catch { favs = []; }
    const favSet = new Set(favs);
    groups = groups.filter((g) => favSet.has(g.favKey));
  }

  // ---- funnel math ---------------------------------------------------------
  // Intake metrics (leads/qualified) count NEW people only — a returning
  // customer is not a new lead no matter how often they call. Results
  // metrics (converted/revenue) count everything that closed in the window
  // regardless of when the person first appeared: today's intake vs today's
  // results, the hybrid every sales dashboard uses.
  const newGroups = groups.filter((g) => g.isNew);
  const qualifiedNew = newGroups.filter((g) => g.qualified && !g.noiseOnly).length;
  const qualifiedAll = groups.filter((g) => g.qualified && !g.noiseOnly).length;
  const noiseOnlyGroups = groups.filter((g) => g.noiseOnly).length;
  const convertedGroups = groups.filter((g) => g.converted).length;

  // ---- daily series --------------------------------------------------------
  // Two honest per-day measurements sharing one axis:
  //   leads/qualified — the intake COHORT: new people land on their
  //     first-ever day inside the window (returning people never appear)
  //   converted — the results measure: any conversion whose closing
  //     interaction fell that day, whenever the person first appeared.
  // Matches the strip exactly: today's opportunity intake vs today's results.
  const dailyMap = new Map();
  const bucket = (key) => {
    const b = dailyMap.get(key) || { day: key, leads: 0, qualified: 0, converted: 0 };
    dailyMap.set(key, b);
    return b;
  };
  for (const g of newGroups) {
    const t = new Date(g.firstTime || g.time);
    if (isNaN(t)) continue;
    const b = bucket(dayKeyInShopTz(t));
    b.leads += 1;
    if (g.qualified && !g.noiseOnly) b.qualified += 1;
  }
  for (const g of groups) {
    if (!g.converted) continue;
    const hit = (g.interactions || []).find((r) => r.converted);
    const t = new Date(hit?.time || g.time);
    if (isNaN(t)) continue;
    bucket(dayKeyInShopTz(t)).converted += 1;
  }
  const daily = [...dailyMap.values()].sort((a, b) => a.day.localeCompare(b.day));

  // Source breakdown — group-level displaySource, one per person. This is
  // what the chart renders; raw row-level attributedSource keys never leak.
  const bySource = {};
  for (const g of groups) {
    const key = g.displaySource || "pending";
    bySource[key] = (bySource[key] || 0) + 1;
  }

  const revenueCents = groups.reduce((s, g) => s + (g.revenueCents || 0), 0);
  const collectedCents = groups.reduce((s, g) => s + (g.collectedCents || 0), 0);

  return {
    groups,
    truncated,
    daily,
    stats: {
      leadsAll: groups.length,          // everyone in window (operations)
      leadsNew: newGroups.length,       // first-time-ever in window (intake)
      returning: groups.length - newGroups.length,
      qualifiedNew,
      qualifiedAll,
      noiseOnlyLeads: noiseOnlyGroups,
      convertedLeads: convertedGroups,
      revenueCents,
      collectedCents,
      pipelineCents: Math.max(0, revenueCents - collectedCents),
      bySource,
    },
  };
}

export { LINE_REGISTRY };
