/**
 * crm-bridge.js
 * Bridges external lead sources (Form Builder, Appointments, Social Inbox)
 * into CRM contacts with deduplication and activity logging.
 *
 * Deduplication order (strongest first):
 *   1. externalRefs[connector] === externalId  (source-system identity)
 *   2. exact email match
 *   3. normalized phone match (last 10 digits — format-agnostic)
 */
import { prisma } from "@/lib/prisma";
import { fireCrmTrigger } from "@/lib/crm-workflows.js";
import { recomputeContactScore } from "@/lib/crm-scoring.js";

/** Normalize a phone number to its last 10 digits for format-agnostic matching. */
export function normalizePhone(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length < 7) return null;
  return digits.slice(-10);
}

/**
 * Find or create a CRM contact from an external source.
 * Deduplicates by email OR normalized phone within the client.
 */
async function findOrCreateContact({ clientId, email, firstName, lastName, phone, company, source, extra = {} }) {
  if (!clientId) return null;

  const phoneNormalized = normalizePhone(phone);
  const matchClauses = [];
  if (email) matchClauses.push({ email });
  if (phoneNormalized) matchClauses.push({ phoneNormalized });

  if (matchClauses.length > 0) {
    const existing = await prisma.wehowareCrmContact.findFirst({
      where: { clientId, OR: matchClauses },
      orderBy: { createdAt: "asc" },
    });
    if (existing) {
      const data = {
        firstName: firstName ?? existing.firstName,
        lastName: lastName ?? existing.lastName,
        phone: phone ?? existing.phone,
        company: company ?? existing.company,
        ...extra,
      };
      // Never blank out an existing email with a null incoming one, and
      // backfill phone normalization on rows written before it existed.
      if (existing.email && !email) data.email = existing.email;
      if (phoneNormalized && !existing.phoneNormalized) data.phoneNormalized = phoneNormalized;
      const updated = await prisma.wehowareCrmContact.update({
        where: { id: existing.id },
        data,
      });
      return { contact: updated, created: false };
    }
  }

  try {
    const contact = await prisma.wehowareCrmContact.create({
      data: {
        clientId,
        type: "Lead",
        status: "New",
        source,
        firstName: firstName ?? null,
        lastName: lastName ?? null,
        email: email ?? null,
        phone: phone ?? null,
        phoneNormalized,
        company: company ?? null,
        ...extra,
      },
    });
    return { contact, created: true };
  } catch (err) {
    // Lost a create race on the [clientId, email] unique key — reuse winner.
    if (err?.code === "P2002" && email) {
      const winner = await prisma.wehowareCrmContact.findFirst({ where: { clientId, email } });
      if (winner) return { contact: winner, created: false };
    }
    throw err;
  }
}

/**
 * Connector-grade upsert — the single entrypoint every data-source
 * connector (shopmonkey, ringcentral, webhook, future ones) normalizes into.
 *
 * Dedupe order: externalRefs[connector] identity → email → normalized phone.
 * Existing fields are never blanked out; empty incoming values enrich only
 * when the stored field is empty.
 *
 * Returns { contact, created, updated } or nulls when input is unusable.
 */
