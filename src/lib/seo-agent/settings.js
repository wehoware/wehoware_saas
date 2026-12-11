/**
 * Per-client SEO agent settings helpers.
 */
import { prisma } from "@/lib/prisma";
import { parseKeywordConfig, normalizeKeywordConfigForSave } from "./keywords.js";

export const CONTENT_AUTONOMY = ["draft_only", "approve_then_publish", "full_auto"];
export const FIX_AUTONOMY = ["suggest", "auto_apply"];

export const DEFAULTS = {
  enabled: false,
  postsPerWeek: 3,
  contentAutonomy: "draft_only",
  onpageAutonomy: "suggest",
  internalLinkAutonomy: "suggest",
  brandVoice: "",
  bannedPhrases: [],
  seedKeywords: [],
  serviceAreas: [],
  publishDays: [1, 3, 5],
  publishHour: 9,
  minQualityScore: 70,
  maxPostsPerDay: 1,
  notifyEmail: "",
  notifyOnDraftReady: true,
  approvalReminderHours: 48,
  targetWordCountMin: 900,
  targetWordCountMax: 1400,
  includeFaq: true,
  includeCta: true,
  ctaHeading: "",
  ctaBody: "",
  ctaButtonText: "",
  blogCategoryId: "",
  includeInternalLinks: true,
  maxInternalLinksPerPost: 3,
  bannedTopics: [],
  useAnalyserKeywords: true,
};

export async function getAgentSettings(clientId) {
  const row = await prisma.wehowareSeoAgentSetting.findUnique({
    where: { clientId },
  });
  if (!row) {
    return { ...DEFAULTS, clientId, keywordConfig: parseKeywordConfig(DEFAULTS.seedKeywords) };
  }
  return {
    ...DEFAULTS,
    ...row,
    bannedPhrases: row.bannedPhrases || [],
    seedKeywords: row.seedKeywords || [],
    serviceAreas: row.serviceAreas || [],
    publishDays: row.publishDays?.length ? row.publishDays : DEFAULTS.publishDays,
    bannedTopics: row.bannedTopics || [],
    keywordConfig: parseKeywordConfig(row.seedKeywords),
  };
}

const EDITABLE = [
  "enabled", "postsPerWeek", "contentAutonomy", "onpageAutonomy",
  "internalLinkAutonomy", "brandVoice", "bannedPhrases", "seedKeywords",
  "serviceAreas", "publishDays", "publishHour", "minQualityScore",
  "maxPostsPerDay", "notifyEmail", "notifyOnDraftReady", "approvalReminderHours",
  "targetWordCountMin", "targetWordCountMax", "includeFaq", "includeCta",
  "ctaHeading", "ctaBody", "ctaButtonText", "blogCategoryId",
  "includeInternalLinks", "maxInternalLinksPerPost", "bannedTopics",
  "useAnalyserKeywords",
];

export async function upsertAgentSettings(clientId, input) {
  const data = {};
  for (const key of EDITABLE) {
    if (input[key] !== undefined) data[key] = input[key];
  }
  // Validation clamps
  if (data.postsPerWeek !== undefined) {
    data.postsPerWeek = Math.min(7, Math.max(1, Number(data.postsPerWeek) || 1));
  }
  if (data.contentAutonomy && !CONTENT_AUTONOMY.includes(data.contentAutonomy)) {
    delete data.contentAutonomy;
  }
  for (const k of ["onpageAutonomy", "internalLinkAutonomy"]) {
    if (data[k] && !FIX_AUTONOMY.includes(data[k])) delete data[k];
  }
  if (data.publishHour !== undefined) {
    data.publishHour = Math.min(23, Math.max(0, Number(data.publishHour) || 9));
  }
  if (data.minQualityScore !== undefined) {
    data.minQualityScore = Math.min(100, Math.max(0, Number(data.minQualityScore) || 70));
  }
  if (data.maxPostsPerDay !== undefined) {
    data.maxPostsPerDay = Math.min(5, Math.max(1, Number(data.maxPostsPerDay) || 1));
  }
  for (const k of ["bannedPhrases", "serviceAreas", "publishDays", "bannedTopics"]) {
    if (data[k] !== undefined && !Array.isArray(data[k])) delete data[k];
  }
  // seedKeywords accepts the legacy array OR the structured keyword-config object
  if (data.seedKeywords !== undefined) {
    if (Array.isArray(data.seedKeywords) || (data.seedKeywords && typeof data.seedKeywords === "object")) {
      data.seedKeywords = normalizeKeywordConfigForSave(data.seedKeywords);
    } else {
      delete data.seedKeywords;
    }
  }
  if (data.targetWordCountMin !== undefined) {
    data.targetWordCountMin = Math.min(3000, Math.max(300, Number(data.targetWordCountMin) || 900));
  }
  if (data.targetWordCountMax !== undefined) {
    data.targetWordCountMax = Math.min(5000, Math.max(500, Number(data.targetWordCountMax) || 1400));
  }
  if (data.maxInternalLinksPerPost !== undefined) {
    data.maxInternalLinksPerPost = Math.min(8, Math.max(0, Number(data.maxInternalLinksPerPost) || 3));
  }
  if (data.approvalReminderHours !== undefined) {
    data.approvalReminderHours = Math.min(336, Math.max(1, Number(data.approvalReminderHours) || 48));
  }
  if (data.blogCategoryId === "") data.blogCategoryId = null;
  return prisma.wehowareSeoAgentSetting.upsert({
    where: { clientId },
    create: { clientId, ...data },
    update: data,
  });
}
