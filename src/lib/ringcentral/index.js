/**
 * ringcentral/index.js
 *
 * RingCentral call-log integration.
 *
 * Each client connects its RingCentral account via a WehowareIntegration row
 * (provider name contains "ringcentral") holding:
 *   apiKey       -> RC app clientId
 *   apiSecret    -> RC app clientSecret
 *   accessToken  -> RC JWT credential (never expires until rotated)
 *   config       -> { lastSyncTo: ISO string }
 *
 * For single-tenant testing an env fallback is also supported:
 *   RINGCENTRAL_CLIENT_ID / RINGCENTRAL_CLIENT_SECRET / RINGCENTRAL_JWT
 *   RINGCENTRAL_WEHOWARE_CLIENT_ID  (the wehoware_clients.id to attribute to)
 *   RINGCENTRAL_CALL_LOG_SCOPE      ("extension" [default] or "company" —
 *                                    company needs the ReadCompanyCallLog permission)
 *
 * Call records are upserted into wehoware_call_events keyed on
 * (clientId, externalId) so re-syncs stay idempotent.
 */
import { prisma } from "@/lib/prisma";
import { correlateCalls } from "@/lib/call-tracking/correlate";
import { matchCallbackTimes } from "@/lib/call-tracking/callbacks";
import { stitchCallsToOrders, stitchLeadEventsToOrders, refreshConvertedRevenue } from "@/lib/shopmonkey";
import { syncMetaLeadsForClient } from "@/lib/meta-leads";
import { analyzeCallRecordings } from "@/lib/call-analysis";
import { getClientNotifyUsers } from "@/lib/appointment-notifications";
import { isRegisteredLineCall } from "@/lib/call-tracking/lines";

const RC_API_BASE = process.env.RINGCENTRAL_API_BASE || "https://platform.ringcentral.com";
const DEFAULT_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000; // first sync pulls 30 days
const OVERLAP_MS = 5 * 60 * 1000; // re-fetch a small overlap so late-updated records catch up

// In-memory token cache: RC access tokens live ~1h. Keyed per credential set.
const tokenCache = new Map();

async function getAccessToken({ clientId, clientSecret, jwt }) {
  const cacheKey = `${clientId}:${jwt.slice(-12)}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const res = await fetch(`${RC_API_BASE}/restapi/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.access_token) {
    throw new Error(`RingCentral token exchange failed (${res.status}): ${JSON.stringify(data).slice(0, 300)}`);
  }
  tokenCache.set(cacheKey, {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
  });
  return data.access_token;
}

