/**
 * crm-workflows.js
 *
 * Workflow automation engine — the GoHighLevel-style trigger→action layer.
 * Fully multi-tenant: workflows are per-client rows, triggers are fired from
 * ingestion/bridge points, conditions and actions are JSON config composed
 * in the UI. No per-client code anywhere.
 *
 * Trigger types (v1):
 *   contact_created      — any new contact (bridge, connector, manual, import)
 *   contact_updated      — connector enrichment of an existing contact
 *   call_received        — a PhoneCall activity lands on a contact
 *   form_submitted       — form-builder bridge
 *   appointment_booked   — appointment bridge
 *   deal_stage_changed   — a deal moves stage (context carries from/to)
 *   social_message       — social inbox bridge
 *
 * Actions (v1): add_tag, remove_tag, set_status, set_type, adjust_score,
 *   assign_owner, create_activity, create_deal, add_to_list, send_notification
 *
 * Every firing writes a WehowareCrmWorkflowRun with per-action results —
 * automation is never a black box.
 */
import { prisma } from "@/lib/prisma";
import { evaluateRules, evaluateRule } from "@/lib/crm-rules.js";
import { sendEmail } from "@/lib/email/ses";
import { recomputeContactScore } from "@/lib/crm-scoring.js";

const CONTACT_STATUSES = new Set(["New", "Contacted", "Qualified", "Unqualified", "Converted"]);
const CONTACT_TYPES = new Set(["Lead", "Customer"]);

// ---------------------------------------------------------------------------
// Action executors — each returns a small detail string for the run log.
// ---------------------------------------------------------------------------

async function executeAction(action, { clientId, contact, context }) {
  switch (action.type) {
    case "add_tag": {
      const tag = String(action.tag || "").trim();
      if (!tag) throw new Error("add_tag requires a tag");
      const tags = new Set(Array.isArray(contact.tags) ? contact.tags : []);
      tags.add(tag);
      await prisma.wehowareCrmContact.update({
        where: { id: contact.id },
        data: { tags: [...tags] },
      });
      contact.tags = [...tags];
      return `tag "${tag}" added`;
    }

    case "remove_tag": {
      const tag = String(action.tag || "").trim();
      const tags = (Array.isArray(contact.tags) ? contact.tags : []).filter(
        (t) => String(t).toLowerCase() !== tag.toLowerCase()
      );
      await prisma.wehowareCrmContact.update({ where: { id: contact.id }, data: { tags } });
      contact.tags = tags;
      return `tag "${tag}" removed`;
    }

    case "set_status": {
      if (!CONTACT_STATUSES.has(action.status)) throw new Error(`invalid status "${action.status}"`);
      await prisma.wehowareCrmContact.update({
        where: { id: contact.id },
        data: { status: action.status },
      });
      contact.status = action.status;
      return `status → ${action.status}`;
    }

    case "set_type": {
      if (!CONTACT_TYPES.has(action.contactType)) throw new Error(`invalid type "${action.contactType}"`);
      await prisma.wehowareCrmContact.update({
        where: { id: contact.id },
        data: { type: action.contactType },
      });
      contact.type = action.contactType;
      return `type → ${action.contactType}`;
    }

    case "adjust_score": {
      const points = Number(action.points);
      if (!Number.isFinite(points) || points === 0) throw new Error("adjust_score requires non-zero points");
      const adjustment = (contact.scoreAdjustment || 0) + points;
      await prisma.wehowareCrmContact.update({
        where: { id: contact.id },
        data: { scoreAdjustment: adjustment },
      });
      contact.scoreAdjustment = adjustment;
      await recomputeContactScore(clientId, contact.id);
      return `score adjustment ${points > 0 ? "+" : ""}${points} (total adjustment ${adjustment})`;
    }

    case "assign_owner": {
      if (!action.userId) throw new Error("assign_owner requires userId");
      await prisma.wehowareCrmContact.update({
        where: { id: contact.id },
        data: { assignedTo: action.userId },
      });
      contact.assignedTo = action.userId;
      return `owner assigned`;
    }

    case "create_activity": {
      if (!action.title) throw new Error("create_activity requires a title");
      const dueInDays = Number(action.dueInDays);
      const scheduledAt = Number.isFinite(dueInDays)
        ? new Date(Date.now() + dueInDays * 86400000)
        : null;
      await prisma.wehowareCrmActivity.create({
        data: {
          clientId,
          contactId: contact.id,
          type: action.activityType || "Task",
          direction: "Internal",
          title: action.title,
          description: action.description || null,
          scheduledAt,
          completedAt: null,
        },
      });
      return `activity "${action.title}" created`;
    }

    case "create_deal": {
      const pipeline = action.pipelineId
        ? await prisma.wehowareCrmPipeline.findFirst({ where: { id: action.pipelineId, clientId } })
        : await prisma.wehowareCrmPipeline.findFirst({
            where: { clientId, active: true },
            orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
          });
      if (!pipeline) throw new Error("no pipeline available for this client");
      const stage = await prisma.wehowareCrmPipelineStage.findFirst({
        where: { pipelineId: pipeline.id, active: true },
        orderBy: { displayOrder: "asc" },
      });
      if (!stage) throw new Error(`pipeline "${pipeline.name}" has no stages`);

      // One open deal per contact per pipeline — re-firing must not pile up dupes.
      const existing = await prisma.wehowareCrmDeal.findFirst({
        where: { clientId, contactId: contact.id, pipelineId: pipeline.id, status: "Open" },
      });
      if (existing) return `deal already open in "${pipeline.name}" — skipped`;

      const fullName = [contact.firstName, contact.lastName].filter(Boolean).join(" ");
      await prisma.wehowareCrmDeal.create({
        data: {
          clientId,
          pipelineId: pipeline.id,
          stageId: stage.id,
          contactId: contact.id,
          title: action.title || `${fullName || contact.email || contact.phone || "Contact"} — ${pipeline.name}`,
          value: Number.isFinite(Number(action.value)) ? Number(action.value) : 0,
          status: "Open",
        },
      });
      return `deal created in "${pipeline.name}"`;
    }

    case "add_to_list": {
      if (!action.listId) throw new Error("add_to_list requires listId");
      const list = await prisma.wehowareCrmContactList.findFirst({
        where: { id: action.listId, clientId },
      });
      if (!list) throw new Error("list not found for this client");
      const existing = await prisma.wehowareCrmContactListMembership.findFirst({
        where: { listId: list.id, contactId: contact.id },
      });
      if (existing) return `already in list "${list.name}"`;
      await prisma.wehowareCrmContactListMembership.create({
        data: { listId: list.id, contactId: contact.id, clientId },
      });
      return `added to list "${list.name}"`;
    }

    case "send_notification": {
      if (!action.to || !String(action.to).includes("@")) throw new Error("send_notification requires a recipient email");
      const fullName = [contact.firstName, contact.lastName].filter(Boolean).join(" ") || "A contact";
      await sendEmail({
        clientId,
        to: String(action.to),
        template: "generic",
        context: {
          subject: action.subject || `CRM automation: ${fullName}`,
          text: (action.message || "{{summary}}")
            .replaceAll("{{summary}}", `${fullName} (${contact.email || contact.phone || "no contact info"})`)
            .replaceAll("{{name}}", fullName)
            .replaceAll("{{email}}", contact.email || "")
            .replaceAll("{{phone}}", contact.phone || "")
            .replaceAll("{{source}}", contact.source || ""),
        },
      });
      return `notification sent to ${action.to}`;
    }

    default:
      throw new Error(`unknown action type "${action.type}"`);
  }
}

