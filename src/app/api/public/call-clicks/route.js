/**
 * POST /api/public/call-clicks?clientId=uuid | ?domain=example.com
 *
 * Records a visitor tapping a tel: link on a client website. This is the
 * "call intent" signal later joined to real calls (wehoware_call_events)
 * by src/lib/call-tracking/correlate.js.
 *
 * Beacon-safe: accepts a JSON body sent as text/plain via
 * navigator.sendBeacon, and OPTIONS for CORS preflight. Rate limited.
 */
import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { resolveClient } from "@/lib/public-seo";
import { corsHeaders, checkRateLimit } from "../utils/public-middleware";

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

function hashIp(request) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const salt = process.env.IP_HASH_SALT || "wehoware";
  return createHash("sha256").update(`${salt}:${ip}`).digest("hex").slice(0, 32);
}

export async function POST(request) {
  try {
    const url = new URL(request.url);

    // sendBeacon posts text/plain — read raw text and parse manually.
    const raw = await request.text();
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400, headers: corsHeaders() });
    }

    if (body.honeypot) {
      return NextResponse.json({ ok: true }, { headers: corsHeaders() });
    }

    const domain = url.searchParams.get("domain") || body.domain || null;
    const clientIdParam = url.searchParams.get("clientId") || body.client_id || null;
    const client = await resolveClient(domain, clientIdParam);
    if (!client || client.inactive) {
      return NextResponse.json({ error: "Client not found" }, { status: 404, headers: corsHeaders() });
    }

    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    if (!checkRateLimit(`call-clicks:${client.id}:${ip}`)) {
      return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429, headers: corsHeaders() });
    }

    const attribution = body.attribution && typeof body.attribution === "object" ? body.attribution : {};
    const clickedAt = body.clicked_at ? new Date(body.clicked_at) : new Date();
    if (Number.isNaN(clickedAt.getTime())) {
      return NextResponse.json({ error: "Invalid clicked_at" }, { status: 400, headers: corsHeaders() });
    }

    const click = await prisma.wehowareCallClick.create({
      data: {
        clientId: client.id,
        clickedAt,
        landingPage: body.landing_page?.slice(0, 500) || null,
        href: body.href?.slice(0, 255) || null,
        referrer: (body.referrer || attribution.referrer || "")?.slice(0, 500) || null,
        gclid: attribution.gclid || null,
        gbraid: attribution.gbraid || null,
        wbraid: attribution.wbraid || null,
        utmSource: attribution.utm_source || null,
        utmMedium: attribution.utm_medium || null,
        utmCampaign: attribution.utm_campaign || null,
        utmTerm: attribution.utm_term || null,
        utmContent: attribution.utm_content || null,
        sessionToken: body.session_token?.slice(0, 64) || null,
        ipHash: hashIp(request),
        userAgent: request.headers.get("user-agent")?.slice(0, 500) || null,
      },
    });

    return NextResponse.json({ ok: true, id: click.id }, { headers: corsHeaders() });
  } catch (err) {
    console.error("[POST /api/public/call-clicks] error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500, headers: corsHeaders() });
  }
}
