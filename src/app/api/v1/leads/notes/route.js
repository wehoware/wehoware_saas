/**
 * POST /api/v1/leads/notes — write or clear a note on any interaction row.
 * body: { interactionId, text } — empty text deletes the note.
 * Stored in wehoware_settings as a JSON map keyed by interaction id:
 *   { "<id>": { text, author, updatedAt } }
 * Zero schema cost, per-client isolation, full author attribution.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withAuth } from "../../../utils/auth-middleware";

export const POST = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    const { interactionId, text } = await request.json().catch(() => ({}));
    if (!interactionId || typeof interactionId !== "string" || interactionId.length > 80) {
      return NextResponse.json({ error: "interactionId required" }, { status: 400 });
    }
    const clean = typeof text === "string" ? text.slice(0, 2000).trim() : "";

    const where = { clientId_settingKey: { clientId, settingKey: "lead_notes" } };
    const row = await prisma.wehowareSetting.findUnique({ where });
    let map = {};
    try { map = JSON.parse(row?.settingValue || "{}"); } catch { map = {}; }

    if (clean) {
      const author = [request.user.firstName, request.user.lastName].filter(Boolean).join(" ") || request.user.email || "unknown";
      map[interactionId] = { text: clean, author, updatedAt: new Date().toISOString() };
    } else {
      delete map[interactionId];
    }

    await prisma.wehowareSetting.upsert({
      where,
      update: { settingValue: JSON.stringify(map) },
      create: { clientId, settingKey: "lead_notes", settingValue: JSON.stringify(map), settingGroup: "leads" },
    });

    return NextResponse.json({ saved: !!clean, notesCount: Object.keys(map).length });
  } catch (err) {
    return NextResponse.json({ error: `Failed to save note: ${String(err?.message || err).slice(0, 200)}` }, { status: 500 });
  }
});
