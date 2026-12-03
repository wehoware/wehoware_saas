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


function normalizePhone(raw) {
  if (!raw) return "";
  // E.164 for Google's user-provided-data matching: strip everything but
  // digits, prepend +1 for bare 10-digit North American numbers.
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (digits.length > 10) return `+${digits}`;
  return digits ? `+${digits}` : "";
}

function normalizeEmail(raw) {
  return raw ? String(raw).trim().toLowerCase() : "";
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
      },
      orderBy: { convertedAt: "desc" },
      take: 1000,
      select: {
        convertedAt: true,
        revenueCents: true,
        direction: true,
        fromNumber: true,
        toNumber: true,
        matchedClick: { select: { gclid: true, gbraid: true, wbraid: true } },
      },
    }),
    prisma.wehowareLeadEvent.findMany({
      where: {
        ...(clientId ? { clientId } : {}),
        converted: true,
        convertedAt: { gte: since },
      },
      orderBy: { convertedAt: "desc" },
      take: 1000,
      select: { convertedAt: true, revenueCents: true, gclid: true, gbraid: true, wbraid: true, email: true, phone: true },
    }),
  ]);

  const rows = [];
  for (const c of calls) {
    if (!c.convertedAt) continue;
    // Inbound: the customer is the caller; outbound: the customer is who we called.
    const customerPhone = normalizePhone(c.direction === "Outbound" ? c.toNumber : c.fromNumber);
    rows.push({
      gclid: c.matchedClick?.gclid || "",
      gbraid: c.matchedClick?.gbraid || "",
      wbraid: c.matchedClick?.wbraid || "",
      email: "",
      phone: customerPhone,
      at: c.convertedAt,
      value: ((c.revenueCents || 0) / 100).toFixed(2),
    });
  }
  for (const l of leads) {
    if (!l.convertedAt) continue;
    rows.push({
      gclid: l.gclid || "",
      gbraid: l.gbraid || "",
      wbraid: l.wbraid || "",
      email: normalizeEmail(l.email),
      phone: normalizePhone(l.phone),
      at: l.convertedAt,
      value: ((l.revenueCents || 0) / 100).toFixed(2),
    });
  }

  // Google can only attribute rows carrying at least one match key — a click
  // id (gclid/gbraid/wbraid) or user-provided data (email/phone) for
  // enhanced-conversions-for-leads matching. Keyless rows would only count
  // as processing errors, so they are excluded here.
  const keyed = rows.filter((r) => r.gclid || r.gbraid || r.wbraid || r.email || r.phone);

  // Data Manager expects row 1 to be the column headers — the legacy
  // Parameters row makes its parser read a single-column header and fail
  // with "unable to read the file format". Timezone is configured in Data
  // Manager's own mapping wizard instead.
  const csv = [
    "Google Click ID,GBRAID,WBRAID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency,Email,Phone",
    ...keyed.map((r) =>
      [r.gclid, r.gbraid, r.wbraid, convName, convTime(r.at), r.value, currency, r.email, r.phone].map(csvCell).join(","),
    ),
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
