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
import { parseKeywordConfig, selectKeywordsForPost, selectAreasForPost, primariesFromJob, areasFromJob } from "./keywords.js";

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

/**
 * Remove em/en dashes — the loudest AI tell. Converted to natural
 * punctuation: spaced dashes become a comma+space or sentence split,
 * unspaced become a comma. Cleans up artifacts like ", ," or " ,.".
 */
export function sanitizeDashes(text) {
  if (!text) return text;
  let out = String(text);
  // spaced em/en dash → comma (the most common AI parenthetical pattern)
  out = out.replace(/\s+[\u2014\u2013]\s+/g, ", ");
  // unspaced em/en dash → comma+space
  out = out.replace(/[\u2014\u2013]/g, ", ");
  // fix artifacts: comma before comma/period, doubled commas, comma at sentence start
  out = out.replace(/,\s*,/g, ",");
  out = out.replace(/,\s*([.;:!?])/g, "$1");
  out = out.replace(/([.;:!?])\s*,/g, "$1");
  out = out.replace(/\(\s*,\s*/g, "(");
  out = out.replace(/\s+/g, " ");
  return out;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Bold keyword occurrences in HTML — text nodes only, never inside tags,
 * never double-wrapped, never inside existing <strong> or <a> elements.
 * Longest keywords first so multi-word phrases win over their parts.
 */
export function boldKeywordsInHtml(html, keywords) {
  if (!html || !Array.isArray(keywords) || !keywords.length) return html;
  const kws = [...new Set(keywords.map((k) => String(k).trim()).filter((k) => k.length > 2))]
    .sort((a, b) => b.length - a.length);
  if (!kws.length) return html;

  const segments = String(html).split(/(<[^>]+>)/);
  let strongDepth = 0;
  let anchorDepth = 0;

  return segments.map((seg) => {
    if (seg.startsWith("<")) {
      const tag = seg.toLowerCase();
      if (/^<strong[\s>]/.test(tag)) strongDepth++;
      else if (/^<\/strong\s*>/.test(tag)) strongDepth = Math.max(0, strongDepth - 1);
      else if (/^<a[\s>]/.test(tag)) anchorDepth++;
      else if (/^<\/a\s*>/.test(tag)) anchorDepth = Math.max(0, anchorDepth - 1);
      return seg;
    }
    if (strongDepth > 0 || anchorDepth > 0 || !seg.trim()) return seg;

    // Single combined pass — alternation ordered longest-first means the
    // longest keyword wins at each position and the scanner advances past
    // the whole match, so overlapping keywords can never nest.
    const alternation = kws.map(escapeRegex).join("|");
    const pattern = new RegExp(`(^|[^\\w])(${alternation})(?=[^\\w]|$)`, "gi");
    return seg.replace(pattern, (match, prefix, word) => `${prefix}<strong>${word}</strong>`);
  }).join("");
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

  // Keyword configuration — primary/secondary pools, per-post counts, mixing.
  const kwCfg = parseKeywordConfig(settings.seedKeywords);
  const configured = kwCfg.primary.length + kwCfg.secondary.length > 0;

  // Rotation bookkeeping: prefer primaries not used in recent jobs.
  let recentlyUsedPrimary = [];
  let recentlyUsedAreas = [];
  try {
    const recentJobs = await prisma.wehowareSeoContentJob.findMany({
      where: { clientId },
      orderBy: { createdAt: "desc" },
      take: 100,
      select: { brief: true, targetKeywords: true },
    });
    for (const j of recentJobs) {
      for (const kw of primariesFromJob(j)) {
        const w = String(kw).toLowerCase();
        if (!recentlyUsedPrimary.includes(w)) recentlyUsedPrimary.push(w);
      }
      for (const a of areasFromJob(j)) {
        const w = String(a).toLowerCase();
        if (!recentlyUsedAreas.includes(w)) recentlyUsedAreas.push(w);
      }
    }
  } catch { /* jobs table optional in tests */ }

  const chosen = selectKeywordsForPost(kwCfg, recentlyUsedPrimary);
  const focusAreas = selectAreasForPost(settings.serviceAreas, kwCfg.areasPerPost, recentlyUsedAreas);

  let seeds = kwCfg.primary.length ? [...kwCfg.primary] : ["our services"];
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
      // Refresh the selection pools with analyser additions so the topic
      // context is complete (selection itself already happened above).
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
Service areas overall: ${JSON.stringify(areas)}
${focusAreas.length ? `FOCUS AREA FOR THIS POST: ${JSON.stringify(focusAreas)} — the topic and angle should target ${focusAreas.length === 1 ? "this area" : "these areas"} specifically (local SEO works best when each post targets a keyword+location pair).` : ""}
Full keyword universe for context: ${JSON.stringify(seeds)}
Already-covered recent titles (DO NOT repeat or closely paraphrase these):
${recentTitles.map((t) => `- ${t}`).join("\n") || "(none yet)"}
${configured ? `
ASSIGNED KEYWORDS FOR THIS POST — mandatory, chosen by the content strategist:
- Primary keyword(s) the post MUST be built around: ${JSON.stringify(chosen.primaryKeywords)}
${chosen.secondaryKeywords.length ? `- Secondary keyword(s) to weave in naturally: ${JSON.stringify(chosen.secondaryKeywords)}` : "- (no secondary keywords assigned)"}
Choose a topic angle that fits these exact keywords. Do not substitute different keywords.
` : `
No keywords are configured — you must invent appropriate target keywords.
`}Choose ONE new blog topic that:
- Targets a search query a local customer would actually type
- Is specific (seasonal, problem-focused, or service+location), not generic
- Does not duplicate any recent title
${researchBlock}${bannedTopics.length ? `
- MUST NOT involve any of these banned topics: ${bannedTopics.join(", ")}` : ""}

Respond with valid JSON only:
{
  "topic": "the working title/angle",
  "primaryKeywords": ${configured ? JSON.stringify(chosen.primaryKeywords) : '["main search phrase to target"]'},
  "secondaryKeywords": ${configured ? JSON.stringify(chosen.secondaryKeywords) : '["2-4 supporting phrases"]'},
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
    const llmPrimaries = Array.isArray(parsed?.primaryKeywords)
      ? parsed.primaryKeywords
      : parsed?.primaryKeyword
        ? [parsed.primaryKeyword]
        : [];
    if (parsed?.topic && llmPrimaries.length) {
      // When keywords are configured, the assignment wins — the LLM only
      // chooses the angle. Never let it silently substitute keywords.
      const primaryKeywords = configured && chosen.primaryKeywords.length
        ? chosen.primaryKeywords
        : llmPrimaries.slice(0, 3).map((k) => String(k).slice(0, 120));
      const secondaryKeywords = configured
        ? chosen.secondaryKeywords
        : Array.isArray(parsed.secondaryKeywords)
          ? parsed.secondaryKeywords.slice(0, 5).map(String)
          : [];
      return {
        topic: String(parsed.topic).slice(0, 400),
        primaryKeywords,
        primaryKeyword: primaryKeywords[0] || "",
        secondaryKeywords,
        focusAreas,
        searchIntent: parsed.searchIntent || "informational",
        tokensUsed: result.tokensUsed || 0,
      };
    }
  } catch (err) {
    console.warn("[seo-agent] topic LLM failed, using fallback:", err?.message);
  }

  // Deterministic fallback — rotate seeds, never repeats a recent title exactly
  const seedPool = configured && chosen.primaryKeywords.length ? chosen.primaryKeywords : seeds;
  const seed = seedPool.find((x) => !bannedTopics.some((b) => x.toLowerCase().includes(b))) || seedPool[0] || "our services";
  const area = areas[0] || "";
  const topic = `${seed}${area ? ` in ${area}` : ""} — what customers should know`;
  const fbPrimaries = configured && chosen.primaryKeywords.length
    ? chosen.primaryKeywords
    : [area ? `${seed} ${area}` : seed];
  return {
    topic,
    primaryKeywords: fbPrimaries,
    primaryKeyword: fbPrimaries[0],
    secondaryKeywords: configured ? chosen.secondaryKeywords : seeds.slice(1, 4),
    focusAreas,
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

const WRITER_SYSTEM = `You are an expert local-business SEO content writer who writes like a real human — a knowledgeable local business owner sharing practical advice with neighbours.

HUMAN WRITING RULES — mandatory, the content must pass AI-detection as human:
- NEVER use em-dashes (—) or en-dashes (–) anywhere. Use commas, periods, or rewrite the sentence. This is the single most important rule.
- Never use AI clichés: delve, tapestry, landscape, navigate the complexities, in today's fast-paced world, look no further, unlock, elevate, seamless, cutting-edge, game-changer, it's important to note, when it comes to, in the world of, plays a crucial role, whether you're a, ultimately, furthermore, moreover, in conclusion
- Vary sentence length naturally. Mix short punchy sentences with longer ones. Never start consecutive sentences the same way.
- Use contractions like people actually speak: it's, you'll, don't, can't, we're
- Write in second person, direct and practical. Occasionally address the reader's real situation ("if your car sits outside overnight", "when the shop is closing for a week")
- Include small imperfections of human writing: occasional rhetorical questions, concrete examples from everyday local life, opinions
- Never use formulaic three-part lists in prose ("fast, reliable, and affordable"). Be specific instead of triadic.
- Do not hedge constantly. Say things directly.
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
  const focusAreas = topicInfo.focusAreas?.length ? topicInfo.focusAreas : settings.serviceAreas;
  const areas = focusAreas.length
    ? `\nService-area focus: write for customers in ${focusAreas.join(" and ")} — mention ${focusAreas.length === 1 ? "it" : "them"} naturally several times, including once near the beginning. Local relevance is the point of this post.`
    : "";

  const primaries = Array.isArray(topicInfo.primaryKeywords) && topicInfo.primaryKeywords.length
    ? topicInfo.primaryKeywords
    : [topicInfo.primaryKeyword].filter(Boolean);
  const secondaries = topicInfo.secondaryKeywords || [];

  const prompt = `Write a complete blog post.

Topic: ${topicInfo.topic}
Primary keyword${primaries.length > 1 ? "s" : ""} (must ALL be targeted): ${primaries.join(", ")}
Secondary keywords (weave in naturally where they fit — never stuffed): ${secondaries.join(", ") || "(none)"}
Search intent: ${topicInfo.searchIntent || "informational"}${voice}${banned}${areas}

Requirements:
- ${wcMin}-${wcMax} words of body content
- HTML format using only: <h2>, <h3>, <p>, <ul>, <li>, <ol>, <strong>, <em>, <a>
- Start body directly with a strong opening paragraph (no H1, no title repeat)
- Include ${primaries.length > 1 ? "each primary keyword" : "the primary keyword"} naturally in the body; the FIRST primary keyword must appear in: the first paragraph, at least one <h2>, and the closing paragraph
- Work secondary keywords into relevant sections — a natural mention each, no forced repetition
- Use specific, concrete details a knowledgeable local business would know (no invented statistics, no fake testimonials, no made-up prices)
${settings.includeFaq !== false ? `- FAQ section — this is critical for SEO, put real effort here:
  * Write one <h2> section answering 3-4 questions as an FAQ subsection, AND output the same Q&As in the faqs array
  * Questions must be REAL search queries people type into Google — the exact phrasing of "People Also Ask" questions: question format, specific, voice-search friendly (e.g. "how much does X cost in ${settings.serviceAreas[0] || "your area"}", "how do I know if...", "is it worth...")
  * At least one question should naturally contain or closely relate to the primary keyword
  * Answers: 1-3 sentences, plain text, complete standalone answers (they power the FAQ accordion and Google's FAQ rich-snippet schema — Google may quote them verbatim)
  * Answers must be specific and genuinely helpful — include concrete details, numbers ranges where honest, local relevance. Never vague filler like "it depends on many factors" without then giving the factors` : "- Do NOT include an FAQ section; return an empty faqs array"}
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
  "tags": ["3-6 short tags"],
  "faqs": [{"question": "...", "answer": "..."}]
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

  const faqs = [];
  if (Array.isArray(parsed.faqs)) {
    for (const f of parsed.faqs) {
      const question = String(f?.question || "").trim().slice(0, 500);
      const answer = String(f?.answer || "").trim().slice(0, 5000);
      if (question && answer) faqs.push({ question, answer });
      if (faqs.length >= 6) break;
    }
  }

  const allKeywords = [
    ...(Array.isArray(topicInfo.primaryKeywords) ? topicInfo.primaryKeywords : [topicInfo.primaryKeyword].filter(Boolean)),
    ...(topicInfo.secondaryKeywords || []),
  ];
  const contentHtml = boldKeywordsInHtml(sanitizeDashes(String(parsed.contentHtml)), allKeywords);

  return {
    title: sanitizeDashes(String(parsed.title)).slice(0, 300),
    excerpt: sanitizeDashes(String(parsed.excerpt || "")).slice(0, 500),
    contentHtml,
    metaTitle: sanitizeDashes(String(parsed.metaTitle || parsed.title)).slice(0, 255),
    metaDescription: sanitizeDashes(String(parsed.metaDescription || parsed.excerpt || "")).slice(0, 500),
    tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 8).map((t) => String(t).slice(0, 50)) : [],
    faqs,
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
  const primaries = (Array.isArray(topicInfo.primaryKeywords) && topicInfo.primaryKeywords.length
    ? topicInfo.primaryKeywords
    : [topicInfo.primaryKeyword].filter(Boolean)
  ).map((k) => String(k).toLowerCase());
  const kw = primaries[0] || "";
  const body = stripHtml(draft.contentHtml);
  const bodyLower = body.toLowerCase();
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
  if (primaries.length > 1) {
    const missing = primaries.filter((p) => !bodyLower.includes(p));
    check("all_primary_keywords_in_body", missing.length === 0, 5,
      missing.length ? `missing: ${missing.join(", ")}` : "all present");
  }
  const secondaries = (topicInfo.secondaryKeywords || []).map((k) => String(k).toLowerCase()).filter(Boolean);
  if (secondaries.length) {
    const present = secondaries.filter((k2) => bodyLower.includes(k2));
    check("secondary_keyword_coverage", present.length >= Math.ceil(secondaries.length / 2), 5,
      `${present.length}/${secondaries.length} present`);
  }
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
  if (settings.includeFaq !== false) {
    check("faq_structured_present", (draft.faqs || []).length >= 2, 5,
      `${(draft.faqs || []).length} structured FAQs`);
  }
  check(
    "no_ai_tells",
    !/\b(delve|tapestry|ever-evolving|in today's fast-paced world|look no further|unlock the power|navigate the complexities|cutting-edge|game-changer|it's important to note|when it comes to|in the world of|plays a crucial role|seamless|elevate your)\b/i.test(body),
    5
  );
  check(
    "no_em_dashes",
    !/[\u2014\u2013]/.test(draft.contentHtml + draft.title + draft.metaTitle + draft.metaDescription),
    5,
    "em/en dashes are the loudest AI tell"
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
      where: { clientId, active: true },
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
