/**
 * meta-leads/index.js
 *
 * Meta (Facebook/Instagram) Lead Ads ingestion.
 *
 * Lead-ads instant forms are filled INSIDE Facebook/Instagram — those leads
 * never touch the client's website, so they were invisible to the pipeline
 * and had to be checked manually in Ads Manager. This sync pulls them into
 * wehoware_lead_events, after which the entire existing machinery applies
 * for free: identity grouping, ShopMonkey qualify/convert stitching, the
 * funnel, the AI report, followups.
 *
 * INGESTION: polling sync (chained into the ringcentral 15-min cadence and
 * registered as its own cron job). Watermark per form in wehoware_settings,
 * plus meta-lead-id dedupe so overlapping windows never double-insert.
 *
 * CREDENTIALS: reuses the social-media OAuth connection — an active Facebook
 * social account carries profileData.pageId + pageAccessToken. The OAuth
 * scope list must include leads_retrieval (added in the oauth-url route).
 */
import { prisma } from "@/lib/prisma";
import { sendEmail } from "@/lib/email/ses";
import { createHmac } from "node:crypto";

/** Deterministic webhook verify token — same value on every deploy, derived
 *  from NEXTAUTH_SECRET so no extra env var is needed. */
export function metaWebhookVerifyToken() {
  return createHmac("sha256", process.env.NEXTAUTH_SECRET || "wehoware")
    .update("meta-webhook-verify")
    .digest("hex")
    .slice(0, 48);
}

const GRAPH = "https://graph.facebook.com/v18.0";
const WINDOW_OVERLAP_SEC = 2 * 60 * 60; // re-scan 2h behind the watermark — dedupe makes overlap safe

