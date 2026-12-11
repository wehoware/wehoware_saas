/**
 * leads/group.js — identity resolution for the lead feed.
 *
 * Groups interactions (calls + form leads) that belong to the same person
 * into one lead row. Identity key: last-10 phone digits preferred (calls are
 * phone-keyed); forms join by phone, or by email when a sibling form reveals
 * the email↔phone pair. Email-only forms group by email.
 *
 * Each group aggregates everything the shop needs at a glance:
 * - counts: calls (in/out/missed), forms, ad clicks (repeat-clicker signal —
 *   every repeat click is money paid to Google again)
 * - first-touch attribution (how the lead was ACQUIRED) + repeatClick flag
 * - conversion roll-up across all interactions, revenue summed over DISTINCT
 *   ShopMonkey orders only (one-order-one-conversion is enforced by the
 *   stitch, but the distinct-order guard keeps the card honest regardless)
 * - unresolved-missed detection: latest call interaction is a missed inbound
 *   with no later contact
 */

function last10(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length < 7) return null;
  return digits.slice(-10);
}

function keyOf(item, emailToPhone) {
  if (item.kind === "call") {
    const num = item.direction === "Inbound" ? item.fromNumber : item.toNumber;
    const digits = last10(num);
    return digits ? `phone:${digits}` : `call:${item.id}`;
  }
  // form
  const digits = last10(item.phone) || emailToPhone.get((item.email || "").toLowerCase().trim());
  if (digits) return `phone:${digits}`;
  const email = (item.email || "").toLowerCase().trim();
  if (email) return `email:${email}`;
  return `form:${item.id}`;
}

