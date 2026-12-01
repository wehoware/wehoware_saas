/**
 * POST /api/public/lead-events?clientId=uuid | ?domain=example.com
 *
 * Records a form submission on a client website (contact-us, quote,
 * service request, partial lead). Client sites forward the submission
 * server-to-server from their own form handler, so delivery is reliable
 * and doesn't depend on the visitor's browser.
 *
 * Unlike tel: clicks, the attribution arrives WITH the payload — the
 * visitor's stored gclid/UTMs — so attributedSource is computed at
 * ingest (shared logic in src/lib/call-tracking/source.js). ShopMonkey
 * order linkage is filled later by the stitch job.
 *
 * Also mirrors the lead into the CRM via crm-bridge so contacts,
 * pipelines, and activities stay in sync.
 *
 * Accepts application/json or text/plain (beacon-safe). CORS open.
 * Rate limited. Honeypot field drops bots silently.
 */
import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { resolveClient } from "@/lib/public-seo";
import { corsHeaders, checkRateLimit } from "../utils/public-middleware";
import { sourceFromAttribution } from "@/lib/call-tracking/source";
import { bridgeInquiryToCrm } from "@/lib/crm-bridge";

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
    if (!checkRateLimit(`lead-events:${client.id}:${ip}`)) {
      return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429, headers: corsHeaders() });
    }

    const attribution = body.attribution && typeof body.attribution === "object" ? body.attribution : {};
    const submittedAt = body.submitted_at ? new Date(body.submitted_at) : new Date();
    if (Number.isNaN(submittedAt.getTime())) {
      return NextResponse.json({ error: "Invalid submitted_at" }, { status: 400, headers: corsHeaders() });
    }

    // A lead needs at least one way to reach them — drop junk posts.
    if (!body.email && !body.phone) {
      return NextResponse.json({ error: "email or phone required" }, { status: 400, headers: corsHeaders() });
    }

    // Dedupe: same email-or-phone within 2 minutes is a double-submit
    // (retry, double-click), not a new lead — return the existing row.
    const dupeWhere = {
      clientId: client.id,
      submittedAt: { gte: new Date(submittedAt.getTime() - 2 * 60 * 1000) },
      OR: [
        ...(body.email ? [{ email: body.email }] : []),
        ...(body.phone ? [{ phone: body.phone }] : []),
      ],
    };
    const existing = await prisma.wehowareLeadEvent.findFirst({
      where: dupeWhere,
      orderBy: { submittedAt: "desc" },
      select: { id: true },
    });
    if (existing) {
      return NextResponse.json({ ok: true, id: existing.id, deduped: true }, { headers: corsHeaders() });
    }

    const lead = await prisma.wehowareLeadEvent.create({
      data: {
        clientId: client.id,
        submittedAt,
        formType: body.form_type?.slice(0, 50) || "form",
        name: body.name?.slice(0, 255) || null,
        email: body.email?.slice(0, 255) || null,
        phone: body.phone?.slice(0, 50) || null,
        service: body.service?.slice(0, 255) || null,
        message: body.message || null,
        preferredDate: body.preferred_date?.slice(0, 100) || null,
        vehicleSummary: body.vehicle_summary?.slice(0, 500) || null,
        landingPage: (body.landing_page || attribution.landingPage || "")?.slice(0, 500) || null,
        referrer: (body.referrer || attribution.referrer || "")?.slice(0, 500) || null,
        gclid: attribution.gclid || null,
        gbraid: attribution.gbraid || null,
        wbraid: attribution.wbraid || null,
        utmSource: attribution.utm_source || null,
        utmMedium: attribution.utm_medium || null,
        utmCampaign: attribution.utm_campaign || null,
        utmTerm: attribution.utm_term || null,
        utmContent: attribution.utm_content || null,
        sessionToken: (body.session_token || attribution.sessionToken || "")?.slice(0, 64) || null,
        ipHash: hashIp(request),
        userAgent: request.headers.get("user-agent")?.slice(0, 500) || null,
        attributedSource: sourceFromAttribution(attribution),
        shopmonkeyOrderId: body.shopmonkey_order_id ? String(body.shopmonkey_order_id).slice(0, 64) : null,
        shopmonkeyCustomerId: body.shopmonkey_customer_id ? String(body.shopmonkey_customer_id).slice(0, 64) : null,
        rawPayload: body,
      },
    });

    // Mirror into CRM contacts — fire-and-forget, never blocks ingest.
    try {
      const { contact } = await bridgeInquiryToCrm({
        clientId: client.id,
        name: body.name,
        email: body.email,
        phone: body.phone,
        subject: body.service || body.form_type,
        message: body.message,
        createdAt: submittedAt,
      });
      if (contact?.id) {
        await prisma.wehowareLeadEvent.update({
          where: { id: lead.id },
          data: { crmContactId: contact.id },
        });
      }
    } catch (err) {
      console.error("[POST /api/public/lead-events] CRM bridge failed:", err.message);
    }

    return NextResponse.json({ ok: true, id: lead.id }, { headers: corsHeaders() });
  } catch (err) {
    console.error("[POST /api/public/lead-events] error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500, headers: corsHeaders() });
  }
}
