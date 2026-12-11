/**
 * crm-connectors/shopmonkey.js
 *
 * Pulls the client-account's Shopmonkey customer list into CRM contacts.
 * Customers are upserted by their Shopmonkey id (externalRefs.shopmonkey),
 * so re-syncs are idempotent and edits in Shopmonkey enrich existing
 * contacts rather than duplicating them.
 *
 * Contact sync only — order/revenue attribution stays with the existing
 * call-tracking stitch (out of scope for the CRM by design).
 */
import { smGet, fetchAllCustomers } from "@/lib/shopmonkey";

function splitName(full) {
  const parts = full ? String(full).trim().split(/\s+/) : [];
  return {
    firstName: parts[0] || null,
    lastName: parts.length > 1 ? parts.slice(1).join(" ") : null,
  };
}

function customerToEvent(customer) {
  const nameParts = splitName(
    [customer.firstName, customer.lastName].filter(Boolean).join(" ") || customer.name || customer.companyName
  );
  const email = (customer.emails || []).map((e) => e?.email).find(Boolean) || null;
  const phoneEntry = (customer.phoneNumbers || []).find((p) => p?.number);
  const company = customer.companyName || customer.company || null;

  return {
    kind: "contact",
    externalId: String(customer.id),
    email,
    phone: phoneEntry?.number || null,
    firstName: customer.firstName || nameParts.firstName,
    lastName: customer.lastName || nameParts.lastName,
    company,
    source: "Other",
    customFields: {
      shopmonkeyCustomerId: String(customer.id),
      ...(company ? { shopmonkeyCompany: company } : {}),
    },
    tags: ["shopmonkey"],
  };
}

const shopmonkeyConnector = {
  type: "shopmonkey",
  label: "Shopmonkey",
  description: "Imports customers from the shop-management system as CRM contacts, kept in sync on every run.",
  credentialFields: [
    {
      key: "apiKey",
      label: "API Key",
      secret: true,
      required: true,
      help: "Shopmonkey → Settings → API → generate a key for the shop account.",
    },
  ],

  async testConnection(integration) {
    if (!integration?.apiKey) return { ok: false, detail: "API key is missing" };
    try {
      const page = await smGet(integration.apiKey, "/customer?limit=1&skip=0");
      const count = Array.isArray(page) ? page.length : 0;
      return { ok: true, detail: `Connected — customer list readable (${count} row in probe)` };
    } catch (err) {
      return { ok: false, detail: String(err?.message || err).slice(0, 300) };
    }
  },

  /**
   * Full-scan sync: Shopmonkey's API has no updated-since filter, and the
   * customer list is small enough (capped at 5000) that upsert idempotency
   * makes a watermark unnecessary. The cursor is therefore passed through
   * unchanged.
   */
  async pull(integration, cursor) {
    const customers = await fetchAllCustomers(integration.apiKey);
    const events = customers.map(customerToEvent);
    return { events, cursor, itemsFetched: customers.length };
  },
};

export default shopmonkeyConnector;
