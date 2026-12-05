/**
 * google-ads/index.js — Google Ads campaign performance sync.
 *
 * Raw-REST implementation (no client library): OAuth refresh-token → access
 * token, then GAQL over the REST search endpoint. Pulls the last N days of
 * per-campaign daily metrics (impressions, clicks, cost, conversions) into
 * wehoware_ads_campaigns + wehoware_ads_campaign_daily.
 *
 * Env contract (Amplify):
 *   GOOGLE_ADS_DEVELOPER_TOKEN  — from Google Ads → Tools → API Center
 *   GOOGLE_ADS_CUSTOMER_ID      — 10 digits, dashes optional
 *   GOOGLE_ADS_REFRESH_TOKEN    — OAuth refresh token with adwords scope
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET — shared Google OAuth client
 *   GOOGLE_ADS_LOGIN_CUSTOMER_ID — optional MCC manager id
 *
 * Until those are set every function degrades to { skipped: true } — the
 * feature ships dormant and lights up the moment credentials land.
 */

const API_VERSION = "v18";

function config() {
  const missing = [];
  for (const k of ["GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_CUSTOMER_ID", "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]) {
    if (!process.env[k]) missing.push(k);
  }
  return {
    missing,
    devToken: process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
    customerId: (process.env.GOOGLE_ADS_CUSTOMER_ID || "").replace(/-/g, ""),
    loginCustomerId: (process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || "").replace(/-/g, "") || null,
    refreshToken: process.env.GOOGLE_ADS_REFRESH_TOKEN,
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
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
    "developer-token": cfg.devToken,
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
