/**
 * leads/ops-report.js — the AI operations report generator, shared by:
 *   - POST /api/v1/leads/report   (on-demand, owner clicking the button)
 *   - the daily_ops_report cron    (5pm + 10pm email to the owner)
 *
 * Built on loadLeadScope — the exact same dataset the dashboard renders —
 * so the report literally cannot disagree with the numbers on screen.
 *
 * Output shape: a short CEO brief (forwardable, few lines) + the detailed
 * team breakdown. The owner asked for brevity first: what came in today,
 * how much was brand-new, what converted, why the rest didn't, and how the
 * phones were handled — everything else is detail.
 */
import { loadLeadScope } from "@/lib/leads/scope";

const MAX_ROWS = 90;

function privateHeaders(extra = {}) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    ...extra,
  };
  if (process.env.CF_ACCESS_CLIENT_ID) headers["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
  if (process.env.CF_ACCESS_CLIENT_SECRET) headers["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
  return headers;
}

/**
 * @param {string} clientId
 * @param {object} o — same filter shape as loadLeadScope, plus:
 *   @param {string} [o.periodLabel] human label for the window ("today", "Dec 14")
 * @returns {Promise<{brief, detail, stats, scopeForDebug}>}
 */
export async function generateOpsReport(clientId, o = {}) {
  if (!process.env.PRIVATE_AI_BASE_URL || !process.env.PRIVATE_AI_API_KEY) {
    const err = new Error("private AI not configured");
    err.needsConfig = true;
    throw err;
  }

  const scope = await loadLeadScope(clientId, o);
  const { groups, stats } = scope;

  // Compact intelligence rows. New-customer calls first — they are what the
  // report is about. Returning-customer rows follow, marked clearly.
  const rows = [];
  for (const g of groups) {
    for (const r of g.interactions || []) {
      if (r.kind !== "call" && r.kind !== "form") continue;
      rows.push({
        dir: r.direction === "Outbound" ? "out" : r.kind === "form" ? "form" : "in",
        who: g.isNew ? "NEW" : "returning",
        noise: ["spam", "wrong_number", "vendor"].includes(r.aiDetails?.verdictOverride || r.aiVerdict) || undefined,
        dur: r.durationSec || null,
        missed: r.missedCall || undefined,
        verdict: r.aiDetails?.verdictOverride || r.aiVerdict || null,
        score: r.aiDetails?.score ?? null,
        summary: r.aiSummary || null,
        employeeNote: r.aiDetails?.employeeNote || null,
        coaching: Array.isArray(r.aiDetails?.bads) ? r.aiDetails.bads.filter(Boolean).slice(0, 2) : [],
        good: Array.isArray(r.aiDetails?.goods) ? r.aiDetails.goods.filter(Boolean).slice(0, 2) : [],
        outcome: r.aiDetails?.outcomeDetail || null,
        bookingOffered: r.aiDetails?.offeredBooking ?? null,
        converted: r.converted || undefined,
        revenue: r.revenueCents ? Math.round(r.revenueCents / 100) : undefined,
      });
    }
  }
  // New-customer interactions first, then by score/conversion signal.
  rows.sort((a, b) =>
    (a.who === "NEW" ? 0 : 1) - (b.who === "NEW" ? 0 : 1) ||
    (b.converted ? 1 : 0) - (a.converted ? 1 : 0) ||
    (b.score ?? -1) - (a.score ?? -1)
  );
  const sample = rows.slice(0, MAX_ROWS);

  const noiseRows = rows.filter((r) => r.noise);
  const realRows = rows.filter((r) => !r.noise);
  const newRows = rows.filter((r) => r.who === "NEW" && !r.noise);
  const statsOut = {
    people: stats.leadsAll,
    newLeads: stats.leadsNew,
    returning: stats.returning,
    qualifiedNew: stats.qualifiedNew,
    converted: stats.convertedLeads,
    revenueDollars: Math.round((stats.collectedCents || 0) / 100),
    pipelineDollars: Math.round((stats.pipelineCents || 0) / 100),
    interactions: rows.length,
    noiseInteractions: noiseRows.length,
    missedCalls: rows.filter((r) => r.missed).length,
    analyzedCalls: rows.filter((r) => r.verdict).length,
    avgScore: (() => { const s = rows.filter((r) => typeof r.score === "number"); return s.length ? Math.round((s.reduce((a, r) => a + r.score, 0) / s.length) * 10) / 10 : null; })(),
    newLeadInteractions: newRows.length,
  };

  const period = o.periodLabel || "the selected period";
  const prompt = `You are the operations analyst for RapidFix, an auto & diesel repair shop in Scarborough. This is the end-of-day performance review for ${period}. The owner forwards your brief to the CEO — it must be short, factual, and complete.

KEY DEFINITIONS — never violate these:
- "NEW" rows are first-time-ever customers who appeared in this period. "returning" rows are repeat customers — do NOT count them as new leads.
- noise rows (spam/wrong_number/vendor) are NOT leads — never count them as lost business; treat them only as a line-quality signal.
- converted means real money — a ShopMonkey order exists.

PERIOD STATS: ${JSON.stringify(statsOut)}

INTERACTION ROWS (JSON; fields: dir in/out/form, who NEW/returning, verdict, score 1-10 staff handling, summary, outcome=why no booking, bookingOffered, coaching=what went wrong, good=what went well, converted/revenue):
${JSON.stringify(sample)}

Write the report as a JSON object with EXACTLY these keys (no markdown fences):
{
  "headline": "one sentence — the single most important thing about the period",
  "ceo_brief": ["3-6 VERY short lines (max 15 words each) a CEO can read in 20 seconds: volume, new leads, conversions, the biggest win, the biggest leak"],
  "conversion_losses": [{"who": "what the caller wanted (5-8 words)", "why": "the specific reason no booking — from outcome/summary evidence, e.g. staff quoted price but never offered a time, caller price-shopping, no availability", "fix": "one concrete action"}], 
  "staff_coaching": ["specific, evidence-based coaching points about call handling — only where score or coaching fields support them"],
  "what_went_well": ["specific point with evidence"],
  "marketing_notes": ["keyword/campaign/line-quality observations — noise volume, wrong-number patterns"],
  "notable_calls": ["1-3 one-line examples that teach something"]
}
Rules: conversion_losses covers ONLY real (non-noise) NEW leads who did not convert — this is the money leak list, the heart of the report. If every new lead converted or there were none, say so in one honest entry. Cite only evidence in the data — never invent quotes or facts. Max 25 words per string. ceo_brief lines must be self-contained — no references to other lines.`;

  const base = process.env.PRIVATE_AI_BASE_URL.replace(/\/$/, "");
  const llmBody = JSON.stringify({
    model: process.env.PRIVATE_AI_MODEL || "qwen3.8-27b",
    messages: [
      { role: "system", content: "You output only valid JSON. No markdown, no commentary." },
      { role: "user", content: prompt },
    ],
    temperature: 0.3,
    max_tokens: 2400,
  });

  // The vLLM host sits behind a cloudflared tunnel shared with other GPU
  // jobs — transient 502/503s happen under contention, so retry twice.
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
      if (![502, 503, 504].includes(aiRes.status)) break;
    }
    aiRes = null;
    await new Promise((r) => setTimeout(r, 3000 + attempt * 3000));
  }
  if (!aiRes || !aiRes.ok) {
    const err = new Error(`LLM call failed after retries: ${lastErrText.slice(0, 150) || "no response"}`);
    err.retriable = true;
    throw err;
  }

  const aiJson = await aiRes.json();
  const content = aiJson?.choices?.[0]?.message?.content || "";
  let report;
  const cleaned = content.replace(/```json|```/g, "").trim();
  let candidate = cleaned.slice(cleaned.indexOf("{"));
  try {
    report = JSON.parse(candidate);
  } catch {
    // truncated mid-stream at max_tokens — drop the dangling tail and close
    try {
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
      while (candidate.length && !/[\]",\d\}]/.test(candidate.slice(-1))) candidate = candidate.slice(0, -1);
      if (candidate.endsWith(",")) candidate = candidate.slice(0, -1);
      candidate += stack.reverse().map((c) => (c === "{" ? "}" : "]")).join("");
      report = JSON.parse(candidate);
    } catch {
      const err = new Error("model returned unparseable output");
      err.retriable = true;
      err.raw = content.slice(0, 300);
      throw err;
    }
  }

  return { report, stats: statsOut, scopeMeta: { truncated: scope.truncated } };
}
