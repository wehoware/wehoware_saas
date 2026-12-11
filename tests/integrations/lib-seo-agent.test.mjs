// tests/integrations/lib-seo-agent.test.mjs
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  slugify,
  qualityGate,
  writePost,
} from "@/lib/seo-agent/generation";
import {
  getAgentSettings,
  upsertAgentSettings,
} from "@/lib/seo-agent/settings";
import {
  isPostDue,
  executeJob,
  approveJob,
  rejectJob,
  generateNow,
  JOB_STATUS,
} from "@/lib/seo-agent/dispatcher";
import { __reset, __seed, prisma } from "../mocks/prisma.mjs";
import { __programResponse, __resetProgrammed } from "../mocks/llm-providers.mjs";

const CID = "client-seo-1";

function makeGoodPost(keyword = "brake repair") {
  // ~950 words of repetitive but valid body; keyword in title/first para/h2/closing
  const para = `${keyword} keeps your vehicle safe and stops wear before it gets expensive. `.repeat(28);
  const h2 = `<h2>Why ${keyword} matters</h2>`;
  const body = `<p>${para}</p>${h2}<p>${para}</p><h2>Common signs</h2><p>${para}</p><h2>Questions drivers ask</h2><p>${para}</p><h2>What it costs</h2><p>${para}</p><p>${para} ${keyword} done right.</p>`;
  return {
    title: `${keyword} in Scarborough — what drivers should know`,
    excerpt: "Plain summary.",
    contentHtml: body,
    metaTitle: `${keyword} in Scarborough — Expert Guide & Tips`, // ~55 chars
    metaDescription: `${keyword} explained by local experts — learn the signs, costs, and when to book your service in Scarborough today for safe driving.`.slice(0, 160),
    tags: ["auto repair"],
    tokensUsed: 5,
  };
}

const TOPIC_JSON = JSON.stringify({
  topic: "brake repair in Scarborough",
  primaryKeyword: "brake repair",
  secondaryKeywords: ["brake pads", "brake service"],
  searchIntent: "commercial",
});

function postJson(good = true) {
  const post = makeGoodPost();
  if (!good) {
    post.contentHtml = "<p>too short</p>";
    post.title = "thin";
    post.metaDescription = "short";
    post.metaTitle = "x";
  }
  return JSON.stringify({
    title: post.title,
    excerpt: post.excerpt,
    contentHtml: post.contentHtml,
    metaTitle: post.metaTitle,
    metaDescription: post.metaDescription,
    tags: post.tags,
    faqs: [
      { question: "How much does brake repair cost in Scarborough?", answer: "Most brake pad replacements cost between $150 and $350 per axle including parts and labour, depending on the vehicle." },
      { question: "How do I know if my brakes need repair?", answer: "Common signs include squealing or grinding noises, a soft brake pedal, vibration when braking, and the brake warning light." },
      { question: "Can I drive with worn brake pads?", answer: "Driving with worn pads is unsafe and damages rotors, turning a simple pad replacement into a much more expensive repair." },
    ],
  });
}

const SETTINGS = {
  enabled: true,
  postsPerWeek: 3,
  contentAutonomy: "draft_only",
  onpageAutonomy: "suggest",
  internalLinkAutonomy: "suggest",
  brandVoice: "",
  bannedPhrases: [],
  seedKeywords: ["brake repair"],
  serviceAreas: ["Scarborough"],
  publishDays: [0, 1, 2, 3, 4, 5, 6],
  publishHour: 9,
  minQualityScore: 70,
  maxPostsPerDay: 1,
  notifyEmail: "",
};

beforeEach(() => {
  __reset();
  __resetProgrammed();
  __seed("wehowareClient", [{ id: CID, name: "Rapid Fix" }]);
  __seed("wehowareSeoAgentSetting", [{ id: "s1", clientId: CID, ...SETTINGS }]);
});

test("slugify produces clean slugs", () => {
  assert.equal(slugify("Brake Repair & Service in Scarborough!"), "brake-repair-and-service-in-scarborough");
  assert.equal(slugify("  --Weird   CAPS-- "), "weird-caps");
});

test("qualityGate passes well-formed content", () => {
  const draft = makeGoodPost();
  const gate = qualityGate(draft, { primaryKeyword: "brake repair" }, SETTINGS, []);
  assert.equal(gate.passed, true);
  assert.ok(gate.score >= 70, `score ${gate.score}`);
  assert.ok(gate.words >= 900);
});

