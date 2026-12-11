/**
 * POST /api/v1/crm/data-sources/[id]/test — verify the source connection
 * with the stored (or just-submitted) credentials.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../../utils/auth-middleware";
import { getConnector, connectorTypeForIntegration } from "@/lib/crm-connectors/index.js";

function resolveClientId(user) {
  if (user.role === "client") return user.clientId ?? null;
  if (["employee", "admin"].includes(user.role)) return user.activeClientId ?? null;
  return null;
}

export const POST = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const integration = await prisma.wehowareIntegration.findFirst({
      where: { id, clientId },
      include: { provider: { select: { name: true } } },
    });
    if (!integration) return NextResponse.json({ error: "Data source not found" }, { status: 404 });

    const connectorType = connectorTypeForIntegration(integration);
    const connector = connectorType ? getConnector(connectorType) : null;
    if (!connector || typeof connector.testConnection !== "function") {
      return NextResponse.json({ error: "This data source does not support connection testing" }, { status: 400 });
    }

    // Allow testing candidate credentials before saving them.
    let candidate = integration;
    try {
      const body = await request.json();
      if (body?.credentials) {
        candidate = {
          ...integration,
          apiKey: body.credentials.apiKey ?? integration.apiKey,
          apiSecret: body.credentials.apiSecret ?? integration.apiSecret,
          accessToken: body.credentials.accessToken ?? integration.accessToken,
        };
      }
    } catch {
      // no body — test stored credentials
    }

    const result = await connector.testConnection(candidate);
    return NextResponse.json({ data: result }, { status: result.ok ? 200 : 502 });
  } catch (err) {
    console.error("[POST /api/v1/crm/data-sources/[id]/test]", err);
    return NextResponse.json({ error: "Connection test failed" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
