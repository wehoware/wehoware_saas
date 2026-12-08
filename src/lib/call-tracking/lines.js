/**
 * call-tracking/lines.js — the line registry: which tracked phone number
 * belongs to which extension/role, and how calls are classified onto lines.
 *
 * RapidFix RingCentral setup (2026-12):
 *   ext 111 · +1 (437) 836-4848 — the advertised line: Google Ads call
 *     extensions, website tel: links, GBP listing. Mostly inbound.
 *   ext 110 · +1 (437) 567-3838 — the marketing/outbound line: staff sales
 *     and follow-up calls go out from here. Inbound on it is mostly people
 *     returning marketing calls.
 *
 * The RingCentral account carries other unrelated lines (416-xxx) — anything
 * not in this registry is ignored at ingest time so the dashboard and the AI
 * analysis budget only ever see RapidFix calls.
 *
 * Adding a future line (e.g. a dedicated GBP tracking number) = one entry.
 */
export const LINE_REGISTRY = {
  "+14378364848": {
    key: "ext111",
    extension: "111",
    label: "Ext 111 · (437) 836-4848",
    shortLabel: "(437) 836-4848",
    role: "ads-website",
    // Fallback acquisition channel for inbound calls with no click data —
    // the combined ads/website/GBP/offline bucket.
    channel: "gbp-offline",
  },
  "+14375673838": {
    key: "ext110",
    extension: "110",
    label: "Ext 110 · (437) 567-3838",
    shortLabel: "(437) 567-3838",
    role: "marketing-outbound",
    channel: "marketing-line",
  },
};

// Digit-normalized lookup — RC mostly sends E.164 but formatting drifts.
const BY_DIGITS = {};
for (const [number, entry] of Object.entries(LINE_REGISTRY)) {
  BY_DIGITS[number.replace(/\D/g, "")] = entry;
}

export function lineForNumber(num) {
  if (!num) return null;
  const digits = String(num).replace(/\D/g, "");
  return BY_DIGITS[digits] || BY_DIGITS[digits.slice(-10) ? `1${digits.slice(-10)}` : ""] || null;
}

/** The line a call belongs to. Inbound: the line is the number the customer
 *  DIALED (to). Outbound: the line is the business caller-ID (from). */
export function lineForCall(call) {
  const num = call.direction === "Outbound" ? call.fromNumber : call.toNumber;
  return lineForNumber(num);
}

/** Ingest filter — true only for calls touching a registered RapidFix line. */
export function isRegisteredLineCall(call) {
  return lineForCall(call) != null;
}
