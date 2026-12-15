/**
 * /api/v1/leads
 *
 * GET — unified lead feed for the active client. Merges
 * wehoware_call_events (phone leads) + wehoware_lead_events (form leads)
 * into one normalized, time-sorted stream with a shared funnel summary.
 *
 * Query params (same as /api/v1/calls plus type):
 *   from, to     — ISO dates (on call startTime / lead submittedAt)
 *   limit        — page size (default 50, max 200)
 *   page         — 1-based page (default 1)
 *   type         — "call" | "form" (default: both)
 *   direction    — "Inbound" | "Outbound" (calls only)
 *   status       — "answered" | "missed" (calls only)
 *   flag         — "qualified" (calls) | "converted" (both)
 *   source       — attributedSource; "pending" = unattributed calls, "utm" = any utm:*
 *   q            — name / phone / email / service / message substring
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";
import { loadLeadScope } from "@/lib/leads/scope";
import { LINE_REGISTRY } from "@/lib/call-tracking/lines";

const MAX_LIMIT = 200;
const FETCH_CAP = 2000; // merge happens in memory — bound the fetch per table


// Line filter as SQL — line classification is deterministic from direction +
// numbers, so call-derived aggregates can be filtered in the database. The
// group fetch stays unfiltered on purpose: a lead's timeline should keep its
// full cross-line context even when the strip is filtered to one line.
function lineCallWhere(lineParam) {
  const nums = Object.keys(LINE_REGISTRY);
  if (lineParam === "ext110" || lineParam === "ext111") {
    const num = nums.find((n) => LINE_REGISTRY[n].key === lineParam);
    if (!num) return {};
    return {
      OR: [
        { direction: "Inbound", toNumber: num },
        { direction: "Outbound", fromNumber: num },
      ],
    };
  }
  if (lineParam === "other") {
    return {
      AND: [
        { NOT: { direction: "Inbound", toNumber: { in: nums } } },
        { NOT: { direction: "Outbound", fromNumber: { in: nums } } },
      ],
    };
  }
  return {};
}

// Source filter mirrored onto web events (clicks/pageviews carry their own
// attribution) — same classification logic as sourceFromAttribution.
function sourceWebWhere(source) {
  if (source === "google_ads") {
    return {
      OR: [
        { gclid: { not: null } },
        { gbraid: { not: null } },
        { wbraid: { not: null } },
        { utmMedium: "cpc", utmSource: { contains: "google" } },
      ],
    };
  }
  if (source === "utm") return { utmSource: { not: null } };
  if (source && source.startsWith("utm:")) return { utmSource: source.slice(4) };
  if (source === "meta_ads" || source === "meta_organic") {
    return { OR: [{ utmSource: { contains: "facebook" } }, { utmSource: { contains: "instagram" } }, { utmSource: { contains: "meta" } }] };
  }
  if (source === "google_organic") return { referrer: { contains: "google." }, gclid: null, utmSource: null };
  return null; // direct/no_web_signal/pending don't meaningfully constrain web events
}

function buildCallWhere(clientId, url, timeFilter) {
  const where = { clientId };
  if (Object.keys(timeFilter).length) where.startTime = timeFilter;

  // NOTE: direction/status/flag are applied post-grouping (a group is the
  // person, not the interaction) — never filter them in SQL here.

  const source = url.searchParams.get("source");
  if (source === "pending") where.attributedSource = null;
  else if (source === "utm") where.attributedSource = { startsWith: "utm:" };
  else if (source) where.attributedSource = source;

  const q = (url.searchParams.get("q") || "").trim();
  if (q) {
    where.OR = [
      { fromNumber: { contains: q } },
      { toNumber: { contains: q } },
      { callerName: { contains: q } },
    ];
  }
  return where;
}

function buildLeadWhere(clientId, url, timeFilter) {
  const where = { clientId };
  if (Object.keys(timeFilter).length) where.submittedAt = timeFilter;

  const flag = url.searchParams.get("flag");
  if (flag === "converted") where.converted = true;

  const source = url.searchParams.get("source");
  if (source === "pending") where.attributedSource = "direct"; // forms always carry a source — "direct" is their equivalent
  else if (source === "utm") where.attributedSource = { startsWith: "utm:" };
  else if (source) where.attributedSource = source;

  const q = (url.searchParams.get("q") || "").trim();
  if (q) {
    where.OR = [
      { name: { contains: q } },
      { email: { contains: q } },
      { phone: { contains: q } },
      { service: { contains: q } },
      { message: { contains: q } },
    ];
  }
  return where;
}

const CLICK_SELECT = {
  clickedAt: true, landingPage: true, referrer: true, href: true,
  gclid: true, utmSource: true, utmMedium: true, utmCampaign: true,
  utmTerm: true, utmContent: true,
};

export const GET = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) {
      return NextResponse.json({ error: "No active client" }, { status: 400 });
    }

    const url = new URL(request.url);
    const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10)));
    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
    const type = url.searchParams.get("type"); // "call" | "form" | null (both)
    const from = url.searchParams.get("from") ? new Date(url.searchParams.get("from")) : null;
    const to = url.searchParams.get("to") ? new Date(url.searchParams.get("to")) : null;

    const timeFilter = {};
    if (from && !Number.isNaN(from.getTime())) timeFilter.gte = from;
    if (to && !Number.isNaN(to.getTime())) timeFilter.lte = to;

    const wantCalls = type !== "form";
    const wantLeads = type !== "call";
    const callWhere = buildCallWhere(clientId, url, timeFilter);
    const leadWhere = buildLeadWhere(clientId, url, timeFilter);
    const clickWhere = { clientId };
    if (Object.keys(timeFilter).length) clickWhere.clickedAt = timeFilter;

    // Filter-coherent metrics: the line filter constrains every call-derived
    // aggregate in SQL (counts, revenue, spoke, bySource), and the source
    // filter constrains web events by their own stored attribution — so the
    // whole page moves together when either filter changes.
    const lineParamForSql = url.searchParams.get("line");
    const lineScope = lineCallWhere(lineParamForSql);
    // Aggregates are line-scoped; the group fetch deliberately is not — a
    // lead's expanded timeline keeps full cross-line context either way.
    const aggAnd = [...(callWhere.AND || [])];
    if (Object.keys(lineScope).length) aggAnd.push(lineScope);
    // Direction + status are row-level for aggregates even though they stay
    // person-level for groups: filtering "missed" should move the Calls,
    // Missed and Revenue numbers, not just the people list. "all" and the
    // default inbound view constrain nothing at row level — outbound rows
    // still count, because they are real activity the shop performed.
    const directionAgg = url.searchParams.get("direction");
    if (directionAgg === "Inbound") aggAnd.push({ direction: "Inbound" });
    else if (directionAgg === "Outbound") aggAnd.push({ direction: "Outbound" });
    const statusAggSel = (url.searchParams.get("status") || "").split(",").filter(Boolean);
    // Row-level every call is either missed or not — selecting both constrains
    // nothing, so only a lone selection tightens the aggregates.
    if (statusAggSel.includes("missed") && !statusAggSel.includes("answered")) aggAnd.push({ missedCall: true });
    else if (statusAggSel.includes("answered") && !statusAggSel.includes("missed")) aggAnd.push({ missedCall: false });
    const callAggWhere = aggAnd.length ? { ...callWhere, AND: aggAnd } : callWhere;
    const sourceParam = url.searchParams.get("source");
    const webScope = sourceWebWhere(sourceParam);
    if (webScope) Object.assign(clickWhere, webScope);
    const pvWhere = { clientId };
    if (Object.keys(timeFilter).length) pvWhere.viewedAt = timeFilter;
    if (webScope) Object.assign(pvWhere, webScope);

    // ---- two layers, one honest story --------------------------------------
    // Row-level aggregates power the activity cards (events: calls made,
    // clicks, missed) — they are event counts and stay event counts.
    // Person-level truth (the feed, funnel, chart) flows through the shared
    // scope — the same module the AI report uses, so numbers can never drift.
    const scope = await loadLeadScope(clientId, {
      from, to,
      type: type || undefined,
      direction: url.searchParams.get("direction") || undefined,
      line: url.searchParams.get("line") || undefined,
      status: url.searchParams.get("status") || undefined,
      flag: url.searchParams.get("flag") || undefined,
      verdict: url.searchParams.get("verdict") || undefined,
      source: sourceParam && sourceParam !== "all" ? sourceParam : undefined,
      campaign: url.searchParams.get("campaign") !== "all" ? url.searchParams.get("campaign") : undefined,
      keyword: url.searchParams.get("keyword") !== "all" ? url.searchParams.get("keyword") : undefined,
      favorite: url.searchParams.get("favorite") === "true" || undefined,
      q: url.searchParams.get("q") || undefined,
    });

    const [
      callsTotal, callsIn, callsOut, leadsTotal, clicks, requestClicks, spokeCalls, sessionViewCounts, pageviews, visitors,
      missed, qualified,
    ] = await Promise.all([
      wantCalls ? prisma.wehowareCallEvent.count({ where: callAggWhere }) : Promise.resolve(0),
      wantCalls ? prisma.wehowareCallEvent.count({ where: { ...callAggWhere, direction: "Inbound" } }) : Promise.resolve(0),
      wantCalls ? prisma.wehowareCallEvent.count({ where: { ...callAggWhere, direction: "Outbound" } }) : Promise.resolve(0),
      wantLeads ? prisma.wehowareLeadEvent.count({ where: leadWhere }) : Promise.resolve(0),
      prisma.wehowareCallClick.count({ where: { ...clickWhere, OR: [{ href: { startsWith: "tel:" } }, { href: null }] } }),
      prisma.wehowareCallClick.count({ where: { ...clickWhere, href: { contains: "/request" } } }),
      wantCalls ? prisma.wehowareCallEvent.count({ where: { ...callAggWhere, direction: "Inbound", missedCall: false, matchedClickId: { not: null } } }) : Promise.resolve(0),
      prisma.wehowarePageview
        .groupBy({ by: ["sessionToken"], where: { ...pvWhere, sessionToken: { not: null } }, _count: { _all: true }, orderBy: { sessionToken: "asc" }, take: 5000 })
        .catch(() => []),
      prisma.wehowarePageview.count({ where: pvWhere }).catch(() => 0),
      prisma.wehowarePageview
        .findMany({ where: pvWhere, select: { sessionToken: true }, distinct: ["sessionToken"], take: 5000 })
        .then((rows) => rows.filter((r) => r.sessionToken).length)
        .catch(() => 0),
      wantCalls ? prisma.wehowareCallEvent.count({ where: { ...callAggWhere, missedCall: true } }) : Promise.resolve(0),
      wantCalls ? prisma.wehowareCallEvent.count({ where: { ...callAggWhere, qualified: true, OR: [{ aiVerdict: null }, { aiVerdict: { notIn: ["status_check", "vendor", "spam", "wrong_number"] } }] } }) : Promise.resolve(0),
    ]);

    const { groups, stats, daily, truncated } = scope;
    const groupsTotal = groups.length;
    const items = groups.slice((page - 1) * limit, page * limit);

    // Favorites + notes ride with every payload — zero schema cost settings.
    const favRow = await prisma.wehowareSetting.findUnique({
      where: { clientId_settingKey: { clientId, settingKey: "lead_favorites" } },
    }).catch(() => null);
    let favoriteKeys = [];
    try { favoriteKeys = JSON.parse(favRow?.settingValue || "[]"); } catch { favoriteKeys = []; }

    const notesRow = await prisma.wehowareSetting.findUnique({
      where: { clientId_settingKey: { clientId, settingKey: "lead_notes" } },
    }).catch(() => null);
    let notesMap = {};
    try { notesMap = JSON.parse(notesRow?.settingValue || "{}"); } catch { notesMap = {}; }

    // Campaign/keyword performance rollups — from clicks carried on the
    // in-scope groups, so dropdowns reflect the active date range/filters.
    const perf = { campaigns: new Map(), keywords: new Map() };
    for (const g of groups) {
      const seenC = new Set(), seenK = new Set();
      for (const inter of g.interactions || []) {
        const clk = inter.matchedClick;
        if (!clk) continue;
        const camp = clk.utmCampaign, term = clk.utmTerm;
        if (camp && !seenC.has(camp)) {
          seenC.add(camp);
          const e = perf.campaigns.get(camp) || { name: camp, leads: 0, converted: 0, revenueCents: 0 };
          e.leads += 1;
          if (g.converted) { e.converted += 1; e.revenueCents += g.revenueCents || 0; }
          perf.campaigns.set(camp, e);
        }
        if (term && !seenK.has(term)) {
          seenK.add(term);
          const e = perf.keywords.get(term) || { name: term, leads: 0, converted: 0, revenueCents: 0 };
          e.leads += 1;
          if (g.converted) { e.converted += 1; e.revenueCents += g.revenueCents || 0; }
          perf.keywords.set(term, e);
        }
      }
    }
    const sortPerf = (m) => [...m.values()].sort((a, b) => b.leads - a.leads || b.revenueCents - a.revenueCents).slice(0, 50);
    const campaignPerf = sortPerf(perf.campaigns);
    const keywordPerf = sortPerf(perf.keywords);

    return NextResponse.json({
      summary: {
        leads: groupsTotal, // unique people in window, returning included (operations count)
        leadsNew: stats.leadsNew, // first-time-ever in window — the intake funnel counts these
        returning: stats.returning,
        qualifiedLeads: stats.qualifiedAll,
        qualifiedNew: stats.qualifiedNew,
        noiseOnlyLeads: stats.noiseOnlyLeads,
        convertedLeads: stats.convertedLeads,
        truncated, // true when the window held more rows than the scan cap — honest about incompleteness
        calls: callsTotal,
        callsIn,
        callsOut,
        forms: leadsTotal,
        telClicks: clicks,
        requestClicks,
        spokeCalls,
        // Bounce = session with exactly one pageview in the window and no
        // click intent at all. Honest approximation: click detection is
        // session-based, matching how visitors themselves are counted.
        bounceRatePct: (() => {
          const sessions = sessionViewCounts || [];
          if (!sessions.length) return null;
          const single = sessions.filter((s) => s._count._all === 1).length;
          return Math.round((single / sessions.length) * 100);
        })(),
        pageviews,
        visitors,
        missed,
        qualified,
        converted: stats.convertedLeads,
        revenueCents: stats.revenueCents,
        collectedCents: stats.collectedCents,
        pipelineCents: stats.pipelineCents,
        bySource: stats.bySource,
      },
      daily,
      campaignPerf,
      keywordPerf,
      favoriteKeys,
      notesMap,
      leads: items,
      page,
      limit,
      total: groupsTotal,
    });
  } catch (err) {
    console.error("[GET /api/v1/leads] error:", err);
    return NextResponse.json(
      { error: `Failed to load leads: ${String(err?.message || err).slice(0, 300)}` },
      { status: 500 }
    );
  }
});
