/**
 * crm-sync.js
 *
 * The CRM ingestion engine. Connector-agnostic: any module registered in
 * crm-connectors can feed it. One normalized event pipeline shared by
 *   - scheduled pull syncs (cron crm-sync)
 *   - manual "Sync now" from the data-sources UI
 *   - inbound universal webhooks (push sources)
 *
 * Every execution writes a WehowareCrmSyncRun for observability, advances the
 * per-integration cursor only on success, and fires workflow triggers
 * (contact_created / call_received / contact_updated) so ingestion feeds
 * automation automatically.
 */
import { prisma } from "@/lib/prisma";
import { upsertCrmContact, logCrmActivity } from "@/lib/crm-bridge";
import { getConnector, connectorTypeForIntegration } from "@/lib/crm-connectors/index.js";
import { fireCrmTrigger } from "@/lib/crm-workflows.js";
import { recomputeContactScore } from "@/lib/crm-scoring.js";

/**
 * Activity duplicate guard: same contact + type + exact completion time is
 * the same real-world event, regardless of how many times a source resends.
 */
async function activityAlreadyLogged(clientId, contactId, type, occurredAt) {
  if (!occurredAt) return false;
  const existing = await prisma.wehowareCrmActivity.findFirst({
    where: { clientId, contactId, type, completedAt: occurredAt },
    select: { id: true },
  });
  return Boolean(existing);
}

/**
 * Process one normalized connector event: upsert the contact, optionally log
 * its activity, fire triggers, recompute score.
 * Returns counters { created, updated, activityLogged }.
 */
export async function processNormalizedEvent({ clientId, connectorType, event, fireTriggers = true }) {
  const counters = { created: 0, updated: 0, activityLogged: 0, activityError: 0, contactId: null };

  const result = await upsertCrmContact({
    clientId,
    connector: connectorType,
    externalId: event.externalId,
    email: event.email,
    phone: event.phone,
    firstName: event.firstName,
    lastName: event.lastName,
    company: event.company,
    source: event.source || "Other",
    customFields: event.customFields,
    tags: event.tags,
  });
  if (!result.contact) return counters;

  counters.contactId = result.contact.id;
  if (result.created) counters.created = 1;
  if (result.updated) counters.updated = 1;

  if (event.kind === "activity" && event.activityType) {
    try {
      const occurredAt = event.occurredAt ? new Date(event.occurredAt) : new Date();
      const dupe = await activityAlreadyLogged(clientId, result.contact.id, event.activityType, occurredAt);
      if (!dupe) {
        await logCrmActivity({
          clientId,
          contactId: result.contact.id,
          type: event.activityType,
          direction: event.direction || "Inbound",
          title: event.activityTitle || `${connectorType} event`,
          description: event.activityDescription || null,
          completedAt: occurredAt,
          metadata: event.metadata || undefined,
        });
        counters.activityLogged = 1;
      }
    } catch (err) {
      counters.activityError = 1;
      console.error(`[crm-sync] activity log failed (${event.activityType}):`, err?.message || err);
    }
  }

  // Scoring is deterministic — cheap enough to refresh per event.
  try {
    await recomputeContactScore(clientId, result.contact.id);
  } catch (err) {
    console.error("[crm-sync] score recompute failed:", err?.message || err);
  }

  if (fireTriggers) {
    const triggerTypes = [];
    if (result.created) triggerTypes.push("contact_created");
    else if (result.updated) triggerTypes.push("contact_updated");
    if (event.kind === "activity" && event.activityType === "Call") triggerTypes.push("call_received");
    for (const triggerType of triggerTypes) {
      try {
        await fireCrmTrigger(clientId, triggerType, {
          contact: result.contact,
          source: connectorType,
          activityType: event.activityType || null,
        });
      } catch (err) {
        console.error("[crm-sync] trigger dispatch failed:", err?.message || err);
      }
    }
  }

  return counters;
}

/**
 * Run one pull sync for an integration row. The integration's connector is
 * resolved explicitly (config.connector) or by legacy name matching.
 */
