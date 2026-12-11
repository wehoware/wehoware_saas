/**
 * Live website crawler — fetches the client's actual public website and
 * extracts the on-page SEO facts the DB cannot know: rendered meta tags,
 * schema markup, heading structure, broken links, response status.
 *
 * The DB-side analyser checks what you WROTE; the crawler verifies what the
 * website actually SERVES. Both are needed for end-to-end truth.
 */
import { load } from "cheerio";

const TIMEOUT = 15000;
const MAX_PAGES = 10;

export async function crawlPage(url) {
  const start = Date.now();
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT),
      headers: { "User-Agent": "WehowareSEO-Bot/1.0" },
      redirect: "follow",
    });
    const html = await res.text();
    const $ = load(html);
    const links = [];
    $("a[href]").each((_, el) => {
      const href = $(el).attr("href");
      if (href) links.push(href);
    });
    return {
      url,
      status: res.status,
      loadMs: Date.now() - start,
      title: $("title").first().text().trim() || null,
      metaDescription: $('meta[name="description"]').attr("content") || null,
      canonical: $('link[rel="canonical"]').attr("href") || null,
      robotsMeta: $('meta[name="robots"]').attr("content") || null,
      h1Count: $("h1").length,
      h1Text: $("h1").first().text().trim().slice(0, 200) || null,
      h2Count: $("h2").length,
      ogTitle: $('meta[property="og:title"]').attr("content") || null,
      schemaTypes: $('script[type="application/ld+json"]').map((_, el) => {
        try { return JSON.parse($(el).html())["@type"]; } catch { return null; }
      }).get().filter(Boolean),
      imagesMissingAlt: $("img:not([alt])").length,
      links,
      htmlSizeKb: Math.round(html.length / 1024),
    };
  } catch (err) {
    return { url, error: String(err?.message || err).slice(0, 200) };
  }
}

/**
 * Crawl a client's website starting at the homepage — homepage plus up to
 * MAX_PAGES internal links (first-level nav/pages).
 */
export async function crawlSite(siteUrl) {
  const base = siteUrl.replace(/\/$/, "");
  const home = await crawlPage(base);
  if (home.error) return { pages: [home], issues: [{ type: "site_unreachable", detail: home.error }] };

  const internal = [...new Set(
    home.links
      .filter((l) => l.startsWith("/") && !l.startsWith("//") && l.length > 1 && !l.includes("#"))
      .map((l) => base + l.split("?")[0])
  )].slice(0, MAX_PAGES - 1);

  const rest = [];
  for (const u of internal) rest.push(await crawlPage(u));
  const pages = [home, ...rest];

  const issues = [];
  for (const p of pages) {
    if (p.error) { issues.push({ type: "page_error", url: p.url, detail: p.error }); continue; }
    if (!p.title) issues.push({ type: "missing_title", url: p.url });
    else if (p.title.length > 60) issues.push({ type: "title_too_long", url: p.url, detail: `${p.title.length} chars` });
    if (!p.metaDescription) issues.push({ type: "missing_meta_description", url: p.url });
    if (p.h1Count !== 1) issues.push({ type: "h1_count", url: p.url, detail: `${p.h1Count} h1 elements` });
    if (p.imagesMissingAlt > 0) issues.push({ type: "images_missing_alt", url: p.url, detail: `${p.imagesMissingAlt} images` });
    if (p.status !== 200) issues.push({ type: "bad_status", url: p.url, detail: `HTTP ${p.status}` });
    if (!p.schemaTypes.length) issues.push({ type: "no_schema_markup", url: p.url });
  }
  return { pages, issues, crawledAt: new Date().toISOString() };
}
