/**
 * shopmonkey/index.js
 *
 * ShopMonkey stitch: links call events + lead events to ShopMonkey
 * customers and orders.
 *
 * VERIFIED API FACTS (probed live, Dec 2026):
 * - There is NO phone-search anywhere in the v3 API — /customer?phone=,
 *   ?search=, ?query=, POST /customer/search all return unfiltered pages.
 *   The only reliable way to match by phone is scanning the customer list.
 * - Pagination is `skip`-based (`offset`/`page`/`cursor` are silently
 *   ignored — they return page 1 again). `limit` caps at 100.
 * - List responses are { data, meta: { hasMore, total } }; smGet unwraps .data.
 * - Customers carry phoneNumbers[] with E.164 `number` and emails[] with `email`.
 *
 * QUALIFIED SEMANTICS (per client requirement): a call/lead is "qualified"
 * iff its phone/email matches a ShopMonkey customer — i.e. the lead actually
 * entered the shop's system. Call duration plays no part. Rows flagged
 * qualifiedManual are never auto-changed.
 *
 * CONVERTED SEMANTICS: an SM order created AFTER the interaction credits it
 * (last-touch: the latest call/lead before the order). Revenue honesty comes
 * from orderPaidAt: collected = fully paid, else pipeline.
 */
import { prisma } from "@/lib/prisma";

const SM_API_BASE = process.env.SHOPMONKEY_API_BASE || "https://api.shopmonkey.cloud/v3";
const MAX_CALL_AGE_MS = 30 * 24 * 60 * 60 * 1000; // orders >30d after the interaction don't credit it
const INDEX_TTL_MS = 5 * 60 * 1000;