test("qualityGate fails thin content and banned phrases", () => {
  const draft = makeGoodPost();
  draft.contentHtml = "<p>tiny</p>";
  const gate = qualityGate(draft, { primaryKeyword: "brake repair" }, SETTINGS, []);
  assert.equal(gate.passed, false);

  const banned = qualityGate(
    { ...makeGoodPost(), contentHtml: "<p>delve into this tapestry of content" + " word".repeat(905) + "</p>" },
    { primaryKeyword: "zzz-no-match" },
    SETTINGS,
    []
  );
  const aiCheck = banned.checks.find((c) => c.name === "no_ai_tells");
  assert.equal(aiCheck.ok, false);
});

test("qualityGate catches duplicate titles", () => {
  const draft = makeGoodPost();
  const gate = qualityGate(draft, { primaryKeyword: "brake repair" }, SETTINGS, [draft.title]);
  const dup = gate.checks.find((c) => c.name === "no_duplicate_title");
  assert.equal(dup.ok, false);
});

test("settings: defaults when no row, clamps on upsert", async () => {
  const defaults = await getAgentSettings("no-such-client");
  assert.equal(defaults.contentAutonomy, "draft_only");
  assert.equal(defaults.postsPerWeek, 3);

  await upsertAgentSettings(CID, { postsPerWeek: 99, contentAutonomy: "bogus", publishHour: 99 });
  const after = await getAgentSettings(CID);
  assert.equal(after.postsPerWeek, 7, "clamped to 7");
  assert.notEqual(after.contentAutonomy, "bogus");
  assert.equal(after.publishHour, 23, "clamped to 23");
});

test("isPostDue: due on publish day with capacity, blocked by caps", async () => {
  const settings = { ...SETTINGS };
  const due = await isPostDue(CID, settings);
  assert.equal(due.due, true);

  // daily cap reached
  __seed("wehowareSeoContentJob", [
    { id: "j-today", clientId: CID, status: JOB_STATUS.PUBLISHED, createdAt: new Date(), topic: "x" },
  ]);
  const blocked = await isPostDue(CID, settings);
  assert.equal(blocked.due, false);
  assert.equal(blocked.reason, "daily_cap_reached");
});

test("isPostDue: not due when weekly target met", async () => {
  __seed("wehowareSeoContentJob", [
    { id: "w1", clientId: CID, status: JOB_STATUS.PUBLISHED, createdAt: new Date(Date.now() - 86400000), topic: "a" },
    { id: "w2", clientId: CID, status: JOB_STATUS.PUBLISHED, createdAt: new Date(Date.now() - 2 * 86400000), topic: "b" },
    { id: "w3", clientId: CID, status: JOB_STATUS.PUBLISHED, createdAt: new Date(Date.now() - 3 * 86400000), topic: "c" },
  ]);
  const res = await isPostDue(CID, SETTINGS);
  // today counts toward daily cap first in this fixture? no — daily cap is 1/day,
  // but these are on previous days. weekly target of 3 is met.
  assert.equal(res.due, false);
  assert.equal(res.reason, "weekly_target_met");
});

test("generateNow creates draft blog in draft_only mode", async () => {
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  assert.equal(job.status, JOB_STATUS.PENDING_APPROVAL);
  assert.ok(job.blogId);
  assert.ok(job.qualityScore >= 70);

  const blog = await prisma.wehowareBlog.findUnique({ where: { id: job.blogId } });
  assert.equal(blog.status, "Draft");
  assert.equal(blog.clientId, CID);
  assert.ok(blog.slug.length > 5);
  assert.ok(blog.content.includes("brake repair"));
  assert.equal(blog.seoScore, job.qualityScore);
});

test("full_auto publishes immediately when gate passes", async () => {
  const row = await prisma.wehowareSeoAgentSetting.findUnique({ where: { clientId: CID } });
  await prisma.wehowareSeoAgentSetting.update({ where: { id: row.id }, data: { contentAutonomy: "full_auto" } });
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  assert.equal(job.status, JOB_STATUS.PUBLISHED);
  const blog = await prisma.wehowareBlog.findUnique({ where: { id: job.blogId } });
  assert.equal(blog.status, "Published");
  assert.ok(blog.publishedAt instanceof Date);
});

test("full_auto suppresses publish when gate fails — safety invariant", async () => {
  const row = await prisma.wehowareSeoAgentSetting.findUnique({ where: { clientId: CID } });
  await prisma.wehowareSeoAgentSetting.update({ where: { id: row.id }, data: { contentAutonomy: "full_auto" } });
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(false)); // thin content
  const job = await generateNow(CID);
  assert.equal(job.status, JOB_STATUS.PENDING_APPROVAL, "must NOT auto-publish");
  assert.equal(job.qualityReport.autoPublishSuppressed, true);
  const blog = await prisma.wehowareBlog.findUnique({ where: { id: job.blogId } });
  assert.equal(blog.status, "Draft");
});

