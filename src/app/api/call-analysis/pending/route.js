/**
 * GET /api/call-analysis/pending?clientId=…&limit=…
 * Auth: Bearer CRON_SECRET (the same machine secret the cron endpoints use).
 *
 * Pull-based AI analysis: a worker on the user's own AI server polls this
 * endpoint for answered inbound calls that have recordings but no analysis
 * yet, transcribes+analyzes them locally (whisper + qwen — zero cost), and
 * posts results back to /api/call-analysis/results. This direction reversal
 * means no inbound connectivity to the user's private network is needed at
 * all — the worker initiates every connection.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getRecordingAccessToken } from "@/lib/ringcentral";

const MIN_DURATION_SEC = 20;

function authorized(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const auth = request.headers.get("authorization") || "";
  return auth.replace(/^Bearer\s+/i, "") === secret;
}

export async function GET(request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const url = new URL(request.url);
  const clientId = url.searchParams.get("clientId");
  if (!clientId) return NextResponse.json({ error: "clientId required" }, { status: 400 });
  const limit = Math.min(parseInt(url.searchParams.get("limit") || "5", 10) || 5, 20);

  const pending = await prisma.wehowareCallEvent.findMany({
    where: {
      clientId,
      direction: "Inbound",
      missedCall: false,
      aiAnalyzedAt: null,
      recordingUrl: { not: null },
      durationSec: { gte: MIN_DURATION_SEC },
    },
    orderBy: { startTime: "desc" },
    take: limit,
    select: {
      id: true,
      recordingUrl: true,
      durationSec: true,
      startTime: true,
      fromNumber: true,
      callerName: true,
    },
  });

  // The worker downloads audio straight from RingCentral — include a fresh
  // short-lived token so it never needs RC credentials of its own.
  const rcToken = await getRecordingAccessToken(clientId).catch(() => null);
  return NextResponse.json({ calls: pending, count: pending.length, rcToken, rcServer: "https://platform.ringcentral.com" });
}
