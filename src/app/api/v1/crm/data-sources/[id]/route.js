/**
 * /api/v1/crm/data-sources/[id]
 * GET — integration detail + recent sync runs
 * PUT — update credentials / sync config / status
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../utils/auth-middleware";
import { connectorTypeForIntegration } from "@/lib/crm-connectors/index.js";

function resolveClientId(user) {
  if (user.role === "client") return user.clientId ?? null;
  if (["employee", "admin"].includes(user.role)) return user.activeClientId ?? null;
  return null;
}

async function loadIntegration(prisma, id, clientId) {
  return prisma.wehowareIntegration.findFirst({
    where: { id, clientId },
    include: { provider: { select: { id: true, name: true } } },
  });
}

export const GET = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const integration = await loadIntegration(prisma, id, clientId);
    if (!integration) return NextResponse.json({ error: "Data source not found" }, { status: 404 });

    const runs = await prisma.wehowareCrmSyncRun.findMany({
      where: { integrationId: id },
      orderBy: { startedAt: "desc" },
      take: 20,
    });

    return NextResponse.json({
      data: {
        id: integration.id,
        name: integration.name,
        connector: connectorTypeForIntegration(integration),
        status: integration.status,
        has_api_key: Boolean(integration.apiKey),
        has_api_secret: Boolean(integration.apiSecret),
        has_access_token: Boolean(integration.accessToken),
        config: integration.config,
        last_sync_at: integration.lastSyncAt,
        runs: runs.map((r) => ({
          id: r.id,
          status: r.status,
          started_at: r.startedAt,
          finished_at: r.finishedAt,
          items_fetched: r.itemsFetched,
          contacts_created: r.contactsCreated,
          contacts_updated: r.contactsUpdated,
          activities_logged: r.activitiesLogged,
          error: r.error,
        })),
      },
    });
  } catch (err) {
    console.error("[GET /api/v1/crm/data-sources/[id]]", err);
    return NextResponse.json({ error: "Failed to load data source" }, { status: 500 });
  }
}, { allowedRoles: ["client", "employee", "admin"] });

export const PUT = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const integration = await loadIntegration(prisma, id, clientId);
    if (!integration) return NextResponse.json({ error: "Data source not found" }, { status: 404 });

    const body = await request.json();
    const data = { updatedBy: user.id };

    if (body.name !== undefined) data.name = body.name;
    if (body.status !== undefined) {
      if (!["Active", "Paused", "Error"].includes(body.status)) {
        return NextResponse.json({ error: "Invalid status" }, { status: 400 });
      }
      data.status = body.status;
    }
    // Credentials — empty string means "clear", undefined means "unchanged".
    if (body.credentials) {
      if (body.credentials.apiKey !== undefined) data.apiKey = body.credentials.apiKey || null;
      if (body.credentials.apiSecret !== undefined) data.apiSecret = body.credentials.apiSecret || null;
      if (body.credentials.accessToken !== undefined) data.accessToken = body.credentials.accessToken || null;
    }
    if (body.sync_config !== undefined) {
      data.config = { ...(integration.config || {}), crmSync: body.sync_config };
    }
    // Full resync: drop the incremental cursor so the next sync re-scans the
    // source's whole history. Ingestion is idempotent (identity dedupe on
    // contacts, type+time dedupe on activities) so this is safe to repeat.
    if (body.reset_cursor === true) {
      const config = { ...(integration.config || {}), ...(data.config || {}) };
      delete config.crmCursor;
      data.config = config;
      data.lastSyncAt = null;
    }

    const updated = await prisma.wehowareIntegration.update({ where: { id }, data });
    return NextResponse.json({
      data: {
        id: updated.id,
        name: updated.name,
        status: updated.status,
        config: updated.config,
        last_sync_at: updated.lastSyncAt,
      },
    });
  } catch (err) {
    console.error("[PUT /api/v1/crm/data-sources/[id]]", err);
    return NextResponse.json({ error: "Failed to update data source" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });

export const DELETE = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const integration = await loadIntegration(prisma, id, clientId);
    if (!integration) return NextResponse.json({ error: "Data source not found" }, { status: 404 });

    // Disconnects the source only — imported contacts, activities and CRM sync
    // run history are intentionally preserved. Integration logs/webhooks/events
    // cascade with the row per the schema relations.
    await prisma.wehowareIntegration.delete({ where: { id } });

    return NextResponse.json({ data: { id, deleted: true } });
  } catch (err) {
    console.error("[DELETE /api/v1/crm/data-sources/[id]]", err);
    return NextResponse.json({ error: "Failed to delete data source" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