export async function runCrmSyncForIntegration(integration, { trigger = "manual" } = {}) {
  const connectorType = connectorTypeForIntegration(integration);
  const connector = connectorType ? getConnector(connectorType) : null;
  if (!connector || typeof connector.pull !== "function") {
    return { skipped: true, reason: "no pull connector for this integration" };
  }

  const run = await prisma.wehowareCrmSyncRun.create({
    data: {
      clientId: integration.clientId,
      integrationId: String(integration.id).startsWith("env:") ? null : integration.id,
      connector: connectorType,
      status: "running",
      meta: { trigger },
    },
  });

  const totals = { itemsFetched: 0, contactsCreated: 0, contactsUpdated: 0, activitiesLogged: 0, activityErrors: 0, eventErrors: 0 };

  try {
    const cursor = integration.config?.crmCursor || null;
    const { events, cursor: nextCursor, itemsFetched } = await connector.pull(integration, cursor);
    totals.itemsFetched = itemsFetched ?? events.length;

    for (const event of events) {
      try {
        const counters = await processNormalizedEvent({
          clientId: integration.clientId,
          connectorType,
          event,
        });
        totals.contactsCreated += counters.created;
        totals.contactsUpdated += counters.updated;
        totals.activitiesLogged += counters.activityLogged;
        totals.activityErrors += counters.activityError;
      } catch (err) {
        totals.eventErrors += 1;
        console.error(`[crm-sync] event failed for integration ${integration.id}:`, err?.message || err);
      }
    }

    await prisma.wehowareCrmSyncRun.update({
      where: { id: run.id },
      data: {
        status: "success",
        finishedAt: new Date(),
        itemsFetched: totals.itemsFetched,
        contactsCreated: totals.contactsCreated,
        contactsUpdated: totals.contactsUpdated,
        activitiesLogged: totals.activitiesLogged,
        meta: { trigger, activityErrors: totals.activityErrors, eventErrors: totals.eventErrors },
      },
    });

    // Advance cursor + lastSyncAt — merge into existing config, never replace.
    // Env-fallback pseudo-integrations have no row to update; their cursor
    // lives only for the duration of the run (they re-scan each time, which
    // is safe because ingestion is idempotent).
    if (!String(integration.id).startsWith("env:")) {
      const config = { ...(integration.config || {}), crmCursor: nextCursor };
      await prisma.wehowareIntegration.update({
        where: { id: integration.id },
        data: { config, lastSyncAt: new Date() },
      });
    }

    return { ok: true, runId: run.id, connector: connectorType, ...totals };
  } catch (err) {
    await prisma.wehowareCrmSyncRun.update({
      where: { id: run.id },
      data: {
        status: "error",
        finishedAt: new Date(),
        error: String(err?.message || err).slice(0, 2000),
        ...totals,
      },
    }).catch(() => {});
    return { ok: false, runId: run.id, connector: connectorType, error: String(err?.message || err).slice(0, 500), ...totals };
  }
}

/**
 * Env-var fallback sources — the bootstrap pattern this codebase already uses
 * for the RingCentral/Shopmonkey call syncs. Single-tenant by nature, so they
 * only fire when the client has NO integration row for that connector yet;
 * once the source is connected properly in the UI the row takes over.
 */
function envFallbackIntegrations(existingIntegrations) {
  const fallbacks = [];
  const coveredClients = new Set(
    existingIntegrations
      .map((i) => `${connectorTypeForIntegration(i)}:${i.clientId}`)
      .filter(Boolean)
  );

  if (
    process.env.SHOPMONKEY_API_KEY &&
    process.env.SHOPMONKEY_WEHOWARE_CLIENT_ID &&
    !coveredClients.has(`shopmonkey:${process.env.SHOPMONKEY_WEHOWARE_CLIENT_ID}`)
  ) {
    fallbacks.push({
      id: "env:shopmonkey",
      clientId: process.env.SHOPMONKEY_WEHOWARE_CLIENT_ID,
      apiKey: process.env.SHOPMONKEY_API_KEY,
      name: "Shopmonkey (env)",
      config: { connector: "shopmonkey" },
      lastSyncAt: null,
    });
  }

  if (
    process.env.RINGCENTRAL_WEHOWARE_CLIENT_ID &&
    !coveredClients.has(`ringcentral:${process.env.RINGCENTRAL_WEHOWARE_CLIENT_ID}`)
  ) {
    fallbacks.push({
      id: "env:ringcentral",
      clientId: process.env.RINGCENTRAL_WEHOWARE_CLIENT_ID,
      name: "RingCentral (env)",
      config: { connector: "ringcentral" },
      lastSyncAt: null,
    });
  }

  return fallbacks;
}

/**
 * Cron entrypoint: sync every active integration that resolves to a pull
 * connector. Self-throttles per integration via config.crmSync.intervalMinutes
 * (default 60) so chatty sources don't re-pull constantly.
 */
export async function runCrmSyncAll() {
  const dbIntegrations = await prisma.wehowareIntegration.findMany({
    where: { status: "Active" },
    include: { provider: { select: { name: true } } },
  });
  const integrations = [...dbIntegrations, ...envFallbackIntegrations(dbIntegrations)];

  const results = [];
  for (const integration of integrations) {
    const connectorType = connectorTypeForIntegration(integration);
    const connector = connectorType ? getConnector(connectorType) : null;
    if (!connector || typeof connector.pull !== "function") continue;

    const intervalMin = integration.config?.crmSync?.intervalMinutes ?? 60;
    if (integration.lastSyncAt) {
      const elapsedMin = (Date.now() - new Date(integration.lastSyncAt).getTime()) / 60000;
      if (elapsedMin < intervalMin) {
        results.push({ integrationId: integration.id, connector: connectorType, skipped: true, reason: "interval" });
        continue;
      }
    }

    const result = await runCrmSyncForIntegration(integration, { trigger: "cron" });
    results.push({ integrationId: integration.id, ...result });
  }

  return {
    integrationsConsidered: integrations.length,
    synced: results.filter((r) => r.ok).length,
    results,
  };
}