test("approveJob publishes, rejectJob archives", async () => {
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);

  const approved = await approveJob(job.id, "user-1");
  assert.equal(approved.status, JOB_STATUS.PUBLISHED);
  const blog = await prisma.wehowareBlog.findUnique({ where: { id: job.blogId } });
  assert.equal(blog.status, "Published");

  // second generation for reject test
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job2 = await generateNow(CID);
  const rejected = await rejectJob(job2.id, "off-brand");
  assert.equal(rejected.status, JOB_STATUS.REJECTED);
  assert.equal(rejected.rejectedReason, "off-brand");
  // blog stays a draft, never published
  const blog2 = await prisma.wehowareBlog.findUnique({ where: { id: job2.blogId } });
  assert.equal(blog2.status, "Draft");
});

test("approveJob rejects non-pending jobs", async () => {
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  await approveJob(job.id, "user-1");
  await assert.rejects(() => approveJob(job.id, "user-1"), /not pending approval/);
});

test("executeJob marks failure when LLM output invalid", async () => {
  __programResponse(TOPIC_JSON);
  __programResponse("this is not json at all");
  const job = await generateNow(CID);
  assert.equal(job.status, JOB_STATUS.FAILED);
  assert.ok(job.error.length > 0);
});

test("internal links: related reading injected when overlap exists", async () => {
  __seed("wehowareBlog", [{
    id: "b-rel", clientId: CID, title: "Brake pads replacement guide",
    slug: "brake-pads-guide", status: "Published", createdAt: new Date(), updatedAt: new Date(),
    publishedAt: new Date(), tags: [],
  }]);
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  const blog = await prisma.wehowareBlog.findUnique({ where: { id: job.blogId } });
  assert.ok(blog.content.includes("Related reading"), "should inject related reading section");
  assert.ok(blog.content.includes("/blog/brake-pads-guide"));
  assert.ok((job.qualityReport.internalLinks || []).length >= 1);
});

test("slugs are unique per client across repeated generations", async () => {
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const j1 = await generateNow(CID);
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const j2 = await generateNow(CID);
  const b1 = await prisma.wehowareBlog.findUnique({ where: { id: j1.blogId } });
  const b2 = await prisma.wehowareBlog.findUnique({ where: { id: j2.blogId } });
  assert.notEqual(b1.slug, b2.slug);
});

// ----------------------------------------------------------------
// Apply engine tests
// ----------------------------------------------------------------
import {
  applySuggestion,
  rollbackSuggestion,
  autoApplySuggestions,
  SAFE_FIELDS,
} from "@/lib/seo-agent/apply-suggestions";

function seedBlogAndSuggestion(fieldName = "metaDescription", overrides = {}) {
  __seed("wehowareBlog", [{
    id: "apply-b1", clientId: CID, title: "Existing post", slug: "existing-post",
    status: "Published", metaDescription: null, content: "<p>x</p>", tags: [],
    createdAt: new Date(), updatedAt: new Date(),
  }]);
  __seed("wehowareSeoAnalyserSuggestion", [{
    id: "sug-1", clientId: CID, issueId: "issue-1", itemType: "blog", itemId: "apply-b1",
    fixType: "meta", fieldName, action: "set", status: "pending",
    currentValue: null,
    suggestedValue: "A well-written meta description that clearly describes this post and entices the click.",
    createdAt: new Date(), updatedAt: new Date(),
    ...overrides,
  }]);
}

test("applySuggestion writes value and stores rollback snapshot", async () => {
  __reset(); __resetProgrammed();
  seedBlogAndSuggestion();
  const applied = await applySuggestion("sug-1", { appliedBy: "user-9" });
  assert.equal(applied.status, "applied");
  assert.equal(applied.appliedBy, "user-9");
  const blog = await prisma.wehowareBlog.findUnique({ where: { id: "apply-b1" } });
  assert.ok(blog.metaDescription.startsWith("A well-written meta description"));
});

test("rollbackSuggestion restores the prior value", async () => {
  __reset(); __resetProgrammed();
  seedBlogAndSuggestion();
  await applySuggestion("sug-1");
  const rolled = await rollbackSuggestion("sug-1");
  assert.equal(rolled.status, "rolled_back");
  const blog = await prisma.wehowareBlog.findUnique({ where: { id: "apply-b1" } });
  assert.equal(blog.metaDescription, null, "restored to original null");
});

