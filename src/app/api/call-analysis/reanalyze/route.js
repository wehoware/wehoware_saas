/**
 * POST /api/call-analysis/reanalyze
 * Auth: admin session (withAuth).
 * Body: { callEventId }
 *
 * Manual re-analysis escape hatch: clears the AI fields on one call so the
 * worker picks it up again on its next poll. Analysis is otherwise strictly
 * once-per-call (the worker only ever sees aiAnalyzedAt=null rows) — this is
 * the only way to redo one, deliberately manual so tokens are never burned
 * re-analyzing calls automatically.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";

export const POST = withAuth(async (request) => {
  const clientId = request.user.activeClientId || request.user.clientId;
  if (!clientId) {
    return NextResponse.json({ error: "No active client" }, { status: 400 });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  // Bulk mode: re-queue every analyzed call that predates score-capable
  // analysis (aiDetails.score missing). Small numbers — fetch, filter, update.
  if (body?.allUnscored === true) {
    const analyzed = await prisma.wehowareCallEvent.findMany({
      where: { clientId, aiAnalyzedAt: { not: null } },
      select: { id: true, aiDetails: true },
    });
    const ids = analyzed.filter((c) => c.aiDetails?.score == null).map((c) => c.id);
    if (ids.length) {
      await prisma.wehowareCallEvent.updateMany({ where: { id: { in: ids } }, data: { aiAnalyzedAt: null } });
    }
    return NextResponse.json({ ok: true, queued: ids.length });
  }

  // Retro-split mode: re-queue spam-verdict rows so the upgraded prompt can
  // separate innocent wrong numbers from actual junk.
  if (body?.onlySpam === true) {
    const rows = await prisma.wehowareCallEvent.findMany({
      where: { clientId, aiVerdict: "spam", aiAnalyzedAt: { not: null } },
      select: { id: true },
    });
    const ids = rows.map((r) => r.id);
    if (ids.length) {
      await prisma.wehowareCallEvent.updateMany({ where: { id: { in: ids } }, data: { aiAnalyzedAt: null } });
    }
    return NextResponse.json({ ok: true, queued: ids.length });
  }

  const id = body?.callEventId;
  if (!id || typeof id !== "string") {
    return NextResponse.json({ error: "callEventId required" }, { status: 400 });
  }

  const call = await prisma.wehowareCallEvent.findFirst({
    where: { id, clientId },
    select: { id: true },
  });
  if (!call) return NextResponse.json({ error: "call not found" }, { status: 404 });

  await prisma.wehowareCallEvent.update({
    where: { id },
    // Only aiAnalyzedAt is cleared — that alone re-queues the call (the
    // worker polls for aiAnalyzedAt=null). The prior analysis stays visible
    // in the dashboard until the fresh one replaces it; the combination of
    // aiAnalyzedAt=null + aiVerdict set is the UI's queued-for-reanalysis signal.
    data: { aiAnalyzedAt: null },
  });
  return NextResponse.json({ ok: true, queued: true });
});
