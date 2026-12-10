/**
 * GET /api/v1/seo-agent/jobs — list content generation jobs for the active client.
 * Query: status, limit, page
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { prisma } from "@/lib/prisma";

export const GET = withAuth(async (request) => {
  const clientId = request.user?.activeClientId;
  if (!clientId) {
    return NextResponse.json({ error: "Active client context required" }, { status: 400 });
  }
  const { searchParams } = new URL(request.url);
  const status = searchParams.get("status");
  const page = Math.max(1, parseInt(searchParams.get("page"), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit"), 10) || 20));

  const where = { clientId };
  if (status) where.status = status;

  const [items, total, counts] = await Promise.all([
    prisma.wehowareSeoContentJob.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.wehowareSeoContentJob.count({ where }),
    prisma.wehowareSeoContentJob.groupBy({
      by: ["status"],
      where: { clientId },
      _count: { _all: true },
    }),
  ]);

  return NextResponse.json({
    items,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
  });
}, { allowedRoles: ["admin", "employee", "client"] });
