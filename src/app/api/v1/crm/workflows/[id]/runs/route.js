/**
 * GET /api/v1/crm/workflows/[id]/runs — execution history for a workflow.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../../utils/auth-middleware";

function resolveClientId(user) {
  if (user.role === "client") return user.clientId ?? null;
  if (["employee", "admin"].includes(user.role)) return user.activeClientId ?? null;
  return null;
}

export const GET = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const workflow = await prisma.wehowareCrmWorkflow.findFirst({
      where: { id, clientId },
      select: { id: true },
    });
    if (!workflow) return NextResponse.json({ error: "Workflow not found" }, { status: 404 });

    const runs = await prisma.wehowareCrmWorkflowRun.findMany({
      where: { workflowId: id },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: {
        contact: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
      },
    });

    return NextResponse.json({
      data: runs.map((r) => ({
        id: r.id,
        status: r.status,
        trigger_type: r.triggerType,
        trigger_context: r.triggerContext,
        actions_log: r.actionsLog,
        error: r.error,
        created_at: r.createdAt,
        contact: r.contact
          ? {
              id: r.contact.id,
              name: [r.contact.firstName, r.contact.lastName].filter(Boolean).join(" ") || r.contact.email || r.contact.phone,
            }
          : null,
      })),
    });
  } catch (err) {
    console.error("[GET /api/v1/crm/workflows/[id]/runs]", err);
    return NextResponse.json({ error: "Failed to load workflow runs" }, { status: 500 });
  }
}, { allowedRoles: ["client", "employee", "admin"] });
