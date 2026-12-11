/**
 * SEO agent dispatcher — decides when posts are due per client, executes
 * generation jobs, and handles approval/publishing transitions.
 *
 * Autonomy modes (contentAutonomy):
 *   draft_only           generate -> Draft blog + pending_approval (human publishes)
 *   approve_then_publish generate -> pending_approval; one click publishes
 *   full_auto            generate -> publish immediately IF quality gate passes,
 *                        otherwise falls back to pending_approval (never auto-
 *                        publishes sub-threshold content)
 */
import { prisma } from "@/lib/prisma";
import { getAgentSettings } from "./settings";
import {
  pickTopic,
  writePost,
  qualityGate,
  injectInternalLinks,
  getExistingTitles,
  slugify,
} from "./generation";

export const JOB_STATUS = {
  QUEUED: "queued",
  GENERATING: "generating",
  PENDING_APPROVAL: "pending_approval",
  PUBLISHED: "published",
  REJECTED: "rejected",
  FAILED: "failed",
};

async function uniqueSlug(clientId, base) {
  let slug = base || "post";
  let candidate = slug;
  for (let i = 2; i <= 20; i++) {
    const existing = await prisma.wehowareBlog.findFirst({
      where: { clientId, slug: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
    candidate = `${slug}-${i}`;
  }
  return `${slug}-${Date.now()}`;
}

function startOfToday() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/**
 * Is a post due for this client right now?
 * Due = today is one of publishDays AND jobs created today < maxPostsPerDay
 * AND no job is already queued/generating/pending for today.
 */
export async function isPostDue(clientId, settings) {
  const todayDow = new Date().getUTCDay(); // 0=Sun
  const days = settings.publishDays?.length ? settings.publishDays : [1, 3, 5];
  if (!days.includes(todayDow)) return { due: false, reason: "not_a_publish_day" };

  const jobsToday = await prisma.wehowareSeoContentJob.count({
    where: { clientId, createdAt: { gte: startOfToday() } },
  });
  if (jobsToday >= (settings.maxPostsPerDay || 1)) {
    return { due: false, reason: "daily_cap_reached" };
  }

  const inFlight = await prisma.wehowareSeoContentJob.count({
    where: {
      clientId,
      status: { in: [JOB_STATUS.QUEUED, JOB_STATUS.GENERATING] },
    },
  });
  if (inFlight > 0) return { due: false, reason: "job_in_flight" };

  // Rough pacing: postsPerWeek spread over 7 days — if enough posts were
  // already made this week, skip even on a publish day.
  const weekAgo = new Date(Date.now() - 7 * 86400000);
  const jobsThisWeek = await prisma.wehowareSeoContentJob.count({
    where: {
      clientId,
      createdAt: { gte: weekAgo },
      status: { notIn: [JOB_STATUS.REJECTED, JOB_STATUS.FAILED] },
    },
  });
  if (jobsThisWeek >= (settings.postsPerWeek || 3)) {
    return { due: false, reason: "weekly_target_met" };
  }

  return { due: true };
}

/**
 * Create a job and execute it immediately (sequential, safe for small scale).
 * Returns the job row.
 */
export async function generateNow(clientId, { trigger = "manual" } = {}) {
  const settings = await getAgentSettings(clientId);
  const topicInfo = await pickTopic(clientId, settings);

  const primaryKeywords = Array.isArray(topicInfo.primaryKeywords) && topicInfo.primaryKeywords.length
    ? topicInfo.primaryKeywords
    : [topicInfo.primaryKeyword].filter(Boolean);

  const job = await prisma.wehowareSeoContentJob.create({
    data: {
      clientId,
      topic: topicInfo.topic,
      targetKeywords: [...primaryKeywords, ...(topicInfo.secondaryKeywords || [])],
      autonomyMode: settings.contentAutonomy,
      brief: {
        primaryKeywords,
        primaryKeyword: primaryKeywords[0] || "",
        secondaryKeywords: topicInfo.secondaryKeywords || [],
        focusAreas: topicInfo.focusAreas || [],
        searchIntent: topicInfo.searchIntent,
        trigger,
      },
      status: JOB_STATUS.QUEUED,
    },
  });

  return executeJob(job.id);
}

/**
 * Execute a queued job: write -> gate -> inject links -> create blog ->
 * publish or queue for approval depending on autonomy + gate outcome.
 */
export async function executeJob(jobId) {
  const job = await prisma.wehowareSeoContentJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error(`Job not found: ${jobId}`);
  const settings = await getAgentSettings(job.clientId);

  await prisma.wehowareSeoContentJob.update({
    where: { id: jobId },
    data: { status: JOB_STATUS.GENERATING, error: null },
  });

  try {
    const primaryKeywords = Array.isArray(job.brief?.primaryKeywords) && job.brief.primaryKeywords.length
      ? job.brief.primaryKeywords
      : [job.brief?.primaryKeyword || job.targetKeywords?.[0] || job.topic].filter(Boolean);
    const topicInfo = {
      topic: job.topic,
      primaryKeywords,
      primaryKeyword: primaryKeywords[0] || "",
      secondaryKeywords: job.brief?.secondaryKeywords || (job.targetKeywords || []).slice(primaryKeywords.length),
      focusAreas: job.brief?.focusAreas || [],
      searchIntent: job.brief?.searchIntent || "informational",
    };

    const draft = await writePost(job.clientId, settings, topicInfo);
    const existingTitles = await getExistingTitles(job.clientId);
    const gate = qualityGate(draft, topicInfo, settings, existingTitles);
    const linked = await injectInternalLinks(job.clientId, draft, topicInfo, settings);
    const finalHtml = linked.contentHtml;

    // Content-uniqueness gate — word-shingle similarity vs recent posts.
    // Catches near-duplicate bodies even when titles differ. Above the
    // threshold the post is treated as gate-failed: never auto-published,
    // flagged in the report for human review.
    let maxSimilarity = 0;
    let similarityBlocked = false;
    try {
      const { contentSimilarity } = await import("./keywords.js");
      const recentBodies = await prisma.wehowareBlog.findMany({
        where: { clientId: job.clientId },
        orderBy: { createdAt: "desc" },
        take: 30,
        select: { content: true },
      });
      for (const row of recentBodies) {
        const sim = contentSimilarity(finalHtml, row.content);
        if (sim > maxSimilarity) maxSimilarity = sim;
      }
      similarityBlocked = maxSimilarity >= 0.5;
    } catch { /* similarity is best-effort */ }
    if (similarityBlocked) {
      gate.passed = false;
      gate.checks.push({
        name: "content_uniqueness",
        ok: false,
        weight: 30,
        detail: `too similar to an existing post (${(maxSimilarity * 100).toFixed(0)}% overlap)`,
      });
    }

    const slug = await uniqueSlug(job.clientId, slugify(draft.title));
    const words = gate.words || 0;
    const publish =
      settings.contentAutonomy === "full_auto" && gate.passed;

    const blog = await prisma.wehowareBlog.create({
      data: {
        clientId: job.clientId,
        title: draft.title,
        slug,
        excerpt: draft.excerpt,
        content: finalHtml,
        status: publish ? "Published" : "Draft",
        publishedAt: publish ? new Date() : null,
        metaTitle: draft.metaTitle,
        metaDescription: draft.metaDescription,
        openGraphTitle: draft.metaTitle,
        openGraphDescription: draft.metaDescription,
        twitterTitle: draft.metaTitle,
        twitterDescription: draft.metaDescription,
        metaKeywords: (job.targetKeywords || []).join(", ").slice(0, 500),
        showToc: true,
        tags: draft.tags,
        readTime: Math.max(1, Math.round(words / 200)),
        seoScore: gate.score,
        targetKeywords: job.targetKeywords || [],
        categoryId: settings.blogCategoryId || null,
        ctaHeading: settings.includeCta !== false ? (settings.ctaHeading || null) : null,
        ctaBody: settings.includeCta !== false ? (settings.ctaBody || null) : null,
        ctaButtonText: settings.includeCta !== false ? (settings.ctaButtonText || null) : null,
        robotsMeta: "index,follow",
        schemaType: "BlogPosting",
      },
    });

    // Structured FAQs — power the client site's accordion and the FAQPage
    // JSON-LD schema the public API emits (rich snippets). Never blocks the
    // job if the write fails.
    if (Array.isArray(draft.faqs) && draft.faqs.length) {
      try {
        await prisma.wehowareBlogFaq.createMany({
          data: draft.faqs.slice(0, 6).map((f, i) => ({
            clientId: job.clientId,
            blogId: blog.id,
            question: f.question,
            answer: f.answer,
            displayOrder: i,
            active: true,
          })),
        });
      } catch (err) {
        console.warn(`[seo-agent] FAQ rows failed for blog ${blog.id}:`, err?.message);
      }
    }

    const finalStatus = publish ? JOB_STATUS.PUBLISHED : JOB_STATUS.PENDING_APPROVAL;
    return prisma.wehowareSeoContentJob.update({
      where: { id: jobId },
      data: {
        status: finalStatus,
        blogId: blog.id,
        qualityScore: gate.score,
        qualityReport: {
          passed: gate.passed,
          words,
          internalLinks: linked.links,
          checks: gate.checks,
          maxSimilarity: Math.round(maxSimilarity * 1000) / 1000,
          similarityBlocked,
          autoPublishSuppressed:
            settings.contentAutonomy === "full_auto" && !gate.passed,
        },
        tokensUsed: (draft.tokensUsed || 0),
        publishedAt: publish ? new Date() : null,
      },
    });
  } catch (err) {
    console.error(`[seo-agent] job ${jobId} failed:`, err);
    return prisma.wehowareSeoContentJob.update({
      where: { id: jobId },
      data: {
        status: JOB_STATUS.FAILED,
        error: String(err?.message || err).slice(0, 2000),
      },
    });
  }
}

/**
 * Approve a pending job — publishes the associated blog immediately.
 */
export async function approveJob(jobId, userId) {
  const job = await prisma.wehowareSeoContentJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error("Job not found");
  if (job.status !== JOB_STATUS.PENDING_APPROVAL) {
    throw new Error(`Job is not pending approval (status: ${job.status})`);
  }
  if (!job.blogId) throw new Error("Job has no blog to publish");

  await prisma.wehowareBlog.update({
    where: { id: job.blogId },
    data: { status: "Published", publishedAt: new Date() },
  });

  return prisma.wehowareSeoContentJob.update({
    where: { id: jobId },
    data: {
      status: JOB_STATUS.PUBLISHED,
      approvedBy: userId || null,
      approvedAt: new Date(),
      publishedAt: new Date(),
    },
  });
}

export async function rejectJob(jobId, reason) {
  const job = await prisma.wehowareSeoContentJob.findUnique({ where: { id: jobId } });
  if (!job) throw new Error("Job not found");
  if (job.status !== JOB_STATUS.PENDING_APPROVAL) {
    throw new Error(`Job is not pending approval (status: ${job.status})`);
  }
  return prisma.wehowareSeoContentJob.update({
    where: { id: jobId },
    data: {
      status: JOB_STATUS.REJECTED,
      rejectedReason: String(reason || "").slice(0, 1000) || null,
    },
  });
}

/**
 * Cron entrypoint — iterate all enabled clients, generate what's due.
 */
export async function runSeoAgentDispatcher() {
  const rows = await prisma.wehowareSeoAgentSetting.findMany({
    where: { enabled: true },
    select: { clientId: true },
  });

  const output = { clients: rows.length, generated: 0, skipped: [], errors: [] };
  for (const { clientId } of rows) {
    try {
      const settings = await getAgentSettings(clientId);
      const dueCheck = await isPostDue(clientId, settings);
      if (!dueCheck.due) {
        output.skipped.push({ clientId, reason: dueCheck.reason });
        continue;
      }
      const job = await generateNow(clientId, { trigger: "cron" });
      if ([JOB_STATUS.PUBLISHED, JOB_STATUS.PENDING_APPROVAL].includes(job.status)) {
        output.generated += 1;
      }
    } catch (err) {
      console.error(`[seo-agent] dispatcher error for client ${clientId}:`, err);
      output.errors.push({ clientId, error: String(err?.message || err).slice(0, 300) });
    }
  }
  return output;
}
