/**
 * /api/v1/crm/workflows
 * GET  — list workflows for the client (with run counts)
 * POST — create a workflow
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";

export const TRIGGER_TYPES = [
  "contact_created",
  "contact_updated",
  "call_received",
  "form_submitted",
  "appointment_booked",
  "social_message",
  "deal_stage_changed",
];

export const ACTION_TYPES = [
  "add_tag",
  "remove_tag",
  "set_status",
  "set_type",
  "adjust_score",
  "assign_owner",
  "create_activity",
  "create_deal",
  "add_to_list",
  "send_notification",
];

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

function validateWorkflow(body) {
  const problems = [];
  if (!body?.name || !String(body.name).trim()) problems.push("name is required");
  if (!body?.trigger_type || !TRIGGER_TYPES.includes(body.trigger_type)) {
    problems.push(`trigger_type must be one of: ${TRIGGER_TYPES.join(", ")}`);
  }
  if (!Array.isArray(body?.actions) || body.actions.length === 0) {
    problems.push("at least one action is required");
  } else {
    for (const [index, action] of body.actions.entries()) {
      if (!action?.type || !ACTION_TYPES.includes(action.type)) {
        problems.push(`action ${index + 1}: unknown type "${action?.type}"`);
      }
    }
  }
  return problems;
}

export const GET = withAuth(async (request) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    if (!clientId) return NextResponse.json({ error: "Active client context required" }, { status: 400 });

    const workflows = await prisma.wehowareCrmWorkflow.findMany({
      where: { clientId, active: true },
      orderBy: { createdAt: "desc" },
    });

    return NextResponse.json({
      data: workflows.map(serialize),
      meta: { trigger_types: TRIGGER_TYPES, action_types: ACTION_TYPES },
    });
  } catch (err) {
    console.error("[GET /api/v1/crm/workflows]", err);
    return NextResponse.json({ error: "Failed to load workflows" }, { status: 500 });
  }
}, { allowedRoles: ["client", "employee", "admin"] });

export const POST = withAuth(async (request) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    if (!clientId) return NextResponse.json({ error: "Active client context required" }, { status: 400 });

    const body = await request.json();
    const problems = validateWorkflow(body);
    if (problems.length > 0) {
      return NextResponse.json({ error: problems.join("; ") }, { status: 400 });
    }

    const workflow = await prisma.wehowareCrmWorkflow.create({
      data: {
        clientId,
        name: String(body.name).trim(),
        description: body.description || null,
        triggerType: body.trigger_type,
        triggerConfig: body.trigger_config || null,
        conditions: body.conditions || null,
        actions: body.actions,
        enabled: body.enabled !== false,
        createdBy: user.id,
      },
    });

    return NextResponse.json({ data: serialize(workflow) }, { status: 201 });
  } catch (err) {
    console.error("[POST /api/v1/crm/workflows]", err);
    return NextResponse.json({ error: "Failed to create workflow" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
