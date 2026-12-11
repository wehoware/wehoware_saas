/**
 * Web research for hot-topic discovery — queries the self-hosted SearXNG
 * instance (privacy-respecting meta-search: Google/Bing/DDG aggregated).
 * Graceful fallback: if unreachable, returns empty and the caller uses
 * seasonal date-aware selection instead.
 *
 * Env: SEARXNG_BASE_URL e.g. https://searxng.wehoware.ca (or http://server-ip:8888)
 *      CF_ACCESS_CLIENT_ID/SECRET — inherited automatically when behind Access
 */
const TIMEOUT = 12000;

function cfHeaders() {
  const h = { Accept: "application/json" };
  if (process.env.CF_ACCESS_CLIENT_ID) h["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
  if (process.env.CF_ACCESS_CLIENT_SECRET) h["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
  return h;
}

async function search(query, count = 6) {
  const base = (process.env.SEARXNG_BASE_URL || "").replace(/\/$/, "");
  if (!base) return [];
  try {
    const url = `${base}/search?q=${encodeURIComponent(query)}&format=json`;
    const res = await fetch(url, { headers: cfHeaders(), signal: AbortSignal.timeout(TIMEOUT) });
    if (!res.ok) return [];
    const json = await res.json();
    return (json.results || []).slice(0, count).map((r) => ({
      title: r.title || "",
      snippet: (r.content || "").slice(0, 200),
      url: r.url || "",
    }));
  } catch {
    return [];
  }
}

/**
 * Research what's hot right now for this client's niche.
 * Returns { queries, results } — flat list of deduped web signals.
 */
export async function researchHotTopics(settings, client) {
  const month = new Date().toLocaleString("en", { month: "long" });
  const year = new Date().getFullYear();
  const niche = settings.seedKeywords?.[0] || client?.industry || client?.companyName || "local business";
  const area = settings.serviceAreas?.[0] || "";

  const queries = [
    `${niche} ${month} ${year}`,
    `${niche} tips ${area}`.trim(),
    `${niche} cost guide ${year}`,
    `questions about ${niche}`,
  ];

  const settled = await Promise.all(queries.map((q) => search(q)));
  const seen = new Set();
  const results = [];
  for (const batch of settled) {
    for (const r of batch) {
      const key = r.title.toLowerCase();
      if (r.title && !seen.has(key)) {
        seen.add(key);
        results.push(r);
      }
    }
  }
  return { queries, results: results.slice(0, 18) };
}

export function formatResearchForPrompt(research) {
  if (!research.results.length) return "";
  const lines = research.results.map((r, i) => `${i + 1}. ${r.title} — ${r.snippet}`).join("\n");
  return `\nReal current web results for this niche (what ranks/is discussed RIGHT NOW):\n${lines}\nUse these as signal for what searchers care about this month — pick a topic aligned with this demand but not duplicating any existing post.`;
}
