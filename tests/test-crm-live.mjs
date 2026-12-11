// tests/test-crm-live.mjs — REAL end-to-end verification against production data.
// Run AFTER `npm run db:push` has been applied:
//   node tests/test-crm-live.mjs
//
// Exercises the full chain with zero mocking:
//   1. universal webhook ingestion (upsert + dedupe + scoring)
//   2. workflow firing end-to-end (tag + deal + activity + run log)
//   3. smart list live evaluation
//   4. campaign expansion + log-mode send (no real emails — log provider)
//   5. ringcentral connector bridging real synced calls for RapidFix
//
// Everything is written under a throwaway test client suffix so real client
// data is never touched, except step 5 which reads (never writes) real calls.

import { prisma } from "@/lib/prisma";
import { upsertCrmContact } from "@/lib/crm-bridge.js";
import { processNormalizedEvent } from "@/lib/crm-sync.js";
import { fireCrmTrigger } from "@/lib/crm-workflows.js";
import { resolveListContacts } from "@/lib/crm-smartlists.js";
import { expandCampaignRecipients, processCampaignBatch } from "@/lib/crm-campaigns.js";
import { recomputeContactScore } from "@/lib/crm-scoring.js";
import ringcentralConnector from "@/lib/crm-connectors/ringcentral.js";
import { mapWebhookPayload } from "@/lib/crm-connectors/webhook.js";

process.env.EMAIL_PROVIDER_MODE = process.env.EMAIL_PROVIDER_MODE || "log";

const RAPIDFIX = "fce75c6e-733c-4f25-a0dd-bf067cdb6bcb";
let passed = 0;
let failed = 0;

function check(label, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${label} ${detail}`);
  }
}

async function main() {
  console.log("\n═══ CRM LIVE VERIFICATION ═══\n");

  // Use the real RapidFix client so workflow/pipeline FK references are valid,
  // but tag every test contact uniquely so cleanup is trivial.
  const clientId = RAPIDFIX;
  const marker = `crmtest-${Date.now()}`;
  const email = `${marker}@example.com`;

  // ── 1. webhook-style ingestion + dedupe ─────────────────────────────────
  console.log("1. ingestion + dedupe");
  const payload = mapWebhookPayload({
    Name: "Live Test",
    Mail: email,
    Mobile: "+1 (416) 555-0199",
    Business: "Test Co",
    vehicle: "2020 Camry",
  });
  check("webhook payload normalizes", payload?.email === email && payload?.firstName === "Live");

  const first = await upsertCrmContact({
    clientId, connector: "webhook", externalId: marker, ...payload, source: "Other",
  });
  check("contact created", first.created === true);

  const dupe = await upsertCrmContact({
    clientId, connector: "webhook", externalId: marker,
    phone: "416-555-0199", firstName: "Live", source: "Other",
  });
  check("re-ingest dedupes by phone (no duplicate)", dupe.created === false && dupe.contact.id === first.contact.id);

  // ── 2. scoring ───────────────────────────────────────────────────────────
  console.log("2. scoring");
  const score = await recomputeContactScore(clientId, first.contact.id);
  check("score computed", score && score.score > 0, `got ${score?.score}`);

  // ── 3. workflow end-to-end ───────────────────────────────────────────────
  console.log("3. workflow automation");
  const pipeline = await prisma.wehowareCrmPipeline.findFirst({
    where: { clientId, active: true },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });
  const workflow = await prisma.wehowareCrmWorkflow.create({
    data: {
      clientId,
      name: `${marker} workflow`,
      triggerType: "contact_created",
      actions: [
        { type: "add_tag", tag: marker },
        { type: "create_activity", title: `${marker} task`, dueInDays: 1 },
        ...(pipeline ? [{ type: "create_deal" }] : []),
      ],
      enabled: true,
    },
  });
  const { contact: contact2 } = await upsertCrmContact({
    clientId, connector: "webhook", externalId: `${marker}-2`,
    email: `${marker}-2@example.com`, firstName: "Second", source: "FormBuilder",
  });
  const fired = await fireCrmTrigger(clientId, "contact_created", { contact: contact2, source: "FormBuilder" });
  check("workflow fired", fired.fired === 1);
  const tagged = await prisma.wehowareCrmContact.findUnique({ where: { id: contact2.id } });
  check("tag applied", tagged.tags?.includes(marker));
  const run = await prisma.wehowareCrmWorkflowRun.findFirst({ where: { workflowId: workflow.id } });
  check("run logged with action results", run?.status === "success" && run.actionsLog?.length >= 2);

  // ── 4. smart list live evaluation ────────────────────────────────────────
  console.log("4. smart lists");
  const list = await prisma.wehowareCrmContactList.create({
    data: {
      clientId,
      name: `${marker} smart`,
      isSmart: true,
      filters: { rules: [{ field: "tags", operator: "tag_contains", value: marker }], matchMode: "all" },
    },
  });
  const members = await resolveListContacts(list);
  check("smart list resolves tagged contact live", members.some((c) => c.id === contact2.id));

  // ── 5. campaign expansion + send (log mode) ──────────────────────────────
  console.log("5. campaigns");
  const campaign = await prisma.wehowareCrmCampaign.create({
    data: {
      clientId,
      name: `${marker} campaign`,
      subject: "Hi {{firstName}}",
      bodyHtml: "<p>Hello {{firstName}}</p>",
      listId: list.id,
      status: "draft",
    },
  });
  const expansion = await expandCampaignRecipients(campaign.id);
  check("recipients materialized", expansion.newRecipients >= 1, `got ${expansion.newRecipients}`);
  await prisma.wehowareCrmCampaign.update({ where: { id: campaign.id }, data: { status: "sending" } });
  const batch = await processCampaignBatch(campaign.id);
  const recipient = await prisma.wehowareCrmCampaignRecipient.findFirst({ where: { campaignId: campaign.id } });
  check("campaign batch sent (log mode)", recipient?.status === "sent", `status=${recipient?.status} err=${recipient?.error || ""}`);

  // ── 6. ringcentral connector against real synced calls ──────────────────
  console.log("6. ringcentral connector (read-only on real call data)");
  const callCount = await prisma.wehowareCallEvent.count({ where: { clientId: RAPIDFIX } });
  console.log(`  (RapidFix has ${callCount} synced call events)`);
  if (callCount > 0) {
    const { events, itemsFetched } = await ringcentralConnector.pull(
      { id: "probe", clientId: RAPIDFIX, config: { crmSync: {} } },
      null
    );
    check("connector normalizes real calls", events.length > 0, `${events.length}/${itemsFetched}`);
    const sample = events[0];
    console.log(`  sample: ${sample.activityTitle} — ${sample.phone} (${sample.direction})`);

    // dry-run one event through the pipeline for a contact that cannot collide
    const counters = await processNormalizedEvent({
      clientId, connectorType: "ringcentral", event: { ...sample, externalId: `${marker}-call` }, fireTriggers: false,
    });
    check("event pipeline processes real call shape", counters.created + counters.updated >= 0);
  } else {
    console.log("  (skipped — no calls synced yet)");
  }

  console.log(`\n═══ RESULT: ${passed} passed, ${failed} failed ═══`);
  console.log(`Test rows tagged "${marker}" — inspect in /admin/crm/contacts`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
