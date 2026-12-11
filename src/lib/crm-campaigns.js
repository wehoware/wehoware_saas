/**
 * crm-campaigns.js
 *
 * Email campaign engine. A campaign targets a static or smart list; when it
 * launches, recipients are materialized once (deduped, email-bearing contacts
 * only) and then sent in small batches by the crm-campaign-dispatch cron or
 * the "send now" endpoint — both share processCampaignBatch, so throttling
 * and retry semantics are identical either way.
 *
 * Personalization tokens in subject/body: {{firstName}}, {{lastName}},
 * {{name}}, {{email}}, {{company}}.
 *
 * Deliverability honesty: sending uses the platform SES transport. When SES
 * credentials are not configured the mailer runs in log mode — campaigns
 * still complete end-to-end and every send is auditable in email logs.
 */
import { prisma } from "@/lib/prisma";
import { sendEmail } from "@/lib/email/ses";
import { resolveListContacts } from "@/lib/crm-smartlists.js";

const BATCH_SIZE = 25;

export function personalize(text, contact) {
  if (!text) return text;
  const firstName = contact.firstName || "";
  const lastName = contact.lastName || "";
  const name = [firstName, lastName].filter(Boolean).join(" ") || contact.email || "";
  return String(text)
    .replaceAll("{{firstName}}", firstName)
    .replaceAll("{{lastName}}", lastName)
    .replaceAll("{{name}}", name)
    .replaceAll("{{email}}", contact.email || "")
    .replaceAll("{{company}}", contact.company || "");
}

/**
 * Materialize recipients for a campaign from its target list. Idempotent —
 * the [campaignId, contactId] unique key makes re-runs safe. Returns counts.
 */
export async function expandCampaignRecipients(campaignId) {
  const campaign = await prisma.wehowareCrmCampaign.findUnique({ where: { id: campaignId } });
  if (!campaign) throw new Error("campaign not found");
  if (!campaign.listId) throw new Error("campaign has no target list");

  const list = await prisma.wehowareCrmContactList.findFirst({
    where: { id: campaign.listId, clientId: campaign.clientId },
  });
  if (!list) throw new Error("target list not found");

  const contacts = await resolveListContacts(list);
  const emailable = contacts.filter((c) => c.email && c.email.includes("@"));

  const existingRecipients = await prisma.wehowareCrmCampaignRecipient.findMany({
    where: { campaignId: campaign.id },
    select: { contactId: true },
  });
  const alreadyIn = new Set(existingRecipients.map((r) => r.contactId));

  let created = 0;
  for (const contact of emailable) {
    if (alreadyIn.has(contact.id)) continue;
    try {
      await prisma.wehowareCrmCampaignRecipient.create({
        data: {
          campaignId: campaign.id,
          contactId: contact.id,
          clientId: campaign.clientId,
          email: contact.email,
        },
      });
      created += 1;
    } catch (err) {
      if (err?.code !== "P2002") throw err; // duplicates are expected on re-expansion
    }
  }

  const total = await prisma.wehowareCrmCampaignRecipient.count({
    where: { campaignId: campaign.id },
  });
  await prisma.wehowareCrmCampaign.update({
    where: { id: campaign.id },
    data: { totalRecipients: total },
  });

  return { listContacts: contacts.length, emailable: emailable.length, newRecipients: created, totalRecipients: total };
}

/**
 * Launch a draft/scheduled campaign: expand recipients and flip to sending.
 * "Send now" passes fireImmediately; scheduled ones rely on the cron.
 */
export async function launchCampaign(campaignId) {
  const expansion = await expandCampaignRecipients(campaignId);
  const campaign = await prisma.wehowareCrmCampaign.update({
    where: { id: campaignId },
    data: { status: "sending" },
  });
  return { campaign, expansion };
}

/**
 * Process one batch of pending recipients for a campaign. Returns when the
 * campaign is fully sent (status → sent) or how many remain.
 */