// ---------------------------------------------------------------------------
// Trigger dispatch
// ---------------------------------------------------------------------------

/**
 * Fire a trigger for a client. Loads enabled workflows of that type, applies
 * triggerConfig filters and conditions, executes actions, logs runs.
 * Never throws — automation must not break the ingestion path that fired it.
 */
export async function fireCrmTrigger(clientId, triggerType, context = {}) {
  const contact = context.contact;
  if (!clientId || !contact?.id) return { fired: 0 };

  let workflows;
  try {
    workflows = await prisma.wehowareCrmWorkflow.findMany({
      where: { clientId, triggerType, enabled: true, active: true },
    });
  } catch (err) {
    console.error("[crm-workflows] failed to load workflows:", err?.message || err);
    return { fired: 0, error: err.message };
  }
  if (workflows.length === 0) return { fired: 0 };

  const evalContext = { ...context, contact };
  let fired = 0;

  for (const workflow of workflows) {
    try {
      // triggerConfig filters — cheap pre-conditions tied to the trigger itself:
      //   { sources: ["FormBuilder"], activityTypes: ["PhoneCall"] }
      const cfg = workflow.triggerConfig || {};
      if (Array.isArray(cfg.sources) && cfg.sources.length > 0) {
        const src = contact.source || context.source;
        if (!cfg.sources.includes(src)) continue;
      }
      if (Array.isArray(cfg.activityTypes) && cfg.activityTypes.length > 0) {
        if (!cfg.activityTypes.includes(context.activityType)) continue;
      }

      // Conditions use the shared rules engine
      const rules = Array.isArray(workflow.conditions) ? workflow.conditions : workflow.conditions?.rules;
      const matchMode = workflow.conditions?.matchMode || "all";
      if (!evaluateRules(rules, evalContext, matchMode)) continue;

      const actionsLog = [];
      let hadFailure = false;

      for (const action of Array.isArray(workflow.actions) ? workflow.actions : []) {
        try {
          const detail = await executeAction(action, { clientId, contact, context: evalContext });
          actionsLog.push({ action: action.type, status: "success", detail });
        } catch (err) {
          hadFailure = true;
          actionsLog.push({
            action: action.type,
            status: "failed",
            detail: String(err?.message || err).slice(0, 300),
          });
        }
      }

      await prisma.wehowareCrmWorkflowRun.create({
        data: {
          workflowId: workflow.id,
          clientId,
          contactId: contact.id,
          triggerType,
          triggerContext: {
            source: context.source || contact.source || null,
            activityType: context.activityType || null,
          },
          status: hadFailure ? "partial" : "success",
          actionsLog,
        },
      });
      await prisma.wehowareCrmWorkflow.update({
        where: { id: workflow.id },
        data: { runCount: { increment: 1 }, lastRunAt: new Date() },
      });
      fired += 1;
    } catch (err) {
      console.error(`[crm-workflows] workflow ${workflow.id} failed:`, err?.message || err);
      await prisma.wehowareCrmWorkflowRun.create({
        data: {
          workflowId: workflow.id,
          clientId,
          contactId: contact.id,
          triggerType,
          status: "failed",
          error: String(err?.message || err).slice(0, 1000),
        },
      }).catch(() => {});
    }
  }

  return { fired };
}

/** Evaluate a single condition set against a contact — used by the UI tester. */
export function testWorkflowConditions(conditions, context) {
  const rules = Array.isArray(conditions) ? conditions : conditions?.rules;
  const matchMode = conditions?.matchMode || "all";
  return {
    match: evaluateRules(rules, context, matchMode),
    perRule: (rules || []).map((r) => ({ rule: r, pass: evaluateRule(r, context) })),
  };
}
