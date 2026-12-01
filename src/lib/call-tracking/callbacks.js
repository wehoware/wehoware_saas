/**
 * call-tracking/callbacks.js
 *
 * Speed-to-lead metric: matches each form lead (wehoware_lead_events) to the
 * FIRST outbound call from the shop to that lead's phone number, using the
 * RingCentral call events already in wehoware_call_events. Runs entirely on
 * local DB rows — no provider API calls.
 *
 * Fills callbackAt + callbackDurationSec on the lead. Once set, the field is
 * never recomputed — the first callback is the one that matters for
 * speed-to-lead reporting.
 */
import { prisma } from "@/lib/prisma";

const MAX_CALLBACK_GAP_MS = 7 * 24 * 60 * 60 * 1000; // a callback >7d later isn't "speed to lead"

function last10(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length < 7) return null;
  return digits.slice(-10);
}

export async function matchCallbackTimes(clientId) {
  const leads = await prisma.wehowareLeadEvent.findMany({
    where: { clientId, callbackAt: null, phone: { not: null } },
    orderBy: { submittedAt: "asc" },
    take: 300,
    select: { id: true, phone: true, submittedAt: true },
  });
  if (leads.length === 0) return { processed: 0, matched: 0 };

  // Group by normalized phone so each unique caller costs one query.
  const byPhone = new Map();
  for (const lead of leads) {
    const digits = last10(lead.phone);
    if (!digits) continue;
    if (!byPhone.has(digits)) byPhone.set(digits, []);
    byPhone.get(digits).push(lead);
  }

  let matched = 0;

  for (const [digits, phoneLeads] of byPhone) {
    const earliest = phoneLeads[0].submittedAt;
    // Outbound calls to this number after the earliest lead — like numbers
    // stored with country code; match on suffix via endsWith.
    const outbound = await prisma.wehowareCallEvent.findMany({
      where: {
        clientId,
        direction: "Outbound",
        toNumber: { endsWith: digits },
        startTime: { gte: earliest },
      },
      orderBy: { startTime: "asc" },
      take: 50,
      select: { startTime: true, durationSec: true },
    });
    if (outbound.length === 0) continue;

    for (const lead of phoneLeads) {
      const cb = outbound.find(
        (c) => c.startTime >= lead.submittedAt && c.startTime - lead.submittedAt <= MAX_CALLBACK_GAP_MS
      );
      if (!cb) continue;
      await prisma.wehowareLeadEvent.update({
        where: { id: lead.id },
        data: { callbackAt: cb.startTime, callbackDurationSec: cb.durationSec ?? null },
      });
      matched += 1;
    }
  }

  return { processed: leads.length, matched };
}
