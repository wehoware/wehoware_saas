/**
 * /api/v1/leads/followups — the daily worklist.
 * GET    — due list: virtual suggestions merged with tracked items,
 *          auto-resolved lazily at read time.
 * POST   — manual add: { favKey, note? }
 * PATCH  — dispose: { favKey | id, outcome, snoozeDays?, reason?, sourceCallId? }
 *          outcomes: booked | spoke_no_luck | no_answer | not_worth_it
 *          no_answer snoozes to tomorrow instead of closing — persistence
 *          is the default, because that is what follow-up means.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";
import { computeFollowups } from "@/lib/followups";

const VALID_OUTCOMES = new Set(["booked", "spoke_no_luck", "no_answer", "not_worth_it"]);

export const GET = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });
    const url = new URL(request.url);
    const opts = {};
    for (const k of ["from", "to", "direction", "line", "source", "campaign", "keyword", "type"]) {
      const v = url.searchParams.get(k);
      if (v && v !== "all") opts[k] = v;
    }
    return NextResponse.json({ ok: true, ...(await computeFollowups(clientId, opts)) });
  } catch (err) {
    return NextResponse.json({ error: `followups failed: ${String(err?.message || err).slice(0, 200)}` }, { status: 500 });
  }
});

export const POST = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    const body = await request.json().catch(() => ({}));
    const { favKey, note } = body || {};
    if (!favKey) return NextResponse.json({ error: "favKey required" }, { status: 400 });
    const existing = await prisma.wehowareFollowup.findFirst({ where: { clientId, favKey, status: "pending" } });
    if (existing) return NextResponse.json({ ok: true, item: existing, already: true });
    const item = await prisma.wehowareFollowup.create({
      data: { clientId, favKey, reason: "manual", note: typeof note === "string" ? note.slice(0, 500) : null },
    });
    return NextResponse.json({ ok: true, item });
  } catch (err) {
    return NextResponse.json({ error: `failed: ${String(err?.message || err).slice(0, 200)}` }, { status: 500 });
  }
});

export const PATCH = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    const body = await request.json().catch(() => ({}));
    const { id, favKey, outcome, reason, sourceCallId } = body || {};
    if (!VALID_OUTCOMES.has(outcome)) {
      return NextResponse.json({ error: `outcome must be one of ${[...VALID_OUTCOMES].join("|")}` }, { status: 400 });
    }
    // no_answer = tried, nobody picked — snooze to tomorrow, stay pending.
    const close = outcome !== "no_answer";
    const data = close
      ? { status: outcome === "not_worth_it" ? "dismissed" : "done", outcome }
      : { outcome, dueDate: new Date(Date.now() + 864e5) };

    if (id) {
      await prisma.wehowareFollowup.update({ where: { id }, data });
      return NextResponse.json({ ok: true, id, ...data });
    }
    if (!favKey) return NextResponse.json({ error: "id or favKey required" }, { status: 400 });
    // Disposing a virtual suggestion materializes the row — the disposition
    // persists and the suggestion stops regenerating.
    const existing = await prisma.wehowareFollowup.findFirst({ where: { clientId, favKey, status: "pending" } });
    if (existing) {
      await prisma.wehowareFollowup.update({ where: { id: existing.id }, data });
      return NextResponse.json({ ok: true, id: existing.id, ...data });
    }
    const item = await prisma.wehowareFollowup.create({
      data: { clientId, favKey, reason: reason || "manual", sourceCallId: sourceCallId || null, ...data },
    });
    return NextResponse.json({ ok: true, id: item.id, ...data });
  } catch (err) {
    return NextResponse.json({ error: `failed: ${String(err?.message || err).slice(0, 200)}` }, { status: 500 });
  }
});