test("applySuggestion rejects invalid values", async () => {
  __reset(); __resetProgrammed();
  seedBlogAndSuggestion("metaDescription", { suggestedValue: "too short" });
  await assert.rejects(() => applySuggestion("sug-1"), /length/);
});

test("autoApplySuggestions only touches safe fields, skips content", async () => {
  __reset(); __resetProgrammed();
  seedBlogAndSuggestion("metaTitle", {
    suggestedValue: "A Properly Sized Meta Title For Testing",
  });
  __seed("wehowareSeoAnalyserSuggestion", [{
    id: "sug-content", clientId: CID, issueId: "issue-2", itemType: "blog", itemId: "apply-b1",
    fixType: "content", fieldName: "content", action: "set", status: "pending",
    suggestedValue: "<p>rewritten body</p>", createdAt: new Date(), updatedAt: new Date(),
  }]);
  const res = await autoApplySuggestions(CID);
  assert.equal(res.applied, 1, "metaTitle applied");
  assert.equal(res.skipped, 1, "content skipped — never auto-applied");
  const blog = await prisma.wehowareBlog.findUnique({ where: { id: "apply-b1" } });
  assert.equal(blog.content, "<p>x</p>", "body untouched");
  assert.equal(blog.metaTitle, "A Properly Sized Meta Title For Testing");
});

test("SAFE_FIELDS never includes content", () => {
  assert.equal(SAFE_FIELDS.has("content"), false);
  assert.equal(SAFE_FIELDS.has("metaTitle"), true);
});

// ----------------------------------------------------------------
// Keyword configuration tests
// ----------------------------------------------------------------
import {
  parseKeywordConfig,
  selectKeywordsForPost,
  normalizeKeywordConfigForSave,
  primariesFromJob,
} from "@/lib/seo-agent/keywords";

test("parseKeywordConfig: legacy array becomes primary list", () => {
  const cfg = parseKeywordConfig(["brake repair", "oil change"]);
  assert.deepEqual(cfg.primary, ["brake repair", "oil change"]);
  assert.deepEqual(cfg.secondary, []);
  assert.equal(cfg.primaryPerPost, 1);
  assert.equal(cfg.secondaryPerPost, 2);
  assert.equal(cfg.mixing, "strict");
});

test("parseKeywordConfig: object shape normalized, clamped, deduped", () => {
  const cfg = parseKeywordConfig({
    primary: ["Brake Repair", "brake repair", "oil change"],
    secondary: ["car care"],
    primaryPerPost: 99,
    secondaryPerPost: -5,
    mixing: "bogus",
  });
  assert.deepEqual(cfg.primary, ["Brake Repair", "oil change"], "deduped case-insensitively, first case wins");
  assert.equal(cfg.primaryPerPost, 3, "clamped to max 3");
  assert.equal(cfg.secondaryPerPost, 0, "clamped to min 0");
  assert.equal(cfg.mixing, "strict", "invalid mixing falls back to strict");
});

test("parseKeywordConfig: garbage input yields defaults", () => {
  assert.deepEqual(parseKeywordConfig(null).primary, []);
  assert.deepEqual(parseKeywordConfig(42).primary, []);
  assert.deepEqual(parseKeywordConfig("nope").primary, []);
});

test("selectKeywordsForPost strict: respects per-post counts", () => {
  const cfg = parseKeywordConfig({
    primary: ["a", "b", "c"], secondary: ["x", "y", "z"],
    primaryPerPost: 2, secondaryPerPost: 2, mixing: "strict",
  });
  const sel = selectKeywordsForPost(cfg, []);
  assert.equal(sel.primaryKeywords.length, 2);
  assert.equal(sel.secondaryKeywords.length, 2);
  for (const p of sel.primaryKeywords) assert.ok(["a", "b", "c"].includes(p), "primary from primary pool only");
  for (const x of sel.secondaryKeywords) assert.ok(["x", "y", "z"].includes(x), "secondary from secondary pool only");
});

test("selectKeywordsForPost strict rotation: prefers unused primaries", () => {
  const cfg = parseKeywordConfig({
    primary: ["a", "b", "c"], secondary: [], primaryPerPost: 1, secondaryPerPost: 0, mixing: "strict",
  });
  const sel = selectKeywordsForPost(cfg, ["a", "b"]);
  assert.deepEqual(sel.primaryKeywords, ["c"], "the only unused primary must be chosen");
});

