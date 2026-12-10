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
