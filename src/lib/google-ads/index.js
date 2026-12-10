/**
 * google-ads/index.js — Google Ads campaign performance sync.
 *
 * Raw-REST implementation (no client library): OAuth refresh-token → access
 * token, then GAQL over the REST search endpoint. Pulls the last N days of
 * per-campaign daily metrics (impressions, clicks, cost, conversions) into
 * wehoware_ads_campaigns + wehoware_ads_campaign_daily.
 *
 * Env contract (Amplify):
 *   GOOGLE_ADS_CUSTOMER_ID      — 10 digits, dashes optional
 *   GOOGLE_ADS_REFRESH_TOKEN    — OAuth refresh token with adwords scope
 *   GOOGLE_ADS_CLIENT_ID / GOOGLE_ADS_CLIENT_SECRET — dedicated ads OAuth client
 *   GOOGLE_ADS_LOGIN_CUSTOMER_ID — optional MCC manager id
 * (developer tokens sunset by Google — none needed)
 *
 * Until those are set every function degrades to { skipped: true } — the
 * feature ships dormant and lights up the moment credentials land.
 */

const API_VERSION = "v23";

function config() {
  const missing = [];
  // Developer tokens were sunset by Google — access is OAuth + Cloud-project
  // scoped now. Dedicated ads OAuth client so the social-login client is
  // never disturbed.
  for (const k of ["GOOGLE_ADS_CUSTOMER_ID", "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET"]) {
    if (!process.env[k]) missing.push(k);
  }
  return {
    missing,
    customerId: (process.env.GOOGLE_ADS_CUSTOMER_ID || "").replace(/-/g, ""),
    loginCustomerId: (process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || "").replace(/-/g, "") || null,
    refreshToken: process.env.GOOGLE_ADS_REFRESH_TOKEN,
    clientId: process.env.GOOGLE_ADS_CLIENT_ID,
    clientSecret: process.env.GOOGLE_ADS_CLIENT_SECRET,
  };
}

async function getAccessToken(cfg) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: cfg.refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.access_token) {
    throw new Error(`google oauth refresh failed (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data.access_token;
}

async function gaql(cfg, token, query) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  if (cfg.loginCustomerId) headers["login-customer-id"] = cfg.loginCustomerId;
  const res = await fetch(`https://googleads.googleapis.com/${API_VERSION}/customers/${cfg.customerId}/googleAds:search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`GAQL failed (${res.status}): ${JSON.stringify(data).slice(0, 300)}`);
  return data?.results || [];
}

export async function syncAdsCampaigns(clientId, { days = 30 } = {}) {
  const cfg = config();
  if (cfg.missing.length) return { skipped: true, reason: `missing ${cfg.missing.join(", ")}` };

  const { prisma } = await import("@/lib/prisma");
  const token = await getAccessToken(cfg);

  // Campaign registry
  const campaigns = await gaql(cfg, token, `
    SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type
    FROM campaign
    WHERE campaign.status != 'REMOVED'
    ORDER BY campaign.id
  `);

  const idMap = new Map(); // google campaign id -> our row id
  let upserted = 0;
  for (const row of campaigns) {
    const c = row.campaign;
    const saved = await prisma.wehowareAdsCampaign.upsert({
      where: { clientId_googleCustomerId_externalId: { clientId, googleCustomerId: cfg.customerId, externalId: String(c.id) } },
      create: {
        clientId,
        googleCustomerId: cfg.customerId,
        externalId: String(c.id),
        name: c.name || "unnamed",
        status: c.status || null,
        channelType: c.advertisingChannelType || null,
      },
      update: { name: c.name || "unnamed", status: c.status || null, channelType: c.advertisingChannelType || null },
    });
    idMap.set(String(c.id), saved.id);
    upserted++;
  }

  // Daily metrics window — explicit date range (GAQL DURING presets are rigid)
  const end = new Date();
  const start = new Date(Date.now() - Math.min(days, 90) * 86400000);
  const iso = (d) => d.toISOString().slice(0, 10);
  const metrics = await gaql(cfg, token, `
    SELECT campaign.id, segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value
    FROM campaign
    WHERE segments.date BETWEEN '${iso(start)}' AND '${iso(end)}'
      AND campaign.status != 'REMOVED'
  `);

  let rows = 0;
  for (const row of metrics) {
    const cid = idMap.get(String(row.campaign?.id));
    if (!cid) continue;
    const date = new Date(`${row.segments.date}T00:00:00Z`);
    const data = {
      impressions: parseInt(row.metrics?.impressions || "0", 10) || 0,
      clicks: parseInt(row.metrics?.clicks || "0", 10) || 0,
      costMicros: BigInt(row.metrics?.costMicros || "0"),
      conversions: parseFloat(row.metrics?.conversions || "0") || 0,
      conversionsValue: parseFloat(row.metrics?.conversionsValue || "0") || 0,
    };
    await prisma.wehowareAdsCampaignDaily.upsert({
      where: { campaignId_date: { campaignId: cid, date } },
      create: { campaignId: cid, date, ...data },
      update: data,
    });
    rows++;
  }
  return { campaigns: upserted, metricRows: rows };
}

/**
 * syncGoogleCallTruth — the deterministic verification layer.
 *
 * Pulls Google's own call_view rows (calls dialed directly from ads — no
 * inference whatsoever, Google itself routed them) and matches each one to
 * our RingCentral call records by timestamp (±4 min), duration (±8 s) and
 * caller area code. Matched rows are stamped attributionConfidence
 * "verified" with campaign/ad-group evidence in rawPayload.googleCallTruth
 * — this is the cross-check that separates real ad calls from the
 * "Offline / GBP" guess-bucket.
 */

function parseGoogleDatetime(s, timeZone = "America/Toronto") {
  const m = (s || "").match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [, y, mo, d, h, mi, se] = m.map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi, se);
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
  const wallAtGuess = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return new Date(guess - (wallAtGuess - guess));
}