export async function processCampaignBatch(campaignId, batchSize = BATCH_SIZE) {
  const campaign = await prisma.wehowareCrmCampaign.findUnique({ where: { id: campaignId } });
  if (!campaign) throw new Error("campaign not found");
  if (campaign.status !== "sending") return { status: campaign.status, processed: 0 };

  const pending = await prisma.wehowareCrmCampaignRecipient.findMany({
    where: { campaignId, status: "pending" },
    orderBy: { createdAt: "asc" },
    take: batchSize,
  });
  if (pending.length === 0) {
    const failed = await prisma.wehowareCrmCampaignRecipient.count({
      where: { campaignId, status: "failed" },
    });
    await prisma.wehowareCrmCampaign.update({
      where: { id: campaignId },
      data: { status: "sent", sentAt: new Date(), failedCount: failed },
    });
    return { status: "sent", processed: 0 };
  }

  let sent = 0;
  let failed = 0;

  for (const recipient of pending) {
    const contact = await prisma.wehowareCrmContact.findUnique({ where: { id: recipient.contactId } });
    if (!contact || !contact.active) {
      await prisma.wehowareCrmCampaignRecipient.update({
        where: { id: recipient.id },
        data: { status: "skipped", error: "contact missing or inactive" },
      });
      continue;
    }

    try {
      await sendEmail({
        clientId: campaign.clientId,
        to: recipient.email,
        template: "crm.campaign",
        context: {
          subject: personalize(campaign.subject, contact),
          bodyHtml: personalize(campaign.bodyHtml, contact),
          footer: personalize(campaign.fromName, contact)
            ? `Sent by ${personalize(campaign.fromName, contact)} via Wehoware.`
            : undefined,
        },
      });
      await prisma.wehowareCrmCampaignRecipient.update({
        where: { id: recipient.id },
        data: { status: "sent", sentAt: new Date() },
      });
      sent += 1;

      // Timeline entry — the campaign send is part of the contact's story.
      await prisma.wehowareCrmActivity.create({
        data: {
          clientId: campaign.clientId,
          contactId: contact.id,
          type: "Email",
          direction: "Outbound",
          title: `Campaign: ${campaign.name}`,
          description: `Subject: ${personalize(campaign.subject, contact)}`.slice(0, 500),
          completedAt: new Date(),
        },
      });
    } catch (err) {
      await prisma.wehowareCrmCampaignRecipient.update({
        where: { id: recipient.id },
        data: { status: "failed", error: String(err?.message || err).slice(0, 500) },
      });
      failed += 1;
    }
  }

  // Keep running totals honest after every batch.
  const [sentTotal, failedTotal, remaining] = await Promise.all([
    prisma.wehowareCrmCampaignRecipient.count({ where: { campaignId, status: "sent" } }),
    prisma.wehowareCrmCampaignRecipient.count({ where: { campaignId, status: "failed" } }),
    prisma.wehowareCrmCampaignRecipient.count({ where: { campaignId, status: "pending" } }),
  ]);
  await prisma.wehowareCrmCampaign.update({
    where: { id: campaignId },
    data: {
      sentCount: sentTotal,
      failedCount: failedTotal,
      ...(remaining === 0 ? { status: "sent", sentAt: new Date() } : {}),
    },
  });

  return { status: remaining === 0 ? "sent" : "sending", processed: pending.length, sent, failed, remaining };
}

/**
 * Cron entrypoint: advance every campaign that is due — scheduled ones whose
 * time arrived plus anything mid-send.
 */
export async function runCrmCampaignDispatch() {
  const now = new Date();
  const campaigns = await prisma.wehowareCrmCampaign.findMany({
    where: {
      active: true,
      OR: [
        { status: "sending" },
        { status: "scheduled", scheduledAt: { lte: now } },
      ],
    },
    take: 20,
  });

  const results = [];
  for (const campaign of campaigns) {
    try {
      if (campaign.status === "scheduled") {
        await launchCampaign(campaign.id);
      }
      const batch = await processCampaignBatch(campaign.id);
      results.push({ campaignId: campaign.id, name: campaign.name, ...batch });
    } catch (err) {
      console.error(`[crm-campaigns] dispatch failed for ${campaign.id}:`, err?.message || err);
      results.push({ campaignId: campaign.id, error: String(err?.message || err).slice(0, 300) });
    }
  }

  return { campaignsProcessed: results.length, results };
}
