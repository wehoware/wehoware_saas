/**
 * POST /api/webhooks/crm/[integrationId]?key=<webhookSecret>
 *
 * Universal CRM ingestion webhook — any external tool (Zapier, Make, n8n,
 * or a client system's native webhooks) can push contacts here. The secret
 * is generated per-integration at creation time and is the only auth —
 * treat the URL itself as a credential.
 *
 * Body: a single JSON object or an array of them. Each object is normalized
 * forgivingly (email/mail, phone/mobile, name/first+last, company/business,
 * extras → customFields) and run through the standard ingestion pipeline:
 * dedupe upsert → activity/scoring → workflow triggers.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { mapWebhookPayload } from "@/lib/crm-connectors/webhook.js";
import { processNormalizedEvent } from "@/lib/crm-sync.js";

export async function POST(request, { params }) {
  const { integrationId } = await params;
  const { searchParams } = new URL(request.url);
  const key = searchParams.get("key") || request.headers.get("x-webhook-key") || "";

  const integration = await prisma.wehowareIntegration.findFirst({
    where: { id: integrationId },
  });
  if (!integration || integration.status !== "Active") {
    return NextResponse.json({ error: "unknown integration" }, { status: 404 });
  }

  const secret = integration.config?.webhookSecret;
  if (!secret || key !== secret) {
    return NextResponse.json({ error: "invalid key" }, { status: 401 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const items = Array.isArray(body) ? body : [body];
  if (items.length === 0) {
    return NextResponse.json({ error: "empty payload" }, { status: 400 });
  }
  if (items.length > 500) {
    return NextResponse.json({ error: "batch too large (max 500)" }, { status: 413 });
  }

  const totals = { received: items.length, processed: 0, created: 0, updated: 0, skipped: 0, errors: [] };

  for (const item of items) {
    const event = mapWebhookPayload(item);
    if (!event) {
      totals.skipped += 1;
      continue;
    }
    try {
      const counters = await processNormalizedEvent({
        clientId: integration.clientId,
        connectorType: "webhook",
        event,
      });
      totals.processed += 1;
      totals.created += counters.created;
      totals.updated += counters.updated;
    } catch (err) {
      totals.errors.push(String(err?.message || err).slice(0, 200));
    }
  }

  await prisma.wehowareIntegration.update({
    where: { id: integration.id },
    data: { lastSyncAt: new Date() },
  }).catch(() => {});

  return NextResponse.json({ ok: true, ...totals, errors: totals.errors.slice(0, 5) });
}
