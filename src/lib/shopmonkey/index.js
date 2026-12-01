/**
 * shopmonkey/index.js
 *
 * ShopMonkey order stitch for call tracking.
 *
 * After calls are imported and click-correlated, this pass links each
 * inbound call to the ShopMonkey customer + order it produced:
 *
 *   caller phone (from_number) -> GET /customer?phone=<last10>
 *                             -> GET /order?customerId=<id>
 *   -> last-touch: an order credits the most recent call placed before
 *      order.createdDate. Call gets converted=true, revenueCents from
 *      order.totalCostCents, and the SM ids for traceability.
 *
 * Credential sources mirror the RingCentral lib:
 *   - WehowareIntegration rows whose provider/name mentions "shopmonkey"
 *     (apiKey = SM API key; config.locationId optional)
 *   - env fallback for single-tenant:
 *       SHOPMONKEY_API_KEY, SHOPMONKEY_WEHOWARE_CLIENT_ID
 *       (optional: SHOPMONKEY_API_BASE, SHOPMONKEY_LOCATION_ID)
 */
import { prisma } from "@/lib/prisma";

const SM_API_BASE = process.env.SHOPMONKEY_API_BASE || "https://api.shopmonkey.cloud/v3";
const MAX_CALL_AGE_MS = 120 * 24 * 60 * 60 * 1000; // don't credit orders >120d after the call

// Normalize any display format to the last 10 digits — "+1 (437) 836-4848",
// "437-836-4848", "14378364848" all become "4378364848".
function last10(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length < 7) return null;
  return digits.slice(-10);
}

function headers(apiKey) {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function smGet(apiKey, path) {
  const res = await fetch(`${SM_API_BASE}${path}`, { headers: headers(apiKey) });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`ShopMonkey GET ${path} failed (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data?.data;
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
  return data?.data;
}

// Customer lookup by phone. ?phone= is a loose match on ShopMonkey's side,
// so we verify the returned customer actually owns the digits.
async function findCustomerByPhone(apiKey, digits) {
  const candidates = await smGet(apiKey, `/customer?phone=${encodeURIComponent(digits)}&limit=10`);
  if (!Array.isArray(candidates)) return null;
  return (
    candidates.find((c) =>
      Array.isArray(c.phoneNumbers) &&
      c.phoneNumbers.some((p) => last10(p.number) === digits)
    ) || null
  );
}

async function listOrdersForCustomer(apiKey, customerId) {
  // Page through the full history — heavy customers exceed the 100-row cap.
  const all = [];
  for (let offset = 0; offset <= 400; offset += 100) {
    const page = await smGet(apiKey, `/order?customerId=${encodeURIComponent(customerId)}&limit=100&offset=${offset}`);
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

// Customer lookup by email — ShopMonkey's dedicated search endpoint.
async function findCustomerByEmail(apiKey, email) {
  if (!email) return null;
  const data = await smPost(apiKey, "/customer/email/search", { emails: [email] });
  return Array.isArray(data) ? data[0] || null : null;
}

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

/**
 * Stitch calls -> ShopMonkey orders for one client.
 * Groups unconverted inbound calls by caller phone so each phone costs
 * at most 2 SM API calls regardless of call count.
 */
export async function stitchCallsToOrders(clientId) {
  const source = await shopmonkeySourceForClient(clientId);
  if (!source) return { skipped: true, reason: "no shopmonkey source" };

  const calls = await prisma.wehowareCallEvent.findMany({
    where: {
      clientId,
      converted: false,
      direction: "Inbound",
      fromNumber: { not: null },
    },
    orderBy: { startTime: "asc" },
    take: 500,
  });
  if (calls.length === 0) return { processed: 0, converted: 0, ordersMatched: 0 };

  // Group by caller — one customer+order lookup per unique phone.
  const byPhone = new Map();
  for (const call of calls) {
    const digits = last10(call.fromNumber);
    if (!digits) continue;
    if (!byPhone.has(digits)) byPhone.set(digits, []);
    byPhone.get(digits).push(call);
  }

  let converted = 0;
  let ordersMatched = 0;
  const errors = [];

  for (const [digits, phoneCalls] of byPhone) {
    try {
      const customer = await findCustomerByPhone(source.apiKey, digits);
      if (!customer) continue;
      const orders = await listOrdersForCustomer(source.apiKey, customer.id);
      if (orders.length === 0) continue;

      // Last-touch: each order credits the latest call placed before it.
      for (const order of orders) {
        const orderDate = new Date(order.createdDate);
        const eligible = phoneCalls.filter(
          (c) =>
            !c._converted &&
            c.startTime <= orderDate &&
            orderDate - c.startTime <= MAX_CALL_AGE_MS
        );
        if (eligible.length === 0) continue;
        const call = eligible[eligible.length - 1];
        call._converted = true;

        await prisma.wehowareCallEvent.update({
          where: { id: call.id },
          data: {
            converted: true,
            convertedAt: orderDate,
            revenueCents: order.totalCostCents ?? null,
            shopmonkeyOrderId: String(order.id),
            shopmonkeyCustomerId: String(customer.id),
            orderStatus: order.status || null,
            orderPaidAt: orderPaidAt(order),
            conversionNote: `ShopMonkey order #${order.number || order.id}${order.status ? ` (${order.status})` : ""}`,
          },
        });
        converted += 1;
        ordersMatched += 1;
      }
    } catch (err) {
      console.error(`[shopmonkey] stitch failed for phone ...${digits}:`, err.message);
      errors.push({ phone: `...${digits}`, error: String(err?.message || err).slice(0, 200) });
    }
  }

  return { processed: calls.length, phones: byPhone.size, converted, ordersMatched, errors };
}