export async function upsertCrmContact({
  clientId,
  connector,
  externalId = null,
  email = null,
  phone = null,
  firstName = null,
  lastName = null,
  company = null,
  source = "Other",
  customFields = null,
  tags = null,
}) {
  if (!clientId) return { contact: null, created: false, updated: false };
  if (!email && !phone && !externalId) return { contact: null, created: false, updated: false };

  const cleanEmail = email ? String(email).toLowerCase().trim() : null;
  const phoneNormalized = normalizePhone(phone);

  // 1. source-system identity
  let existing = null;
  if (connector && externalId) {
    const candidates = await prisma.wehowareCrmContact.findMany({
      where: { clientId, externalRefs: { not: null } },
      select: { id: true, externalRefs: true },
      take: 5000,
    });
    const hit = candidates.find(
      (c) => c.externalRefs && String(c.externalRefs[connector] ?? "") === String(externalId)
    );
    if (hit) {
      existing = await prisma.wehowareCrmContact.findUnique({ where: { id: hit.id } });
    }
  }

  // 2./3. email or normalized phone
  if (!existing) {
    const matchClauses = [];
    if (cleanEmail) matchClauses.push({ email: cleanEmail });
    if (phoneNormalized) matchClauses.push({ phoneNormalized });
    if (matchClauses.length > 0) {
      existing = await prisma.wehowareCrmContact.findFirst({
        where: { clientId, OR: matchClauses },
        orderBy: { createdAt: "asc" },
      });
    }
  }

  if (existing) {
    const data = {};
    // enrich-only: fill empty fields, never overwrite existing data
    if (!existing.firstName && firstName) data.firstName = firstName;
    if (!existing.lastName && lastName) data.lastName = lastName;
    if (!existing.email && cleanEmail) data.email = cleanEmail;
    if (!existing.phone && phone) data.phone = phone;
    if (!existing.company && company) data.company = company;
    if (phoneNormalized && !existing.phoneNormalized) data.phoneNormalized = phoneNormalized;

    const refs = { ...(existing.externalRefs || {}) };
    if (connector && externalId && refs[connector] == null) {
      refs[connector] = String(externalId);
      data.externalRefs = refs;
    }
    if (customFields && typeof customFields === "object") {
      data.customFields = { ...(existing.customFields || {}), ...customFields };
    }
    if (Array.isArray(tags) && tags.length > 0) {
      const merged = new Set([...(Array.isArray(existing.tags) ? existing.tags : []), ...tags]);
      data.tags = [...merged];
    }

    if (Object.keys(data).length === 0) {
      return { contact: existing, created: false, updated: false };
    }
    const contact = await prisma.wehowareCrmContact.update({
      where: { id: existing.id },
      data,
    });
    return { contact, created: false, updated: true };
  }

  try {
    const contact = await prisma.wehowareCrmContact.create({
      data: {
        clientId,
        type: "Lead",
        status: "New",
        source,
        firstName,
        lastName,
        email: cleanEmail,
        phone,
        phoneNormalized,
        company,
        customFields: customFields ?? undefined,
        tags: tags ?? undefined,
        externalRefs: connector && externalId ? { [connector]: String(externalId) } : undefined,
      },
    });
    return { contact, created: true, updated: false };
  } catch (err) {
    if (err?.code === "P2002" && cleanEmail) {
      const winner = await prisma.wehowareCrmContact.findFirst({
        where: { clientId, email: cleanEmail },
      });
      if (winner) return { contact: winner, created: false, updated: false };
    }
    throw err;
  }
}

/**
 * Log a connector/brigde activity on a contact — thin wrapper kept here so
 * all CRM timeline writes share one shape.
 */
export async function logCrmActivity({ clientId, contactId, dealId = null, type, direction = "Inbound", title, description = null, completedAt = null, metadata = null }) {
  return prisma.wehowareCrmActivity.create({
    data: {
      clientId,
      contactId,
      dealId,
      type,
      direction,
      title,
      description,
      completedAt: completedAt ?? new Date(),
      metadata: metadata ?? undefined,
    },
  });
}

/**
 * Log an activity for a contact.
 */
async function logActivity({ clientId, contactId, type, direction, title, description, dealId = null }) {
  return prisma.wehowareCrmActivity.create({
    data: {
      clientId,
      contactId,
      dealId,
      type,
      direction,
      title,
      description,
      completedAt: new Date(),
    },
  });
}


/**
 * Post-bridge automation: refresh the contact score and fire workflow
 * triggers. Fire-and-log — automation must never break the bridge itself.
 */
async function afterBridge({ clientId, contact, created, triggerType, context = {} }) {
  if (!contact?.id) return;
  try {
    await recomputeContactScore(clientId, contact.id);
  } catch (err) {
    console.error("[crm-bridge] score recompute error:", err?.message || err);
  }
  try {
    if (created) {
      await fireCrmTrigger(clientId, "contact_created", { contact, source: contact.source, ...context });
    }
    if (triggerType) {
      await fireCrmTrigger(clientId, triggerType, { contact, source: contact.source, ...context });
    }
  } catch (err) {
    console.error("[crm-bridge] trigger dispatch error:", err?.message || err);
  }
}

/**
 * Bridge a Form Builder submission to a CRM contact.
 */
export async function bridgeFormSubmissionToCrm({ clientId, submissionId, formData, formTemplateId }) {
  try {
    const email = formData?.email || formData?.Email || null;
    const name = formData?.name || formData?.Name || formData?.full_name || null;
    const phone = formData?.phone || formData?.Phone || null;
    const company = formData?.company || formData?.Company || null;

    const nameParts = name ? name.trim().split(/\s+/) : [];
    const firstName = nameParts[0] || null;
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(" ") : null;

    const { contact, created } = await findOrCreateContact({
      clientId,
      email,
      firstName,
      lastName,
      phone,
      company,
      source: "FormBuilder",
      extra: {
        formSubmissionId: submissionId,
      },
    });

    if (contact) {
      await logActivity({
        clientId,
        contactId: contact.id,
        type: "FormBuilderSubmission",
        direction: "Inbound",
        title: `Form submission: ${formTemplateId || "Unknown form"}`,
        description: JSON.stringify(formData).slice(0, 2000),
      });
    }

    await afterBridge({
      clientId,
      contact,
      created,
      triggerType: "form_submitted",
      context: { activityType: "FormBuilderSubmission", formTemplateId },
    });

    return { contact, created };
  } catch (err) {
    console.error("[crm-bridge] bridgeFormSubmissionToCrm error:", err);
    return { contact: null, created: false, error: err.message };
  }
}

