/**
 * crm-scoring.js
 *
 * Deterministic lead scoring. The displayed score is:
 *
 *   score = computedBase(contact, engagement) + scoreAdjustment
 *
 * computedBase is derived purely from current state — source quality,
 * lifecycle status, contact-data completeness, and engagement depth — so it
 * can be recomputed at any time without drift. scoreAdjustment is the
 * escape valve for manual or workflow-driven nudges and survives recompute.
 *
 * Per-client weight overrides live in wehoware_settings
 * (settingKey "crm_scoring_weights", JSON) — every tenant can tune without
 * code changes, defaults are sane for service businesses.
 */
import { prisma } from "@/lib/prisma";

export const DEFAULT_SCORING = {
  source: {
    FormBuilder: 15,
    Appointment: 20,
    PhoneCall: 10,
    Website: 5,
    SocialMedia: 8,
    Referral: 15,
    Email: 8,
    Manual: 5,
    Event: 10,
    Other: 3,
  },
  status: {
    New: 0,
    Contacted: 10,
    Qualified: 25,
    Unqualified: -10,
    Converted: 50,
  },
  completeness: {
    email: 5,
    phone: 5,
    company: 3,
  },
  engagement: {
    perActivity: 2,
    activityCap: 10,
    perDeal: 10,
    dealCap: 3,
  },
};

/** Merge per-client overrides over the defaults (shallow per section). */
export async function scoringWeightsForClient(clientId) {
  try {
    const row = await prisma.wehowareSetting.findFirst({
      where: { clientId, settingKey: "crm_scoring_weights" },
    });
    if (!row?.settingValue) return DEFAULT_SCORING;
    const overrides = JSON.parse(row.settingValue);
    return {
      source: { ...DEFAULT_SCORING.source, ...(overrides.source || {}) },
      status: { ...DEFAULT_SCORING.status, ...(overrides.status || {}) },
      completeness: { ...DEFAULT_SCORING.completeness, ...(overrides.completeness || {}) },
      engagement: { ...DEFAULT_SCORING.engagement, ...(overrides.engagement || {}) },
    };
  } catch {
    return DEFAULT_SCORING;
  }
}

/** Pure computation — testable without a database. */
export function computeBaseScore({ contact, activityCount = 0, dealCount = 0 }, weights = DEFAULT_SCORING) {
  let score = 0;
  score += weights.source[contact.source] ?? weights.source.Other;
  score += weights.status[contact.status] ?? 0;
  if (contact.email) score += weights.completeness.email;
  if (contact.phone) score += weights.completeness.phone;
  if (contact.company) score += weights.completeness.company;
  score += Math.min(activityCount, weights.engagement.activityCap) * weights.engagement.perActivity;
  score += Math.min(dealCount, weights.engagement.dealCap) * weights.engagement.perDeal;
  return Math.max(0, score);
}

/**
 * Recompute one contact's score from live state. Writes only when the total
 * actually changed — keeps updatedAt meaningful.
 */
export async function recomputeContactScore(clientId, contactId) {
  const contact = await prisma.wehowareCrmContact.findFirst({
    where: { id: contactId, clientId },
  });
  if (!contact) return null;

  const [activityCount, dealCount, weights] = await Promise.all([
    prisma.wehowareCrmActivity.count({ where: { contactId, active: true } }),
    prisma.wehowareCrmDeal.count({ where: { contactId, active: true } }),
    scoringWeightsForClient(clientId),
  ]);

  const base = computeBaseScore({ contact, activityCount, dealCount }, weights);
  const total = Math.max(0, base + (contact.scoreAdjustment || 0));

  if (total !== contact.score) {
    await prisma.wehowareCrmContact.update({
      where: { id: contact.id },
      data: { score: total },
    });
  }
  return { contactId, base, adjustment: contact.scoreAdjustment || 0, score: total };
}

/**
 * Bulk recompute for a whole client — used by the "Recalculate scores"
 * button and after weight changes. Batched to stay memory-flat.
 */
export async function recomputeClientScores(clientId) {
  const contacts = await prisma.wehowareCrmContact.findMany({
    where: { clientId, active: true },
    select: { id: true },
    take: 5000,
  });
  let recomputed = 0;
  for (const c of contacts) {
    try {
      await recomputeContactScore(clientId, c.id);
      recomputed += 1;
    } catch (err) {
      console.error(`[crm-scoring] recompute failed for ${c.id}:`, err?.message || err);
    }
  }
  return { recomputed, total: contacts.length };
}
