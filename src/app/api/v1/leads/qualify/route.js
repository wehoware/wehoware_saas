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
    const { kind, id, ids, qualified, auto } = body || {};
    const idList = Array.isArray(ids) ? ids : id ? [id] : [];
    if (!idList.length || (kind !== "call" && kind !== "form")) {
      return NextResponse.json({ error: "kind (call|form) and id or ids are required" }, { status: 400 });
    }

    const model = kind === "call" ? prisma.wehowareCallEvent : prisma.wehowareLeadEvent;

    const data = auto === true
      ? { qualifiedManual: false }
      : { qualified: Boolean(qualified), qualifiedManual: true };

    // Group-level override: update every interaction row of this person at
    // once (scoped to the active client), so qualification — a property of
    // the person — stays consistent across all their calls/forms.
    const result = await model.updateMany({ where: { id: { in: idList }, clientId }, data });
    return NextResponse.json({ ok: true, updated: result.count, qualified: data.qualified ?? undefined, qualifiedManual: data.qualifiedManual });
  } catch (err) {
    console.error("[PATCH /api/v1/leads/qualify] error:", err);
    return NextResponse.json(
      { error: `Failed to update: ${String(err?.message || err).slice(0, 200)}` },
      { status: 500 }
    );
  }
});
