/**
 * POST /api/public/pageviews?clientId=uuid | ?domain=example.com
 *
 * Records a single pageview on a client website — the top-of-funnel
 * traffic signal. sessionToken joins visitors to tel-clicks and form
 * leads deterministically (same attribution session written by the
 * site's AttributionTracker).
 *
 * Beacon-safe (text/plain sendBeacon bodies), CORS-open, rate limited.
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

function clean(value, max = 500) {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim().slice(0, max);
}

export async function POST(request) {
  try {
    const url = new URL(request.url);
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
    if (!checkRateLimit(`pageviews:${client.id}`)) {
      return NextResponse.json({ error: "Rate limited" }, { status: 429, headers: corsHeaders() });
    }

    const viewedAt = body.viewed_at ? new Date(body.viewed_at) : new Date();
    if (Number.isNaN(viewedAt.getTime())) {
      return NextResponse.json({ error: "Invalid viewed_at" }, { status: 400, headers: corsHeaders() });
    }

    // Dedupe: same session+path within 30s is a double-fire (React strict
    // mode, SPA re-mounts), not two views.
    const session = clean(body.session_token, 64);
    const path = clean(body.path, 500);
    if (session) {
      const dupe = await prisma.wehowarePageview.findFirst({
        where: { clientId: client.id, sessionToken: session, path, viewedAt: { gte: new Date(viewedAt.getTime() - 30_000) } },
        select: { id: true },
      });
      if (dupe) return NextResponse.json({ ok: true, dedupe: true }, { headers: corsHeaders() });
    }

    await prisma.wehowarePageview.create({
      data: {
        clientId: client.id,
        viewedAt,
        path,
        referrer: clean(body.referrer),
        gclid: clean(body.gclid, 255),
        gbraid: clean(body.gbraid, 255),
        wbraid: clean(body.wbraid, 255),
        utmSource: clean(body.utm_source, 255),
        utmMedium: clean(body.utm_medium, 255),
        utmCampaign: clean(body.utm_campaign, 255),
        utmTerm: clean(body.utm_term, 255),
        utmContent: clean(body.utm_content, 255),
        sessionToken: session,
        ipHash: hashIp(request),
        userAgent: clean(request.headers.get("user-agent"), 500),
      },
    });

    return NextResponse.json({ ok: true }, { headers: corsHeaders() });
  } catch (err) {
    console.error("[POST /api/public/pageviews] error:", err);
    return NextResponse.json({ error: "Internal error" }, { status: 500, headers: corsHeaders() });
  }
}