async function fetchCallLogPage(token, { dateFrom, dateTo, page = 1, scope = "extension" }) {
  const params = new URLSearchParams({
    view: "Detailed",
    perPage: "1000",
    page: String(page),
    dateFrom: dateFrom.toISOString(),
    dateTo: dateTo.toISOString(),
    // NOTE: withRecording=true is NOT set — empirically it acts as a filter
    // dropping every record without a recording (missed/voicemail/short calls),
    // and the Detailed view already includes recording info without it.
  });
  // Extension-level log only needs ReadCallLog; company-level needs ReadCompanyCallLog.
  const path = scope === "company" ? "account/~/call-log" : "account/~/extension/~/call-log";
  const res = await fetch(`${RC_API_BASE}/restapi/v1.0/${path}?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`RingCentral call-log fetch failed (${res.status}): ${JSON.stringify(data).slice(0, 300)}`);
  }
  return {
    records: data?.records || [],
    hasNextPage: data?.navigation?.nextPage != null,
  };
}

async function fetchCallLog(token, range) {
  const all = [];
  let page = 1;
  // Call-log paging caps at perPage=1000; loop until navigation ends.
  while (true) {
    const { records, hasNextPage } = await fetchCallLogPage(token, { ...range, page, scope: range.scope });
    all.push(...records);
    if (!hasNextPage || records.length === 0) break;
    page += 1;
    if (page > 20) break; // hard stop — 20k calls in a window means something is off
  }
  return all;
}

function mapRecord(rec) {
  const result = rec.result || null;
  const missed = ["Missed", "No Answer", "Busy", "Rejected", "Voicemail"].includes(result);
  const durationSec = rec.duration != null ? Math.round(rec.duration) : null;
  return {
    externalId: rec.id != null ? String(rec.id) : null,
    sessionId: rec.sessionId != null ? String(rec.sessionId) : null,
    direction: rec.direction || null,
    fromNumber: rec.from?.phoneNumber || null,
    toNumber: rec.to?.phoneNumber || null,
    callerName: rec.from?.name || null,
    startTime: rec.startTime ? new Date(rec.startTime) : new Date(),
    durationSec,
    result,
    recordingUrl: rec.recording?.uri || null,
    extension: rec.extension?.extensionNumber ? String(rec.extension.extensionNumber) : null,
    // qualified is intentionally NOT set here — the ShopMonkey stitch owns it
    // (qualified = caller exists as an SM customer). Leaving it out of the
    // upsert means syncs never clobber stitch/manual values.
    missedCall: missed,
    rawPayload: rec,
  };
}

// Sources = integration rows where provider/name mentions ringcentral,
// plus the optional env-var single-source fallback.
async function getSources() {
  const sources = [];

  const integrations = await prisma.wehowareIntegration.findMany({
    where: { status: "Active" },
    include: { provider: { select: { name: true } } },
  });
  for (const int of integrations) {
    const label = `${int.provider?.name || ""} ${int.name || ""}`.toLowerCase();
    if (!label.includes("ringcentral") && !label.includes("ring central")) continue;
    if (!int.apiKey || !int.apiSecret || !int.accessToken) {
      console.warn(`[ringcentral] integration ${int.id} missing creds — skipped`);
      continue;
    }
    sources.push({
      kind: "integration",
      id: int.id,
      clientId: int.clientId,
      creds: { clientId: int.apiKey, clientSecret: int.apiSecret, jwt: int.accessToken },
      callLogScope: int.config?.callLogScope || "extension",
      lastSyncTo: int.config?.lastSyncTo ? new Date(int.config.lastSyncTo) : null,
    });
  }

  if (process.env.RINGCENTRAL_JWT && process.env.RINGCENTRAL_WEHOWARE_CLIENT_ID) {
    sources.push({
      kind: "env",
      id: null,
      clientId: process.env.RINGCENTRAL_WEHOWARE_CLIENT_ID,
      creds: {
        clientId: process.env.RINGCENTRAL_CLIENT_ID,
        clientSecret: process.env.RINGCENTRAL_CLIENT_SECRET,
        jwt: process.env.RINGCENTRAL_JWT,
      },
      callLogScope: process.env.RINGCENTRAL_CALL_LOG_SCOPE || "extension",
      lastSyncTo: null,
    });
  }

  return sources;
}

async function syncSource(source) {
  const token = await getAccessToken(source.creds);
  const dateTo = new Date();
  // Incremental watermark — env sources have no persistent config, but the
  // call rows themselves carry one: the newest ingested startTime. Without
  // this every sync re-pulled and re-upserted the full 30-day window
  // (~1000 rows), blowing the lambda timeout before correlation ever ran.
  let watermark = null;
  if (!source.lastSyncTo) {
    const newest = await prisma.wehowareCallEvent.findFirst({
      where: { clientId: source.clientId },
      orderBy: { startTime: "desc" },
      select: { startTime: true },
    });
    watermark = newest?.startTime || null;
  }
  const anchor = source.lastSyncTo || watermark;
  const dateFrom = anchor
    ? new Date(anchor.getTime() - OVERLAP_MS)
    : new Date(dateTo.getTime() - DEFAULT_LOOKBACK_MS);

  const records = await fetchCallLog(token, { dateFrom, dateTo, scope: source.callLogScope });

  // Snapshot which externalIds already exist so we can tell newly-ingested
  // calls from updates — missed-call alerts only fire for genuinely new calls.
  // Session ids are also captured for the whole window: when a source flips
  // between extension/company call-log scope, RingCentral can key the same
  // physical call under different record ids — the session id is stable
  // across both views, so it's the duplicate guard.
  const [existing, windowRows] = await Promise.all([
    prisma.wehowareCallEvent.findMany({
      where: { clientId: source.clientId, externalId: { in: records.map((r) => String(r.id)).filter(Boolean) } },
      select: { externalId: true },
    }),
    prisma.wehowareCallEvent.findMany({
      where: { clientId: source.clientId, startTime: { gte: dateFrom }, sessionId: { not: null } },
      select: { sessionId: true },
    }),
  ]);
  const existingIds = new Set(existing.map((e) => e.externalId));
  const existingSessions = new Set(windowRows.map((e) => e.sessionId));
  const newMissedCalls = [];

  let upserted = 0;
  let skippedForeignLine = 0;
  let skippedDupeSession = 0;
  for (const rec of records) {
    if (!rec.id) continue;
    const mapped = mapRecord(rec);
    // Line filter — only registered tracked lines (ext 110/111) enter the
    // system; other numbers on the account stay out of the dashboard and
    // out of the AI analysis budget.
    if (!isRegisteredLineCall(mapped)) { skippedForeignLine += 1; continue; }
    // Scope-switch duplicate guard: same physical call already ingested
    // under a different record id — skip rather than double-count.
    if (!existingIds.has(mapped.externalId) && mapped.sessionId && existingSessions.has(mapped.sessionId)) {
      skippedDupeSession += 1;
      continue;
    }
    await prisma.wehowareCallEvent.upsert({
      where: {
        clientId_externalId: {
          clientId: source.clientId,
          externalId: mapped.externalId,
        },
      },
      create: { clientId: source.clientId, integrationId: source.id, ...mapped },
      update: { ...mapped, integrationId: source.id },
    });
    upserted += 1;
    if (!existingIds.has(mapped.externalId) && mapped.direction === "Inbound" && mapped.missedCall) {
      newMissedCalls.push(mapped);
    }
  }

  const correlated = await correlateCalls(source.clientId);

  // ShopMonkey stitch: caller phone -> customer -> order -> converted+revenue,
  // then the same for form leads, then a revenue refresh on converted records.
  // All no-op when no ShopMonkey creds are configured for the client.
  // Each phase isolated: conversion crediting, lead stitching and revenue
  // refresh must never starve each other — historically one rate-limited
  // phase killed the rest and revenue went silently stale.
  const stitched = {};
  for (const [phase, fn] of [
    ["calls", stitchCallsToOrders],
    ["leads", stitchLeadEventsToOrders],
    ["refreshed", refreshConvertedRevenue],
  ]) {
    try {
      stitched[phase] = await fn(source.clientId);
    } catch (err) {
      console.error(`[ringcentral] shopmonkey ${phase} phase failed for ${source.clientId}:`, err.message);
      stitched[phase] = { error: String(err?.message || err).slice(0, 300) };
    }
  }

  // Meta lead-ads ingestion rides the same 15-minute cadence — instant forms
  // filled inside Facebook/Instagram land in the same pipeline as website
  // forms, with no scheduler changes needed. No-op until a page is connected.
  let metaLeads = null;
  try {
    metaLeads = await syncMetaLeadsForClient(source.clientId);
  } catch (err) {
    console.error(`[ringcentral] meta lead sync failed for ${source.clientId}:`, err.message);
    metaLeads = { error: String(err?.message || err).slice(0, 300) };
  }

  // Speed-to-lead: first outbound call after each form submission.
  let callbacks = null;
  try {
    callbacks = await matchCallbackTimes(source.clientId);
  } catch (err) {
    console.error(`[ringcentral] callback match failed for ${source.clientId}:`, err.message);
    callbacks = { error: String(err?.message || err).slice(0, 300) };
  }

  // AI call analysis: transcribe + verdict on answered recordings.
  // Second source of truth for conversions (booked-but-no-order = leak).
  let aiAnalysis = null;
  try {
    const token = await getAccessToken(source.creds);
    aiAnalysis = await analyzeCallRecordings(source.clientId, token);
  } catch (err) {
    console.error(`[ringcentral] ai analysis failed for ${source.clientId}:`, err.message);
    aiAnalysis = { error: String(err?.message || err).slice(0, 300) };
  }

  // Missed-call alerts — only genuinely new calls (not upsert-refreshes) and
  // only from the last 24h, so the 30-day backfill can't flood the bell.
  let notified = 0;
  const recentMissed = newMissedCalls.filter(
    (c) => c.startTime && c.startTime.getTime() >= Date.now() - 24 * 60 * 60 * 1000
  );
  if (recentMissed.length) {
    try {
      const users = await getClientNotifyUsers(source.clientId);
      if (users.length) {
        const result = await prisma.wehowareNotification.createMany({
          data: users.flatMap((u) =>
            recentMissed.map((c) => ({
              clientId: source.clientId,
              userId: u.id,
              type: "call.missed",
              title: `Missed call from ${c.callerName || c.fromNumber || "unknown caller"}`,
              message: `${c.fromNumber || "Unknown number"} • ${c.result || "missed"} • ${c.startTime.toLocaleString("en-CA")}`,
              link: "/admin/calls",
              metadata: { externalId: c.externalId, fromNumber: c.fromNumber },
            }))
          ),
        });
        notified = result.count;
      }
    } catch (err) {
      console.error(`[ringcentral] missed-call notify failed for ${source.clientId}:`, err.message);
    }
  }

  if (source.kind === "integration" && source.id) {
    await prisma.wehowareIntegration.update({
      where: { id: source.id },
      data: { lastSyncAt: new Date(), config: { ...(await readConfig(source.id)), lastSyncTo: dateTo.toISOString() } },
    });
  }

  return { fetched: records.length, upserted, skippedForeignLine, skippedDupeSession, correlated, stitched, metaLeads, callbacks, notified, aiAnalysis };
}

async function readConfig(integrationId) {
  const row = await prisma.wehowareIntegration.findUnique({
    where: { id: integrationId },
    select: { config: true },
  });
  return row?.config && typeof row.config === "object" ? row.config : {};
}

/** Mint a short-lived RC access token for a client's RingCentral source.
 *  Used by the call-analysis worker endpoints so the worker never needs RC
 *  credentials of its own — the SaaS already holds working ones. */
export async function getRecordingAccessToken(clientId) {
  const sources = await getSources();
  const source = sources.find((s) => s.clientId === clientId);
  if (!source) return null;
  return getAccessToken(source.creds);
}

/** Cron entrypoint — syncs every configured RingCentral source.
 *  Pass { clientId } to limit to a single client (manual admin trigger). */
export async function runRingCentralCallSync({ clientId } = {}) {
  let sources = await getSources();
  if (clientId) sources = sources.filter((s) => s.clientId === clientId);
  const output = { sources: sources.length, results: [] };
  for (const source of sources) {
    try {
      const res = await syncSource(source);
      output.results.push({ clientId: source.clientId, kind: source.kind, scope: source.callLogScope, ok: true, ...res });
    } catch (err) {
      console.error(`[ringcentral] sync failed for client ${source.clientId}:`, err.message);
      output.results.push({
        clientId: source.clientId,
        kind: source.kind,
        scope: source.callLogScope,
        ok: false,
        error: String(err?.message || err).slice(0, 500),
      });
    }
  }
  return output;
}