test("selectKeywordsForPost rotation resets when all used", () => {
  const cfg = parseKeywordConfig({
    primary: ["a", "b"], secondary: [], primaryPerPost: 1, secondaryPerPost: 0, mixing: "strict",
  });
  const sel = selectKeywordsForPost(cfg, ["a", "b"]);
  assert.equal(sel.primaryKeywords.length, 1, "still produces a keyword after full cycle");
});

test("selectKeywordsForPost flexible: any keyword can be primary", () => {
  const cfg = parseKeywordConfig({
    primary: ["a"], secondary: ["x", "y", "z", "w", "v"],
    primaryPerPost: 1, secondaryPerPost: 2, mixing: "flexible",
  });
  // Run several times — with a 6-entry pool, primary should sometimes not be "a"
  const primariesSeen = new Set();
  for (let i = 0; i < 40; i++) {
    const sel = selectKeywordsForPost(cfg, []);
    primariesSeen.add(sel.primaryKeywords[0]);
    assert.equal(sel.primaryKeywords.length + sel.secondaryKeywords.length, 3, "total count respected");
    const all = [...sel.primaryKeywords, ...sel.secondaryKeywords];
    assert.equal(new Set(all.map((k) => k.toLowerCase())).size, all.length, "no overlap between roles in one post");
  }
  assert.ok(primariesSeen.size > 1, "flexible mode varies the primary across the combined pool");
});

test("normalizeKeywordConfigForSave keeps arrays as arrays, objects as objects", () => {
  assert.deepEqual(normalizeKeywordConfigForSave(["a", "b"]), ["a", "b"]);
  const obj = normalizeKeywordConfigForSave({ primary: ["a"], secondary: [], primaryPerPost: 1, secondaryPerPost: 1, mixing: "flexible" });
  assert.equal(obj.mixing, "flexible");
  assert.deepEqual(obj.primary, ["a"]);
});

test("primariesFromJob reads brief array, singular, or targetKeywords fallback", () => {
  assert.deepEqual(primariesFromJob({ brief: { primaryKeywords: ["a", "b"] } }), ["a", "b"]);
  assert.deepEqual(primariesFromJob({ brief: { primaryKeyword: "solo" } }), ["solo"]);
  assert.deepEqual(primariesFromJob({ targetKeywords: ["t1", "t2"] }), ["t1"]);
  assert.deepEqual(primariesFromJob({}), []);
});

test("settings round-trip: structured keyword config survives save + read", async () => {
  __reset(); __resetProgrammed();
  __seed("wehowareClient", [{ id: CID, name: "Rapid Fix" }]);
  const kwCfg = {
    primary: ["brake repair", "winter tires"],
    secondary: ["mechanic scarborough"],
    primaryPerPost: 1,
    secondaryPerPost: 1,
    mixing: "strict",
  };
  await upsertAgentSettings(CID, { seedKeywords: kwCfg });
  const after = await getAgentSettings(CID);
  assert.deepEqual(after.keywordConfig.primary, ["brake repair", "winter tires"]);
  assert.equal(after.keywordConfig.mixing, "strict");
  assert.equal(after.keywordConfig.primaryPerPost, 1);
});

test("generation with configured keywords: job brief carries assigned primaries", async () => {
  __reset(); __resetProgrammed();
  __seed("wehowareClient", [{ id: CID, name: "Rapid Fix" }]);
  __seed("wehowareSeoAgentSetting", [{
    id: "s1", clientId: CID, ...SETTINGS,
    seedKeywords: {
      primary: ["brake repair", "winter tires"],
      secondary: ["mechanic scarborough", "car care"],
      primaryPerPost: 1, secondaryPerPost: 1, mixing: "strict",
    },
  }]);
  __programResponse(JSON.stringify({
    topic: "Winter tires in Scarborough",
    primaryKeywords: ["winter tires"],
    secondaryKeywords: ["mechanic scarborough"],
    searchIntent: "commercial",
  }));
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  assert.equal(job.brief.primaryKeywords.length, 1, "exactly one primary per settings");
  assert.ok(["brake repair", "winter tires"].includes(job.brief.primaryKeywords[0]), "primary comes from configured list");
  assert.equal(job.brief.secondaryKeywords.length, 1, "exactly one secondary per settings");
  assert.ok(["mechanic scarborough", "car care"].includes(job.brief.secondaryKeywords[0]), "secondary comes from configured list");
  assert.equal(job.status, JOB_STATUS.PENDING_APPROVAL);
});

