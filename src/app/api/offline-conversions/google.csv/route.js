/**
 * GET /api/offline-conversions/google.csv?token=…[&clientId=…]
 *
 * Offline-conversion feed for Google Ads scheduled imports. Google Ads
 * (Tools → Conversions → Uploads → Schedules) fetches this URL on a cadence
 * and imports each row as an offline conversion attributed to the original
 * ad click — closing the loop: ad click → call/form → ShopMonkey order →
 * conversion value shown inside Google Ads for real ROAS.
 *
 * Rows = converted call events (gclid via the matched tel: click) +
 * converted lead events (gclid stored on the lead itself), last 90 days.
 * Google dedupes on (click id, conversion name, conversion time), so
 * re-serving the same rows is safe and keeps values fresh as orders grow.
 *
 * Auth: static bearer token in env OFFLINE_CONV_EXPORT_TOKEN — Google's
 * fetcher can't hold a session, so the URL itself is the credential.
 * Optional env: OFFLINE_CONV_NAME (conversion action name, must match the
 * action created in Google Ads), OFFLINE_CONV_CURRENCY (default CAD).
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

const LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

// Google's offline-conversion timestamp format: MM/DD/YYYY hh:mm:ss aa
function convTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  let h = date.getHours();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())}/${date.getFullYear()} ${pad(h)}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${ampm}`;
}

function csvCell(value) {
  const s = value == null ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function GET(request) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token") || request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const expected = process.env.OFFLINE_CONV_EXPORT_TOKEN;
  if (!expected || token !== expected) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const clientId = url.searchParams.get("clientId") || undefined;
  const since = new Date(Date.now() - LOOKBACK_MS);
  const convName = process.env.OFFLINE_CONV_NAME || "Offline conversion";
  const currency = process.env.OFFLINE_CONV_CURRENCY || "CAD";

  const [calls, leads] = await Promise.all([
    prisma.wehowareCallEvent.findMany({
      where: {
        ...(clientId ? { clientId } : {}),
        converted: true,
        convertedAt: { gte: since },
        matchedClick: { gclid: { not: null } },
      },
      orderBy: { convertedAt: "desc" },
      take: 1000,
      select: { convertedAt: true, revenueCents: true, matchedClick: { select: { gclid: true } } },
    }),
    prisma.wehowareLeadEvent.findMany({
      where: {
        ...(clientId ? { clientId } : {}),
        converted: true,
        convertedAt: { gte: since },
        OR: [{ gclid: { not: null } }, { gbraid: { not: null } }, { wbraid: { not: null } }],
      },
      orderBy: { convertedAt: "desc" },
      take: 1000,
      select: { convertedAt: true, revenueCents: true, gclid: true, gbraid: true, wbraid: true },
    }),
  ]);

  const rows = [];
  for (const c of calls) {
    if (!c.convertedAt) continue;
    rows.push([c.matchedClick.gclid, "", "", convName, convTime(c.convertedAt), ((c.revenueCents || 0) / 100).toFixed(2), currency]);
  }
  for (const l of leads) {
    if (!l.convertedAt) continue;
    rows.push([l.gclid || "", l.gbraid || "", l.wbraid || "", convName, convTime(l.convertedAt), ((l.revenueCents || 0) / 100).toFixed(2), currency]);
  }

  const csv = [
    "Parameters:TimeZone=America/Toronto",
    "Google Click ID,GBRAID,WBRAID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency",
    ...rows.map((r) => r.map(csvCell).join(",")),
  ].join("\n");

  return new NextResponse(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
