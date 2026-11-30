/**
 * POST /api/v1/calls/sync
 *
 * Manual trigger for the RingCentral call-log sync, scoped to the
 * active client — lets admins run an on-demand backfill instead of
 * waiting for the scheduled cron.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { runRingCentralCallSync } from "@/lib/ringcentral";

export const POST = withAuth(async (request) => {
  const clientId = request.user.activeClientId || request.user.clientId;
  if (!clientId) {
    return NextResponse.json({ error: "No active client" }, { status: 400 });
  }

  try {
    const result = await runRingCentralCallSync({ clientId });
    return NextResponse.json(result);
  } catch (err) {
    console.error("[POST /api/v1/calls/sync] error:", err);
    return NextResponse.json(
      { error: `Sync failed: ${String(err?.message || err).slice(0, 300)}` },
      { status: 500 }
    );
  }
});
