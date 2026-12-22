/**
 * GET/POST /api/webhooks/meta
 *
 * Meta (Facebook/Instagram) webhook receiver — the DIRECT integration for
 * lead ads. Meta pushes a leadgen event here within seconds of an instant
 * form submission; we fetch the lead content from the Graph API (the event
 * itself carries only ids), ingest it into the calls pipeline, and fire the
 * instant notification email. No middleware, no polling delay.
 *
 * VERIFICATION (GET): Meta sends hub.mode/hub.verify_token/hub.challenge
 * when the callback URL is configured in the app dashboard. The verify
 * token is derived deterministically from NEXTAUTH_SECRET — no new env var
 * is required; the value to paste into the Meta dashboard is printed by
 * the manual-connect endpoint response (and computable offline).
 *
 * SECURITY (POST): X-Hub-Signature-256 is validated when FACEBOOK_APP_SECRET
 * is configured. Regardless of signature, payload ids are never trusted —
 * the lead is always re-fetched from the Graph API with the page's own
 * token, so a forged POST with an invented leadgen id yields nothing.
 */
import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { ingestMetaLead, metaWebhookVerifyToken } from "@/lib/meta-leads";

const GRAPH = "https://graph.facebook.com/v18.0";

export async function GET(request) {
  const sp = new URL(request.url).searchParams;
  const mode = sp.get("hub.mode");
  const token = sp.get("hub.verify_token");
  const challenge = sp.get("hub.challenge");
  if (mode === "subscribe" && token === metaWebhookVerifyToken() && challenge) {
    return new NextResponse(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return NextResponse.json({ error: "Verification failed" }, { status: 403 });
}

function validSignature(rawBody, header) {
  const secret = process.env.FACEBOOK_APP_SECRET;
  if (!secret) return null; // secret unknown — fall back to fetch-validation only
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const given = header.slice(7);
  try {
    return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(given, "hex"));
  } catch {
    return false;
  }
}

/** Locate the client + page token owning a given Meta page id. */
async function findPageOwner(pageId) {
  const fbPlatform = await prisma.wehowareSocialPlatform.findFirst({ where: { platformCode: "facebook" } });
  if (!fbPlatform) return null;
  const accounts = await prisma.wehowareSocialAccount.findMany({
    where: { platformId: fbPlatform.id, status: "Active" },
    select: { clientId: true, accountName: true, profileData: true },
  });
  for (const a of accounts) {
    if (String(a.profileData?.pageId) === String(pageId) && a.profileData?.pageAccessToken) {
      return { clientId: a.clientId, pageToken: a.profileData.pageAccessToken, pageName: a.accountName };
    }
  }
  return null;
}

async function fetchLead(leadgenId, pageToken) {
  const res = await fetch(
    `${GRAPH}/${leadgenId}?fields=id,created_time,field_data,ad_id,adgroup_id,campaign_id,ad_name,adgroup_name,campaign_name,platform,is_organic,form_id&access_token=${encodeURIComponent(pageToken)}`
  );
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`lead fetch failed: ${data?.error?.message?.slice(0, 140) || res.status}`);
  }
  return data;
}

export async function POST(request) {
  const raw = await request.text();
  const sig = validSignature(raw, request.headers.get("x-hub-signature-256"));
  if (sig === false) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const results = [];
  const entries = Array.isArray(body?.entry) ? body.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      if (change?.field !== "leadgen") continue;
      const v = change.value || {};
      const leadgenId = v.leadgen_id;
      const pageId = v.page_id || entry.id;
      if (!leadgenId || !pageId) continue;

      try {
        const owner = await findPageOwner(pageId);
        if (!owner) {
          results.push({ leadgenId, status: "no connected page owner" });
          continue;
        }
        const lead = await fetchLead(leadgenId, owner.pageToken);
        const outcome = await ingestMetaLead(owner.clientId, lead, {
          formId: lead.form_id || v.form_id || null,
          pageId,
        });
        results.push({ leadgenId, ...outcome });
      } catch (err) {
        console.error(`[meta webhook] leadgen ${leadgenId} failed:`, err.message);
        results.push({ leadgenId, error: String(err?.message || err).slice(0, 160) });
      }
    }
  }

  // Always 200 for parseable payloads — Meta retries non-200s aggressively,
  // and ingest dedupe makes any genuine redelivery harmless.
  return NextResponse.json({ ok: true, processed: results.length, results });
}
