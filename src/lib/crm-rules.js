/**
 * crm-rules.js
 *
 * Shared rule/condition evaluation used by BOTH the workflow automation
 * engine and smart lists. One rule: { field, operator, value }.
 *
 * Fields are dot-paths resolved against a context object. For contacts the
 * context is usually { contact }, so "contact.source" reads contact.source.
 * Smart lists compile the same rules into Prisma `where` clauses where
 * possible — see compileRuleToWhere().
 */

export function getPathValue(obj, path) {
  if (!obj || !path) return undefined;
  let cur = obj;
  for (const part of String(path).split(".")) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

function asNumber(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Evaluate one rule against a context object.
 * Special case: operator "tag_contains"/"tag_not_contains" read the array at
 * the field path (or context.tags when field is "tags"/"contact.tags").
 */
export function evaluateRule(rule, context) {
  if (!rule || !rule.field || !rule.operator) return true;
  const { field, operator } = rule;
  const expected = rule.value;
  const actual = getPathValue(context, field);

  switch (operator) {
    case "equals":
      if (actual == null) return expected == null || expected === "";
      return String(actual).toLowerCase() === String(expected ?? "").toLowerCase();
    case "not_equals":
      if (actual == null) return expected != null && expected !== "";
      return String(actual).toLowerCase() !== String(expected ?? "").toLowerCase();
    case "contains":
      return actual != null && String(actual).toLowerCase().includes(String(expected ?? "").toLowerCase());
    case "not_contains":
      return actual == null || !String(actual).toLowerCase().includes(String(expected ?? "").toLowerCase());
    case "in": {
      const list = Array.isArray(expected) ? expected : String(expected ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      return list.some((item) => String(item).toLowerCase() === String(actual ?? "").toLowerCase());
    }
    case "not_in": {
      const list = Array.isArray(expected) ? expected : String(expected ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      return !list.some((item) => String(item).toLowerCase() === String(actual ?? "").toLowerCase());
    }
    case "gt": {
      const a = asNumber(actual); const e = asNumber(expected);
      return a != null && e != null && a > e;
    }
    case "gte": {
      const a = asNumber(actual); const e = asNumber(expected);
      return a != null && e != null && a >= e;
    }
    case "lt": {
      const a = asNumber(actual); const e = asNumber(expected);
      return a != null && e != null && a < e;
    }
    case "lte": {
      const a = asNumber(actual); const e = asNumber(expected);
      return a != null && e != null && a <= e;
    }
    case "is_set":
      return actual != null && actual !== "";
    case "is_not_set":
      return actual == null || actual === "";
    case "tag_contains": {
      const tags = Array.isArray(actual) ? actual : [];
      return tags.some((t) => String(t).toLowerCase() === String(expected ?? "").toLowerCase());
    }
    case "tag_not_contains": {
      const tags = Array.isArray(actual) ? actual : [];
      return !tags.some((t) => String(t).toLowerCase() === String(expected ?? "").toLowerCase());
    }
    default:
      return true;
  }
}

/** All rules must pass for "all" mode; at least one for "any". */
export function evaluateRules(rules, context, matchMode = "all") {
  const list = Array.isArray(rules) ? rules.filter((r) => r && r.field && r.operator) : [];
  if (list.length === 0) return true;
  if (matchMode === "any") return list.some((r) => evaluateRule(r, context));
  return list.every((r) => evaluateRule(r, context));
}

// ---------------------------------------------------------------------------
// Prisma where-clause compilation for smart lists. Rules are written against
// "contact.<field>"; unsupported combinations return null and the caller
// falls back to in-memory evaluation for that rule.
// ---------------------------------------------------------------------------

const CONTACT_COLUMN_OPERATORS = new Set([
  "equals", "not_equals", "contains", "not_contains", "in", "not_in",
  "gt", "gte", "lt", "lte", "is_set", "is_not_set",
]);

const SCALAR_CONTACT_FIELDS = new Set([
  "type", "status", "source", "email", "phone", "company", "jobTitle",
  "firstName", "lastName", "score", "assignedTo", "website",
]);

/**
 * Compile one rule to a Prisma where fragment on WehowareCrmContact, or null
 * when it cannot be expressed in SQL (caller then evaluates in memory).
 */
export function compileRuleToWhere(rule) {
  if (!rule || !rule.field || !rule.operator) return null;
  const path = String(rule.field).replace(/^contact\./, "");
  const { operator } = rule;
  const value = rule.value;

  // Tags are a JSON array — no portable SQL contains; evaluate in memory.
  if (path === "tags" || operator === "tag_contains" || operator === "tag_not_contains") return null;
  if (!SCALAR_CONTACT_FIELDS.has(path)) return null;
  if (!CONTACT_COLUMN_OPERATORS.has(operator)) return null;

  const numericFields = new Set(["score"]);
  const val = numericFields.has(path) ? asNumber(value) : value;

  switch (operator) {
    case "equals": return { [path]: val };
    case "not_equals": return { OR: [{ [path]: null }, { NOT: { [path]: val } }] };
    case "contains": return { [path]: { contains: String(val ?? "") } };
    case "not_contains": return { OR: [{ [path]: null }, { NOT: { [path]: { contains: String(val ?? "") } } }] };
    case "in": {
      const list = Array.isArray(val) ? val : String(val ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      return { [path]: { in: list } };
    }
    case "not_in": {
      const list = Array.isArray(val) ? val : String(val ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      return { OR: [{ [path]: null }, { NOT: { [path]: { in: list } } }] };
    }
    case "gt": return { [path]: { gt: val } };
    case "gte": return { [path]: { gte: val } };
    case "lt": return { [path]: { lt: val } };
    case "lte": return { [path]: { lte: val } };
    case "is_set": return { AND: [{ [path]: { not: null } }, { NOT: { [path]: "" } }] };
    case "is_not_set": return { OR: [{ [path]: null }, { [path]: "" }] };
    default: return null;
  }
}

/**
 * Split rules into SQL-compilable and memory-only parts.
 */
export function partitionRules(rules) {
  const sql = [];
  const memory = [];
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || !rule.field || !rule.operator) continue;
    const fragment = compileRuleToWhere(rule);
    if (fragment) sql.push({ rule, fragment });
    else memory.push(rule);
  }
  return { sql, memory };
}