/**
 * Bridge an appointment booking to a CRM contact.
 */
export async function bridgeAppointmentToCrm({ clientId, appointmentId, guestName, guestEmail, guestPhone, scheduledAt, appointmentType }) {
  try {
    const nameParts = guestName ? guestName.trim().split(/\s+/) : [];
    const firstName = nameParts[0] || guestName;
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(" ") : null;

    const { contact, created } = await findOrCreateContact({
      clientId,
      email: guestEmail,
      firstName,
      lastName,
      phone: guestPhone,
      source: "Appointment",
      extra: {
        appointmentId,
      },
    });

    if (contact) {
      await logActivity({
        clientId,
        contactId: contact.id,
        type: "AppointmentBooked",
        direction: "Inbound",
        title: `Appointment booked: ${appointmentType || "General"}`,
        description: `Scheduled for ${scheduledAt ? new Date(scheduledAt).toISOString() : "unknown time"}`,
      });
    }

    await afterBridge({
      clientId,
      contact,
      created,
      triggerType: "appointment_booked",
      context: { activityType: "AppointmentBooked" },
    });

    return { contact, created };
  } catch (err) {
    console.error("[crm-bridge] bridgeAppointmentToCrm error:", err);
    return { contact: null, created: false, error: err.message };
  }
}

/**
 * Bridge a social inbox conversation to a CRM contact.
 * Called after social inbox sync discovers new conversations.
 */
export async function bridgeSocialConversationToCrm({ clientId, conversationId, platform, senderName, senderUsername, senderProfileUrl, messageContent }) {
  try {
    const nameParts = senderName ? senderName.trim().split(/\s+/) : [];
    const firstName = nameParts[0] || senderUsername || null;
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(" ") : null;

    // Social contacts may not have email — dedup by conversationId
    const existing = await prisma.wehowareCrmContact.findFirst({
      where: { clientId, socialInboxConversationId: conversationId },
    });

    if (existing) {
      await afterBridge({ clientId, contact: existing, created: false, triggerType: "social_message", context: { activityType: "SocialMessage" } });
      return { contact: existing, created: false };
    }

    const contact = await prisma.wehowareCrmContact.create({
      data: {
        clientId,
        type: "Lead",
        status: "New",
        source: "SocialMedia",
        firstName,
        lastName,
        socialPlatform: platform,
        socialProfiles: senderProfileUrl ? { url: senderProfileUrl, username: senderUsername } : { username: senderUsername },
        socialInboxConversationId: conversationId,
      },
    });

    await logActivity({
      clientId,
      contactId: contact.id,
      type: "SocialMessage",
      direction: "Inbound",
      title: `New ${platform} message from ${senderUsername || senderName || "unknown"}`,
      description: messageContent ? messageContent.slice(0, 2000) : null,
    });

    await afterBridge({ clientId, contact, created: true, triggerType: "social_message", context: { activityType: "SocialMessage" } });

    return { contact, created: true };
  } catch (err) {
    // Lost a create race with a concurrent bridge — reuse the winner's row.
    if (err?.code === "P2002") {
      const winner = await prisma.wehowareCrmContact.findFirst({
        where: { clientId, socialInboxConversationId: conversationId },
      });
      if (winner) return { contact: winner, created: false };
    }
    console.error("[crm-bridge] bridgeSocialConversationToCrm error:", err);
    return { contact: null, created: false, error: err.message };
  }
}

/**
 * Bridge a legacy inquiry to a CRM contact (for migration script).
 */
export async function bridgeInquiryToCrm({ clientId, name, email, phone, subject, message, serviceId, createdAt }) {
  try {
    const nameParts = name ? name.trim().split(/\s+/) : [];
    const firstName = nameParts[0] || name;
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(" ") : null;

    const { contact, created } = await findOrCreateContact({
      clientId,
      email,
      firstName,
      lastName,
      phone,
      source: "Website",
      extra: {
        inquirySubject: subject,
        inquiryMessage: message,
        inquiryServiceId: serviceId ?? null,
      },
    });

    await afterBridge({ clientId, contact, created, triggerType: null });

    return { contact, created };
  } catch (err) {
    console.error("[crm-bridge] bridgeInquiryToCrm error:", err);
    return { contact: null, created: false, error: err.message };
  }
}