export function groupInteractions(items) {
  // Pass 1: learn email→phone pairs from forms that carry both.
  const emailToPhone = new Map();
  for (const r of items) {
    if (r.kind !== "form") continue;
    const digits = last10(r.phone);
    const email = (r.email || "").toLowerCase().trim();
    if (digits && email && !emailToPhone.has(email)) emailToPhone.set(email, digits);
  }

  // Pass 2: bucket rows.
  const buckets = new Map();
  for (const r of items) {
    const key = keyOf(r, emailToPhone);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(r);
  }

  const groups = [];
  for (const [key, rows] of buckets) {
    rows.sort((a, b) => new Date(a.time) - new Date(b.time));
    const latest = rows[rows.length - 1];
    const first = rows[0];

    const calls = rows.filter((r) => r.kind === "call");
    const forms = rows.filter((r) => r.kind === "form");
    const inbound = calls.filter((c) => c.direction === "Inbound");
    const outbound = calls.filter((c) => c.direction === "Outbound");
    const missedCalls = inbound.filter((c) => c.missedCall);
    const clicks = calls.filter((c) => c.matchedClick).length;

    // Display identity: prefer a real name (form name, then callerName that
    // isn't a bare city/province), else the phone/email.
    const formName = forms.map((f) => f.name).find((n) => n && n.trim());
    const callerName = calls.map((c) => c.callerName).find((n) => n && n.trim() && !/^\+?\d/.test(n.trim()));
    const phoneRows = calls.filter((c) => c.direction === "Inbound");
    const displayPhone = last10(phoneRows[0]?.fromNumber) || last10(calls[0]?.direction === "Outbound" ? calls[0]?.toNumber : calls[0]?.fromNumber) || forms.map((f) => last10(f.phone)).find(Boolean) || null;
    const displayEmail = forms.map((f) => f.email).find(Boolean) || null;
    const displayName = formName || callerName || displayEmail || (displayPhone ? `+${displayPhone}` : "Unknown");

    // First-touch acquisition: earliest interaction carrying attribution.
    const attributed = rows.find((r) => r.attributedSource);
    const firstTouchClick = rows.map((r) => r.matchedClick).find(Boolean);

    // Conversion roll-up across distinct orders only.
    const convertedRows = rows.filter((r) => r.converted);
    const orders = new Map();
    for (const r of convertedRows) {
      const oid = r.shopmonkeyOrderId || `row:${r.id}`;
      if (!orders.has(oid)) orders.set(oid, r);
    }
    const distinctOrders = [...orders.values()];
    const revenueCents = distinctOrders.reduce((s, r) => s + (r.revenueCents || 0), 0);
    const collectedCents = distinctOrders.filter((r) => r.orderPaidAt).reduce((s, r) => s + (r.revenueCents || 0), 0);

    // Unresolved missed: the latest call interaction is a missed inbound.
    const lastCall = calls[calls.length - 1];
    const missedOpen = Boolean(lastCall && lastCall.direction === "Inbound" && lastCall.missedCall);

    const qualified = rows.some((r) => r.qualified);
    const qualifiedManual = rows.some((r) => r.qualifiedManual);

    groups.push({
      kind: "group",
      key,
      id: key, // React key + expansion identity
      time: latest.time,
      firstTime: first.time,
      interactions: [...rows].reverse(), // newest first
      counts: {
        calls: calls.length,
        inbound: inbound.length,
        outbound: outbound.length,
        missed: missedCalls.length,
        forms: forms.length,
        clicks,
      },
      displayName,
      displayPhone,
      displayEmail,
      qualified,
      qualifiedManual,
      converted: convertedRows.length > 0,
      ordersCount: distinctOrders.length,
      revenueCents: revenueCents || null,
      collectedCents,
      pipelineCents: Math.max(0, (revenueCents || 0) - collectedCents),
      conversionNote: distinctOrders.map((r) => r.conversionNote).filter(Boolean).join(" · ") || null,
      orderStatus: distinctOrders[0]?.orderStatus || null,
      orderPaidAt: distinctOrders.find((r) => r.orderPaidAt)?.orderPaidAt || null,
      shopmonkeyOrderId: distinctOrders[0]?.shopmonkeyOrderId || null,
      shopmonkeyCustomerId: rows.find((r) => r.shopmonkeyCustomerId)?.shopmonkeyCustomerId || null,
      attributedSource: attributed?.attributedSource || null,
      // Display-grade source: real click attribution when present; otherwise
      // the honest line-derived fallback — a call on the ads line with no
      // preceding web click is GBP/offline/GBP-tap traffic, not "pending".
      // null attributedSource rows mean "correlation hasn't processed this
      // yet" — only those stay pending.
      displaySource: (() => {
        const src = attributed?.attributedSource;
        if (src && src !== "no_web_signal") return src;
        if (src === "no_web_signal") {
          const fb = calls.map((c) => c.channel).find((ch) => ch && ch !== "unknown" && ch !== "web-click");
          return fb || "offline";
        }
        return null; // truly unprocessed — correlation backlog
      })(),
      // utm lives on the matched click (calls carry no utm columns) — the
      // click is the primary source; form-lead utm is the fallback.
      utmCampaign: firstTouchClick?.utmCampaign || attributed?.utmCampaign || null,
      utmTerm: firstTouchClick?.utmTerm || attributed?.utmTerm || null,
      // Which tracked lines this person touched — drives the ext badges.
      lines: [...new Set(calls.map((c) => c.line).filter((l) => l && l !== "other"))],
      // Most recent AI handling score across the person's calls — the outer
      // row surfaces it next to the status so quality is visible unexpanded.
      latestAiScore: (() => {
        const scored = calls.filter((c) => c.aiDetails?.score != null);
        if (!scored.length) return null;
        return scored[scored.length - 1].aiDetails.score;
      })(),
      latestAiVerdict: (() => {
        const v = calls.filter((c) => c.aiVerdict || c.aiDetails?.verdictOverride);
        return v.length ? (v[v.length - 1].aiDetails?.verdictOverride || v[v.length - 1].aiVerdict) : null;
      })(),
      // Noise-only people: every analyzed call is spam/wrong-number/vendor.
      // They are not leads — excluded from qualified funnel math downstream.
      noiseOnly: (() => {
        const analyzed = calls.filter((c) => c.aiDetails?.verdictOverride || c.aiVerdict);
        if (!analyzed.length) return false;
        return analyzed.every((c) => ["spam", "wrong_number", "vendor"].includes(c.aiDetails?.verdictOverride || c.aiVerdict));
      })(),
      repeatClicks: clicks >= 2,
      missedOpen,
      pureOutbound: inbound.length === 0 && forms.length === 0,
      callIds: calls.map((c) => c.id),
      formIds: forms.map((f) => f.id),
    });
  }

  groups.sort((a, b) => new Date(b.time) - new Date(a.time));
  for (const g of groups) {
    // Stable favorite identity: the bucket key itself (phone:xxxx / email:xxxx).
    g.favKey = g.key || null;
  }
  return groups;
}
