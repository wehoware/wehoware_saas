/**
 * POST /api/v1/crm/campaigns/[id]/send — launch a draft campaign now.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../../utils/auth-middleware";
import { launchCampaign, processCampaignBatch } from "@/lib/crm-campaigns.js";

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

    const campaign = await prisma.wehowareCrmCampaign.findFirst({
      where: { id, clientId, active: true },
    });
    if (!campaign) return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
    if (!["draft", "scheduled"].includes(campaign.status)) {
      return NextResponse.json({ error: `Campaign is already ${campaign.status}` }, { status: 400 });
    }

    const { expansion } = await launchCampaign(id);
    // Process the first batch inline so the user sees immediate movement;
    // the cron picks up the rest.
    const batch = await processCampaignBatch(id);

    return NextResponse.json({ data: { expansion, batch } });
  } catch (err) {
    console.error("[POST /api/v1/crm/campaigns/[id]/send]", err);
    return NextResponse.json({ error: "Failed to send campaign" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
