/**
 * POST /api/v1/crm/data-sources/[id]/sync — trigger a manual sync now.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../../utils/auth-middleware";
import { runCrmSyncForIntegration } from "@/lib/crm-sync.js";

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

    const result = await runCrmSyncForIntegration(integration, { trigger: "manual" });
    return NextResponse.json({ data: result }, { status: result.ok ? 200 : 502 });
  } catch (err) {
    console.error("[POST /api/v1/crm/data-sources/[id]/sync]", err);
    return NextResponse.json({ error: "Sync failed" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
