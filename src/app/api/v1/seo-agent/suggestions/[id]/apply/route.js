/**
 * POST /api/v1/seo-agent/suggestions/[id]/apply — apply one approved suggestion.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";
import { applySuggestion } from "@/lib/seo-agent/apply-suggestions";

export const POST = withAuth(async (request, context) => {
  const clientId = request.user?.activeClientId;
  if (!clientId) return NextResponse.json({ error: "Active client context required" }, { status: 400 });
  const { id } = await context.params;
  const sug = await prisma.wehowareSeoAnalyserSuggestion.findFirst({ where: { id, clientId } });
  if (!sug) return NextResponse.json({ error: "Suggestion not found" }, { status: 404 });
  try {
    const updated = await applySuggestion(id, { appliedBy: request.user.id, force: true });
    return NextResponse.json({ suggestion: updated });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}, { allowedRoles: ["admin", "employee"] });