test("generation rotation: second post picks the other primary", async () => {
  __reset(); __resetProgrammed();
  __seed("wehowareClient", [{ id: CID, name: "Rapid Fix" }]);
  __seed("wehowareSeoAgentSetting", [{
    id: "s1", clientId: CID, ...SETTINGS,
    seedKeywords: {
      primary: ["alpha keyword", "beta keyword"],
      secondary: [], primaryPerPost: 1, secondaryPerPost: 0, mixing: "strict",
    },
  }]);
  // Pre-seed a job that already used both except one — deterministic rotation check
  __seed("wehowareSeoContentJob", [{
    id: "j-prev", clientId: CID, status: "published", topic: "old", createdAt: new Date(),
    brief: { primaryKeywords: ["alpha keyword"] }, targetKeywords: ["alpha keyword"],
  }]);
  __programResponse(JSON.stringify({
    topic: "Beta topic", primaryKeywords: ["beta keyword"], secondaryKeywords: [], searchIntent: "commercial",
  }));
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  assert.deepEqual(job.brief.primaryKeywords, ["beta keyword"], "unused primary must be chosen");
});

test("qualityGate multi-primary: missing primary in body fails that check", () => {
  const draft = makeGoodPost("brake repair");
  const gate = qualityGate(draft, { primaryKeywords: ["brake repair", "winter tires"] }, SETTINGS, []);
  const multi = gate.checks.find((c) => c.name === "all_primary_keywords_in_body");
  assert.ok(multi, "multi-primary check exists");
  assert.equal(multi.ok, false, "winter tires absent from body");
});

test("qualityGate secondary coverage check appears when secondaries assigned", () => {
  const draft = makeGoodPost("brake repair");
  const gate = qualityGate(draft, { primaryKeywords: ["brake repair"], secondaryKeywords: ["mechanic scarborough"] }, SETTINGS, []);
  const cov = gate.checks.find((c) => c.name === "secondary_keyword_coverage");
  assert.ok(cov, "coverage check exists");
  assert.equal(cov.ok, false, "secondary not in body → fails when below half coverage");
});

// ----------------------------------------------------------------
// Structured FAQ tests
// ----------------------------------------------------------------
test("generated posts create structured FAQ rows", async () => {
  __reset(); __resetProgrammed();
  __seed("wehowareClient", [{ id: CID, name: "Rapid Fix" }]);
  __seed("wehowareSeoAgentSetting", [{ id: "s1", clientId: CID, ...SETTINGS }]);
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  assert.equal(job.status, JOB_STATUS.PENDING_APPROVAL);
  const faqs = await prisma.wehowareBlogFaq.findMany({ where: { blogId: job.blogId } });
  assert.equal(faqs.length, 3, "three FAQ rows created");
  assert.equal(faqs[0].displayOrder, 0);
  assert.equal(faqs[0].active, true);
  assert.ok(faqs[0].question.length > 10);
  assert.ok(faqs[0].answer.length > 20);
  assert.equal(faqs[0].clientId, CID);
});

test("quality gate includes structured FAQ check", async () => {
  const withFaqs = qualityGate(
    { ...makeGoodPost(), faqs: [{ question: "q1?", answer: "a1" }, { question: "q2?", answer: "a2" }] },
    { primaryKeyword: "brake repair" }, SETTINGS, []
  );
  const check = withFaqs.checks.find((c) => c.name === "faq_structured_present");
  assert.ok(check, "faq check exists");
  assert.equal(check.ok, true);

  const without = qualityGate(makeGoodPost(), { primaryKeyword: "brake repair" }, SETTINGS, []);
  const check2 = without.checks.find((c) => c.name === "faq_structured_present");
  assert.equal(check2.ok, false, "no faqs → check fails");
});

test("writePost parses and sanitizes faqs from LLM output", async () => {
  __reset(); __resetProgrammed();
  __programResponse(JSON.stringify({
    title: "t", excerpt: "e", contentHtml: "<p>x</p>", metaTitle: "m", metaDescription: "d",
    faqs: [
      { question: "  good question?  ", answer: "  good answer  " },
      { question: "", answer: "no question — dropped" },
      { answer: "no question key — dropped" },
      "garbage",
      { question: "q2", answer: "a2" },
    ],
  }));
  const out = await writePost(CID, SETTINGS, { topic: "t", primaryKeyword: "k" });
  assert.equal(out.faqs.length, 2, "only valid faq pairs survive");
  assert.equal(out.faqs[0].question, "good question?", "trimmed");
  assert.equal(out.faqs[1].question, "q2");
});

// ----------------------------------------------------------------
// Service-area rotation + content uniqueness tests
// ----------------------------------------------------------------
import { selectAreasForPost, contentSimilarity, areasFromJob } from "@/lib/seo-agent/keywords";

