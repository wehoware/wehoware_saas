/**
 * /api/v1/crm/campaigns
 * GET  — list campaigns with progress counters
 * POST — create a campaign (draft, scheduled, or send-now)
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { launchCampaign, expandCampaignRecipients } from "@/lib/crm-campaigns.js";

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

export const GET = withAuth(async (request) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    if (!clientId) return NextResponse.json({ error: "Active client context required" }, { status: 400 });

    const campaigns = await prisma.wehowareCrmCampaign.findMany({
      where: { clientId, active: true },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    return NextResponse.json({ data: campaigns.map(serialize) });
  } catch (err) {
    console.error("[GET /api/v1/crm/campaigns]", err);
    return NextResponse.json({ error: "Failed to load campaigns" }, { status: 500 });
  }
}, { allowedRoles: ["client", "employee", "admin"] });

export const POST = withAuth(async (request) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    if (!clientId) return NextResponse.json({ error: "Active client context required" }, { status: 400 });

    const body = await request.json();
    if (!body?.name?.trim()) return NextResponse.json({ error: "name is required" }, { status: 400 });
    if (!body?.subject?.trim()) return NextResponse.json({ error: "subject is required" }, { status: 400 });
    if (!body?.body_html?.trim()) return NextResponse.json({ error: "body_html is required" }, { status: 400 });
    if (!body?.list_id) return NextResponse.json({ error: "list_id is required" }, { status: 400 });

    const list = await prisma.wehowareCrmContactList.findFirst({
      where: { id: body.list_id, clientId, active: true },
    });
    if (!list) return NextResponse.json({ error: "Target list not found" }, { status: 404 });

    const mode = body.mode || "draft"; // draft | scheduled | send_now
    if (mode === "scheduled" && !body.scheduled_at) {
      return NextResponse.json({ error: "scheduled_at is required for scheduled campaigns" }, { status: 400 });
    }

    const campaign = await prisma.wehowareCrmCampaign.create({
      data: {
        clientId,
        name: body.name.trim(),
        channel: "email",
        subject: body.subject,
        bodyHtml: body.body_html,
        fromName: body.from_name || null,
        listId: body.list_id,
        status: mode === "scheduled" ? "scheduled" : "draft",
        scheduledAt: mode === "scheduled" ? new Date(body.scheduled_at) : null,
        createdBy: user.id,
      },
    });

    if (mode === "send_now") {
      await launchCampaign(campaign.id);
      const fresh = await prisma.wehowareCrmCampaign.findUnique({ where: { id: campaign.id } });
      return NextResponse.json({ data: serialize(fresh) }, { status: 201 });
    }

    // Pre-expand for drafts too so the recipient estimate is real immediately.
    try {
      await expandCampaignRecipients(campaign.id);
    } catch (err) {
      console.error("[POST /api/v1/crm/campaigns] expansion warning:", err?.message || err);
    }
    const fresh = await prisma.wehowareCrmCampaign.findUnique({ where: { id: campaign.id } });
    return NextResponse.json({ data: serialize(fresh) }, { status: 201 });
  } catch (err) {
    console.error("[POST /api/v1/crm/campaigns]", err);
    return NextResponse.json({ error: "Failed to create campaign" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
