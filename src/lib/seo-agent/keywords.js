/**
 * Keyword configuration for the SEO content agent.
 *
 * Stored inside the existing `seedKeywords` Json column — no migration
 * needed. Two shapes are valid:
 *
 *   Legacy array:  ["brake repair", "oil change"]
 *     → treated as primary keywords, everything else default.
 *
 *   Structured object:
 *     {
 *       primary:           ["brake repair", ...]   — money keywords, one post targets a few
 *       secondary:         ["car maintenance", ...] — supporting keywords
 *       primaryPerPost:    1     — how many primary keywords each post targets (1-3)
 *       secondaryPerPost:  2     — how many secondary keywords each post targets (0-6)
 *       mixing:            "strict" | "flexible"
 *         strict   — primaries only ever primary, secondaries only ever secondary
 *         flexible — pools merged; any keyword can land in either role
 *     }
 */

export const MIXING_MODES = ["strict", "flexible"];

export const KEYWORD_DEFAULTS = {
  primary: [],
  secondary: [],
  primaryPerPost: 1,
  secondaryPerPost: 2,
  mixing: "strict",
  areasPerPost: 1,
};

function cleanList(arr, cap = 200) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const kw = String(item || "").trim().replace(/\s+/g, " ").slice(0, 120);
    if (!kw) continue;
    const key = kw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
    if (out.length >= cap) break;
  }
  return out;
}

function clampInt(v, min, max, fallback) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Normalize any stored shape into the canonical config object.
 */
export function parseKeywordConfig(raw) {
  const cfg = { ...KEYWORD_DEFAULTS };
  if (Array.isArray(raw)) {
    cfg.primary = cleanList(raw);
    return cfg;
  }
  if (raw && typeof raw === "object") {
    cfg.primary = cleanList(raw.primary);
    cfg.secondary = cleanList(raw.secondary);
    cfg.primaryPerPost = clampInt(raw.primaryPerPost, 1, 3, KEYWORD_DEFAULTS.primaryPerPost);
    cfg.secondaryPerPost = clampInt(raw.secondaryPerPost, 0, 6, KEYWORD_DEFAULTS.secondaryPerPost);
    cfg.mixing = MIXING_MODES.includes(raw.mixing) ? raw.mixing : "strict";
    cfg.areasPerPost = clampInt(raw.areasPerPost, 1, 5, KEYWORD_DEFAULTS.areasPerPost);
    return cfg;
  }
  return cfg;
}

/**
 * Validate + normalize user input before writing to the DB.
 * Accepts either shape; returns a storable value.
 */
export function normalizeKeywordConfigForSave(raw) {
  if (Array.isArray(raw)) return cleanList(raw);
  const cfg = parseKeywordConfig(raw);
  return {
    primary: cfg.primary,
    secondary: cfg.secondary,
    primaryPerPost: cfg.primaryPerPost,
    secondaryPerPost: cfg.secondaryPerPost,
    mixing: cfg.mixing,
    areasPerPost: cfg.areasPerPost,
  };
}

/**
 * Pick which keywords the next post will target.
 *
 * Rotation: primaries not used in recent jobs are preferred so coverage
 * spreads across the whole list before repeating. When every primary has
 * been used, the cycle restarts.
 *
 * @param {object} cfg        normalized keyword config
 * @param {string[]} recentlyUsedPrimary lowercase primary keywords from recent jobs
 * @returns {{ primaryKeywords: string[], secondaryKeywords: string[] }}
 */
export function selectKeywordsForPost(cfg, recentlyUsedPrimary = []) {
  const usedSet = new Set(recentlyUsedPrimary.map((k) => String(k).toLowerCase()));

  let primaries = [];
  let secondaries = [];

  if (cfg.mixing === "flexible") {
    // Combined pool — dedupe across roles, sample the total, first N act as primary.
    const pool = cleanList([...cfg.primary, ...cfg.secondary]);
    const fresh = pool.filter((k) => !usedSet.has(k.toLowerCase()));
    const primaryPool = fresh.length >= cfg.primaryPerPost ? fresh : pool;
    primaries = sample(primaryPool, cfg.primaryPerPost);
    const remaining = pool.filter((k) => !primaries.some((p) => p.toLowerCase() === k.toLowerCase()));
    secondaries = sample(shuffle(remaining), cfg.secondaryPerPost);
  } else {
    // Strict — roles never cross.
    const fresh = cfg.primary.filter((k) => !usedSet.has(k.toLowerCase()));
    const primaryPool = fresh.length >= cfg.primaryPerPost ? fresh : cfg.primary;
    primaries = sample(primaryPool, cfg.primaryPerPost);
    secondaries = sample(cfg.secondary, cfg.secondaryPerPost);
  }

  return { primaryKeywords: primaries, secondaryKeywords: secondaries };
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function sample(arr, n) {
  if (!arr.length || n <= 0) return [];
  return shuffle(arr).slice(0, Math.min(n, arr.length));
}

/**
 * Extract the primary keywords a job targeted (for rotation bookkeeping).
 */
export function primariesFromJob(job) {
  const brief = job?.brief;
  if (brief && Array.isArray(brief.primaryKeywords)) return brief.primaryKeywords;
  if (brief?.primaryKeyword) return [brief.primaryKeyword];
  if (Array.isArray(job?.targetKeywords) && job.targetKeywords.length) return [job.targetKeywords[0]];
  return [];
}

/**
 * Pick the focus service area(s) for the next post, rotating through the
 * configured list so posts spread coverage across locations before repeating.
 * Fewer areas than needed → all of them, no error.
 */
export function selectAreasForPost(areas, count = 1, recentlyUsed = []) {
  const list = Array.isArray(areas) ? areas.filter(Boolean) : [];
  if (!list.length) return [];
  const n = Math.min(Math.max(1, count), list.length);
  const usedSet = new Set(recentlyUsed.map((a) => String(a).toLowerCase()));
  const fresh = list.filter((a) => !usedSet.has(a.toLowerCase()));
  const pool = fresh.length >= n ? fresh : list;
  return sample(pool, n);
}

/**
 * Word-shingle Jaccard similarity between two texts (0-1).
 * 3-gram shingles: genuinely duplicated content scores high (>0.5),
 * topically-related-but-distinct posts stay low (<0.2).
 */
export function contentSimilarity(textA, textB) {
  const shingles = (t) => {
    const words = String(t || "").toLowerCase().replace(/<[^>]+>/g, " ").split(/[^a-z0-9]+/).filter((w) => w.length > 1);
    const set = new Set();
    for (let i = 0; i + 3 <= words.length; i++) {
      set.add(words.slice(i, i + 3).join(" "));
    }
    return set;
  };
  const a = shingles(textA);
  const b = shingles(textB);
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const x of a) if (b.has(x)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

/**
 * Areas a job focused on (for rotation bookkeeping).
 */
export function areasFromJob(job) {
  const brief = job?.brief;
  if (brief && Array.isArray(brief.focusAreas)) return brief.focusAreas;
  return [];
}
