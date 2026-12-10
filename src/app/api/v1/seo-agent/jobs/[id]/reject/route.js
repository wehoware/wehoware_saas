/**
 * POST /api/v1/seo-agent/jobs/[id]/reject — reject with optional reason.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";
import { rejectJob } from "@/lib/seo-agent/dispatcher";

export const POST = withAuth(async (request, context) => {
  const clientId = request.user?.activeClientId;
  if (!clientId) {
    return NextResponse.json({ error: "Active client context required" }, { status: 400 });
  }
  const { id } = await context.params;
  const job = await prisma.wehowareSeoContentJob.findFirst({ where: { id, clientId } });
  if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });
  let reason = "";
  try {
    const body = await request.json();
    reason = body?.reason || "";
  } catch { /* empty body is fine */ }
  try {
    const updated = await rejectJob(id, reason);
    return NextResponse.json({ job: updated });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}, { allowedRoles: ["admin", "employee"] });
