/**
 * POST /api/v1/social/platforms/facebook/manual-connect
 *
 * Direct-connect a Facebook Page by pasting an access token — the path that
 * bypasses the OAuth dialog entirely. Designed for a NEVER-EXPIRING system
 * user token generated in Meta Business Settings, but accepts any valid
 * token with page access.
 *
 * The endpoint validates everything before storing:
 *   1. token can read the page (identity check)
 *   2. token can read the page's lead forms (leads_retrieval check)
 * then upserts the same social-account row the OAuth flow would produce,
 * subscribes the page's leadgen webhook events to the app, and stores the
 * lead notification email. The response includes the webhook callback URL
 * + verify token to paste into the Meta app dashboard (one-time).
 *
 * Body: { accessToken, pageId?, notifyEmail? }
 * If pageId is omitted, the token's visible pages are listed so the user
 * can choose — or auto-selected when exactly one is visible.
 */
import { NextResponse } from "next/server";
import { withAuth } from "@/app/api/utils/auth-middleware";
import { prisma } from "@/lib/prisma";
import { metaWebhookVerifyToken } from "@/lib/meta-leads";

const GRAPH = "https://graph.facebook.com/v18.0";

async function graphGet(path, token) {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${GRAPH}${path}${sep}access_token=${encodeURIComponent(token)}`);
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

export const POST = withAuth(async (request) => {
  try {
    const { user } = request;
    const clientId = user.activeClientId || user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    const body = await request.json().catch(() => ({}));
    const accessToken = (body.accessToken || "").trim();
    let pageId = (body.pageId || "").trim();
    const notifyEmail = (body.notifyEmail || "").trim();
    if (!accessToken) return NextResponse.json({ error: "accessToken is required" }, { status: 400 });

    // Step 1: resolve the page — explicit pageId, or discover via /me/accounts.
    if (!pageId) {
      const pages = await graphGet("/me/accounts?fields=id,name&limit=100", accessToken);
      const list = pages.data?.data || [];
      if (list.length === 1) {
        pageId = list[0].id;
      } else if (list.length === 0) {
        return NextResponse.json({
          error: "This token cannot see any pages. In Meta Business Settings, make sure the system user (or user) is assigned to the RapidFix page with access, then regenerate the token.",
        }, { status: 400 });
      } else {
        return NextResponse.json({
          needsPageChoice: true,
          pages: list.map((p) => ({ id: p.id, name: p.name })),
          error: "Multiple pages visible — re-submit with pageId of the RapidFix page.",
        }, { status: 400 });
      }
    }

    // Step 1b: token upgrade — whatever was pasted (short-lived user token,
    // long-lived user token, page token, or system-user token), end with the
    // best possible credential:
    //   1. user tokens are exchanged for a long-lived (60-day) user token
    //   2. the page-specific token is then derived via /me/accounts — page
    //      tokens from long-lived user tokens effectively never expire
    // Falls back to the pasted token if any step fails (e.g. system-user
    // tokens need no exchange and already never expire).
    let workingToken = accessToken;
    const appId = process.env.FACEBOOK_APP_ID;
    const appSecret = process.env.FACEBOOK_APP_SECRET;
    if (appId && appSecret) {
      try {
        const exch = await fetch(
          `${GRAPH}/oauth/access_token?grant_type=fb_exchange_token&client_id=${encodeURIComponent(appId)}&client_secret=${encodeURIComponent(appSecret)}&fb_exchange_token=${encodeURIComponent(accessToken)}`
        );
        const exchData = await exch.json().catch(() => null);
        if (exch.ok && exchData?.access_token) workingToken = exchData.access_token;
      } catch { /* fall through — pasted token still gets validated below */ }
    }

    // Derive the page-specific token — the crown jewel of the whole flow.
    let pageToken = null;
    try {
      const accounts = await graphGet("/me/accounts?fields=id,name,access_token&limit=100", workingToken);
      const match = (accounts.data?.data || []).find((p) => String(p.id) === String(pageId));
      if (match?.access_token) pageToken = match.access_token;
    } catch { /* fall through */ }
    const effectiveToken = pageToken || workingToken;

    // Step 2: validate the token can actually read this page.
    const pageCheck = await graphGet(`/${pageId}?fields=id,name`, effectiveToken);
    if (!pageCheck.ok) {
      return NextResponse.json({
        error: `Token cannot read page ${pageId}: ${pageCheck.data?.error?.message?.slice(0, 160) || "permission denied"}. Check the page id and that the token's user has access to the page.`,
      }, { status: 400 });
    }
    const pageName = pageCheck.data?.name || "Facebook Page";

    // Step 3: validate leads access — the whole point of the connection.
    const leadsCheck = await graphGet(`/${pageId}/leadgen_forms?limit=1`, effectiveToken);
    const leadsAccess = leadsCheck.ok;
    const leadsError = leadsCheck.data?.error?.message?.slice(0, 160) || null;

    // Step 4: upsert the same account row the OAuth flow would produce.
    const platform = await prisma.wehowareSocialPlatform.findUnique({ where: { platformCode: "facebook" } });
    if (!platform) return NextResponse.json({ error: "Facebook platform not configured in database" }, { status: 500 });

    const profileData = {
      pageId,
      pageAccessToken: effectiveToken,
      manuallyConnected: true,
      derivedPageToken: Boolean(pageToken),
      leadsAccess,
      derivedPageToken: Boolean(pageToken),
    };
    await prisma.wehowareSocialAccount.upsert({
      where: { clientId_platformId_accountId: { clientId, platformId: platform.id, accountId: pageId } },
      update: {
        accountName: pageName,
        accountHandle: pageId,
        accessToken: effectiveToken,
        tokenExpiresAt: null, // page tokens derived from long-lived user tokens (and system-user tokens) do not expire
        profileData,
        status: "Active",
        lastSyncedAt: new Date(),
        syncError: null,
        updatedBy: user.id,
      },
      create: {
        clientId,
        platformId: platform.id,
        accountName: pageName,
        accountHandle: pageId,
        accountId: pageId,
        accessToken: effectiveToken,
        tokenExpiresAt: null,
        profileData,
        status: "Active",
        lastSyncedAt: new Date(),
        createdBy: user.id,
        updatedBy: user.id,
      },
    });

    // Step 5: subscribe the page's leadgen events to the app's webhook —
    // this is what makes Meta push leads to us in real time.
    let webhookSubscribed = false;
    let webhookError = null;
    try {
      const res = await fetch(`${GRAPH}/${pageId}/subscribed_apps`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ subscribed_fields: "leadgen", access_token: effectiveToken }).toString(),
      });
      const data = await res.json().catch(() => null);
      webhookSubscribed = res.ok && data?.success !== false;
      if (!webhookSubscribed) webhookError = data?.error?.message?.slice(0, 160) || `HTTP ${res.status}`;
    } catch (err) {
      webhookError = String(err?.message || err).slice(0, 160);
    }

    // Step 6: notification email setting.
    if (notifyEmail) {
      await prisma.wehowareSetting.upsert({
        where: { clientId_settingKey: { clientId, settingKey: "meta_lead_notify_email" } },
        create: { clientId, settingKey: "meta_lead_notify_email", settingValue: notifyEmail },
        update: { settingValue: notifyEmail },
      });
    }

    return NextResponse.json({
      ok: true,
      page: { id: pageId, name: pageName },
      leadsAccess,
      derivedPageToken: Boolean(pageToken),
      leadsWarning: leadsAccess ? null : `Token connected but CANNOT read leads yet: ${leadsError}. The token needs the leads_retrieval permission.`,
      webhookSubscribed,
      webhookError,
      // One-time Meta app dashboard configuration — paste these there.
      webhookSetup: {
        callbackUrl: "https://www.app.wehoware.ca/api/webhooks/meta",
        verifyToken: metaWebhookVerifyToken(),
        subscribeField: "leadgen",
      },
    });
  } catch (err) {
    console.error("[manual-connect] error:", err);
    return NextResponse.json({ error: err.message?.slice(0, 200) || "Internal error" }, { status: 500 });
  }
});
