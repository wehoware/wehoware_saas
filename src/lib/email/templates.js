/**
 * Registry of transactional email templates.
 *
 * Each template is a pure function of (context) -> { subject, html, text }.
 * No runtime I/O here — the render is sync so the mailer can pre-render
 * before enqueuing.
 */

function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function money(amount, currency = "CAD") {
  const num = Number(amount);
  if (!Number.isFinite(num)) return "—";
  return new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: (currency || "CAD").toUpperCase(),
  }).format(num);
}

function shell({ title, bodyHtml, footer = "This is an automated email from Wehoware." }) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#111;background:#f6f7f9;margin:0;padding:32px;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:8px;padding:32px;border:1px solid #e5e7eb;">
    ${bodyHtml}
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0;">
    <p style="font-size:12px;color:#6b7280;margin:0;">${escapeHtml(footer)}</p>
  </div>
</body></html>`;
}

const TEMPLATES = {
  "invoice.created": (ctx) => {
    const { invoice_number, client_name, total, currency, due_date, portal_url } = ctx;
    const subject = `New invoice ${invoice_number} — ${money(total, currency)}`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;">Invoice ${escapeHtml(invoice_number)}</h2>
        <p>Hi ${escapeHtml(client_name)},</p>
        <p>A new invoice totalling <strong>${money(total, currency)}</strong> has been issued.
           It's due on <strong>${escapeHtml(due_date)}</strong>.</p>
        ${portal_url ? `<p><a href="${escapeHtml(portal_url)}" style="background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block;">View invoice</a></p>` : ""}
      `,
    });
    const text = `Invoice ${invoice_number}\n\nHi ${client_name},\n\nA new invoice totalling ${money(total, currency)} has been issued. It is due on ${due_date}.${portal_url ? `\n\nView: ${portal_url}` : ""}`;
    return { subject, html, text };
  },

  "invoice.reminder.due": (ctx) => {
    const { invoice_number, client_name, amount_due, currency, due_date, portal_url } = ctx;
    const subject = `Reminder: Invoice ${invoice_number} is due ${due_date}`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;">Friendly reminder</h2>
        <p>Hi ${escapeHtml(client_name)},</p>
        <p>Invoice <strong>${escapeHtml(invoice_number)}</strong> for
           <strong>${money(amount_due, currency)}</strong> is due on
           <strong>${escapeHtml(due_date)}</strong>.</p>
        ${portal_url ? `<p><a href="${escapeHtml(portal_url)}">Pay now</a></p>` : ""}
      `,
    });
    const text = `Reminder: Invoice ${invoice_number} totalling ${money(amount_due, currency)} is due ${due_date}.`;
    return { subject, html, text };
  },

  "invoice.reminder.overdue": (ctx) => {
    const { invoice_number, client_name, amount_due, currency, days_overdue, portal_url } = ctx;
    const subject = `Overdue: Invoice ${invoice_number} — ${days_overdue} days past due`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;color:#b91c1c;">Overdue invoice</h2>
        <p>Hi ${escapeHtml(client_name)},</p>
        <p>Invoice <strong>${escapeHtml(invoice_number)}</strong> for
           <strong>${money(amount_due, currency)}</strong> is now
           <strong>${escapeHtml(days_overdue)} days overdue</strong>.</p>
        ${portal_url ? `<p><a href="${escapeHtml(portal_url)}">Pay now</a></p>` : ""}
      `,
    });
    const text = `Invoice ${invoice_number} for ${money(amount_due, currency)} is ${days_overdue} days overdue.`;
    return { subject, html, text };
  },

  "bill.reminder.due": (ctx) => {
    const { bill_number, vendor_name, amount_due, currency, due_date } = ctx;
    const subject = `Bill ${bill_number} from ${vendor_name} is due ${due_date}`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;">Upcoming bill</h2>
        <p>Bill <strong>${escapeHtml(bill_number)}</strong> from <strong>${escapeHtml(vendor_name)}</strong>
           for <strong>${money(amount_due, currency)}</strong> is due on
           <strong>${escapeHtml(due_date)}</strong>.</p>
      `,
    });
    const text = `Bill ${bill_number} from ${vendor_name} for ${money(amount_due, currency)} is due ${due_date}.`;
    return { subject, html, text };
  },

  "bill.reminder.overdue": (ctx) => {
    const { bill_number, vendor_name, amount_due, currency, days_overdue } = ctx;
    const subject = `Overdue bill: ${bill_number} from ${vendor_name}`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;color:#b91c1c;">Overdue bill</h2>
        <p>Bill <strong>${escapeHtml(bill_number)}</strong> from <strong>${escapeHtml(vendor_name)}</strong>
           for <strong>${money(amount_due, currency)}</strong> is now
           <strong>${escapeHtml(days_overdue)} days overdue</strong>.</p>
      `,
    });
    const text = `Bill ${bill_number} from ${vendor_name} for ${money(amount_due, currency)} is ${days_overdue} days overdue.`;
    return { subject, html, text };
  },

  "user.invite": (ctx) => {
    const { inviter_name, client_name, invite_url, role } = ctx;
    const subject = `You've been invited to join ${client_name} on Wehoware`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;">You're invited!</h2>
        <p>Hi there,</p>
        <p><strong>${escapeHtml(inviter_name)}</strong> has invited you to join
           <strong>${escapeHtml(client_name)}</strong> on Wehoware as a <strong>${escapeHtml(role)}</strong>.</p>
        <p><a href="${escapeHtml(invite_url)}" style="background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block;">Accept Invitation</a></p>
        <p style="font-size:12px;color:#6b7280;">This invitation expires in 7 days. If you didn't expect this, you can safely ignore it.</p>
      `,
    });
    const text = `You've been invited to join ${client_name} on Wehoware by ${inviter_name} as a ${role}.\n\nAccept: ${invite_url}\n\nThis invitation expires in 7 days.`;
    return { subject, html, text };
  },

  "user.password_reset": (ctx) => {
    const { reset_url } = ctx;
    const subject = "Reset your Wehoware password";
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;">Password reset</h2>
        <p>We received a request to reset your password. Click the button below to set a new one:</p>
        <p><a href="${escapeHtml(reset_url)}" style="background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block;">Reset Password</a></p>
        <p style="font-size:12px;color:#6b7280;">This link expires in 1 hour. If you didn't request this, you can safely ignore it.</p>
      `,
    });
    const text = `Reset your Wehoware password:\n\n${reset_url}\n\nThis link expires in 1 hour.`;
    return { subject, html, text };
  },

  "generic": (ctx) => {
    const subject = ctx.subject || "Notification";
    const bodyText = ctx.text || "";
    const html = shell({
      title: subject,
      bodyHtml: `<p>${escapeHtml(bodyText).replaceAll("\n", "<br>")}</p>`,
    });
    return { subject, html, text: bodyText };
  },

  // CRM campaigns: admin-authored HTML passes through inside the standard
  // shell. Personalization tokens are already substituted by the campaign
  // engine before rendering — this template must not escape them away.
  "crm.campaign": (ctx) => {
    const subject = ctx.subject || "Newsletter";
    const bodyHtml = ctx.bodyHtml || "";
    const text = ctx.text || bodyHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const html = shell({
      title: subject,
      bodyHtml,
      footer: ctx.footer || "You are receiving this email because you are a contact of ours.",
    });
    return { subject, html, text };
  },

  "invoice.share": (ctx) => {
    const { invoice_number, client_name, total, currency, due_date, billing_start_date, billing_end_date, company_name, share_url } = ctx;
    const billingPeriod = billing_start_date || billing_end_date
      ? `Billing period: ${billing_start_date || '\u2014'} to ${billing_end_date || '\u2014'}<br>`
      : '';
    const subject = `Invoice ${invoice_number} from ${company_name || 'Wehoware'}`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;">Invoice ${escapeHtml(invoice_number)}</h2>
        <p>Hi ${escapeHtml(client_name)},</p>
        <p>You have a new invoice for <strong>${money(total, currency)}</strong>, due on <strong>${escapeHtml(due_date)}</strong>.</p>
        ${billingPeriod ? `<p style="font-size:13px;color:#6b7280;">${billingPeriod}</p>` : ''}
        <p><a href="${escapeHtml(share_url)}" style="background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block;">View Invoice</a></p>
        <p style="font-size:12px;color:#6b7280;">A PDF copy of this invoice is attached. You can also view it online using the button above.<br>If you cannot click the button, copy this URL: ${escapeHtml(share_url)}</p>
      `,
    });
    const text = `Invoice ${invoice_number} from ${company_name || 'Wehoware'}\n\nHi ${client_name},\n\nYou have a new invoice for ${money(total, currency)}, due on ${due_date}.${billing_start_date || billing_end_date ? `\nBilling period: ${billing_start_date || '\u2014'} to ${billing_end_date || '\u2014'}` : ''}\n\nA PDF copy is attached. View invoice online: ${share_url}`;
    return { subject, html, text };
  },

  "daily_report.reminder": (ctx) => {
    const { name, report_date, link } = ctx;
    const dateStr = report_date || "today";
    const subject = `Reminder: Submit your daily work report for ${dateStr}`;
    const text = `Hi ${name || "there"},\n\nThis is a friendly reminder to submit your daily work report for ${dateStr}.\n\nYou can submit it here: ${link || "https://www.app.wehoware.ca/admin/daily-reports"}\n\nThanks,\nWehoware Team`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;">Daily Work Report Reminder</h2>
        <p>Hi ${escapeHtml(name || "there")},</p>
        <p>This is a friendly reminder to submit your daily work report for <strong>${escapeHtml(dateStr)}</strong>.</p>
        <p style="margin:16px 0;">
          <a href="${escapeHtml(link || "#")}" style="display:inline-block;padding:10px 18px;background:#111;color:#fff;text-decoration:none;border-radius:6px;">Submit Report</a>
        </p>
        <p>Thanks,<br>Wehoware Team</p>
      `,
    });
    return { subject, html, text };
  },

  "appointment.booked.owner": (ctx) => {
    const { guest_name, guest_email, guest_phone, appointment_type, scheduled_at, client_name, notes, admin_url } = ctx;
    const subject = `New appointment booked — ${guest_name}`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;">New Appointment Booked</h2>
        <p>A new appointment has been booked${client_name ? ` for <strong>${escapeHtml(client_name)}</strong>` : ""}.</p>
        <table style="width:100%;font-size:14px;border-collapse:collapse;margin:16px 0;">
          <tr><td style="padding:6px 0;color:#6b7280;width:120px;">Guest</td><td style="padding:6px 0;"><strong>${escapeHtml(guest_name)}</strong></td></tr>
          <tr><td style="padding:6px 0;color:#6b7280;">Email</td><td style="padding:6px 0;">${escapeHtml(guest_email)}</td></tr>
          ${guest_phone ? `<tr><td style="padding:6px 0;color:#6b7280;">Phone</td><td style="padding:6px 0;">${escapeHtml(guest_phone)}</td></tr>` : ""}
          ${appointment_type ? `<tr><td style="padding:6px 0;color:#6b7280;">Type</td><td style="padding:6px 0;">${escapeHtml(appointment_type)}</td></tr>` : ""}
          <tr><td style="padding:6px 0;color:#6b7280;">Scheduled</td><td style="padding:6px 0;"><strong>${escapeHtml(scheduled_at)}</strong></td></tr>
          ${notes ? `<tr><td style="padding:6px 0;color:#6b7280;">Notes</td><td style="padding:6px 0;">${escapeHtml(notes)}</td></tr>` : ""}
        </table>
        ${admin_url ? `<p><a href="${escapeHtml(admin_url)}" style="background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block;">View in Dashboard</a></p>` : ""}
      `,
    });
    const text = `New appointment booked${client_name ? ` for ${client_name}` : ""}\n\nGuest: ${guest_name}\nEmail: ${guest_email}${guest_phone ? `\nPhone: ${guest_phone}` : ""}${appointment_type ? `\nType: ${appointment_type}` : ""}\nScheduled: ${scheduled_at}${notes ? `\nNotes: ${notes}` : ""}${admin_url ? `\n\nView in dashboard: ${admin_url}` : ""}`;
    return { subject, html, text };
  },

  "appointment.updated.owner": (ctx) => {
    const { event, guest_name, guest_email, guest_phone, appointment_type, scheduled_at, old_scheduled_at, status, client_name, actor, notes, admin_url } = ctx;
    const eventLabels = {
      rescheduled: "Rescheduled",
      cancelled: "Cancelled",
      confirmed: "Confirmed",
      completed: "Completed",
      noshow: "Marked as No-Show",
    };
    const label = eventLabels[event] || "Updated";
    const actorLabel = actor === "guest" ? "by the guest" : actor === "admin" ? "by an admin" : "";
    const subject = `Appointment ${label.toLowerCase()} — ${guest_name}`;
    const html = shell({
      title: subject,
      bodyHtml: `
        <h2 style="margin-top:0;">Appointment ${label}</h2>
        <p>An appointment${client_name ? ` for <strong>${escapeHtml(client_name)}</strong>` : ""} has been ${label.toLowerCase()}${actorLabel ? ` ${escapeHtml(actorLabel)}` : ""}.</p>
        <table style="width:100%;font-size:14px;border-collapse:collapse;margin:16px 0;">
          <tr><td style="padding:6px 0;color:#6b7280;width:120px;">Guest</td><td style="padding:6px 0;"><strong>${escapeHtml(guest_name)}</strong></td></tr>
          <tr><td style="padding:6px 0;color:#6b7280;">Email</td><td style="padding:6px 0;">${escapeHtml(guest_email)}</td></tr>
          ${guest_phone ? `<tr><td style="padding:6px 0;color:#6b7280;">Phone</td><td style="padding:6px 0;">${escapeHtml(guest_phone)}</td></tr>` : ""}
          ${appointment_type ? `<tr><td style="padding:6px 0;color:#6b7280;">Type</td><td style="padding:6px 0;">${escapeHtml(appointment_type)}</td></tr>` : ""}
          ${old_scheduled_at && event === "rescheduled" ? `<tr><td style="padding:6px 0;color:#6b7280;">Old Time</td><td style="padding:6px 0;color:#dc2626;text-decoration:line-through;">${escapeHtml(old_scheduled_at)}</td></tr>` : ""}
          ${scheduled_at ? `<tr><td style="padding:6px 0;color:#6b7280;">${event === "rescheduled" ? "New Time" : "Scheduled"}</td><td style="padding:6px 0;"><strong>${escapeHtml(scheduled_at)}</strong></td></tr>` : ""}
          ${status ? `<tr><td style="padding:6px 0;color:#6b7280;">Status</td><td style="padding:6px 0;"><strong>${escapeHtml(status)}</strong></td></tr>` : ""}
          ${notes ? `<tr><td style="padding:6px 0;color:#6b7280;">Notes</td><td style="padding:6px 0;">${escapeHtml(notes)}</td></tr>` : ""}
        </table>
        ${admin_url ? `<p><a href="${escapeHtml(admin_url)}" style="background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block;">View in Dashboard</a></p>` : ""}
      `,
    });
    const text = `Appointment ${label}${actorLabel ? ` ${actorLabel}` : ""}${client_name ? ` for ${client_name}` : ""}\n\nGuest: ${guest_name}\nEmail: ${guest_email}${guest_phone ? `\nPhone: ${guest_phone}` : ""}${appointment_type ? `\nType: ${appointment_type}` : ""}${old_scheduled_at && event === "rescheduled" ? `\nOld time: ${old_scheduled_at}` : ""}${scheduled_at ? `\n${event === "rescheduled" ? "New time" : "Scheduled"}: ${scheduled_at}` : ""}${status ? `\nStatus: ${status}` : ""}${notes ? `\nNotes: ${notes}` : ""}${admin_url ? `\n\nView in dashboard: ${admin_url}` : ""}`;
    return { subject, html, text };
  },

  "ops.daily_report": (ctx) => {
    const {
      period_label, run_label, headline, brief = [], numbers = {},
      losses = [], coaching = [], wins = [], marketing = [], dashboard_url,
    } = ctx;
    const esc = escapeHtml;
    const subject = `RapidFix ${run_label || "daily"} report — ${period_label}${headline ? ` — ${String(headline).slice(0, 80)}` : ""}`;
    const num = (label, value, sub) => value != null ? `
          <td style="padding:6px 10px;text-align:center;">
            <div style="font-size:20px;font-weight:700;">${esc(value)}</div>
            <div style="font-size:11px;color:#6b7280;">${esc(label)}${sub ? `<br>${esc(sub)}` : ""}</div>
          </td>` : "";
    const list = (items, render) => (Array.isArray(items) && items.length)
      ? `<ul style="margin:6px 0;padding-left:18px;">${items.map((it) => `<li style="margin:3px 0;">${render(it)}</li>`).join("")}</ul>`
      : "";
    const bodyHtml = `
        <h2 style="margin-top:0;font-size:18px;">RapidFix — ${esc(run_label || "end-of-day")} · ${esc(period_label)}</h2>
        ${headline ? `<p style="background:#f3e8ff;border:1px solid #e9d5ff;border-radius:6px;padding:10px 12px;font-weight:600;">${esc(headline)}</p>` : ""}
        <table style="width:100%;border-collapse:collapse;margin:12px 0;"><tr>
          ${num("calls", numbers.calls)}
          ${num("new leads", numbers.newLeads)}
          ${num("qualified", numbers.qualified)}
          ${num("converted", numbers.converted)}
          ${num("collected", numbers.collected != null ? "$" + numbers.collected : null)}
        </tr></table>
        ${list(brief, (l) => `<strong>${esc(l)}</strong>`)}
        ${losses.length ? `<h3 style="font-size:14px;margin:16px 0 4px;">Money leaks — new leads that didn't book</h3>` : ""}
        ${list(losses, (l) => `${esc(l.who || "")} — <em>${esc(l.why || "")}</em>${l.fix ? `<br><span style="color:#6b7280;">→ ${esc(l.fix)}</span>` : ""}`)}
        ${coaching.length ? `<h3 style="font-size:14px;margin:16px 0 4px;">Staff coaching</h3>` : ""}
        ${list(coaching, esc)}
        ${wins.length ? `<h3 style="font-size:14px;margin:16px 0 4px;">What went well</h3>` : ""}
        ${list(wins, esc)}
        ${marketing.length ? `<h3 style="font-size:14px;margin:16px 0 4px;">Marketing / line quality</h3>` : ""}
        ${list(marketing, esc)}
        ${dashboard_url ? `<p style="margin-top:18px;"><a href="${esc(dashboard_url)}" style="background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block;">Open the live dashboard</a></p>` : ""}
    `;
    const html = shell({
      title: subject,
      bodyHtml,
      footer: "Automated end-of-day analysis from WeHowAre call intelligence. Replies are not monitored.",
    });
    const lines = [];
    lines.push(`RapidFix ${run_label || "daily"} report — ${period_label}`);
    if (headline) lines.push("", headline);
    if (numbers.calls != null) lines.push("", `calls ${numbers.calls} · new leads ${numbers.newLeads ?? 0} · qualified ${numbers.qualified ?? 0} · converted ${numbers.converted ?? 0} · collected $${numbers.collected ?? 0}`);
    if (brief.length) { lines.push(""); for (const l of brief) lines.push(`• ${l}`); }
    if (losses.length) { lines.push("", "Money leaks:"); for (const l of losses) lines.push(`• ${l.who || ""} — ${l.why || ""}${l.fix ? ` → ${l.fix}` : ""}`); }
    if (coaching.length) { lines.push("", "Staff coaching:"); for (const l of coaching) lines.push(`• ${l}`); }
    if (dashboard_url) lines.push("", `Dashboard: ${dashboard_url}`);
    return { subject, html, text: lines.join("\n") };
  },
  "meta.new_lead": (ctx) => {
    const { name, phone, email, service, message, campaign, submitted_at, dashboard_url } = ctx;
    const esc = escapeHtml;
    const displayName = name || phone || email || "A new lead";
    const subject = `New Meta lead: ${String(displayName).slice(0, 60)}${service ? ` — ${String(service).slice(0, 40)}` : ""}`;
    const row = (label, value, link) => value ? `
        <tr>
          <td style="padding:8px 12px;color:#6b7280;font-size:13px;width:90px;vertical-align:top;">${esc(label)}</td>
          <td style="padding:8px 12px;font-size:14px;font-weight:600;">${link ? `<a href="${esc(link)}" style="color:#111;">${esc(value)}</a>` : esc(value)}</td>
        </tr>` : "";
    const telLink = phone ? `tel:${String(phone).replace(/[^+0-9]/g, "")}` : null;
    const mailLink = email ? `mailto:${email}` : null;
    const when = submitted_at ? new Date(submitted_at).toLocaleString("en-CA", { timeZone: "America/Toronto", dateStyle: "medium", timeStyle: "short" }) : "";
    const bodyHtml = `
        <div style="background:#dcfce7;border:1px solid #86efac;border-radius:6px;padding:10px 14px;margin-bottom:14px;">
          <strong>New lead just filled your Facebook/Instagram form</strong>${when ? ` — ${esc(when)}` : ""}
        </div>
        <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #e5e7eb;border-radius:8px;">
          ${row("Name", name)}
          ${row("Phone", phone, telLink)}
          ${row("Email", email, mailLink)}
          ${row("Service", service)}
          ${row("Campaign", campaign)}
        </table>
        ${message ? `<div style="margin-top:12px;padding:12px;background:#f9fafb;border-radius:6px;font-size:13px;white-space:pre-line;">${esc(message)}</div>` : ""}
        ${telLink ? `<p style="margin-top:16px;"><a href="${esc(telLink)}" style="background:#16a34a;color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none;display:inline-block;font-weight:700;">Call ${esc(phone)} now</a></p>` : ""}
        <p style="color:#6b7280;font-size:12px;margin-top:14px;">Speed matters — leads called within 5 minutes are far more likely to book.${dashboard_url ? ` <a href="${esc(dashboard_url)}">View in dashboard</a>` : ""}</p>
    `;
    const html = shell({
      title: subject,
      bodyHtml,
      footer: "Instant lead alert from WeHowAre — powered by your Meta ads direct integration.",
    });
    const lines = [`New Meta lead${when ? ` — ${when}` : ""}`, ""];
    if (name) lines.push(`Name: ${name}`);
    if (phone) lines.push(`Phone: ${phone}`);
    if (email) lines.push(`Email: ${email}`);
    if (service) lines.push(`Service: ${service}`);
    if (campaign) lines.push(`Campaign: ${campaign}`);
    if (message) lines.push("", message);
    if (phone) lines.push("", `Call now: ${phone}`);
    if (dashboard_url) lines.push(`Dashboard: ${dashboard_url}`);
    return { subject, html, text: lines.join("\n") };
  },
};

export function listTemplates() {
  return Object.keys(TEMPLATES);
}

export function hasTemplate(name) {
  return Object.hasOwn(TEMPLATES, name);
}

export function renderTemplate(name, context = {}) {
  const fn = TEMPLATES[name];
  if (!fn) {
    throw new Error(`Unknown email template: ${name}`);
  }
  const result = fn(context);
  if (!result || !result.subject || !result.html || !result.text) {
    throw new Error(
      `Template ${name} returned an invalid payload (missing subject/html/text)`
    );
  }
  return result;
}

// Exposed for tests
export const __templates = TEMPLATES;
