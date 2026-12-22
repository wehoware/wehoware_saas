/**
 * POST /api/v1/cron
 *
 * Internal cron job dispatcher. Secured via CRON_SECRET header.
 * Called by an external scheduler (cron job, Vercel Cron, etc.)
 *
 * Supported job types (via ?type= query param):
 *   - publish_scheduled_posts  (every 1 minute)
 *   - refresh_tokens           (every hour)
 *   - retry_failed_posts       (every 15 minutes)
 *   - collect_post_metrics     (every 6 hours)
 *   - recover_stuck_publishing (every 5 minutes)
 *
 * Note: The HMAC-verified /api/cron/[job] endpoint is the preferred
 * entrypoint. This legacy route is kept for backward compatibility.
 */
import { NextResponse } from "next/server";
import {
  publishScheduledPosts,
  refreshExpiringTokens,
  retryFailedPosts,
  collectPostMetrics,
  recoverStuckPublishing,
  socialInboxSyncJob,
} from "@/lib/cron-jobs/social-media";
import { runRingCentralCallSync } from "@/lib/ringcentral";
import { syncAllMetaLeads } from "@/lib/meta-leads";
import { runSeoAgentDispatcher } from "@/lib/seo-agent/dispatcher";
import { syncGoogleCallTruth, syncAdsCampaigns } from "@/lib/google-ads";
import { runSeoAutoApplyDispatcher } from "@/lib/seo-agent/apply-suggestions";
import { generateOpsReport } from "@/lib/leads/ops-report";
import { sendEmail } from "@/lib/email/ses";
import { startOfDayInTz, dayKeyInTz, BUSINESS_TZ } from "@/lib/timezone";

const CRON_SECRET = process.env.CRON_SECRET;

const JOB_HANDLERS = {
  publish_scheduled_posts: publishScheduledPosts,
  refresh_tokens: refreshExpiringTokens,
  retry_failed_posts: retryFailedPosts,
  collect_post_metrics: collectPostMetrics,
  recover_stuck_publishing: recoverStuckPublishing,
  social_inbox_sync: socialInboxSyncJob,
  ringcentral_call_sync: runRingCentralCallSync,
  meta_lead_sync: syncAllMetaLeads,
  seo_agent_dispatch: runSeoAgentDispatcher,
  seo_auto_apply: runSeoAutoApplyDispatcher,
  google_call_truth_sync: async () => {
    const clientId = process.env.GOOGLE_ADS_WEHOWARE_CLIENT_ID || process.env.RINGCENTRAL_WEHOWARE_CLIENT_ID;
    if (!clientId) return { skipped: true, reason: "no client id env" };
    return syncGoogleCallTruth(clientId, { days: 30 });
  },
  google_ads_campaign_sync: async () => {
    const clientId = process.env.GOOGLE_ADS_WEHOWARE_CLIENT_ID || process.env.RINGCENTRAL_WEHOWARE_CLIENT_ID;
    if (!clientId) return { skipped: true, reason: "no client id env" };
    return syncAdsCampaigns(clientId, { days: 30 });
  },
  // End-of-day operations report — emailed to the owner at 5pm + 10pm Toronto.
  // Analyze everything of the day: calls, first-time leads, conversion
  // outcomes and WHY the unconverted leaked. ?run=5pm|10pm labels the send.
  daily_ops_report: async (request) => {
    const clientId = process.env.GOOGLE_ADS_WEHOWARE_CLIENT_ID || process.env.RINGCENTRAL_WEHOWARE_CLIENT_ID;
    if (!clientId) return { skipped: true, reason: "no client id env" };
    const to = process.env.OPS_REPORT_EMAIL || "akhil@wehoware.com";
    const sp = new URL(request.url).searchParams;
    const runParam = sp.get("run") === "10pm" ? "10pm" : "5pm";

    // Self-guard: the job only sends when the shop clock actually reads the
    // hour the run claims — schedulers may fire it at several UTC hours to
    // cover DST, and the extras no-op here instead of double-sending.
    // ?force=1 overrides (manual testing).
    const now = new Date();
    const torontoHour = Number(new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TZ, hour: "numeric", hour12: false }).format(now));
    const wantHour = runParam === "10pm" ? 22 : 17;
    if (sp.get("force") !== "1" && torontoHour !== wantHour) {
      return { skipped: true, reason: `shop hour is ${torontoHour}, not ${wantHour}`, run: runParam };
    }
    const from = startOfDayInTz(now, BUSINESS_TZ);
    const dayLabel = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TZ, weekday: "short", month: "short", day: "numeric" }).format(now);

    const { report, stats } = await generateOpsReport(clientId, {
      from, to: now, periodLabel: `${dayLabel} (today so far)`,
    });

    const sent = await sendEmail({
      clientId,
      to,
      template: "ops.daily_report",
      context: {
        period_label: dayLabel,
        run_label: runParam === "10pm" ? "10pm final" : "5pm wrap",
        headline: report?.headline || "",
        brief: Array.isArray(report?.ceo_brief) ? report.ceo_brief : [],
        numbers: {
          calls: stats.interactions,
          newLeads: stats.newLeads,
          qualified: stats.qualifiedNew,
          converted: stats.converted,
          collected: stats.revenueDollars,
        },
        losses: Array.isArray(report?.conversion_losses) ? report.conversion_losses.slice(0, 5) : [],
        coaching: Array.isArray(report?.staff_coaching) ? report.staff_coaching.slice(0, 4) : [],
        wins: Array.isArray(report?.what_went_well) ? report.what_went_well.slice(0, 3) : [],
        marketing: Array.isArray(report?.marketing_notes) ? report.marketing_notes.slice(0, 3) : [],
        dashboard_url: "https://www.app.wehoware.ca/admin/calls",
      },
    });
    return { emailed: sent?.status || "unknown", to, run: runParam, stats: { newLeads: stats.newLeads, converted: stats.converted } };
  },
};

export async function POST(request) {
  // Verify cron secret if configured
  if (CRON_SECRET) {
    const authHeader = request.headers.get("x-cron-secret");
    if (authHeader !== CRON_SECRET) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const { searchParams } = new URL(request.url);
  const jobType = searchParams.get("type");

  if (!jobType) {
    return NextResponse.json(
      { error: "Missing required query param: type", availableJobs: Object.keys(JOB_HANDLERS) },
      { status: 400 }
    );
  }

  const handler = JOB_HANDLERS[jobType];
  if (!handler) {
    return NextResponse.json(
      { error: `Unknown job type: ${jobType}`, availableJobs: Object.keys(JOB_HANDLERS) },
      { status: 400 }
    );
  }

  const startedAt = Date.now();
  try {
    await handler(request);
    const durationMs = Date.now() - startedAt;
    console.info(`[cron] ${jobType} completed in ${durationMs}ms`);
    return NextResponse.json({ success: true, job: jobType, durationMs });
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    console.error(`[cron] ${jobType} failed after ${durationMs}ms:`, err);
    return NextResponse.json({ error: err.message, job: jobType, durationMs }, { status: 500 });
  }
}
