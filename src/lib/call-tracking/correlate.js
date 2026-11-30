/**
 * call-tracking/correlate.js
 *
 * Matches wehoware_call_clicks (tel: taps with ad attribution) to
 * wehoware_call_events (real calls from the telephony provider) by
 * timestamp, then labels each call with an attributed channel.
 *
 * This is probabilistic by design — a tap doesn't prove the call. At
 * low call volumes collisions are rare, so confidence is 'high' when
 * exactly one click sits in the match window, 'low' when the window is
 * ambiguous, and 'none' when no web signal preceded the call (typically
 * Google Business Profile, manual dial, or offline sources).
 */
import { prisma } from "@/lib/prisma";

// How far back before the call a click can sit. Mobile tel: taps dial
// within seconds; 5 minutes covers hesitation + slow devices.
const MATCH_WINDOW_MS = 5 * 60 * 1000;
// Small forward slack for server/browser clock skew.
const CLOCK_SKEW_MS = 30 * 1000;

function sourceFromClick(click) {
  if (click.gclid || click.gbraid || click.wbraid) return "google_ads";
  const medium = (click.utmMedium || "").toLowerCase();
  const source = (click.utmSource || "").toLowerCase();
  if (medium === "cpc" && source === "google") return "google_ads";
  if (source.includes("facebook") || source.includes("instagram") || source.includes("meta")) {
    return medium === "cpc" || medium === "paid" ? "meta_ads" : "meta_organic";
  }
  if (source) return `utm:${source}`;
  const ref = (click.referrer || "").toLowerCase();
  if (ref.includes("google.")) return "google_organic";
  if (ref.includes("bing.")) return "bing_organic";
  if (ref) return "referral";
  return "direct";
}

export async function correlateCalls(clientId) {
  const calls = await prisma.wehowareCallEvent.findMany({
    where: { clientId, attributedSource: null },
    orderBy: { startTime: "asc" },
    take: 500,
  });
  if (calls.length === 0) return { processed: 0, attributed: 0 };

  // Load each client's clicks covering the whole call range in one query.
  const windowStart = new Date(calls[0].startTime.getTime() - MATCH_WINDOW_MS);
  const windowEnd = new Date(calls[calls.length - 1].startTime.getTime() + CLOCK_SKEW_MS);
  const clicks = await prisma.wehowareCallClick.findMany({
    where: { clientId, clickedAt: { gte: windowStart, lte: windowEnd } },
    orderBy: { clickedAt: "asc" },
  });

  let attributed = 0;
  const usedClickIds = new Set();

  for (const call of calls) {
    const from = new Date(call.startTime.getTime() - MATCH_WINDOW_MS);
    const to = new Date(call.startTime.getTime() + CLOCK_SKEW_MS);
    const candidates = clicks.filter((c) => c.clickedAt >= from && c.clickedAt <= to);

    let update;
    if (candidates.length === 0) {
      update = { attributedSource: "no_web_signal", attributionConfidence: "none" };
    } else {
      // Latest click wins — nearest intent before the call.
      const click = candidates[candidates.length - 1];
      const ambiguous = candidates.length > 1 || usedClickIds.has(click.id);
      usedClickIds.add(click.id);
      update = {
        attributedSource: sourceFromClick(click),
        attributionConfidence: ambiguous ? "low" : "high",
        matchedClickId: click.id,
      };
    }

    await prisma.wehowareCallEvent.update({ where: { id: call.id }, data: update });
    if (update.attributedSource !== "no_web_signal") attributed += 1;
  }

  return { processed: calls.length, attributed };
}
