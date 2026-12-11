/**
 * POST /api/call-analysis/results
 * Auth: Bearer CRON_SECRET.
 *
 * Receives one analyzed-call result from the worker and writes it onto the
 * call event. Per-call isolation: a malformed payload for one call never
 * affects the rest of the batch (the worker posts results one at a time).
 *
 * Body: {
 *   callEventId: string (required),
 *   transcript: string,
 *   summary: string,
 *   verdict: one of booked|estimate_requested|price_shopping|status_check|spam|wrong_number|vendor|other,
 *   confidence: number,
 *   outcomeDetail: string,
 *   offeredBooking: boolean,
 *   employeeNote: string,
 *   error: string — when set, marks the call analyzed-with-error instead
 * }
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

const VALID_VERDICTS = new Set(["booked", "estimate_requested", "price_shopping", "status_check", "spam", "wrong_number", "vendor", "other"]);

function authorized(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const auth = request.headers.get("authorization") || "";
  return auth.replace(/^Bearer\s+/i, "") === secret;
}

export async function POST(request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  const id = body.callEventId;
  if (!id || typeof id !== "string") {
    return NextResponse.json({ error: "callEventId required" }, { status: 400 });
  }

  const data = body.error
    ? { aiAnalyzedAt: new Date(), aiVerdict: "other", aiDetails: { error: String(body.error).slice(0, 200) } }
    : {
        transcript: typeof body.transcript === "string" ? body.transcript.slice(0, 6000) : null,
        aiSummary: typeof body.summary === "string" ? body.summary.slice(0, 500) : null,
        aiVerdict: VALID_VERDICTS.has(body.verdict) ? body.verdict : "other",
        aiAnalyzedAt: new Date(),
        aiDetails: {
          confidence: typeof body.confidence === "number" ? body.confidence : null,
          score: Number.isInteger(body.score) && body.score >= 1 && body.score <= 10 ? body.score : null,
          goods: Array.isArray(body.goods) ? body.goods.filter((g) => typeof g === "string").slice(0, 3).map((g) => g.slice(0, 120)) : [],
          bads: Array.isArray(body.bads) ? body.bads.filter((b) => typeof b === "string").slice(0, 3).map((b) => b.slice(0, 120)) : [],
          improvement: typeof body.improvement === "string" ? body.improvement.slice(0, 300) : "",
          outcomeDetail: typeof body.outcomeDetail === "string" ? body.outcomeDetail.slice(0, 200) : "",
          offeredBooking: body.offeredBooking === true,
          employeeNote: typeof body.employeeNote === "string" ? body.employeeNote.slice(0, 300) : "",
          promptVersion: 2,
        },
      };

  try {
    await prisma.wehowareCallEvent.update({ where: { id }, data });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: "update failed", detail: String(err?.message || err).slice(0, 150) }, { status: 500 });
  }
}
