/**
 * PATCH /api/v1/leads/qualify
 *
 * Manual qualified override for a call or form lead. Sets the flag and
 * marks the row qualifiedManual so the ShopMonkey stitch never auto-changes
 * it again. Pass { auto: true } to clear the manual flag and hand the row
 * back to the automatic SM-customer-match rule on the next sync.
 *
 * Body: { kind: "call" | "form", id: string, qualified?: boolean, auto?: boolean }
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";

export const PATCH = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) {
      return NextResponse.json({ error: "No active client" }, { status: 400 });
    }

    const body = await request.json().catch(() => null);
    const { kind, id, qualified, auto } = body || {};
    if (!id || (kind !== "call" && kind !== "form")) {
      return NextResponse.json({ error: "kind (call|form) and id are required" }, { status: 400 });
    }

    const model = kind === "call" ? prisma.wehowareCallEvent : prisma.wehowareLeadEvent;

    // Ownership check — the row must belong to the active client.
    const existing = await model.findFirst({ where: { id, clientId }, select: { id: true } });
    if (!existing) {
      return NextResponse.json({ error: "Lead not found" }, { status: 404 });
    }

    const data = auto === true
      ? { qualifiedManual: false }
      : { qualified: Boolean(qualified), qualifiedManual: true };

    const updated = await model.update({ where: { id }, data });
    return NextResponse.json({
      ok: true,
      id,
      qualified: updated.qualified,
      qualifiedManual: updated.qualifiedManual,
    });
  } catch (err) {
    console.error("[PATCH /api/v1/leads/qualify] error:", err);
    return NextResponse.json(
      { error: `Failed to update: ${String(err?.message || err).slice(0, 200)}` },
      { status: 500 }
    );
  }
});