export async function syncGoogleCallTruth(clientId, { days = 30 } = {}) {
  const cfg = config();
  if (cfg.missing.length) return { skipped: true, reason: `missing ${cfg.missing.join(", ")}` };

  const { prisma } = await import("@/lib/prisma");
  const token = await getAccessToken(cfg);

  const fmtT = (d) => d.toISOString().slice(0, 19).replace("T", " ");
  const since = fmtT(new Date(Date.now() - days * 86400000));
  const until = fmtT(new Date(Date.now() + 3600000));
  const rows = await gaql(cfg, token, `
    SELECT call_view.type, call_view.call_status, call_view.call_duration_seconds,
           call_view.caller_area_code, call_view.start_call_date_time,
           campaign.name, campaign.id, ad_group.name, ad_group.id
    FROM call_view
    WHERE call_view.start_call_date_time BETWEEN '${since}' AND '${until}'
    LIMIT 500
  `);

  if (!rows.length) return { ok: true, googleCalls: 0, matched: 0, note: "no call_view rows — is Call reporting ON?" };

  const windowStart = new Date(Date.now() - (days + 1) * 86400000);
  const calls = await prisma.wehowareCallEvent.findMany({
    where: { clientId, direction: "Inbound", startTime: { gte: windowStart } },
    select: { id: true, fromNumber: true, startTime: true, durationSec: true, attributedSource: true, attributionConfidence: true, rawPayload: true },
  });

  let matched = 0, alreadyVerified = 0;
  const unmatched = [];
  for (const r of rows) {
    const cv = r.callView || {};
    const gStart = parseGoogleDatetime(cv.startCallDateTime) || new Date(NaN);
    if (isNaN(gStart)) continue;
    const gDur = parseInt(cv.callDurationSeconds || "0", 10);
    const area = (cv.callerAreaCode || "").replace(/^0+/, "");

    const hit = calls.find((c) => {
      const dt = Math.abs(new Date(c.startTime) - gStart) / 1000;
      if (dt > 240) return false;
      if (gDur && c.durationSec != null && Math.abs(c.durationSec - gDur) > 8) return false;
      if (area && c.fromNumber && !c.fromNumber.replace(/\D/g, "").includes(area)) return false;
      return true;
    });

    if (!hit) { unmatched.push({ at: cv.startCallDateTime, dur: gDur, area }); continue; }
    if (hit.attributionConfidence === "verified") { alreadyVerified++; continue; }

    const truth = {
      googleCallTruth: {
        campaign: r.campaign?.name || null,
        campaignId: r.campaign?.id || null,
        adGroup: r.adGroup?.name || null,
        type: cv.type || null,
        googleStart: cv.startCallDateTime || null,
        status: cv.callStatus || null,
      },
    };
    await prisma.wehowareCallEvent.update({
      where: { id: hit.id },
      data: {
        attributedSource: "google_ads",
        attributionConfidence: "verified",
        rawPayload: { ...(hit.rawPayload && typeof hit.rawPayload === "object" ? hit.rawPayload : {}), ...truth },
      },
    });
    matched++;
  }

  return { ok: true, googleCalls: rows.length, matched, alreadyVerified, unmatched: unmatched.length, unmatchedSample: unmatched.slice(0, 10) };
}