/**
 * Stitch form lead events -> ShopMonkey orders for one client.
 * Groups unconverted leads by email (precise match via /customer/email/search),
 * falling back to phone when a lead has no email. A lead carrying
 * shopmonkeyOrderId (order opened at submit time) force-matches that order;
 * otherwise last-touch: the order credits the latest lead before it.
 */
export async function stitchLeadEventsToOrders(clientId) {
  const source = await shopmonkeySourceForClient(clientId);
  if (!source) return { skipped: true, reason: "no shopmonkey source" };

  const leads = await prisma.wehowareLeadEvent.findMany({
    where: {
      clientId,
      converted: false,
      OR: [{ email: { not: null } }, { phone: { not: null } }],
    },
    orderBy: { submittedAt: "asc" },
    take: 500,
  });
  if (leads.length === 0) return { processed: 0, converted: 0, ordersMatched: 0 };

  // Group by contact key: "email:<addr>" preferred, else "phone:<digits>".
  const groups = new Map();
  for (const lead of leads) {
    const key = lead.email
      ? `email:${lead.email.toLowerCase()}`
      : `phone:${last10(lead.phone)}`;
    if (key === "phone:null") continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(lead);
  }

  let converted = 0;
  let ordersMatched = 0;
  const errors = [];

  for (const [key, groupLeads] of groups) {
    try {
      const [kind, value] = key.split(":", 2);
      const customer =
        kind === "email" ? await findCustomerByEmail(source.apiKey, value) : await findCustomerByPhone(source.apiKey, value);
      if (!customer) continue;
      const orders = await listOrdersForCustomer(source.apiKey, customer.id);
      if (orders.length === 0) continue;

      for (const order of orders) {
        const orderDate = new Date(order.createdDate);
        const eligible = groupLeads.filter(
          (l) =>
            !l._converted &&
            (l.shopmonkeyOrderId === String(order.id) ||
              (l.submittedAt <= orderDate && orderDate - l.submittedAt <= MAX_CALL_AGE_MS))
        );
        if (eligible.length === 0) continue;
        const lead = eligible[eligible.length - 1];
        lead._converted = true;

        await prisma.wehowareLeadEvent.update({
          where: { id: lead.id },
          data: {
            converted: true,
            convertedAt: orderDate,
            revenueCents: order.totalCostCents ?? null,
            shopmonkeyOrderId: String(order.id),
            shopmonkeyCustomerId: String(customer.id),
            orderStatus: order.status || null,
            orderPaidAt: orderPaidAt(order),
            conversionNote: `ShopMonkey order #${order.number || order.id}${order.status ? ` (${order.status})` : ""}`,
          },
        });
        converted += 1;
        ordersMatched += 1;
      }
    } catch (err) {
      console.error(`[shopmonkey] lead stitch failed for ${key}:`, err.message);
      errors.push({ key, error: String(err?.message || err).slice(0, 200) });
    }
  }

  return { processed: leads.length, contacts: groups.size, converted, ordersMatched, errors };
}

/**
 * Refresh revenue/status on already-converted calls + lead events whose
 * linked ShopMonkey order has since been priced/invoiced/paid. Processes
 * the most recently converted records each run so totals track the order.
 */
export async function refreshConvertedRevenue(clientId) {
  const source = await shopmonkeySourceForClient(clientId);
  if (!source) return { skipped: true, reason: "no shopmonkey source" };

  const [calls, leads] = await Promise.all([
    prisma.wehowareCallEvent.findMany({
      where: { clientId, converted: true, shopmonkeyOrderId: { not: null } },
      orderBy: { convertedAt: "desc" },
      take: 200,
      select: { id: true, shopmonkeyOrderId: true, shopmonkeyCustomerId: true, revenueCents: true, conversionNote: true, orderPaidAt: true },
    }),
    prisma.wehowareLeadEvent.findMany({
      where: { clientId, converted: true, shopmonkeyOrderId: { not: null } },
      orderBy: { convertedAt: "desc" },
      take: 200,
      select: { id: true, shopmonkeyOrderId: true, shopmonkeyCustomerId: true, revenueCents: true, conversionNote: true, orderPaidAt: true },
    }),
  ]);

  const records = [...calls.map((r) => ({ ...r, model: "call" })), ...leads.map((r) => ({ ...r, model: "lead" }))];
  if (records.length === 0) return { refreshed: 0, updated: 0 };

  // Group by customer so each unique customer costs one order-list call.
  const byCustomer = new Map();
  for (const r of records) {
    if (!r.shopmonkeyCustomerId) continue;
    if (!byCustomer.has(r.shopmonkeyCustomerId)) byCustomer.set(r.shopmonkeyCustomerId, []);
    byCustomer.get(r.shopmonkeyCustomerId).push(r);
  }

  let refreshed = 0;
  let updated = 0;

  for (const [customerId, recs] of [...byCustomer].slice(0, 100)) {
    try {
      const orders = await listOrdersForCustomer(source.apiKey, customerId);
      refreshed += 1;
      const byId = new Map(orders.map((o) => [String(o.id), o]));
      for (const rec of recs) {
        const order = byId.get(rec.shopmonkeyOrderId);
        if (!order) continue;
        const note = `ShopMonkey order #${order.number || order.id}${order.status ? ` (${order.status})` : ""}`;
        const paidAt = orderPaidAt(order);
        if (order.totalCostCents === rec.revenueCents && note === rec.conversionNote && paidAt === rec.orderPaidAt) continue;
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
      }
    } catch (err) {
      console.error(`[shopmonkey] refresh failed for customer ${customerId}:`, err.message);
    }
  }

  return { refreshed, updated };
}
