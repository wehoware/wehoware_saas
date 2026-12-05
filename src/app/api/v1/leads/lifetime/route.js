/**
 * GET /api/v1/leads/lifetime?phone=…&email=…
 * Auth: admin session (withAuth), client-scoped.
 *
 * Lifetime customer view — everything we know about one person across ALL
 * time, ignoring the dashboard's date-range filter. Lazy-loaded when a lead
 * row is expanded, so the main feed query stays lean.
 *
 * Identity matches the feed's grouping exactly: last-10 phone digits for
 * calls (inbound fromNumber / outbound toNumber), phone-or-email for forms.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";

// Line registry — keep in sync with /api/v1/leads. When the GBP second
// tracking number is provisioned it plugs in here too.
const LINE_CHANNELS = {
  "+14378364848": "gbp-offline",
  "+14375673838": "direct-line",
  // "+1GBPNUMBER": "gbp",
};

function last10(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  return digits.length < 7 ? null : digits.slice(-10);
}

function channelOf(call) {
  const mc = call.matchedClick;
  if (mc?.gclid) return "google-ads";
  if (/gbp|business.?profile/i.test(`${mc?.utmSource || ""} ${mc?.utmMedium || ""}`)) return "gbp";
  if (/google/i.test(mc?.utmSource || "")) return "google-ads";
  if (mc) return "web-click";
  return LINE_CHANNELS[call.toNumber] || "unknown";
}

const CHANNEL_LABELS = {
  "google-ads": "Google Ads",
  "web-click": "web click",
  "gbp-offline": "GBP / offline",
  gbp: "Google Business Profile",
  "direct-line": "direct line",
  unknown: "unknown",
};

export const GET = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    const url = new URL(request.url);
    const digits = last10(url.searchParams.get("phone"));
    const email = (url.searchParams.get("email") || "").toLowerCase().trim() || null;
    if (!digits && !email) return NextResponse.json({ error: "phone or email required" }, { status: 400 });

    // All interactions for this identity, all time. Phone matching uses
    // endsWith on the last-10 so +1/formatting variants collapse.
    const callWhere = digits
      ? { clientId, OR: [{ fromNumber: { endsWith: digits } }, { toNumber: { endsWith: digits } }] }
      : { clientId, id: "no-match" };
    const formWhere = {
      clientId,
      OR: [
        ...(digits ? [{ phone: { endsWith: digits } }] : []),
        ...(email ? [{ email: { equals: email } }] : []),
      ],
    };

    const [calls, forms] = await Promise.all([
      prisma.wehowareCallEvent.findMany({
        where: callWhere,
        orderBy: { startTime: "asc" },
        include: { matchedClick: { select: { gclid: true, utmSource: true, utmCampaign: true, utmMedium: true } } },
      }),
      prisma.wehowareLeadEvent.findMany({ where: formWhere, orderBy: { submittedAt: "asc" } }),
    ]);

    const inbound = calls.filter((c) => c.direction === "Inbound");
    const outbound = calls.filter((c) => c.direction === "Outbound");
    const missed = inbound.filter((c) => c.missedCall);

    // Revenue across DISTINCT ShopMonkey orders only — same honesty rule as the feed.
    const orders = new Map();
    for (const r of [...calls, ...forms]) {
      if (!r.converted) continue;
      const oid = r.shopmonkeyOrderId || `row:${r.id}`;
      if (!orders.has(oid)) orders.set(oid, r);
    }
    const revenueCents = [...orders.values()].reduce((s, r) => s + (r.revenueCents || 0), 0);
    const paidOrders = [...orders.values()].filter((r) => r.orderPaidAt).length;

    // First touch: earliest interaction carrying any attribution signal.
    const timeline = [
      ...calls.map((c) => ({ time: c.startTime, kind: "call", ref: c })),
      ...forms.map((f) => ({ time: f.submittedAt, kind: "form", ref: f })),
    ].sort((a, b) => new Date(a.time) - new Date(b.time));
    const first = timeline[0] || null;
    const lastInteraction = timeline.length ? timeline[timeline.length - 1].time : null;

    let firstTouch = null;
    if (first) {
      if (first.kind === "call") {
        const ch = channelOf(first.ref);
        firstTouch = {
          time: first.time,
          channel: ch,
          channelLabel: CHANNEL_LABELS[ch],
          campaign: first.ref.matchedClick?.utmCampaign || null,
          keyword: first.ref.matchedClick?.utmTerm || null,
        };
      } else {
        firstTouch = {
          time: first.time,
          channel: first.ref.attributedSource || "form",
          channelLabel: first.ref.attributedSource?.startsWith("utm") ? "web campaign" : "website form",
          campaign: first.ref.utmCampaign || null,
          keyword: first.ref.utmTerm || null,
        };
      }
    }

    // AI quality stats across every analyzed call with this person.
    const analyzedCalls = calls.filter((c) => c.aiAnalyzedAt && c.aiDetails?.score != null);
    const scores = analyzedCalls.map((c) => c.aiDetails.score);
    const aiStats = scores.length
      ? {
          avgScore: Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10,
          lowestScore: Math.min(...scores),
          analyzedCount: scores.length,
        }
      : null;

    return NextResponse.json({
      customerSince: first?.time || null,
      lastInteraction,
      counts: {
        callsIn: inbound.length,
        callsOut: outbound.length,
        missed: missed.length,
        forms: forms.length,
        totalInteractions: timeline.length,
      },
      ordersCount: orders.size,
      paidOrders,
      revenueCents,
      firstTouch,
      aiStats,
    });
  } catch (err) {
    console.error("[GET /api/v1/leads/lifetime] error:", err);
    return NextResponse.json({ error: "Failed to load lifetime view" }, { status: 500 });
  }
});
