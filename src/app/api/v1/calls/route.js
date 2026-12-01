/**
 * /api/v1/calls
 *
 * GET — call tracking data for the active client: recent call events
 * (from the telephony provider), tel: click records, and a funnel
 * summary (calls, missed, qualified, attributed by channel).
 *
 * Query params:
 *   from, to     — ISO dates (range on call startTime / click clickedAt)
 *   limit        — page size (default 100, max 500)
 *   page         — 1-based page number (default 1)
 *   direction    — "Inbound" | "Outbound"
 *   status       — "answered" | "missed"
 *   flag         — "qualified" | "converted"
 *   source       — attributedSource value; "pending" = unattributed, "utm" = any utm:*
 *   q            — search caller name / from / to number (substring)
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
    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
    const from = url.searchParams.get("from") ? new Date(url.searchParams.get("from")) : null;
    const to = url.searchParams.get("to") ? new Date(url.searchParams.get("to")) : null;

    const timeFilter = {};
    if (from && !Number.isNaN(from.getTime())) timeFilter.gte = from;
    if (to && !Number.isNaN(to.getTime())) timeFilter.lte = to;

    const callWhere = { clientId };
    if (Object.keys(timeFilter).length) callWhere.startTime = timeFilter;
    const clickWhere = { clientId };
    if (Object.keys(timeFilter).length) clickWhere.clickedAt = timeFilter;

    const direction = url.searchParams.get("direction");
    if (direction === "Inbound" || direction === "Outbound") callWhere.direction = direction;

    const status = url.searchParams.get("status");
    if (status === "answered") callWhere.missedCall = false;
    if (status === "missed") callWhere.missedCall = true;

    const flag = url.searchParams.get("flag");
    if (flag === "qualified") callWhere.qualified = true;
    if (flag === "converted") callWhere.converted = true;

    const source = url.searchParams.get("source");
    if (source === "pending") callWhere.attributedSource = null;
    else if (source === "utm") callWhere.attributedSource = { startsWith: "utm:" };
    else if (source) callWhere.attributedSource = source;

    const q = (url.searchParams.get("q") || "").trim();
    if (q) {
      callWhere.OR = [
        { fromNumber: { contains: q } },
        { toNumber: { contains: q } },
        { callerName: { contains: q } },
      ];
    }

    const [calls, callsTotal, clicks, missed, qualified, converted, revenue, bySource] = await Promise.all([
      prisma.wehowareCallEvent.findMany({
        where: callWhere,
        orderBy: { startTime: "desc" },
        take: limit,
        skip: (page - 1) * limit,
        include: {
          matchedClick: {
            select: {
              clickedAt: true,
              landingPage: true,
              referrer: true,
              href: true,
              gclid: true,
              utmSource: true,
              utmMedium: true,
              utmCampaign: true,
              utmTerm: true,
              utmContent: true,
            },
          },
        },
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
      page,
      limit,
      total: callsTotal,
    });
  } catch (err) {
    console.error("[GET /api/v1/calls] error:", err);
    return NextResponse.json(
      { error: `Failed to load calls: ${String(err?.message || err).slice(0, 300)}` },
      { status: 500 }
    );
  }
});
