/**
 * crm-connectors/index.js
 *
 * Connector registry for CRM data-source ingestion. Each connector is a
 * pluggable module implementing:
 *
 *   type:             string  — canonical key ("shopmonkey")
 *   label:            string  — display name
 *   description:      string  — what it ingests
 *   credentialFields: [{ key, label, secret, required, help }]  — UI form spec
 *   testConnection(integration) -> { ok, detail? }
 *   pull(integration, cursor)   -> { events: NormalizedEvent[], cursor, itemsFetched }
 *
 * NormalizedEvent shape:
 *   {
 *     kind: "contact" | "activity",
 *     externalId: string|null,   // identity in the source system
 *     email, phone, firstName, lastName, company: string|null,
 *     source: LeadSource enum value,
 *     customFields: object|null, tags: string[]|null,
 *     // kind === "activity" only:
 *     activityType, activityTitle, activityDescription, direction,
 *     occurredAt: Date, metadata: object|null,
 *   }
 *
 * Multi-tenant by construction: a connector never hardcodes a client. All
 * credentials/config come from the client's own WehowareIntegration row;
 * per-client sync behaviour can be tuned via integration.config.crmSync.
 */
import shopmonkey from "./shopmonkey.js";
import ringcentral from "./ringcentral.js";
import webhook from "./webhook.js";

export const CONNECTORS = {
  shopmonkey,
  ringcentral,
  webhook,
};

export function getConnector(type) {
  return CONNECTORS[type] || null;
}

export function listConnectors() {
  return Object.values(CONNECTORS).map((c) => ({
    type: c.type,
    label: c.label,
    description: c.description,
    credentialFields: c.credentialFields,
    supportsWebhooks: Boolean(c.supportsWebhooks),
    supportsPull: typeof c.pull === "function",
  }));
}

/**
 * Resolve which connector an integration row belongs to.
 * Explicit config.connector wins; legacy rows fall back to name matching
 * (the pre-framework pattern used by the RingCentral/Shopmonkey syncs).
 */
export function connectorTypeForIntegration(integration) {
  const explicit = integration?.config?.connector;
  if (explicit && CONNECTORS[explicit]) return explicit;

  const label = `${integration?.provider?.name || ""} ${integration?.name || ""}`.toLowerCase();
  for (const type of Object.keys(CONNECTORS)) {
    if (type !== "webhook" && label.includes(type)) return type;
  }
  if (label.includes("shop monkey") || label.includes("shop-monkey")) return "shopmonkey";
  if (label.includes("ring central") || label.includes("ring-central")) return "ringcentral";
  return null;
}