function headers(apiKey) {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ShopMonkey rate-limits aggressively (429s observed within small bursts).
// Without backoff a single limited response kills whole stitch phases — and
// the sync catches-and-logs those errors, so revenue silently goes stale.
export async function smGet(apiKey, path, { retries = 3 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(`${SM_API_BASE}${path}`, { headers: headers(apiKey) });
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after")) || 0;
      const waitMs = Math.min(20000, Math.max(1500, retryAfter * 1000)) * (attempt + 1);
      await res.arrayBuffer().catch(() => null); // drain before retry
      await sleep(waitMs);
      continue;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      lastErr = new Error(`ShopMonkey GET ${path} failed (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
      // 5xx can be transient — retry once or twice; 4xx (besides 429) is final.
      if (res.status >= 500 && attempt < retries) {
        await sleep(1200 * (attempt + 1));
        continue;
      }
      throw lastErr;
    }
    return data?.data;
  }
  throw lastErr || new Error(`ShopMonkey GET ${path} failed after ${retries + 1} attempts (rate limited)`);
}

/** Fetch one order directly by id — much cheaper than scanning a customer's
 *  full order history when only one order needs refreshing. */
export async function smGetOrder(apiKey, orderId) {
  return smGet(apiKey, `/order/${encodeURIComponent(orderId)}`);
}

async function smPost(apiKey, path, body) {
  const res = await fetch(`${SM_API_BASE}${path}`, {
    method: "POST",
    headers: headers(apiKey),
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`ShopMonkey POST ${path} failed (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data?.data ?? data;
}

export function last10(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length < 7) return null;
  return digits.slice(-10);
}

// ---------------------------------------------------------------------------
// Customer index — the only reliable phone/email matcher (see header notes).
// ---------------------------------------------------------------------------

export async function fetchAllCustomers(apiKey) {
  const all = [];
  for (let skip = 0; skip <= 5000; skip += 100) {
    const page = await smGet(apiKey, `/customer?limit=100&skip=${skip}`);
    if (!Array.isArray(page) || page.length === 0) break;
    all.push(...page);
    if (page.length < 100) break;
  }
  return all.filter((c) => c && !c.deleted);
}

function buildCustomerIndex(customers) {
  const byPhone = new Map();
  const byEmail = new Map();
  for (const c of customers) {
    for (const p of c.phoneNumbers || []) {
      const digits = last10(p.number);
      if (digits && !byPhone.has(digits)) byPhone.set(digits, c);
    }
    for (const e of c.emails || []) {
      const em = (e.email || "").toLowerCase().trim();
      if (em && !byEmail.has(em)) byEmail.set(em, c);
    }
  }
  return { byPhone, byEmail, total: customers.length };
}

// Memoized per apiKey — one scan serves qualify+convert for calls AND leads
// within a sync run, and warm Lambda containers reuse it across cron ticks.
const indexCache = new Map();
async function getCustomerIndex(apiKey) {
  const hit = indexCache.get(apiKey);
  if (hit && Date.now() - hit.at < INDEX_TTL_MS) return hit.index;
  const customers = await fetchAllCustomers(apiKey);
  const index = buildCustomerIndex(customers);
  indexCache.set(apiKey, { at: Date.now(), index });
  return index;
}

async function listOrdersForCustomer(apiKey, customerId) {
  // Page through the full history with skip — heavy customers exceed the cap.
  const all = [];
  for (let skip = 0; skip <= 900; skip += 100) {
    const page = await smGet(apiKey, `/order?customerId=${encodeURIComponent(customerId)}&limit=100&skip=${skip}`);
    if (!Array.isArray(page) || page.length === 0) break;
    all.push(...page);
    if (page.length < 100) break;
  }
  return all
    .filter((o) => !o.deleted && o.createdDate)
    .sort((a, b) => new Date(a.createdDate) - new Date(b.createdDate));
}

// Revenue honesty: collected = fully paid (or invoiced+paid), else pipeline.
function orderPaidAt(order) {
  if (order.fullyPaidDate) return new Date(order.fullyPaidDate);
  if (order.paid && order.invoicedDate) return new Date(order.invoicedDate);
  if (order.paid) return new Date(order.updatedDate || order.createdDate);
  return null;
}

function conversionData(order, customer) {
  return {
    converted: true,
    convertedAt: new Date(order.createdDate),
    revenueCents: order.totalCostCents ?? null,
    shopmonkeyOrderId: String(order.id),
    shopmonkeyCustomerId: String(customer.id),
    orderStatus: order.status || null,
    orderPaidAt: orderPaidAt(order),
    conversionNote: `ShopMonkey order #${order.number || order.id}${order.status ? ` (${order.status})` : ""}`,
  };
}

// ---------------------------------------------------------------------------
// Sources — same dual env/integration pattern as RingCentral.
// ---------------------------------------------------------------------------

async function getShopmonkeySources() {
  const sources = [];

  const integrations = await prisma.wehowareIntegration.findMany({
    where: { status: "Active" },
    include: { provider: { select: { name: true } } },
  });
  for (const int of integrations) {
    const label = `${int.provider?.name || ""} ${int.name || ""}`.toLowerCase();
    if (!label.includes("shopmonkey") && !label.includes("shop monkey")) continue;
    if (!int.apiKey) {
      console.warn(`[shopmonkey] integration ${int.id} missing apiKey — skipped`);
      continue;
    }
    sources.push({ clientId: int.clientId, apiKey: int.apiKey });
  }

  if (process.env.SHOPMONKEY_API_KEY && process.env.SHOPMONKEY_WEHOWARE_CLIENT_ID) {
    sources.push({
      clientId: process.env.SHOPMONKEY_WEHOWARE_CLIENT_ID,
      apiKey: process.env.SHOPMONKEY_API_KEY,
    });
  }

  return sources;
}

/** Returns the SM credential set for a client, or null if none configured. */
export async function shopmonkeySourceForClient(clientId) {
  const sources = await getShopmonkeySources();
  return sources.find((s) => s.clientId === clientId) || null;
}

// ---------------------------------------------------------------------------
// Call stitch: qualify (SM customer match) + convert (order after call).
// ---------------------------------------------------------------------------

export async function stitchCallsToOrders(clientId) {
  const source = await shopmonkeySourceForClient(clientId);
  if (!source) return { skipped: true, reason: "no shopmonkey source" };

  const index = await getCustomerIndex(source.apiKey);

  // Qualify pass covers ALL non-manual calls so outbound/internal rows get
  // healed to false and inbound matches to true on every sync.
  const calls = await prisma.wehowareCallEvent.findMany({
    where: { clientId, qualifiedManual: false },
    orderBy: { startTime: "asc" },
    take: 2000,
  });
  if (calls.length === 0) return { processed: 0, qualified: 0, converted: 0, customers: index.total };

  let qualifiedYes = 0;
  let qualifiedNo = 0;
  const errors = [];

  // Group unconverted inbound calls by caller for the conversion pass.
  const byPhone = new Map();

  for (const call of calls) {
    const digits = call.direction === "Inbound" ? last10(call.fromNumber) : null;
    const customer = digits ? index.byPhone.get(digits) : null;
    const isQualified = Boolean(customer);

    const updates = {};
    if (call.qualified !== isQualified) updates.qualified = isQualified;
    if (customer && call.shopmonkeyCustomerId !== String(customer.id)) {
      updates.shopmonkeyCustomerId = String(customer.id);
    }
    if (Object.keys(updates).length) {
      try {
        await prisma.wehowareCallEvent.update({ where: { id: call.id }, data: updates });
      } catch (err) {
        errors.push({ id: call.id, error: String(err?.message || err).slice(0, 150) });
      }
    }
    if (isQualified) qualifiedYes += 1;
    else qualifiedNo += 1;

    if (!call.converted && customer) {
      if (!byPhone.has(digits)) byPhone.set(digits, { customer, calls: [] });
      byPhone.get(digits).calls.push(call);
    }
  }

  // Claims + duplicate healing. An order may only ever convert ONE
  // interaction (last-touch). Without the guard, every sync would credit
  // the next-oldest unconverted call to the same order and multiply
  // revenue. Healing: orders already credited to multiple rows keep only
  // the latest interaction before the order; the rest are unconverted.
  const [claimedCalls, claimedLeads] = await Promise.all([
    prisma.wehowareCallEvent.findMany({
      where: { clientId, converted: true, shopmonkeyOrderId: { not: null } },
      select: { id: true, shopmonkeyOrderId: true, startTime: true },
    }),
    prisma.wehowareLeadEvent.findMany({
      where: { clientId, converted: true, shopmonkeyOrderId: { not: null } },
      select: { id: true, shopmonkeyOrderId: true, submittedAt: true },
    }),
  ]);
  const claimedOrders = new Set([...claimedCalls, ...claimedLeads].map((r) => r.shopmonkeyOrderId));

  let healed = 0;
  const callsByOrder = new Map();
  for (const r of claimedCalls) {
    if (!callsByOrder.has(r.shopmonkeyOrderId)) callsByOrder.set(r.shopmonkeyOrderId, []);
    callsByOrder.get(r.shopmonkeyOrderId).push(r);
  }
  for (const rows of callsByOrder.values()) {
    if (rows.length < 2) continue;
    rows.sort((a, b) => b.startTime - a.startTime);
    for (const dupe of rows.slice(1)) {
      try {
        await prisma.wehowareCallEvent.update({
          where: { id: dupe.id },
          data: {
            converted: false, convertedAt: null, revenueCents: null,
            shopmonkeyOrderId: null, orderStatus: null, orderPaidAt: null, conversionNote: null,
          },
        });
        healed += 1;
      } catch (err) {
        errors.push({ id: dupe.id, error: `heal: ${String(err?.message || err).slice(0, 120)}` });
      }
    }
  }

  // Conversion pass — one order-list fetch per unique matched customer.
  let converted = 0;
  let ordersMatched = 0;

  for (const [digits, { customer, calls: phoneCalls }] of byPhone) {
    try {
      const orders = await listOrdersForCustomer(source.apiKey, customer.id);
      if (orders.length === 0) continue;

      // Last-touch: each unclaimed order credits the latest call before it.
      for (const order of orders) {
        if (claimedOrders.has(String(order.id))) continue;
        const orderDate = new Date(order.createdDate);
        const eligible = phoneCalls.filter(
          (c) => !c._converted && c.startTime <= orderDate && orderDate - c.startTime <= MAX_CALL_AGE_MS
        );
        if (eligible.length === 0) continue;
        const call = eligible[eligible.length - 1];
        call._converted = true;

        await prisma.wehowareCallEvent.update({
          where: { id: call.id },
          data: conversionData(order, customer),
        });
        claimedOrders.add(String(order.id));
        converted += 1;
        ordersMatched += 1;
      }
    } catch (err) {
      console.error(`[shopmonkey] call stitch failed for phone ...${digits}:`, err.message);
      errors.push({ phone: `...${digits}`, error: String(err?.message || err).slice(0, 200) });
    }
  }

  return { processed: calls.length, customers: index.total, qualifiedYes, qualifiedNo, converted, ordersMatched, healed, errors };
}

// ---------------------------------------------------------------------------
// Lead stitch: qualify (email OR phone match) + convert (order after submit).
// ---------------------------------------------------------------------------

export async function stitchLeadEventsToOrders(clientId) {
  const source = await shopmonkeySourceForClient(clientId);
  if (!source) return { skipped: true, reason: "no shopmonkey source" };

  const index = await getCustomerIndex(source.apiKey);

  const leads = await prisma.wehowareLeadEvent.findMany({
    where: {
      clientId,
      qualifiedManual: false,
      OR: [{ email: { not: null } }, { phone: { not: null } }],
    },
    orderBy: { submittedAt: "asc" },
    take: 1000,
  });
  if (leads.length === 0) return { processed: 0, qualified: 0, converted: 0, customers: index.total };

  let qualifiedYes = 0;
  const errors = [];

  // Group by customer for the conversion pass.
  const byCustomer = new Map();

  for (const lead of leads) {
    const email = (lead.email || "").toLowerCase().trim();
    const digits = last10(lead.phone);
    const customer = (email && index.byEmail.get(email)) || (digits && index.byPhone.get(digits)) || null;

    const updates = {};
    if (lead.qualified !== Boolean(customer)) updates.qualified = Boolean(customer);
    if (customer && lead.shopmonkeyCustomerId !== String(customer.id)) {
      updates.shopmonkeyCustomerId = String(customer.id);
    }
    if (Object.keys(updates).length) {
      try {
        await prisma.wehowareLeadEvent.update({ where: { id: lead.id }, data: updates });
      } catch (err) {
        errors.push({ id: lead.id, error: String(err?.message || err).slice(0, 150) });
      }
    }
    if (customer) {
      qualifiedYes += 1;
      if (!lead.converted) {
        if (!byCustomer.has(customer.id)) byCustomer.set(customer.id, { customer, leads: [] });
        byCustomer.get(customer.id).leads.push(lead);
      }
    }
  }

  // Claims guard + duplicate healing — same rule as calls: an order
  // converts exactly one interaction, ever (see stitchCallsToOrders).
  const [claimedCalls, claimedLeads] = await Promise.all([
    prisma.wehowareCallEvent.findMany({
      where: { clientId, converted: true, shopmonkeyOrderId: { not: null } },
      select: { shopmonkeyOrderId: true },
    }),
    prisma.wehowareLeadEvent.findMany({
      where: { clientId, converted: true, shopmonkeyOrderId: { not: null } },
      select: { id: true, shopmonkeyOrderId: true, submittedAt: true },
    }),
  ]);
  const claimedOrders = new Set([
    ...claimedCalls.map((r) => r.shopmonkeyOrderId),
    ...claimedLeads.map((r) => r.shopmonkeyOrderId),
  ]);

  let healed = 0;
  const leadsByOrder = new Map();
  for (const r of claimedLeads) {
    if (!leadsByOrder.has(r.shopmonkeyOrderId)) leadsByOrder.set(r.shopmonkeyOrderId, []);
    leadsByOrder.get(r.shopmonkeyOrderId).push(r);
  }
  for (const rows of leadsByOrder.values()) {
    if (rows.length < 2) continue;
    rows.sort((a, b) => b.submittedAt - a.submittedAt);
    for (const dupe of rows.slice(1)) {
      try {
        await prisma.wehowareLeadEvent.update({
          where: { id: dupe.id },
          data: {
            converted: false, convertedAt: null, revenueCents: null,
            shopmonkeyOrderId: null, orderStatus: null, orderPaidAt: null, conversionNote: null,
          },
        });
        healed += 1;
      } catch (err) {
        errors.push({ id: dupe.id, error: `heal: ${String(err?.message || err).slice(0, 120)}` });
      }
    }
  }

  let converted = 0;
  let ordersMatched = 0;

  for (const [customerId, { customer, leads: custLeads }] of byCustomer) {
    try {
      const orders = await listOrdersForCustomer(source.apiKey, customerId);
      if (orders.length === 0) continue;

      for (const order of orders) {
        if (claimedOrders.has(String(order.id))) continue;
        const orderDate = new Date(order.createdDate);
        const eligible = custLeads.filter(
          (l) =>
            !l._converted &&
            (l.submittedAt <= orderDate && orderDate - l.submittedAt <= MAX_CALL_AGE_MS)
        );
        if (eligible.length === 0) continue;
        const lead = eligible[eligible.length - 1];
        lead._converted = true;

        await prisma.wehowareLeadEvent.update({
          where: { id: lead.id },
          data: conversionData(order, customer),
        });
        claimedOrders.add(String(order.id));
        converted += 1;
        ordersMatched += 1;
      }
    } catch (err) {
      console.error(`[shopmonkey] lead stitch failed for customer ${customerId}:`, err.message);
      errors.push({ customerId, error: String(err?.message || err).slice(0, 200) });
    }
  }

  return { processed: leads.length, customers: index.total, qualifiedYes, converted, ordersMatched, healed, errors };
}

/**
 * Refresh revenue/status on already-converted calls + lead events whose
 * linked ShopMonkey order has since been priced/invoiced/paid — this is what
 * moves revenue from pipeline to collected as estimates become invoices.
 */
export async function refreshConvertedRevenue(clientId) {
  const source = await shopmonkeySourceForClient(clientId);
  if (!source) return { skipped: true, reason: "no shopmonkey source" };

  // Volume discipline: fully-paid rows older than 45 days are terminal — the
  // money already landed and SM almost never reopens them. Everything else
  // (unpaid pipeline, recently-paid) is refreshed newest-first, capped so one
  // run can never blow the API rate budget. The cap rotates naturally because
  // freshly-updated rows move to the back only when nothing changed.
  const TERMINAL_AGE_MS = 45 * 24 * 60 * 60 * 1000;
  const REFRESH_CAP = 160;
  const cutoff = new Date(Date.now() - TERMINAL_AGE_MS);

  const select = {
    id: true, shopmonkeyOrderId: true, revenueCents: true, convertedAt: true,
    conversionNote: true, orderPaidAt: true, orderStatus: true,
  };
  const where = {
    clientId, converted: true, shopmonkeyOrderId: { not: null },
    OR: [{ orderPaidAt: null }, { convertedAt: { gte: cutoff } }],
  };
  const [calls, leads] = await Promise.all([
    prisma.wehowareCallEvent.findMany({ where, orderBy: { convertedAt: "desc" }, take: REFRESH_CAP * 2, select }),
    prisma.wehowareLeadEvent.findMany({ where, orderBy: { convertedAt: "desc" }, take: REFRESH_CAP, select }),
  ]);

  // Unpaid rows first — that's where money still moves — then recently-paid
  // for refund/void watch. Within each group, newest first. When volume
  // someday exceeds the cap, the unpaid majority still always gets through.
  const all = [...calls.map((r) => ({ ...r, model: "call" })), ...leads.map((r) => ({ ...r, model: "lead" }))];
  const unpaid = all.filter((r) => !r.orderPaidAt).sort((a, b) => new Date(b.convertedAt || 0) - new Date(a.convertedAt || 0));
  const paidRecent = all.filter((r) => r.orderPaidAt).sort((a, b) => new Date(b.convertedAt || 0) - new Date(a.convertedAt || 0));
  const records = [...unpaid, ...paidRecent].slice(0, REFRESH_CAP);
  if (records.length === 0) return { refreshed: 0, updated: 0, note: "nothing non-terminal" };

  let refreshed = 0;
  let updated = 0;
  let failed = 0;
  const errors = [];

  for (const rec of records) {
    try {
      const order = await smGetOrder(source.apiKey, rec.shopmonkeyOrderId);
      refreshed += 1;
      if (!order) continue;
      const note = `ShopMonkey order #${order.number || order.id}${order.status ? ` (${order.status})` : ""}`;
      const paidAt = orderPaidAt(order);
      // Same-instant Dates arrive as distinct objects — compare by time, or
      // paid rows get rewritten pointlessly every single sync.
      const samePaidAt = (paidAt?.getTime() ?? null) === (rec.orderPaidAt?.getTime?.() ?? null);
      const sameRevenue = (order.totalCostCents ?? null) === (rec.revenueCents ?? null);
      if (sameRevenue && note === rec.conversionNote && samePaidAt) continue;
      const data = {
        revenueCents: order.totalCostCents ?? rec.revenueCents,
        conversionNote: note,
        orderStatus: order.status || null,
        orderPaidAt: paidAt,
      };
      if (rec.model === "call") {
        await prisma.wehowareCallEvent.update({ where: { id: rec.id }, data });
      } else {
        await prisma.wehowareLeadEvent.update({ where: { id: rec.id }, data });
      }
      updated += 1;
    } catch (err) {
      failed += 1;
      if (errors.length < 5) errors.push({ order: rec.shopmonkeyOrderId, error: String(err?.message || err).slice(0, 150) });
      // A deleted order surfaces as a 404 on every run — note it once and move on;
      // un-crediting automatically risks wiping revenue on transient API errors,
      // so deletion handling stays conservative by design.
    }
    // Gentle pacing keeps the whole run under the rate budget alongside the
    // customer-scan and conversion-pass traffic in the same sync.
    await sleep(150);
  }

  return { refreshed, updated, failed, errors };
}
