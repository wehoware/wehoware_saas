/**
 * /api/v1/crm/campaigns/[id]
 * GET — campaign detail with live counters
 * PUT — edit a draft campaign (recipients re-expand on save)
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../utils/auth-middleware";
import { expandCampaignRecipients } from "@/lib/crm-campaigns.js";

function resolveClientId(user) {
  if (user.role === "client") return user.clientId ?? null;
  if (["employee", "admin"].includes(user.role)) return user.activeClientId ?? null;
  return null;
}

function serialize(c) {
  return {
    id: c.id,
    name: c.name,
    channel: c.channel,
    subject: c.subject,
    body_html: c.bodyHtml,
    from_name: c.fromName,
    list_id: c.listId,
    status: c.status,
    scheduled_at: c.scheduledAt,
    sent_at: c.sentAt,
    total_recipients: c.totalRecipients,
    sent_count: c.sentCount,
    failed_count: c.failedCount,
    created_at: c.createdAt,
  };
}

export const GET = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const campaign = await prisma.wehowareCrmCampaign.findFirst({
      where: { id, clientId, active: true },
    });
    if (!campaign) return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
    return NextResponse.json({ data: serialize(campaign) });
  } catch (err) {
    console.error("[GET /api/v1/crm/campaigns/[id]]", err);
    return NextResponse.json({ error: "Failed to load campaign" }, { status: 500 });
  }
}, { allowedRoles: ["client", "employee", "admin"] });

export const PUT = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const campaign = await prisma.wehowareCrmCampaign.findFirst({
      where: { id, clientId, active: true },
    });
    if (!campaign) return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
    if (!["draft", "scheduled"].includes(campaign.status)) {
      return NextResponse.json({ error: "Only draft or scheduled campaigns can be edited" }, { status: 400 });
    }

    const body = await request.json();
    const data = {};
    if (body.name !== undefined) data.name = String(body.name).trim();
    if (body.subject !== undefined) data.subject = body.subject;
    if (body.body_html !== undefined) data.bodyHtml = body.body_html;
    if (body.from_name !== undefined) data.fromName = body.from_name || null;
    if (body.list_id !== undefined) {
      const list = await prisma.wehowareCrmContactList.findFirst({
        where: { id: body.list_id, clientId, active: true },
      });
      if (!list) return NextResponse.json({ error: "Target list not found" }, { status: 404 });
      data.listId = body.list_id;
    }
    if (body.scheduled_at !== undefined && campaign.status === "scheduled") {
      data.scheduledAt = body.scheduled_at ? new Date(body.scheduled_at) : null;
    }

    const updated = await prisma.wehowareCrmCampaign.update({ where: { id }, data });
    if (data.listId) {
      try {
        await expandCampaignRecipients(id);
      } catch (err) {
        console.error("[PUT /api/v1/crm/campaigns/[id]] expansion warning:", err?.message || err);
      }
    }
    const fresh = await prisma.wehowareCrmCampaign.findUnique({ where: { id } });
    return NextResponse.json({ data: serialize(fresh) });
  } catch (err) {
    console.error("[PUT /api/v1/crm/campaigns/[id]]", err);
    return NextResponse.json({ error: "Failed to update campaign" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
