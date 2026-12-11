/**
 * GET /api/v1/crm/campaigns/[id]/recipients — delivery detail per contact.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../../utils/auth-middleware";

function resolveClientId(user) {
  if (user.role === "client") return user.clientId ?? null;
  if (["employee", "admin"].includes(user.role)) return user.activeClientId ?? null;
  return null;
}

export const GET = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const campaign = await prisma.wehowareCrmCampaign.findFirst({
      where: { id, clientId },
      select: { id: true },
    });
    if (!campaign) return NextResponse.json({ error: "Campaign not found" }, { status: 404 });

    const recipients = await prisma.wehowareCrmCampaignRecipient.findMany({
      where: { campaignId: id },
      orderBy: { createdAt: "asc" },
      take: 1000,
      include: {
        contact: { select: { id: true, firstName: true, lastName: true, email: true } },
      },
    });

    return NextResponse.json({
      data: recipients.map((r) => ({
        id: r.id,
        email: r.email,
        status: r.status,
        error: r.error,
        sent_at: r.sentAt,
        contact_name: r.contact
          ? [r.contact.firstName, r.contact.lastName].filter(Boolean).join(" ") || r.contact.email
          : null,
      })),
    });
  } catch (err) {
    console.error("[GET /api/v1/crm/campaigns/[id]/recipients]", err);
    return NextResponse.json({ error: "Failed to load recipients" }, { status: 500 });
  }
}, { allowedRoles: ["client", "employee", "admin"] });
