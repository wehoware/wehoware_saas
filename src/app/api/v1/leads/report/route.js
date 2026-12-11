/**
 * POST /api/v1/leads/report — AI operations report over the filtered scope.
 * body: the same filter params the list view uses (from, to, direction,
 * line, status, source, type, campaign, keyword) so the analysis always
 * describes exactly what the user is looking at.
 *
 * Builds compact per-call intelligence rows (no raw audio, no full
 * transcripts — verdicts, scores, summaries, outcomes, keywords), then asks
 * the private LLM for a team-segmented review: what went well, what did
 * not, and concrete actions for sales, shop, and marketing teams.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";
import { groupInteractions } from "@/lib/leads/group";
import { lineForCall } from "@/lib/call-tracking/lines";

const MAX_ROWS = 80;

function privateHeaders(extra = {}) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    ...extra,
  };
  if (process.env.CF_ACCESS_CLIENT_ID) headers["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
  if (process.env.CF_ACCESS_CLIENT_SECRET) headers["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
  return headers;
}

export const POST = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    if (!process.env.PRIVATE_AI_BASE_URL || !process.env.PRIVATE_AI_API_KEY) {
      return NextResponse.json({
        error: "private AI not configured — needs PRIVATE_AI_BASE_URL + PRIVATE_AI_API_KEY in Amplify",
        needsConfig: true,
      }, { status: 503 });
    }

    const body = await request.json().catch(() => ({}));
    const { from, to, direction, line, status, source, type, campaign, keyword, favorite } = body;

    const timeFilter = {};
    if (from) timeFilter.gte = new Date(from);
    if (to) timeFilter.lte = new Date(to);

    // Pull the same raw material the list view uses.
    const callWhere = { clientId };
    if (Object.keys(timeFilter).length) callWhere.startTime = timeFilter;
    const leadWhere = { clientId };
    if (Object.keys(timeFilter).length) leadWhere.createdAt = timeFilter;

    const [calls, forms] = await Promise.all([
      prisma.wehowareCallEvent.findMany({
        where: callWhere,
        include: { matchedClick: { select: { utmCampaign: true, utmTerm: true, utmSource: true, utmMedium: true, gclid: true } } },
        orderBy: { startTime: "asc" },
        take: 4000,
      }),
      prisma.wehowareLeadEvent.findMany({ where: leadWhere, orderBy: { createdAt: "asc" }, take: 2000 }),
    ]);

    const merged = [
      ...calls.map((c) => ({ ...c, kind: "call", time: c.startTime, line: lineForCall(c)?.key || "other" })),
      ...forms.map((f) => ({ ...f, kind: "form", time: f.createdAt })),
    ];
    let groups = groupInteractions(merged);

    // Same person-level filter semantics as the list view.
    if (direction === "Outbound") groups = groups.filter((g) => g.pureOutbound);
    else if (direction === "Inbound") groups = groups.filter((g) => !g.pureOutbound);
    if (line && line !== "all") groups = groups.filter((g) => g.interactions.some((r) => r.kind === "call" && (r.line || "other") === line));
    const statusSel = String(status || "").split(",").filter(Boolean);
    if (statusSel.length) {
      groups = groups.filter((g) => statusSel.some((s) =>
        s === "missed" ? g.counts.missed > 0 : s === "answered" ? g.counts.inbound > 0 : false
      ));
    }
    if (type === "call") groups = groups.filter((g) => g.counts.calls > 0);
    else if (type === "form") groups = groups.filter((g) => g.counts.forms > 0);
    if (source && source !== "all") groups = groups.filter((g) => (g.displaySource || "") === source);
    if (campaign) groups = groups.filter((g) => (g.utmCampaign || "").toLowerCase().includes(String(campaign).toLowerCase()));
    if (keyword) groups = groups.filter((g) => (g.utmTerm || "").toLowerCase().includes(String(keyword).toLowerCase()));
    if (favorite === true || favorite === "true") {
      const favRow = await prisma.wehowareSetting.findUnique({ where: { clientId_settingKey: { clientId, settingKey: "lead_favorites" } } }).catch(() => null);
      let favs = [];
      try { favs = JSON.parse(favRow?.settingValue || "[]"); } catch { favs = []; }
      groups = groups.filter((g) => favs.includes(g.favKey));
    }

    // Compact intelligence rows — dense but token-cheap.
    const rows = [];
    for (const g of groups) {
      for (const r of g.interactions || []) {
        if (r.kind !== "call" && r.kind !== "form") continue;
        rows.push({
          dir: r.direction === "Outbound" ? "out" : r.kind === "form" ? "form" : "in",
          noise: ["spam", "wrong_number", "vendor"].includes(r.aiDetails?.verdictOverride || r.aiVerdict) || undefined,
          line: r.line || null,
          dur: r.durationSec || null,
          missed: r.missedCall || undefined,
          verdict: r.aiDetails?.verdictOverride || r.aiVerdict || null,
          score: r.aiDetails?.score ?? null,
          summary: r.aiSummary || null,
          employeeNote: r.aiDetails?.employeeNote || null,
          coaching: Array.isArray(r.aiDetails?.bads) ? r.aiDetails.bads.filter(Boolean).slice(0, 2) : [],
          good: Array.isArray(r.aiDetails?.goods) ? r.aiDetails.goods.filter(Boolean).slice(0, 2) : [],
          source: r.attributedSource || null,
          keyword: r.matchedClick?.utmTerm || null,
          campaign: r.matchedClick?.utmCampaign || null,
          converted: r.converted || undefined,
          revenue: r.revenueCents ? Math.round(r.revenueCents / 100) : undefined,
        });
      }
    }
    // Prioritize: converted + scored + most recent intelligence first.
    rows.sort((a, b) => (b.converted ? 1 : 0) - (a.converted ? 1 : 0) || (b.score ?? -1) - (a.score ?? -1));
    const sample = rows.slice(0, MAX_ROWS);

    const realRows = rows.filter((r) => !r.noise);
    const stats = {
      totalLeads: groups.length,
      totalInteractions: rows.length,
      noiseInteractions: rows.length - realRows.length,
      realInteractions: realRows.length,
      analyzedInteractions: rows.filter((r) => r.verdict).length,
      converted: realRows.filter((r) => r.converted).length,
      missed: rows.filter((r) => r.missed).length,
      avgScore: (() => { const s = rows.filter((r) => typeof r.score === "number"); return s.length ? Math.round((s.reduce((a, r) => a + r.score, 0) / s.length) * 10) / 10 : null; })(),
      keywordsSeen: [...new Set(rows.map((r) => r.keyword).filter(Boolean))].slice(0, 25),
      campaignsSeen: [...new Set(rows.map((r) => r.campaign).filter(Boolean))].slice(0, 10),
    };

    const prompt = `You are the operations analyst for RapidFix, an auto & diesel repair shop in Scarborough. Below is compacted intelligence from ${stats.totalInteractions} customer interactions (${stats.totalLeads} unique people) covering the exact period and filters the owner is currently viewing.

AGGREGATE STATS: ${JSON.stringify(stats)}

INTERACTION ROWS (JSON array; fields: dir in/out/form, verdict, score 1-10 staff handling quality, summary, employeeNote, coaching=what went wrong, good=what went well, keyword/campaign=ad attribution, converted/revenue=order outcome):
${JSON.stringify(sample)}

Write a detailed operations report as a JSON object with EXACTLY these keys (no markdown fences):
{
  "headline": "one sentence — the single most important thing the owner should know",
  "what_went_well": ["specific point with evidence, referencing real patterns in the data", "..."],
  "what_needs_improvement": ["specific point with evidence — call out concrete failure patterns like unbooked estimates, mishandled price shoppers, missed calls, poor scoring patterns", "..."],
  "sales_team_actions": ["specific actionable coaching point for whoever answers phones/sells", "..."],
  "shop_team_actions": ["actionable points for the service/mechanic side — scheduling, communication, follow-ups", "..."],
  "marketing_team_actions": ["specific keyword/campaign guidance — which keywords produced real customers vs wrong numbers/spam, negative-keyword candidates, budget shift suggestions", "..."],
  "notable_calls": ["2-4 one-line examples of specific interactions that teach something, citing the summary"]
}
Rules: rows flagged noise:true (spam/wrong_number/vendor) are NOT leads — never count them as failed conversions or staff failures; report noise volume separately as a marketing/line-quality signal. Conversion rates apply to non-noise rows only. Cite specifics from the data, never invent. If a section lacks evidence, say what data is missing instead. Arrays of 2-4 SHORT strings each (max 25 words per string) — brevity matters more than coverage. Be direct — this is a working operations document, not a summary.`;

    const base = process.env.PRIVATE_AI_BASE_URL.replace(/\/$/, "");
    // The vLLM host sits behind a cloudflared tunnel shared with other GPU
    // jobs — transient 502/503s happen under contention, so retry twice.
    const llmBody = JSON.stringify({
      model: process.env.PRIVATE_AI_MODEL || "qwen3.8-27b",
      messages: [
        { role: "system", content: "You output only valid JSON. No markdown, no commentary." },
        { role: "user", content: prompt },
      ],
      temperature: 0.3,
      max_tokens: 2600,
    });
    let aiRes = null;
    let lastErrText = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        aiRes = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: privateHeaders({ Authorization: `Bearer ${process.env.PRIVATE_AI_API_KEY}`, "Content-Type": "application/json" }),
          body: llmBody,
          signal: AbortSignal.timeout(110000),
        });
      } catch (e) {
        lastErrText = String(e?.message || e);
        aiRes = null;
      }
      if (aiRes && aiRes.ok) break;
      if (aiRes) {
        lastErrText = await aiRes.text().catch(() => "");
        if (![502, 503, 504].includes(aiRes.status)) break; // real error — don't retry
      }
      aiRes = null;
      await new Promise((r) => setTimeout(r, 3000 + attempt * 3000));
    }
    if (!aiRes || !aiRes.ok) {
      return NextResponse.json({ error: `LLM call failed after retries: ${lastErrText.slice(0, 150) || "no response"}`, retriable: true }, { status: 502 });
    }
    const aiJson = await aiRes.json();
    const content = aiJson?.choices?.[0]?.message?.content || "";
    let report;
    try {
      const cleaned = content.replace(/```json|```/g, "").trim();
      let candidate = cleaned.slice(cleaned.indexOf("{"));
      try {
        report = JSON.parse(candidate);
      } catch {
        // truncated mid-stream at max_tokens — drop the dangling tail and
        // close whatever arrays/objects are still open
        candidate = candidate.replace(/[,\s]*("(?:[^"\\]|\\.)*"?)?[\w\s]*$/, "");
        let inStr = false, esc = false;
        const stack = [];
        for (const ch of candidate) {
          if (esc) { esc = false; continue; }
          if (ch === "\\") { esc = true; continue; }
          if (ch === '"') { inStr = !inStr; continue; }
          if (inStr) continue;
          if (ch === "{" || ch === "[") stack.push(ch);
          if (ch === "}" || ch === "]") stack.pop();
        }
        // trim to the last complete value boundary, then close
        while (candidate.length && !/[\]",\d\}]/.test(candidate.slice(-1))) candidate = candidate.slice(0, -1);
        if (candidate.endsWith(",")) candidate = candidate.slice(0, -1);
        candidate += stack.reverse().map((c) => (c === "{" ? "}" : "]")).join("");
        report = JSON.parse(candidate);
      }
    } catch {
      return NextResponse.json({ error: "model returned unparseable output", raw: content.slice(0, 300), retriable: true }, { status: 502 });
    }

    return NextResponse.json({ ok: true, report, stats, scope: { from, to, direction, line, status, source, type, campaign, keyword } });
  } catch (err) {
    return NextResponse.json({ error: `report failed: ${String(err?.message || err).slice(0, 200)}` }, { status: 500 });
  }
});
