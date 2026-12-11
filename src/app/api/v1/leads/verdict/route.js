/**
 * PATCH /api/v1/leads/verdict
 *
 * Manual verdict override for a call lead — the human correction layer on
 * top of AI classification. Primary use: marking wrong numbers the AI
 * missed (or clearing false ones). Stored inside the existing aiDetails
 * JSON (verdictOverride + verdictManual) — no schema migration, and the
 * original AI verdict is always preserved for audit.
 *
 * Effective verdict everywhere downstream: verdictOverride ?? aiVerdict.
 *
 * Body: { id: string, verdict: string }        — set override
 *       { id: string, auto: true }             — clear override, back to AI
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";

const VALID = new Set(["booked", "estimate_requested", "price_shopping", "status_check", "spam", "wrong_number", "vendor", "other"]);

export const PATCH = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    const body = await request.json().catch(() => null);
    const { id, verdict, auto } = body || {};
    if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
    if (auto !== true && !VALID.has(verdict)) {
      return NextResponse.json({ error: `verdict must be one of ${[...VALID].join("|")}` }, { status: 400 });
    }

    const call = await prisma.wehowareCallEvent.findFirst({ where: { id, clientId }, select: { id: true, aiDetails: true } });
    if (!call) return NextResponse.json({ error: "call not found" }, { status: 404 });

    const details = (call.aiDetails && typeof call.aiDetails === "object") ? { ...call.aiDetails } : {};
    if (auto === true) {
      delete details.verdictOverride;
      delete details.verdictManual;
    } else {
      details.verdictOverride = verdict;
      details.verdictManual = true;
    }

    await prisma.wehowareCallEvent.update({ where: { id: call.id }, data: { aiDetails: details } });
    return NextResponse.json({ ok: true, id: call.id, verdict: auto === true ? undefined : verdict, auto: auto === true });
  } catch (err) {
    console.error("[PATCH /api/v1/leads/verdict] error:", err);
    return NextResponse.json({ error: `Failed to update: ${String(err?.message || err).slice(0, 200)}` }, { status: 500 });
  }
});
