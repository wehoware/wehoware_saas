/**
 * POST /api/v1/leads/notes — comment threads on interaction rows.
 * body: { interactionId, text }              → append a comment
 * body: { interactionId, commentId, remove } → delete one comment
 * Stored in wehoware_settings as a JSON map keyed by interaction id:
 *   { "<id>": [ { id, text, author, authorId, createdAt }, ... ] }
 * Legacy single-note objects are normalized to one-element arrays on load.
 */
import { NextResponse } from "next/server";
import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { withAuth } from "../../../utils/auth-middleware";

function normalize(map) {
  const out = {};
  for (const [k, v] of Object.entries(map || {})) {
    if (Array.isArray(v)) out[k] = v;
    else if (v && typeof v === "object" && v.text) {
      out[k] = [{ id: `legacy-${k.slice(0, 8)}`, text: v.text, author: v.author || "unknown", authorId: null, createdAt: v.updatedAt || v.createdAt || new Date().toISOString() }];
    }
  }
  return out;
}

export const POST = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    const { interactionId, text, commentId, remove } = await request.json().catch(() => ({}));
    if (!interactionId || typeof interactionId !== "string" || interactionId.length > 80) {
      return NextResponse.json({ error: "interactionId required" }, { status: 400 });
    }

    const where = { clientId_settingKey: { clientId, settingKey: "lead_notes" } };
    const row = await prisma.wehowareSetting.findUnique({ where });
    let raw = {};
    try { raw = JSON.parse(row?.settingValue || "{}"); } catch { raw = {}; }
    const map = normalize(raw);
    const thread = map[interactionId] || [];

    if (remove && commentId) {
      // Authors may delete their own comments; admins may delete any.
      const isAdmin = request.user.role === "admin";
      map[interactionId] = thread.filter((c) => !(c.id === commentId && (isAdmin || c.authorId === request.user.id)));
      if (!map[interactionId].length) delete map[interactionId];
    } else {
      const clean = typeof text === "string" ? text.slice(0, 2000).trim() : "";
      if (!clean) return NextResponse.json({ error: "text required" }, { status: 400 });
      const author = [request.user.firstName, request.user.lastName].filter(Boolean).join(" ") || request.user.email || "unknown";
      thread.push({
        id: crypto.randomUUID(),
        text: clean,
        author,
        authorId: request.user.id || null,
        createdAt: new Date().toISOString(),
      });
      map[interactionId] = thread;
    }

    await prisma.wehowareSetting.upsert({
      where,
      update: { settingValue: JSON.stringify(map) },
      create: { clientId, settingKey: "lead_notes", settingValue: JSON.stringify(map), settingGroup: "leads" },
    });

    return NextResponse.json({ saved: true, thread: map[interactionId] || [] });
  } catch (err) {
    return NextResponse.json({ error: `Failed to save comment: ${String(err?.message || err).slice(0, 200)}` }, { status: 500 });
  }
});