async function graphGet(path, token) {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${GRAPH}${path}${sep}access_token=${encodeURIComponent(token)}`);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    const err = new Error(`Meta Graph ${path.split("?")[0]}: ${msg.slice(0, 160)}`);
    err.code = data?.error?.code;
    throw err;
  }
  return data;
}

// Standard field names Meta uses in lead forms; anything else is a custom
// question and belongs in the message body with its label.
const NAME_KEYS = ["full_name", "name", "first_name", "last_name"];
const EMAIL_KEYS = ["email"];
const PHONE_KEYS = ["phone_number", "phone", "mobile_number"];
const SERVICE_HINTS = ["service", "vehicle", "car", "truck", "repair", "interest"];

function mapLeadFields(fieldData) {
  const out = { name: null, email: null, phone: null, custom: [] };
  const firstLast = {};
  for (const f of fieldData || []) {
    const key = (f.name || "").toLowerCase();
    const value = (f.values || []).join(", ").trim();
    if (!value) continue;
    if (EMAIL_KEYS.includes(key)) out.email = out.email || value;
    else if (PHONE_KEYS.includes(key)) out.phone = out.phone || value;
    else if (key === "full_name" || key === "name") out.name = out.name || value;
    else if (key === "first_name" || key === "last_name") firstLast[key] = value;
    else out.custom.push({ question: f.name, answer: value });
  }
  if (!out.name && (firstLast.first_name || firstLast.last_name)) {
    out.name = [firstLast.first_name, firstLast.last_name].filter(Boolean).join(" ");
  }
  return out;
}

function buildMessage(custom) {
  if (!custom.length) return null;
  return custom
    .map((c) => `${c.question.replace(/_/g, " ")}: ${c.answer}`)
    .join("\n")
    .slice(0, 2000);
}

function guessService(custom) {
  for (const c of custom) {
    if (SERVICE_HINTS.some((h) => c.question.toLowerCase().includes(h))) {
      return c.answer.slice(0, 255);
    }
  }
  return null;
}

async function getSyncState(clientId) {
  const row = await prisma.wehowareSetting.findUnique({
    where: { clientId_settingKey: { clientId, settingKey: "meta_lead_sync_state" } },
  }).catch(() => null);
  try { return JSON.parse(row?.settingValue || "{}"); } catch { return {}; }
}

async function putSyncState(clientId, state) {
  await prisma.wehowareSetting.upsert({
    where: { clientId_settingKey: { clientId, settingKey: "meta_lead_sync_state" } },
    create: { clientId, settingKey: "meta_lead_sync_state", settingValue: JSON.stringify(state) },
    update: { settingValue: JSON.stringify(state) },
  });
}

/** Recently-ingested Meta lead ids — idempotency backbone. Volume is low
 *  enough that scanning the last 30 days of meta rows costs nothing. */
async function existingMetaLeadIds(clientId) {
  const rows = await prisma.wehowareLeadEvent.findMany({
    where: { clientId, formType: "meta_lead_ad", submittedAt: { gte: new Date(Date.now() - 30 * 864e5) } },
    select: { rawPayload: true },
    take: 2000,
  });
  const ids = new Set();
  for (const r of rows) {
    const id = r.rawPayload?.metaLeadId;
    if (id) ids.add(String(id));
  }
  return ids;
}


/** Per-client notification recipient for instant lead alerts. */
async function notifyEmailFor(clientId) {
  const row = await prisma.wehowareSetting.findUnique({
    where: { clientId_settingKey: { clientId, settingKey: "meta_lead_notify_email" } },
  }).catch(() => null);
  return row?.settingValue || null;
}

/** Instant lead alert to the shop — fires for every genuinely new lead,
 *  from either the webhook (seconds) or the polling sync (backstop). */
async function notifyNewLead(clientId, leadRow) {
  const to = await notifyEmailFor(clientId);
  if (!to) return { skipped: true, reason: "no notify email configured" };
  try {
    return await sendEmail({
      clientId,
      to,
      template: "meta.new_lead",
      context: {
        name: leadRow.name || "",
        phone: leadRow.phone || "",
        email: leadRow.email || "",
        service: leadRow.service || "",
        message: leadRow.message || "",
        campaign: leadRow.utmCampaign || "",
        submitted_at: leadRow.submittedAt?.toISOString?.() || "",
        dashboard_url: "https://www.app.wehoware.ca/admin/calls",
      },
    });
  } catch (err) {
    console.error(`[meta-leads] notify email failed for ${clientId}:`, err.message);
    return { error: String(err?.message || err).slice(0, 200) };
  }
}

/**
 * Shared ingestion for one Meta lead — used by BOTH the realtime webhook
 * and the polling sync. Dedupe by meta lead id makes the two paths safe to
 * run together: whichever arrives first wins, the other no-ops.
 * Returns { inserted: bool, id?, reason? }.
 */
export async function ingestMetaLead(clientId, lead, { formId = null, formName = null, pageId = null } = {}) {
  const leadId = String(lead.id);
  // Scan-based dedupe — MySQL JSON-path equality is unreliable across Prisma
  // versions, while meta lead volume is tiny (a few/day), so scanning recent
  // rows in JS is both correct and cheap.
  const recent = await prisma.wehowareLeadEvent.findMany({
    where: { clientId, formType: "meta_lead_ad", submittedAt: { gte: new Date(Date.now() - 60 * 864e5) } },
    select: { id: true, rawPayload: true },
    take: 2000,
  });
  const dupe = recent.find((r) => String(r.rawPayload?.metaLeadId) === leadId);
  if (dupe) return { inserted: false, reason: "duplicate", id: dupe.id };

  const mapped = mapLeadFields(lead.field_data);
  if (!mapped.phone && !mapped.email) return { inserted: false, reason: "no contact identity" };

  const custom = mapped.custom;
  const row = await prisma.wehowareLeadEvent.create({
    data: {
      clientId,
      submittedAt: new Date(lead.created_time),
      formType: "meta_lead_ad",
      name: mapped.name,
      email: mapped.email?.toLowerCase() || null,
      phone: mapped.phone,
      service: guessService(custom),
      message: buildMessage(custom),
      attributedSource: lead.is_organic ? "meta_organic" : "meta_ads",
      utmSource: lead.platform === "instagram" ? "instagram" : "facebook",
      utmMedium: lead.is_organic ? "organic" : "paid",
      utmCampaign: lead.campaign_name || null,
      utmContent: lead.ad_name || null,
      rawPayload: {
        metaLeadId: leadId,
        formId: formId || null,
        formName: formName || null,
        pageId: pageId || null,
        adId: lead.ad_id || null,
        adgroupId: lead.adgroup_id || null,
        adgroupName: lead.adgroup_name || null,
        platform: lead.platform || null,
        fieldData: lead.field_data || [],
      },
    },
  });
  const notified = await notifyNewLead(clientId, row);
  return { inserted: true, id: row.id, notified: !notified?.error && !notified?.skipped };
}

export async function syncMetaLeadsForClient(clientId) {
  // Active Facebook connections for this client — each carries a page token.
  const fbPlatform = await prisma.wehowareSocialPlatform.findFirst({ where: { platformCode: "facebook" } });
  if (!fbPlatform) return { skipped: true, reason: "no facebook platform row" };

  const accounts = await prisma.wehowareSocialAccount.findMany({
    where: { clientId, platformId: fbPlatform.id, status: "Active" },
    select: { id: true, accountName: true, profileData: true },
  });
  const pages = accounts
    .map((a) => ({ pageId: a.profileData?.pageId, token: a.profileData?.pageAccessToken, name: a.accountName }))
    .filter((p) => p.pageId && p.token);
  if (pages.length === 0) return { skipped: true, reason: "no connected facebook pages" };

  const state = await getSyncState(clientId);
  const seen = await existingMetaLeadIds(clientId);

  let formsSeen = 0;
  let inserted = 0;
  let dupes = 0;
  const errors = [];

  for (const page of pages) {
    let forms;
    try {
      const res = await graphGet(`/${page.pageId}/leadgen_forms?fields=id,name,status,leads_count&limit=100`, page.token);
      forms = (res.data || []).filter((f) => f.status !== "ARCHIVED");
    } catch (err) {
      errors.push({ page: page.name, error: err.message });
      continue;
    }

    for (const form of forms) {
      formsSeen += 1;
      const watermark = state[form.id] || 0;
      const sinceSec = Math.max(0, watermark - WINDOW_OVERLAP_SEC);
      let leads = [];
      try {
        // Newest first; stop paging when older than the watermark window.
        const res = await graphGet(
          `/${form.id}/leads?fields=id,created_time,field_data,ad_id,adgroup_id,campaign_id,ad_name,adgroup_name,campaign_name,platform,is_organic&limit=100` +
          (sinceSec ? `&filtering=[{"field":"time_created","operator":"GREATER_THAN","value":${sinceSec}}]` : ""),
          page.token
        );
        leads = res.data || [];
      } catch (err) {
        errors.push({ form: form.name || form.id, error: err.message });
        continue;
      }

      let newest = watermark;
      for (const lead of leads) {
        const createdSec = Math.floor(new Date(lead.created_time).getTime() / 1000);
        if (createdSec > newest) newest = createdSec;
        if (seen.has(String(lead.id))) { dupes += 1; continue; }

        try {
          const result = await ingestMetaLead(clientId, lead, { formId: form.id, formName: form.name || null, pageId: page.pageId });
          if (result.inserted) {
            seen.add(String(lead.id));
            inserted += 1;
          } else if (result.reason !== "duplicate") {
            dupes += result.reason === "no contact identity" ? 0 : 1;
          }
        } catch (err) {
          errors.push({ lead: lead.id, error: String(err?.message || err).slice(0, 150) });
        }
      }
      if (newest > watermark) state[form.id] = newest;
    }
  }

  await putSyncState(clientId, state).catch(() => null);
  return { pages: pages.length, forms: formsSeen, inserted, dupes, errors: errors.slice(0, 5) };
}

/** Cron entrypoint — every client with a connected Facebook page. */
export async function syncAllMetaLeads() {
  const fbPlatform = await prisma.wehowareSocialPlatform.findFirst({ where: { platformCode: "facebook" } });
  if (!fbPlatform) return { skipped: true, reason: "no facebook platform row" };
  const clientIds = (await prisma.wehowareSocialAccount.findMany({
    where: { platformId: fbPlatform.id, status: "Active" },
    select: { clientId: true },
    distinct: ["clientId"],
  })).map((r) => r.clientId);

  const results = {};
  for (const clientId of clientIds) {
    try {
      results[clientId] = await syncMetaLeadsForClient(clientId);
    } catch (err) {
      results[clientId] = { error: String(err?.message || err).slice(0, 200) };
    }
  }
  return { clients: clientIds.length, results };
}
