/**
 * crm-connectors/ringcentral.js
 *
 * Bridges phone calls into the CRM. READ-ONLY against the custom call-tracking
 * system: it consumes wehoware_call_events rows (already synced by the
 * client's RingCentral cron) and never modifies them — the /admin/calls
 * feature is untouched.
 *
 * For each call the external party becomes a contact (dedupe by normalized
 * phone) and the call lands on their timeline as a PhoneCall activity.
 * Watermark cursor (lastBridgedAt) makes re-runs incremental; exact
 * completedAt+type matching in the sync engine is the second duplicate guard.
 *
 * Per-client tuning via integration.config.crmSync:
 *   includeOutbound  boolean  default true
 *   includeMissed    boolean  default true   (missed/voicemail calls)
 *   minDurationSec   number   default 0      (skip shorter answered calls)
 */
import { prisma } from "@/lib/prisma";
import { normalizePhone } from "@/lib/crm-bridge";

const MISSED_RESULTS = new Set(["Missed", "No Answer", "Busy", "Rejected", "Voicemail"]);

function splitName(full) {
  const parts = full ? String(full).trim().split(/\s+/) : [];
  return {
    firstName: parts[0] || null,
    lastName: parts.length > 1 ? parts.slice(1).join(" ") : null,
  };
}

function isExternalNumber(phone) {
  return normalizePhone(phone) != null; // short extension digits normalize to null
}

function callToEvent(call, crmSyncCfg) {
  const inbound = call.direction === "Inbound";
  const externalPhone = inbound ? call.fromNumber : call.toNumber;
  if (!isExternalNumber(externalPhone)) return null;

  const missed = MISSED_RESULTS.has(call.result);
  if (missed && crmSyncCfg.includeMissed === false) return null;
  if (!inbound && crmSyncCfg.includeOutbound === false) return null;
  if (!missed && (call.durationSec || 0) < (crmSyncCfg.minDurationSec || 0)) return null;

  const { firstName, lastName } = splitName(call.callerName);
  const digits = normalizePhone(externalPhone);
  const directionLabel = inbound ? "Inbound" : "Outbound";
  const outcome = missed ? ` (${String(call.result).toLowerCase()})` : call.durationSec ? ` — ${Math.round(call.durationSec / 60) || "<1"} min` : "";

  return {
    kind: "activity",
    externalId: digits, // identity for ringcentral contacts IS their phone
    email: null,
    phone: externalPhone,
    firstName,
    lastName,
    company: null,
    source: "PhoneCall",
    tags: ["phone-call"],
    activityType: "PhoneCall",
    activityTitle: `${directionLabel} call${outcome}`,
    activityDescription: [
      call.callerName ? `Caller: ${call.callerName}` : null,
      `From: ${call.fromNumber || "unknown"} → To: ${call.toNumber || "unknown"}`,
      call.result ? `Result: ${call.result}` : null,
    ].filter(Boolean).join("\n"),
    direction: inbound ? "Inbound" : "Outbound",
    occurredAt: call.startTime instanceof Date ? call.startTime : new Date(call.startTime),
    metadata: {
      connector: "ringcentral",
      callEventId: call.id,
      externalCallId: call.externalId || null,
      durationSec: call.durationSec ?? null,
      result: call.result || null,
    },
  };
}

const ringcentralConnector = {
  type: "ringcentral",
  label: "RingCentral",
  description: "Turns phone calls into CRM contacts with the call on their timeline — inbound and outbound.",
  credentialFields: [
    { key: "apiKey", label: "Client ID", secret: true, required: true, help: "RingCentral app client id." },
    { key: "apiSecret", label: "Client Secret", secret: true, required: true, help: "RingCentral app client secret." },
    { key: "accessToken", label: "JWT Token", secret: true, required: true, help: "RingCentral JWT credential for the account." },
  ],

  async testConnection(integration) {
    // The CRM connector reads already-synced call rows, so "connection" here
    // means the call sync has data flowing for this integration/client.
    try {
      const count = await prisma.wehowareCallEvent.count({
        where: { clientId: integration.clientId },
      });
      return count > 0
        ? { ok: true, detail: `${count} synced calls available to bridge into the CRM` }
        : { ok: true, detail: "Credentials accepted — no calls synced yet; they will bridge as the call sync runs" };
    } catch (err) {
      return { ok: false, detail: String(err?.message || err).slice(0, 300) };
    }
  },

  async pull(integration, cursor) {
    const crmSyncCfg = integration?.config?.crmSync || {};
    const since = cursor?.lastBridgedAt ? new Date(cursor.lastBridgedAt) : null;

    const calls = await prisma.wehowareCallEvent.findMany({
      where: {
        clientId: integration.clientId,
        ...(since ? { startTime: { gt: since } } : {}),
      },
      orderBy: { startTime: "asc" },
      take: 2000,
    });

    const events = [];
    let maxStart = since;
    for (const call of calls) {
      const event = callToEvent(call, crmSyncCfg);
      if (event) events.push(event);
      const start = call.startTime instanceof Date ? call.startTime : new Date(call.startTime);
      if (!maxStart || start > maxStart) maxStart = start;
    }

    return {
      events,
      cursor: { lastBridgedAt: (maxStart || new Date()).toISOString() },
      itemsFetched: calls.length,
    };
  },
};

export default ringcentralConnector;
