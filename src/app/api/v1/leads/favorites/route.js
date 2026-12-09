/**
 * POST /api/v1/leads/favorites — toggle a lead's favorite state.
 * body: { favKey } — the group's stable identity key (phone:xxxx / email:xxxx).
 * Stored in wehoware_settings as JSON — no schema cost, per-client isolation.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withAuth } from "../../../utils/auth-middleware";

export const POST = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    const { favKey } = await request.json().catch(() => ({}));
    if (!favKey || typeof favKey !== "string" || favKey.length > 200) {
      return NextResponse.json({ error: "favKey required" }, { status: 400 });
    }

    const row = await prisma.wehowareSetting.findUnique({
      where: { clientId_settingKey: { clientId, settingKey: "lead_favorites" } },
    });
    let keys = [];
    try { keys = JSON.parse(row?.settingValue || "[]"); } catch { keys = []; }

    const has = keys.includes(favKey);
    const next = has ? keys.filter((k) => k !== favKey) : [...keys, favKey];

    await prisma.wehowareSetting.upsert({
      where: { clientId_settingKey: { clientId, settingKey: "lead_favorites" } },
      update: { settingValue: JSON.stringify(next) },
      create: { clientId, settingKey: "lead_favorites", settingValue: JSON.stringify(next), settingGroup: "leads" },
    });

    return NextResponse.json({ favorited: !has, count: next.length });
  } catch (err) {
    return NextResponse.json({ error: `Failed to toggle favorite: ${String(err?.message || err).slice(0, 200)}` }, { status: 500 });
  }
});
