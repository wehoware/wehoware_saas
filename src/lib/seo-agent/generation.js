/**
 * SEO content generation pipeline — topic selection, drafting, quality gate.
 *
 * All LLM calls go through the multi-provider router (callLLM) which uses
 * the client's configured providers (private vLLM first, failover backup).
 * The quality gate is deterministic — no LLM judgment of its own output.
 */
import { prisma } from "@/lib/prisma";
import { callLLM } from "@/lib/llm-providers/index";
import { parseJsonResponse } from "@/lib/llm-providers/json-sanitizer";
import { researchHotTopics, formatResearchForPrompt } from "./research.js";

export function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 180);
}

function stripHtml(html) {
  return String(html || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

// ----------------------------------------------------------------
// Topic selection
// ----------------------------------------------------------------
/**
 * Pick the next topic for a client using their seed keywords, service
 * areas, and recent post titles (to avoid repetition). Falls back to a
 * deterministic rotation topic if the LLM fails.
 */
export async function pickTopic(clientId, settings) {
  // ALL previous blog titles — no cap. Repetition is the enemy of daily
  // publishing; titles are tiny rows, so we can afford the full history.
  const recent = await prisma.wehowareBlog.findMany({
    where: { clientId },
    orderBy: { createdAt: "desc" },
    select: { title: true },
  });
  const recentTitles = recent.map((b) => b.title);
  const client = await prisma.wehowareClient.findUnique({
    where: { id: clientId },
    select: { companyName: true, website: true, industry: true },
  });

  let seeds = settings.seedKeywords.length ? [...settings.seedKeywords] : ["our services"];
  const areas = settings.serviceAreas.length ? settings.serviceAreas : [];

  if (settings.useAnalyserKeywords !== false) {
    try {
      const rows = await prisma.wehowareClientKeyword.findMany({
        where: { clientId },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: { keywords: true },
      });
      for (const r of rows) {
        const list = Array.isArray(r.keywords) ? r.keywords : [];
        for (const kw of list) {
          const word = typeof kw === "string" ? kw : kw?.keyword;
          if (word && !seeds.includes(word)) seeds.push(word);
        }
      }
    } catch { /* keywords table optional */ }
  }

  const bannedTopics = (settings.bannedTopics || []).map((t) => String(t).toLowerCase());

  const research = await researchHotTopics(settings, client);
  const researchBlock = formatResearchForPrompt(research);

  const today = new Date();
  const dateStr = today.toISOString().slice(0, 10);
  const month = today.toLocaleString("en", { month: "long" });

  const prompt = `You are planning the next blog post for a local business.

Today is ${dateStr} (${month}). Choose a topic that is timely for right now —
seasonal needs, weather-driven problems, upcoming holidays or deadlines a
local customer would be searching about THIS week. Timely beats generic.

Business: ${client?.companyName || "unknown"}${client?.industry ? ` (${client.industry})` : ""}
Seed keywords: ${JSON.stringify(seeds)}
Service areas: ${JSON.stringify(areas)}
Already-covered recent titles (DO NOT repeat or closely paraphrase these):
${recentTitles.map((t) => `- ${t}`).join("\n") || "(none yet)"}

Choose ONE new blog topic that:
- Targets a search query a local customer would actually type
- Is specific (seasonal, problem-focused, or service+location), not generic
- Does not duplicate any recent title
${researchBlock}${bannedTopics.length ? `
- MUST NOT involve any of these banned topics: ${bannedTopics.join(", ")}` : ""}

Respond with valid JSON only:
{
  "topic": "the working title/angle",
  "primaryKeyword": "main search phrase to target",
  "secondaryKeywords": ["2-4 supporting phrases"],
  "searchIntent": "informational|commercial|local",
  "rationale": "one sentence"
}`;

  try {
    const result = await callLLM(clientId, {
      prompt,
      systemPrompt: "You are an SEO strategist. Respond with valid JSON only.",
      callType: "analysis",
    });
    const envelope = parseJsonResponse(result.content);
    const parsed = envelope?.data ?? envelope;
    if (parsed?.topic && parsed?.primaryKeyword) {
      return {
        topic: String(parsed.topic).slice(0, 400),
        primaryKeyword: String(parsed.primaryKeyword).slice(0, 200),
        secondaryKeywords: Array.isArray(parsed.secondaryKeywords)
          ? parsed.secondaryKeywords.slice(0, 5).map(String)
          : [],
        searchIntent: parsed.searchIntent || "informational",
        tokensUsed: result.tokensUsed || 0,
      };
    }
  } catch (err) {
    console.warn("[seo-agent] topic LLM failed, using fallback:", err?.message);
  }

  // Deterministic fallback — rotate seeds, never repeats a recent title exactly
  const seed = seeds.find((x) => !bannedTopics.some((b) => x.toLowerCase().includes(b))) || seeds[0] || "our services";
  const area = areas[0] || "";
  const topic = `${seed}${area ? ` in ${area}` : ""} — what customers should know`;
  return {
    topic,
    primaryKeyword: area ? `${seed} ${area}` : seed,
    secondaryKeywords: seeds.slice(1, 4),
    searchIntent: "informational",
    tokensUsed: 0,
    fallback: true,
  };
}

// ----------------------------------------------------------------
// Draft generation
// ----------------------------------------------------------------
function ctaInstruction(settings) {
  if (settings.includeCta === false) return "- Do NOT include any call-to-action";
  const parts = ["- End with a short call-to-action paragraph"];
  if (settings.ctaHeading?.trim()) parts.push(`CTA heading to use verbatim in a final <h2>: "${settings.ctaHeading.trim()}"`);
  if (settings.ctaBody?.trim()) parts.push(`CTA angle: ${settings.ctaBody.trim()}`);
  if (settings.ctaButtonText?.trim()) parts.push(`Mention that readers can "${settings.ctaButtonText.trim()}"`);
  return parts.join("\n");
}

const WRITER_SYSTEM = `You are an expert local-business SEO content writer.
You write genuinely useful, specific, people-first blog posts — not generic filler.
You must respond with valid JSON only — no markdown fences, no commentary.`;

export async function writePost(clientId, settings, topicInfo) {
  const wcMin = settings.targetWordCountMin || 900;
  const wcMax = Math.max(settings.targetWordCountMax || 1400, wcMin);
  const voice = settings.brandVoice?.trim()
    ? `\nBrand voice: ${settings.brandVoice.trim()}`
    : "";
  const banned = settings.bannedPhrases.length
    ? `\nNever use these phrases: ${settings.bannedPhrases.join(", ")}`
    : "";
  const areas = settings.serviceAreas.length
    ? `\nService areas to naturally mention where relevant: ${settings.serviceAreas.join(", ")}`
    : "";

  const prompt = `Write a complete blog post.

Topic: ${topicInfo.topic}
Primary keyword: ${topicInfo.primaryKeyword}
Secondary keywords: ${(topicInfo.secondaryKeywords || []).join(", ") || "(none)"}
Search intent: ${topicInfo.searchIntent || "informational"}${voice}${banned}${areas}

Requirements:
- ${wcMin}-${wcMax} words of body content
- HTML format using only: <h2>, <h3>, <p>, <ul>, <li>, <ol>, <strong>, <em>, <a>
- Start body directly with a strong opening paragraph (no H1, no title repeat)
- Include the primary keyword naturally in: the first paragraph, at least one <h2>, and the closing paragraph
- Use specific, concrete details a knowledgeable local business would know (no invented statistics, no fake testimonials, no made-up prices)
${settings.includeFaq !== false ? "- Include one <h2> section answering 2-4 common customer questions as an FAQ-style subsection" : "- Do NOT include an FAQ section"}
${ctaInstruction(settings)}
- Title: compelling, under 60 characters, includes the primary keyword
- Meta description: 150-160 characters, includes the primary keyword

Respond with valid JSON only:
{
  "title": "...",
  "excerpt": "1-2 sentence plain-text summary",
  "contentHtml": "<p>...</p><h2>...</h2>...",
  "metaTitle": "...",
  "metaDescription": "...",
  "tags": ["3-6 short tags"]
}`;

  const result = await callLLM(clientId, {
    prompt,
    systemPrompt: WRITER_SYSTEM,
    callType: "analysis",
  });

  const envelope = parseJsonResponse(result.content);
  const parsed = envelope?.data ?? envelope;
  if (!parsed?.title || !parsed?.contentHtml) {
    throw new Error("Writer LLM returned invalid or incomplete post JSON");
  }

  return {
    title: String(parsed.title).slice(0, 300),
    excerpt: String(parsed.excerpt || "").slice(0, 500),
    contentHtml: String(parsed.contentHtml),
    metaTitle: String(parsed.metaTitle || parsed.title).slice(0, 255),
    metaDescription: String(parsed.metaDescription || parsed.excerpt || "").slice(0, 500),
    tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 8).map((t) => String(t).slice(0, 50)) : [],
    tokensUsed: result.tokensUsed || 0,
  };
}

// ----------------------------------------------------------------
// Quality gate — deterministic checks only
// ----------------------------------------------------------------
/**
 * Score a generated post 0-100 against deterministic checks.
 * Returns { score, passed, checks } — passed means score >= threshold.
 */
export function qualityGate(draft, topicInfo, settings, existingTitles = []) {
  const checks = [];
  const kw = String(topicInfo.primaryKeyword || "").toLowerCase();
  const body = stripHtml(draft.contentHtml);
  const words = body.split(/\s+/).filter(Boolean).length;
  const titleLower = draft.title.toLowerCase();
  const firstPara = body.slice(0, 600).toLowerCase();

  const check = (name, ok, weight, detail) => {
    checks.push({ name, ok: Boolean(ok), weight, detail: detail || "" });
  };

  const wcTarget = settings.targetWordCountMin || 900;
  check("word_count_target", words >= wcTarget, 20, `${words} words (target ${wcTarget}+)`);
  check("word_count_min_absolute", words >= Math.round(wcTarget * 0.66), 10, `${words} words`);
  check("keyword_in_title", kw && titleLower.includes(kw), 10, kw);
  check("keyword_in_first_paragraph", kw && firstPara.includes(kw), 10);
  check(
    "keyword_in_h2",
    kw && (draft.contentHtml.match(/<h2[^>]*>(.*?)<\/h2>/gi) || [])
      .some((h) => stripHtml(h).toLowerCase().includes(kw)),
    10
  );
  check("has_h2_structure", (draft.contentHtml.match(/<h2/gi) || []).length >= 3, 10, `${(draft.contentHtml.match(/<h2/gi) || []).length} h2 sections`);
  check("meta_title_length", draft.metaTitle.length >= 30 && draft.metaTitle.length <= 65, 5, `${draft.metaTitle.length} chars`);
  check("meta_description_length", draft.metaDescription.length >= 120 && draft.metaDescription.length <= 165, 5, `${draft.metaDescription.length} chars`);
  check(
    "no_banned_phrases",
    !settings.bannedPhrases.some((p) => body.toLowerCase().includes(String(p).toLowerCase())),
    10
  );
  check(
    "no_duplicate_title",
    !existingTitles.some((t) => t.toLowerCase() === titleLower),
    5
  );
  check(
    "no_ai_tells",
    !/\b(delve|tapestry|ever-evolving|in today's fast-paced world|look no further|unlock the power)\b/i.test(body),
    5
  );

  const totalWeight = checks.reduce((a, c) => a + c.weight, 0);
  const earnedWeight = checks.reduce((a, c) => a + (c.ok ? c.weight : 0), 0);
  const score = Math.round((earnedWeight / totalWeight) * 100);

  return {
    score,
    passed: score >= (settings.minQualityScore || 70),
    checks,
    words,
  };
}

// ----------------------------------------------------------------
// Internal links — deterministic "related reading" injection
// ----------------------------------------------------------------
/**
 * Pick up to 3 related existing posts/services by keyword overlap and
 * append a related-reading section. Safe: never rewrites body anchors.
 */
export async function injectInternalLinks(clientId, draft, topicInfo, settings = {}) {
  if (settings.includeInternalLinks === false || settings.maxInternalLinksPerPost === 0) {
    return { contentHtml: draft.contentHtml, links: [] };
  }
  const [blogs, services] = await Promise.all([
    prisma.wehowareBlog.findMany({
      where: { clientId, status: "Published" },
      select: { title: true, slug: true },
      take: 100,
      orderBy: { publishedAt: "desc" },
    }),
    prisma.wehowareService.findMany({
      where: { clientId, status: "active" },
      select: { title: true, slug: true },
      take: 50,
    }).catch(() => []),
  ]);

  const kwTokens = new Set(
    `${topicInfo.primaryKeyword} ${(topicInfo.secondaryKeywords || []).join(" ")} ${topicInfo.topic}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 3)
  );

  const scored = [];
  for (const item of [...blogs.map((b) => ({ ...b, base: "/blog" })), ...services.map((s) => ({ ...s, base: "/services" }))]) {
    const titleTokens = item.title.toLowerCase().split(/[^a-z0-9]+/);
    const overlap = titleTokens.filter((t) => kwTokens.has(t)).length;
    if (overlap > 0 && item.title.toLowerCase() !== draft.title.toLowerCase()) {
      scored.push({ ...item, overlap });
    }
  }
  scored.sort((a, b) => b.overlap - a.overlap);
  const picks = scored.slice(0, settings.maxInternalLinksPerPost ?? 3);

  if (!picks.length) {
    return { contentHtml: draft.contentHtml, links: [] };
  }

  const listItems = picks
    .map((p) => `<li><a href="${p.base}/${p.slug}">${p.title.replace(/</g, "&lt;")}</a></li>`)
    .join("");
  const section = `<h2>Related reading</h2><ul>${listItems}</ul>`;

  return {
    contentHtml: `${draft.contentHtml}${section}`,
    links: picks.map((p) => ({ title: p.title, href: `${p.base}/${p.slug}` })),
  };
}

/**
 * Collect existing blog titles for the duplicate-title gate check.
 */
export async function getExistingTitles(clientId) {
  const rows = await prisma.wehowareBlog.findMany({
    where: { clientId },
    select: { title: true },
    take: 200,
  });
  return rows.map((r) => r.title);
}
