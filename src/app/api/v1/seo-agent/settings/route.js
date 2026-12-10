/**
 * GET/PUT /api/v1/seo-agent/settings — per-client SEO agent automation settings.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { getAgentSettings, upsertAgentSettings } from "@/lib/seo-agent/settings";

function clientOr400(request) {
  const clientId = request.user?.activeClientId;
  if (!clientId) {
    return { error: NextResponse.json({ error: "Active client context required" }, { status: 400 }) };
  }
  return { clientId };
}

export const GET = withAuth(async (request) => {
  const { clientId, error } = clientOr400(request);
  if (error) return error;
  const settings = await getAgentSettings(clientId);
  return NextResponse.json({ settings });
}, { allowedRoles: ["admin", "employee"] });

export const PUT = withAuth(async (request) => {
  const { clientId, error } = clientOr400(request);
  if (error) return error;
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const row = await upsertAgentSettings(clientId, body || {});
  const settings = await getAgentSettings(clientId);
  return NextResponse.json({ settings, saved: Boolean(row) });
}, { allowedRoles: ["admin"] });
