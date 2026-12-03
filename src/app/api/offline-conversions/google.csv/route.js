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

function extractToken(request, url) {
  const queryToken = url.searchParams.get("token");
  if (queryToken) return queryToken;
  const auth = request.headers.get("authorization") || "";
  const bearer = auth.replace(/^Bearer\s+/i, "");
  if (bearer && bearer !== auth) return bearer;
  // Google Ads Data Manager's HTTPS connector only supports HTTP Basic
  // auth — accept the token as either the username or the password.
  const basic = auth.replace(/^Basic\s+/i, "");
  if (basic && basic !== auth) {
    try {
      const decoded = Buffer.from(basic, "base64").toString("utf8");
      const idx = decoded.indexOf(":");
      if (idx >= 0) {
        return { user: decoded.slice(0, idx), pass: decoded.slice(idx + 1), basic: true };
      }
    } catch {
      // malformed basic auth — fall through to unauthorized
    }
  }
  return null;
}

export async function GET(request) {
  const url = new URL(request.url);
  const token = extractToken(request, url);
  const expected = process.env.OFFLINE_CONV_EXPORT_TOKEN?.trim();
  // Trim incoming tokens too — copy-paste into Google's form often carries
  // trailing whitespace/newlines.
  const authorized = typeof token === "string"
    ? token.trim() === expected
    : token && (token.user.trim() === expected || token.pass.trim() === expected);
  if (!expected || !authorized) {
    // WWW-Authenticate is mandatory on 401s per RFC 7617 — and reactive-auth
    // clients (incl. Google's connector) only send credentials after this
    // challenge.
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: { "WWW-Authenticate": 'Basic realm="offline-conversions"' } },
    );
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

  // Data Manager expects row 1 to be the column headers — the legacy
  // Parameters row makes its parser read a single-column header and fail
  // with "unable to read the file format". Timezone is configured in Data
  // Manager's own mapping wizard instead.
  const csv = [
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

// Google's Data Manager connector's exact HTTP behavior is undocumented —
// accept other methods identically rather than failing with a bare 405,
// which their UI maps to the same "Invalid credentials" error.
export async function POST(request) {
  return GET(request);
}

export async function HEAD(request) {
  return GET(request);
}
