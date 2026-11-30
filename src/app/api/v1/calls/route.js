/**
 * /api/v1/calls
 *
 * GET — call tracking data for the active client: recent call events
 * (from the telephony provider), tel: click records, and a funnel
 * summary (calls, missed, qualified, attributed by channel).
 *
 * Query params: from, to (ISO dates), limit (default 100, max 500)
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";

const MAX_LIMIT = 500;

export const GET = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
  if (!clientId) {
    return NextResponse.json({ error: "No active client" }, { status: 400 });
  }

  const url = new URL(request.url);
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(url.searchParams.get("limit") || "100", 10)));
  const from = url.searchParams.get("from") ? new Date(url.searchParams.get("from")) : null;
  const to = url.searchParams.get("to") ? new Date(url.searchParams.get("to")) : null;

  const timeFilter = {};
  if (from && !Number.isNaN(from.getTime())) timeFilter.gte = from;
  if (to && !Number.isNaN(to.getTime())) timeFilter.lte = to;

  const callWhere = { clientId };
  if (Object.keys(timeFilter).length) callWhere.startTime = timeFilter;
  const clickWhere = { clientId };
  if (Object.keys(timeFilter).length) clickWhere.clickedAt = timeFilter;

  const [calls, callsTotal, clicks, missed, qualified, converted, revenue, bySource] = await Promise.all([
    prisma.wehowareCallEvent.findMany({
      where: callWhere,
      orderBy: { startTime: "desc" },
      take: limit,
      include: { matchedClick: { select: { landingPage: true, utmCampaign: true, utmTerm: true } } },
    }),
    prisma.wehowareCallEvent.count({ where: callWhere }),
    prisma.wehowareCallClick.count({ where: clickWhere }),
    prisma.wehowareCallEvent.count({ where: { ...callWhere, missedCall: true } }),
    prisma.wehowareCallEvent.count({ where: { ...callWhere, qualified: true } }),
    prisma.wehowareCallEvent.count({ where: { ...callWhere, converted: true } }),
    prisma.wehowareCallEvent.aggregate({ where: callWhere, _sum: { revenueCents: true } }),
    prisma.wehowareCallEvent.groupBy({
      by: ["attributedSource"],
      where: callWhere,
      _count: { _all: true },
    }),
  ]);

  return NextResponse.json({
    summary: {
      calls: callsTotal,
      telClicks: clicks,
      missed,
      qualified,
      converted,
      revenueCents: revenue._sum.revenueCents || 0,
      bySource: Object.fromEntries(bySource.map((s) => [s.attributedSource || "unprocessed", s._count._all])),
    },
    calls,
  });
  } catch (err) {
    console.error("[GET /api/v1/calls] error:", err);
    return NextResponse.json(
      { error: `Failed to load calls: ${String(err?.message || err).slice(0, 300)}` },
      { status: 500 }
    );
  }
});
