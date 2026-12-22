/**
 * GET /api/v1/social/platforms/[platformCode]/oauth-url
 * Returns an OAuth authorization URL for a platform.
 * The `state` parameter is HMAC-signed with NEXTAUTH_SECRET to prevent CSRF.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../../utils/auth-middleware";
import { randomBytes, createHmac } from "node:crypto";
// OAUTH_STATE_MAX_AGE_MS is used by the callback route to verify state expiry.

const PKCE_PLATFORMS = new Set(["twitter", "tiktok"]);

function signState(payload) {
  const json = JSON.stringify(payload);
  const sig = createHmac("sha256", process.env.NEXTAUTH_SECRET || "")
    .update(json)
    .digest("hex");
  return Buffer.from(JSON.stringify({ payload, sig })).toString("base64url");
}

export const GET = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const { platformCode } = await params;

    const platform = await prisma.wehowareSocialPlatform.findUnique({
      where: { platformCode },
    });
    if (!platform) {
      return NextResponse.json({ error: "Platform not found" }, { status: 404 });
    }

    const clientId = user.activeClientId || user.clientId;
    if (!clientId) {
      return NextResponse.json({ error: "No active client" }, { status: 400 });
    }

    const reqUrl = new URL(request.url);
    if (reqUrl.hostname === "0.0.0.0") reqUrl.hostname = "localhost";
    // Behind a proxy (Amplify/CloudFront) request.url holds the internal origin
    // (e.g. localhost:3000) — prefer the forwarded public host, then env config.
    const fwdHost = request.headers.get("x-forwarded-host");
    const appOrigin = fwdHost
      ? `${request.headers.get("x-forwarded-proto") || "https"}://${fwdHost}`
      : process.env.NEXT_PUBLIC_APP_URL || reqUrl.origin;
    const redirectUri =
      process.env[`${platform.platformCode.toUpperCase()}_CALLBACK_URL`] ||
      `${appOrigin}/api/v1/social/platforms/${platform.platformCode}/callback`;

    const envPrefix = platform.platformCode.toUpperCase();
    const appClientId =
      process.env[`${envPrefix}_APP_ID`] ||
      process.env[`${envPrefix}_CLIENT_KEY`] ||
      process.env[`${envPrefix}_API_KEY`];

    if (!appClientId) {
      return NextResponse.json(
        { error: `${platform.name} credentials not configured` },
        { status: 503 }
      );
    }

    // Build the state payload — include PKCE verifier when required
    const statePayload = {
      clientId,
      userId: user.id,
      platformId: platform.id,
      platformCode: platform.platformCode,
      createdAt: Date.now(), // Timestamp for expiry check in callback
    };

    const oauthConfig = platform.oauthConfig;
    const authUrl = new URL(oauthConfig.authUrl);

    if (PKCE_PLATFORMS.has(platform.platformCode)) {
      // PKCE plain method: code_challenge === verifier.
      // Verifier is embedded in the signed state so only our callback can retrieve it.
      const verifier = randomBytes(32).toString("base64url");
      statePayload.codeVerifier = verifier;
      authUrl.searchParams.set("code_challenge_method", "plain");
      authUrl.searchParams.set("code_challenge", verifier);
    }

    const state = signState(statePayload);

    authUrl.searchParams.set("client_id", appClientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    // leads_retrieval is required for the Meta lead-ads sync — appended for
    // Facebook regardless of the stored config so existing connections
    // re-authing pick it up automatically.
    const scopes = new Set(oauthConfig.scopes || []);
    if (platform.platformCode === "facebook") {
      scopes.add("leads_retrieval");
      // Meta NVC-2023: pages linked to a business portfolio are invisible in
      // /me/accounts unless the token carries business_management — without it
      // every business-owned page silently connects as zero accounts.
      scopes.add("business_management");
    }
    authUrl.searchParams.set("scope", [...scopes].join(" "));
    authUrl.searchParams.set("state", state);

    return NextResponse.json({ authUrl: authUrl.toString(), redirectUri, platform: platform.name });
  } catch (err) {
    console.error("[GET /api/v1/social/platforms/[platformCode]/oauth-url]", err);
    return NextResponse.json({ error: "Failed to generate OAuth URL" }, { status: 500 });
  }
});
