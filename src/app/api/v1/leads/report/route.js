/**
 * POST /api/v1/leads/report — AI operations report over the filtered scope.
 *
 * Thin wrapper over generateOpsReport — which itself is built on the same
 * loadLeadScope module the feed uses, so the report can never describe
 * different numbers than the dashboard shows. Body: the same filter params
 * the list view uses.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { generateOpsReport } from "@/lib/leads/ops-report";

export const POST = withAuth(async (request) => {
  try {
    const clientId = request.user.activeClientId || request.user.clientId;
    if (!clientId) return NextResponse.json({ error: "No active client" }, { status: 400 });

    if (!process.env.PRIVATE_AI_BASE_URL || !process.env.PRIVATE_AI_API_KEY) {
      return NextResponse.json({
        error: "private AI not configured — needs PRIVATE_AI_BASE_URL + PRIVATE_AI_API_KEY in Amplify",
        needsConfig: true,
      }, { status: 503 });
    }

    const body = await request.json().catch(() => ({}));
    const { from, to, direction, line, status, source, type, campaign, keyword, favorite } = body;

    const out = await generateOpsReport(clientId, {
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      direction: direction !== "all" ? direction : undefined,
      line: line !== "all" ? line : undefined,
      status: status !== "all" ? status : undefined,
      source: source !== "all" ? source : undefined,
      type: type !== "all" ? type : undefined,
      campaign: campaign || undefined,
      keyword: keyword || undefined,
      favorite: favorite || undefined,
      periodLabel: "the period the owner is viewing",
    });

    return NextResponse.json({ ok: true, report: out.report, stats: out.stats, scopeMeta: out.scopeMeta, scope: { from, to, direction, line, status, source, type, campaign, keyword } });
  } catch (err) {
    const status = err?.needsConfig ? 503 : err?.retriable ? 502 : 500;
    return NextResponse.json({
      error: String(err?.message || err).slice(0, 200),
      retriable: err?.retriable || undefined,
      needsConfig: err?.needsConfig || undefined,
      raw: err?.raw,
    }, { status });
  }
});
