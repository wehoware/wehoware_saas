/**
 * POST /api/v1/calls/analyze-now — on-demand analysis of one call.
 * body: { callEventId }
 *
 * Runs the in-SaaS two-pass pipeline (whisper → qwen) inline when the
 * private-AI env vars are configured — result in ~30-90s instead of waiting
 * for the worker cycle. When they are not configured, falls back to queuing
 * (clearing aiAnalyzedAt) and says so honestly in the response.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";
import { analyzeOneCall } from "@/lib/call-analysis";
import { getRecordingAccessToken } from "@/lib/ringcentral";

export const POST = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    const { callEventId } = await request.json().catch(() => ({}));
    if (!callEventId || typeof callEventId !== "string") {
      return NextResponse.json({ error: "callEventId required" }, { status: 400 });
    }

    const call = await prisma.wehowareCallEvent.findFirst({
      where: { id: callEventId, clientId },
      select: { id: true },
    });
    if (!call) return NextResponse.json({ error: "call not found" }, { status: 404 });

    const accessToken = await getRecordingAccessToken(clientId);
    if (!accessToken) {
      return NextResponse.json({ error: "telephony not connected — cannot fetch the recording" }, { status: 502 });
    }

    const result = await analyzeOneCall(callEventId, accessToken);

    if (result.skipped) {
      // Config missing — queue for the external worker instead, honestly.
      console.warn("[analyze-now] config fallback:", result.reason,
        "| env presence:", ["WHISPER_BASE_URL","PRIVATE_AI_BASE_URL","PRIVATE_AI_API_KEY","WHISPER_API_KEY","PRIVATE_AI_MODEL"].map((k) => `${k}=${process.env[k] ? "set" : "MISSING"}`).join(" "));
      await prisma.wehowareCallEvent.update({ where: { id: callEventId }, data: { aiAnalyzedAt: null } });
      return NextResponse.json({ queued: true, reason: result.reason }, { status: 202 });
    }
    if (result.error) return NextResponse.json({ error: result.error }, { status: 422 });
    return NextResponse.json({ ok: true, verdict: result.verdict, summary: result.summary, record: result.record });
  } catch (err) {
    return NextResponse.json({ error: `analysis failed: ${String(err?.message || err).slice(0, 200)}` }, { status: 500 });
  }
});
