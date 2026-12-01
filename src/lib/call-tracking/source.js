/**
 * call-tracking/source.js
 *
 * Shared attribution-source labeling. Maps a visitor's stored attribution
 * (gclid/UTMs/referrer) to a channel label used by call correlation and
 * lead-event ingest, so both mark leads with identical source names.
 */

// Expects camelCase fields — matches both WehowareCallClick and the
// attribution object forwarded by client sites.
export function sourceFromAttribution(attr) {
  if (!attr) return "direct";
  if (attr.gclid || attr.gbraid || attr.wbraid) return "google_ads";
  const medium = (attr.utmMedium || "").toLowerCase();
  const source = (attr.utmSource || "").toLowerCase();
  if (medium === "cpc" && source === "google") return "google_ads";
  if (source.includes("facebook") || source.includes("instagram") || source.includes("meta")) {
    return medium === "cpc" || medium === "paid" ? "meta_ads" : "meta_organic";
  }
  if (source) return `utm:${source}`;
  const ref = (attr.referrer || "").toLowerCase();
  if (ref.includes("google.")) return "google_organic";
  if (ref.includes("bing.")) return "bing_organic";
  if (ref) return "referral";
  return "direct";
}
