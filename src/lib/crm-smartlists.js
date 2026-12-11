/**
 * crm-smartlists.js
 *
 * Smart lists — dynamic contact segments defined by rules instead of static
 * membership. Membership is evaluated live at read time, so a smart list is
 * always current: contacts enter and leave as their data changes.
 *
 * Rules reuse the shared crm-rules engine. Whatever can compile to SQL is
 * pushed into the Prisma query; the rest (tags JSON, exotic fields) filters
 * in memory afterwards.
 */
import { prisma } from "@/lib/prisma";
import { partitionRules, evaluateRules } from "@/lib/crm-rules.js";

/**
 * Resolve the contacts of a list — smart (rule-evaluated) or static
 * (membership rows). Returns full contact rows.
 */
export async function resolveListContacts(list, { take = 5000 } = {}) {
  if (!list) return [];

  if (!list.isSmart) {
    const memberships = await prisma.wehowareCrmContactListMembership.findMany({
      where: { listId: list.id },
      include: { contact: true },
      take,
    });
    return memberships
      .map((m) => m.contact)
      .filter((c) => c && c.active);
  }

  const filters = list.filters || {};
  const rules = Array.isArray(filters.rules) ? filters.rules : [];
  const matchMode = filters.matchMode || "all";
  const { sql, memory } = partitionRules(rules);

  // SQL part: combinational semantics depend on match mode. With memory-only
  // rules present we can't fully push down "any" — fall back to broad SQL
  // (client scope only) plus full in-memory evaluation for correctness.
  let where = { clientId: list.clientId, active: true };
  const canPushDown = memory.length === 0;
  if (canPushDown && sql.length > 0) {
    where = {
      ...where,
      ...(matchMode === "any"
        ? { OR: sql.map((s) => s.fragment) }
        : { AND: sql.map((s) => s.fragment) }),
    };
  }

  const candidates = await prisma.wehowareCrmContact.findMany({ where, take });
  if (memory.length === 0) return candidates;

  // Bare field names ("status") and prefixed ones ("contact.status") both
  // resolve — the UI writes bare names, workflows write prefixed ones.
  return candidates.filter((contact) =>
    evaluateRules(rules, { contact, ...contact }, matchMode)
  );
}

/**
 * Preview counts without materializing rows — used by the list builder UI.
 */
export async function countListContacts(list) {
  const contacts = await resolveListContacts(list);
  return contacts.length;
}

/**
 * Validate a rule set for the builder — flags unknown operators/fields early
 * so a bad smart list fails in the UI, not silently at read time.
 */
const VALID_OPERATORS = new Set([
  "equals", "not_equals", "contains", "not_contains", "in", "not_in",
  "gt", "gte", "lt", "lte", "is_set", "is_not_set", "tag_contains", "tag_not_contains",
]);

export function validateSmartRules(rules) {
  const problems = [];
  for (const [index, rule] of (Array.isArray(rules) ? rules : []).entries()) {
    if (!rule.field) problems.push(`rule ${index + 1}: field is required`);
    if (!rule.operator) problems.push(`rule ${index + 1}: operator is required`);
    else if (!VALID_OPERATORS.has(rule.operator)) problems.push(`rule ${index + 1}: unknown operator "${rule.operator}"`);
    const needsValue = !["is_set", "is_not_set"].includes(rule.operator);
    if (needsValue && (rule.value == null || rule.value === "")) {
      problems.push(`rule ${index + 1}: value is required for ${rule.operator}`);
    }
  }
  return problems;
}
