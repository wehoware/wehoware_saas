/**
 * /api/v1/crm/workflows/[id]
 * GET — workflow detail
 * PUT — update (including enable/disable toggle)
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../utils/auth-middleware";

function resolveClientId(user) {
  if (user.role === "client") return user.clientId ?? null;
  if (["employee", "admin"].includes(user.role)) return user.activeClientId ?? null;
  return null;
}

function serialize(w) {
  return {
    id: w.id,
    name: w.name,
    description: w.description,
    trigger_type: w.triggerType,
    trigger_config: w.triggerConfig,
    conditions: w.conditions,
    actions: w.actions,
    enabled: w.enabled,
    run_count: w.runCount,
    last_run_at: w.lastRunAt,
    created_at: w.createdAt,
    updated_at: w.updatedAt,
  };
}

export const GET = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const workflow = await prisma.wehowareCrmWorkflow.findFirst({
      where: { id, clientId, active: true },
    });
    if (!workflow) return NextResponse.json({ error: "Workflow not found" }, { status: 404 });

    return NextResponse.json({ data: serialize(workflow) });
  } catch (err) {
    console.error("[GET /api/v1/crm/workflows/[id]]", err);
    return NextResponse.json({ error: "Failed to load workflow" }, { status: 500 });
  }
}, { allowedRoles: ["client", "employee", "admin"] });

export const PUT = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const workflow = await prisma.wehowareCrmWorkflow.findFirst({
      where: { id, clientId, active: true },
    });
    if (!workflow) return NextResponse.json({ error: "Workflow not found" }, { status: 404 });

    const body = await request.json();
    const data = {};
    if (body.name !== undefined) data.name = String(body.name).trim();
    if (body.description !== undefined) data.description = body.description || null;
    if (body.trigger_config !== undefined) data.triggerConfig = body.trigger_config || null;
    if (body.conditions !== undefined) data.conditions = body.conditions || null;
    if (body.actions !== undefined) {
      if (!Array.isArray(body.actions) || body.actions.length === 0) {
        return NextResponse.json({ error: "actions must be a non-empty array" }, { status: 400 });
      }
      data.actions = body.actions;
    }
    if (body.enabled !== undefined) data.enabled = Boolean(body.enabled);

    const updated = await prisma.wehowareCrmWorkflow.update({ where: { id }, data });
    return NextResponse.json({ data: serialize(updated) });
  } catch (err) {
    console.error("[PUT /api/v1/crm/workflows/[id]]", err);
    return NextResponse.json({ error: "Failed to update workflow" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
