/**
 * /api/v1/crm/data-sources
 * GET  — connector catalog + the client's configured data-source integrations
 *        with their latest sync-run state
 * POST — create a data-source integration for a connector type
 *
 * This is the multi-tenant ingestion configuration surface: any client
 * connects any supported source with their own credentials. Provider rows
 * are global and auto-provisioned per connector type — operators never need
 * to seed them by hand.
 */
import { NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { withAuth } from "../../../utils/auth-middleware";
import { listConnectors, getConnector } from "@/lib/crm-connectors/index.js";

function resolveClientId(user) {
  if (user.role === "client") return user.clientId ?? null;
  if (["employee", "admin"].includes(user.role)) return user.activeClientId ?? null;
  return null;
}

const PROVIDER_SEED = {
  shopmonkey: { name: "Shopmonkey", category: "CRM Data Source" },
  ringcentral: { name: "RingCentral", category: "CRM Data Source" },
  webhook: { name: "Universal Webhook", category: "CRM Data Source" },
};

async function providerForConnector(prisma, connectorType) {
  const seed = PROVIDER_SEED[connectorType];
  if (!seed) throw new Error(`unknown connector type "${connectorType}"`);
  const existing = await prisma.wehowareIntegrationProvider.findFirst({
    where: { name: { equals: seed.name } },
  });
  if (existing) return existing;
  return prisma.wehowareIntegrationProvider.create({
    data: { name: seed.name, category: seed.category, active: true },
  });
}

function serializeIntegration(i, connectorType, lastRun) {
  return {
    id: i.id,
    name: i.name,
    connector: connectorType,
    status: i.status,
    has_api_key: Boolean(i.apiKey),
    has_api_secret: Boolean(i.apiSecret),
    has_access_token: Boolean(i.accessToken),
    config: i.config,
    last_sync_at: i.lastSyncAt,
    created_at: i.createdAt,
    last_run: lastRun
      ? {
          id: lastRun.id,
          status: lastRun.status,
          started_at: lastRun.startedAt,
          finished_at: lastRun.finishedAt,
          items_fetched: lastRun.itemsFetched,
          contacts_created: lastRun.contactsCreated,
          contacts_updated: lastRun.contactsUpdated,
          activities_logged: lastRun.activitiesLogged,
          error: lastRun.error,
        }
      : null,
  };
}

export const GET = withAuth(async (request) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    if (!clientId) return NextResponse.json({ error: "Active client context required" }, { status: 400 });

    const integrations = await prisma.wehowareIntegration.findMany({
      where: { clientId },
      include: { provider: { select: { id: true, name: true } } },
      orderBy: { createdAt: "desc" },
    });

    const { connectorTypeForIntegration } = await import("@/lib/crm-connectors/index.js");

    const dataSources = [];
    for (const integration of integrations) {
      const connectorType = connectorTypeForIntegration(integration);
      if (!connectorType) continue;
      const lastRun = await prisma.wehowareCrmSyncRun.findFirst({
        where: { integrationId: integration.id },
        orderBy: { startedAt: "desc" },
      });
      dataSources.push(serializeIntegration(integration, connectorType, lastRun));
    }

    return NextResponse.json({
      data: {
        connectors: listConnectors(),
        integrations: dataSources,
      },
    });
  } catch (err) {
    console.error("[GET /api/v1/crm/data-sources]", err);
    return NextResponse.json({ error: "Failed to load data sources" }, { status: 500 });
  }
}, { allowedRoles: ["client", "employee", "admin"] });

export const POST = withAuth(async (request) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    if (!clientId) return NextResponse.json({ error: "Active client context required" }, { status: 400 });

    const body = await request.json();
    const connectorType = body?.connector;
    const connector = getConnector(connectorType);
    if (!connector) {
      return NextResponse.json({ error: `Unknown connector "${connectorType}"` }, { status: 400 });
    }

    // Validate required credential fields up front
    const missing = (connector.credentialFields || [])
      .filter((f) => f.required && !body?.credentials?.[f.key])
      .map((f) => f.key);
    if (missing.length > 0) {
      return NextResponse.json({ error: `Missing credentials: ${missing.join(", ")}` }, { status: 400 });
    }

    const provider = await providerForConnector(prisma, connectorType);
    const credentials = body?.credentials || {};

    // Webhook integrations get their secret generated server-side.
    const config = {
      connector: connectorType,
      crmSync: body?.sync_config || {},
      ...(connectorType === "webhook" ? { webhookSecret: randomBytes(24).toString("hex") } : {}),
    };

    const integration = await prisma.wehowareIntegration.create({
      data: {
        clientId,
        providerId: provider.id,
        name: body.name || connector.label,
        apiKey: credentials.apiKey || null,
        apiSecret: credentials.apiSecret || null,
        accessToken: credentials.accessToken || null,
        config,
        status: "Active",
        createdBy: user.id,
        updatedBy: user.id,
      },
    });

    return NextResponse.json({
      data: serializeIntegration(integration, connectorType, null),
      webhook_secret: config.webhookSecret || undefined,
    }, { status: 201 });
  } catch (err) {
    console.error("[POST /api/v1/crm/data-sources]", err);
    return NextResponse.json({ error: "Failed to create data source" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
