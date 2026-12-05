/**
 * GET /api/v1/ads/campaigns?from=&to=
 * Auth: admin session (withAuth), client-scoped.
 *
 * Campaign performance truth — Google's spend/click data joined with OUR
 * lead attribution (matched clicks carry utmCampaign), so every campaign
 * shows not just what it cost but what it produced: leads and revenue.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";

export const GET = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    const url = new URL(request.url);
    const to = url.searchParams.get("to") ? new Date(url.searchParams.get("to")) : new Date();
    const from = url.searchParams.get("from") ? new Date(url.searchParams.get("from")) : new Date(Date.now() - 30 * 86400000);

    const campaigns = await prisma.wehowareAdsCampaign.findMany({
      where: { clientId },
      include: { dailyMetrics: { where: { date: { gte: from, lte: to } } } },
      orderBy: { name: "asc" },
    });

    // Our side: clicks with campaign attribution in the same window
    const clicks = await prisma.wehowareCallClick.findMany({
      where: { clientId, clickedAt: { gte: from, lte: to }, utmCampaign: { not: null } },
      select: { utmCampaign: true, gclid: true },
    });
    // Leads: calls whose matched click belongs to a campaign + revenue
    const calls = await prisma.wehowareCallEvent.findMany({
      where: { clientId, startTime: { gte: from, lte: to }, matchedClick: { utmCampaign: { not: null } } },
      select: {
        converted: true, revenueCents: true,
        matchedClick: { select: { utmCampaign: true } },
      },
    });

    const norm = (s) => (s || "").toLowerCase().trim();
    const leadsByCampaign = {};
    const revenueByCampaign = {};
    const seenLeads = new Set();
    for (const c of calls) {
      const camp = norm(c.matchedClick?.utmCampaign);
      if (!camp) continue;
      if (!seenLeads.has(c.id + camp)) {
        leadsByCampaign[camp] = (leadsByCampaign[camp] || 0) + 1;
        seenLeads.add(c.id + camp);
      }
      if (c.converted) revenueByCampaign[camp] = (revenueByCampaign[camp] || 0) + (c.revenueCents || 0);
    }

    const result = campaigns.map((c) => {
      const spend = c.dailyMetrics.reduce((s, d) => s + Number(d.costMicros), 0) / 1e6;
      const impressions = c.dailyMetrics.reduce((s, d) => s + d.impressions, 0);
      const clickCount = c.dailyMetrics.reduce((s, d) => s + d.clicks, 0);
      const conversions = c.dailyMetrics.reduce((s, d) => s + d.conversions, 0);
      const key = norm(c.name);
      // Campaign-name matching is fuzzy — utm campaign tags don't always equal
      // google campaign names exactly; match on containment both ways.
      let leads = leadsByCampaign[key] || 0;
      let revenueCents = revenueByCampaign[key] || 0;
      if (!leads) {
        for (const [k, v] of Object.entries(leadsByCampaign)) {
          if (k && key && (k.includes(key) || key.includes(k))) { leads += v; revenueCents += revenueByCampaign[k] || 0; }
        }
      }
      return {
        id: c.id,
        name: c.name,
        status: c.status,
        channelType: c.channelType,
        spend: Math.round(spend * 100) / 100,
        impressions,
        clicks: clickCount,
        ctr: impressions ? Math.round((clickCount / impressions) * 1000) / 10 : 0,
        conversions: Math.round(conversions * 10) / 10,
        leads,
        revenueCents,
        costPerLead: leads ? Math.round((spend / leads) * 100) / 100 : null,
      };
    });

    result.sort((a, b) => b.spend - a.spend);
    const totals = {
      spend: Math.round(result.reduce((s, r) => s + r.spend, 0) * 100) / 100,
      clicks: result.reduce((s, r) => s + r.clicks, 0),
      impressions: result.reduce((s, r) => s + r.impressions, 0),
      leads: result.reduce((s, r) => s + r.leads, 0),
    };
    return NextResponse.json({ campaigns: result, totals, configured: campaigns.length > 0 });
  } catch (err) {
    // Migration-not-applied yet (table missing) is a normal pre-setup state —
    // degrade to the dormant empty state instead of a 500 so the panel shows
    // its friendly setup hint rather than vanishing.
    if (String(err?.message || "").match(/does not exist|Unknown table|P2021/i)) {
      return NextResponse.json({ campaigns: [], totals: null, configured: false });
    }
    console.error("[GET /api/v1/ads/campaigns] error:", err);
    return NextResponse.json({ error: "Failed to load campaigns" }, { status: 500 });
  }
});
