/**
 * POST /api/cron/google-ads-sync
 * Auth: Bearer CRON_SECRET. Body: { clientId, days? }
 * Syncs Google Ads campaign performance. Dormant until Ads API env creds exist.
 */
import { NextResponse } from "next/server";
import { syncAdsCampaigns } from "@/lib/google-ads";

export async function POST(request) {
  const secret = process.env.CRON_SECRET;
  const auth = request.headers.get("authorization") || "";
  if (!secret || auth.replace(/^Bearer\s+/i, "") !== secret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = await request.json().catch(() => ({}));
  const clientId = body.clientId;
  if (!clientId) return NextResponse.json({ error: "clientId required" }, { status: 400 });
  try {
    const result = await syncAdsCampaigns(clientId, { days: body.days || 30 });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    return NextResponse.json({ error: String(err?.message || err).slice(0, 300) }, { status: 500 });
  }
}