test("selectAreasForPost rotates through areas preferring unused", () => {
  const areas = ["Scarborough", "Toronto", "North York"];
  const first = selectAreasForPost(areas, 1, []);
  assert.equal(first.length, 1);
  assert.ok(areas.includes(first[0]));
  // with two used, must pick the remaining one
  const third = selectAreasForPost(areas, 1, ["scarborough", "toronto"]);
  assert.deepEqual(third, ["North York"]);
  // multi-select respects count
  const two = selectAreasForPost(areas, 2, []);
  assert.equal(two.length, 2);
  // empty list safe
  assert.deepEqual(selectAreasForPost([], 1, []), []);
  // count capped by list size
  assert.equal(selectAreasForPost(["only"], 3, []).length, 1);
});

test("contentSimilarity: identical texts near 1, distinct texts near 0", () => {
  const a = "brake repair keeps your car safe on scarborough roads in winter".repeat(5);
  assert.ok(contentSimilarity(a, a) > 0.95, "identical ~1");
  const b = "cloud migration planning for small business databases and email systems".repeat(5);
  assert.ok(contentSimilarity(a, b) < 0.1, "unrelated ~0");
  // partially overlapping — same topic different content stays moderate-low
  const c = "winter driving in scarborough means checking brakes before the cold snap".repeat(5);
  const sim = contentSimilarity(a, c);
  assert.ok(sim < 0.5, `topically related but distinct text stays below duplicate threshold (got ${sim.toFixed(2)})`);
});

test("areasFromJob reads brief focusAreas", () => {
  assert.deepEqual(areasFromJob({ brief: { focusAreas: ["Scarborough"] } }), ["Scarborough"]);
  assert.deepEqual(areasFromJob({ brief: {} }), []);
  assert.deepEqual(areasFromJob({}), []);
});

test("generation records focusAreas in the job brief", async () => {
  __reset(); __resetProgrammed();
  __seed("wehowareClient", [{ id: CID, name: "Rapid Fix" }]);
  __seed("wehowareSeoAgentSetting", [{
    id: "s1", clientId: CID, ...SETTINGS,
    serviceAreas: ["Scarborough", "Toronto"],
    seedKeywords: { primary: ["brake repair"], secondary: [], primaryPerPost: 1, secondaryPerPost: 0, mixing: "strict", areasPerPost: 1 },
  }]);
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  assert.equal(job.brief.focusAreas.length, 1, "one focus area per post");
  assert.ok(["Scarborough", "Toronto"].includes(job.brief.focusAreas[0]));
});

test("area rotation: second post focuses the other area", async () => {
  __reset(); __resetProgrammed();
  __seed("wehowareClient", [{ id: CID, name: "Rapid Fix" }]);
  __seed("wehowareSeoAgentSetting", [{
    id: "s1", clientId: CID, ...SETTINGS,
    serviceAreas: ["Scarborough", "Toronto"],
    seedKeywords: { primary: ["brake repair"], secondary: [], primaryPerPost: 1, secondaryPerPost: 0, mixing: "strict", areasPerPost: 1 },
  }]);
  __seed("wehowareSeoContentJob", [{
    id: "j-prev-area", clientId: CID, status: "published", topic: "old", createdAt: new Date(),
    brief: { primaryKeywords: ["oil change"], focusAreas: ["Scarborough"] }, targetKeywords: ["oil change"],
  }]);
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  assert.deepEqual(job.brief.focusAreas, ["Toronto"], "unused area must be chosen");
});

test("similarity gate blocks near-duplicate content", async () => {
  __reset(); __resetProgrammed();
  __seed("wehowareClient", [{ id: CID, name: "Rapid Fix" }]);
  __seed("wehowareSeoAgentSetting", [{ id: "s1", clientId: CID, ...SETTINGS }]);
  // an existing post whose body IS the generated body (simulated worst case)
  const dupe = makeGoodPost();
  __seed("wehowareBlog", [{
    id: "b-dupe", clientId: CID, title: "Different title entirely", slug: "other-post",
    status: "Published", content: dupe.contentHtml, tags: [],
    createdAt: new Date(), updatedAt: new Date(),
  }]);
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  assert.equal(job.qualityReport.similarityBlocked, true, "near-identical body flagged");
  assert.ok(job.qualityReport.maxSimilarity > 0.5);
  const uniq = job.qualityReport.checks.find((c) => c.name === "content_uniqueness");
  assert.ok(uniq, "uniqueness check reported");
  assert.equal(uniq.ok, false);
});

