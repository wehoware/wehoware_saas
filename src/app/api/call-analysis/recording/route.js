/**
 * GET /api/call-analysis/recording?id=<callEventId>
 * Auth: admin session (withAuth) — NOT the machine secret.
 *
 * Streams a call's RingCentral recording so the dashboard can embed an
 * in-page audio player. RingCentral recording URLs require API auth, so a
 * bare <audio src> to RC fails — this proxy mints a short-lived token
 * server-side (reusing the integration credentials) and pipes the audio
 * through. The audio itself never persists here.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";
import { getRecordingAccessToken } from "@/lib/ringcentral";

export const GET = withAuth(async (request) => {
  const clientId = request.user.activeClientId || request.user.clientId;
  if (!clientId) {
    return NextResponse.json({ error: "No active client" }, { status: 400 });
  }
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  // Client-scoped lookup: a user can only stream recordings of their own client.
  const call = await prisma.wehowareCallEvent.findFirst({
    where: { id, clientId },
    select: { recordingUrl: true },
  });
  if (!call?.recordingUrl) {
    return NextResponse.json({ error: "recording not found" }, { status: 404 });
  }

  try {
    const token = await getRecordingAccessToken(clientId);
    // RingCentral quirk: the bare recording URL returns metadata JSON, not
    // audio — the actual audio stream lives at <url>/content. Mirror the
    // worker's candidate logic: accept the first response that really is audio.
    let rcRes = null;
    for (const candidate of [call.recordingUrl, `${call.recordingUrl}/content`]) {
      const attempt = await fetch(candidate, { headers: { Authorization: `Bearer ${token}` } });
      if (!attempt.ok) continue;
      const ctype = attempt.headers.get("content-type") || "";
      if (!ctype.includes("audio") && !ctype.includes("octet-stream") && candidate === call.recordingUrl) {
        continue; // metadata json — fall through to /content
      }
      rcRes = attempt;
      break;
    }
    if (!rcRes || !rcRes.body) {
      return NextResponse.json({ error: "recording fetch failed — no audio at RingCentral" }, { status: 502 });
    }
    return new Response(rcRes.body, {
      status: 200,
      headers: {
        "Content-Type": rcRes.headers.get("content-type") || "audio/mpeg",
        ...(rcRes.headers.get("content-length") ? { "Content-Length": rcRes.headers.get("content-length") } : {}),
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch (err) {
    return NextResponse.json({ error: "recording unavailable", detail: String(err?.message || err).slice(0, 120) }, { status: 502 });
  }
});