test("similarity gate passes genuinely distinct content", async () => {
  __reset(); __resetProgrammed();
  __seed("wehowareClient", [{ id: CID, name: "Rapid Fix" }]);
  __seed("wehowareSeoAgentSetting", [{ id: "s1", clientId: CID, ...SETTINGS }]);
  __seed("wehowareBlog", [{
    id: "b-distinct", clientId: CID, title: "Cloud migration guide", slug: "cloud-post",
    status: "Published", content: "<p>cloud migration databases email hosting saas infrastructure planning</p>".repeat(30), tags: [],
    createdAt: new Date(), updatedAt: new Date(),
  }]);
  __programResponse(TOPIC_JSON);
  __programResponse(postJson(true));
  const job = await generateNow(CID);
  assert.equal(job.qualityReport.similarityBlocked, false);
  assert.ok(job.qualityReport.maxSimilarity < 0.5);
});

// ----------------------------------------------------------------
// Humanization + keyword bolding tests
// ----------------------------------------------------------------
import { boldKeywordsInHtml, sanitizeDashes } from "@/lib/seo-agent/generation";

test("sanitizeDashes removes em/en dashes without artifacts", () => {
  assert.equal(sanitizeDashes("Winter is coming — and batteries fail"), "Winter is coming, and batteries fail");
  assert.equal(sanitizeDashes("costs \u2013 or more"), "costs, or more");
  assert.ok(!/[\u2014\u2013]/.test(sanitizeDashes("a — b — c \u2013 d")));
  assert.equal(sanitizeDashes("no dashes here"), "no dashes here");
  // no double-comma artifacts
  assert.ok(!sanitizeDashes("x —, y").includes(",,"));
});

test("boldKeywordsInHtml bolds all occurrences, preserves case", () => {
  const out = boldKeywordsInHtml("<p>Brake repair matters. Get brake repair done.</p>", ["brake repair"]);
  assert.ok(out.includes("<strong>Brake repair</strong>"));
  assert.ok(out.includes("<strong>brake repair</strong>"));
  assert.equal((out.match(/<strong>/g) || []).length, 2);
});

test("boldKeywordsInHtml never double-wraps overlapping keywords", () => {
  const out = boldKeywordsInHtml("<p>brake repair scarborough is the target</p>", ["brake repair", "brake repair scarborough"]);
  assert.ok(!out.includes("<strong><strong>"), "no nesting");
  assert.ok(out.includes("<strong>brake repair scarborough</strong>"), "longest keyword wins whole");
});

test("boldKeywordsInHtml skips links, existing strong, and tag attributes", () => {
  const out = boldKeywordsInHtml(
    '<p title="brake repair">x</p><a href="/y">brake repair</a><strong>brake repair</strong>',
    ["brake repair"]
  );
  assert.ok(out.includes('title="brake repair"'), "attribute untouched");
  assert.equal((out.match(/<strong>/g) || []).length, 1, "only the pre-existing strong remains — nothing added");
});

test("qualityGate fails content with em-dashes", () => {
  const draft = makeGoodPost();
  draft.contentHtml = draft.contentHtml + "<p>winter driving — what to know</p>";
  const gate = qualityGate(draft, { primaryKeyword: "brake repair" }, SETTINGS, []);
  const dash = gate.checks.find((c) => c.name === "no_em_dashes");
  assert.ok(dash, "dash check exists");
  assert.equal(dash.ok, false);
});

test("qualityGate expanded AI-tell detection", () => {
  const draft = makeGoodPost();
  draft.contentHtml = "<p>When it comes to brake repair, it's important to note the cutting-edge solutions. " + "word ".repeat(900) + "</p>";
  const gate = qualityGate(draft, { primaryKeyword: "brake repair" }, SETTINGS, []);
  const tells = gate.checks.find((c) => c.name === "no_ai_tells");
  assert.equal(tells.ok, false);
});

test("writePost output has dashes sanitized and keywords bolded", async () => {
  __reset(); __resetProgrammed();
  __programResponse(JSON.stringify({
    title: "Brake Repair — Winter Guide",
    excerpt: "e",
    contentHtml: "<p>brake repair keeps you safe — especially in winter. brake repair matters.</p>",
    metaTitle: "m", metaDescription: "d",
  }));
  const out = await writePost(CID, SETTINGS, { topic: "t", primaryKeywords: ["brake repair"], primaryKeyword: "brake repair", secondaryKeywords: [] });
  assert.ok(!out.title.includes("\u2014"), "title dash-free");
  assert.ok(!out.contentHtml.includes("\u2014"), "body dash-free");
  assert.ok(out.contentHtml.includes("<strong>brake repair</strong>"), "keyword bolded in body");
});
