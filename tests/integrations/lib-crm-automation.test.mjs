// tests/integrations/lib-crm-automation.test.mjs
// Covers the multi-tenant CRM build: rules engine, dedupe/upsert, scoring,
// smart lists, workflows, sync engine, connectors, campaigns, webhook mapping.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { evaluateRule, evaluateRules, compileRuleToWhere, partitionRules } from "@/lib/crm-rules.js";
import { upsertCrmContact, normalizePhone } from "@/lib/crm-bridge.js";
import { computeBaseScore, recomputeContactScore, DEFAULT_SCORING } from "@/lib/crm-scoring.js";
import { resolveListContacts, validateSmartRules } from "@/lib/crm-smartlists.js";
import { fireCrmTrigger } from "@/lib/crm-workflows.js";
import { processNormalizedEvent } from "@/lib/crm-sync.js";
import ringcentralConnector from "@/lib/crm-connectors/ringcentral.js";
import { mapWebhookPayload } from "@/lib/crm-connectors/webhook.js";
import { personalize, expandCampaignRecipients, processCampaignBatch } from "@/lib/crm-campaigns.js";
import { connectorTypeForIntegration } from "@/lib/crm-connectors/index.js";
import { __reset, __seed, prisma } from "../mocks/prisma.mjs";

const CID = "client-crm-1";

beforeEach(() => {
  __reset();
});

// ---------------------------------------------------------------------------
// crm-rules
// ---------------------------------------------------------------------------

test("rules: equals/contains/numeric/set operators evaluate correctly", () => {
  const ctx = { contact: { source: "FormBuilder", score: 30, email: "a@b.com", company: null } };
  assert.equal(evaluateRule({ field: "contact.source", operator: "equals", value: "formbuilder" }, ctx), true);
  assert.equal(evaluateRule({ field: "contact.source", operator: "not_equals", value: "Website" }, ctx), true);
  assert.equal(evaluateRule({ field: "contact.email", operator: "contains", value: "@b" }, ctx), true);
  assert.equal(evaluateRule({ field: "contact.score", operator: "gte", value: 30 }, ctx), true);
  assert.equal(evaluateRule({ field: "contact.score", operator: "lt", value: 30 }, ctx), false);
  assert.equal(evaluateRule({ field: "contact.email", operator: "is_set" }, ctx), true);
  assert.equal(evaluateRule({ field: "contact.company", operator: "is_not_set" }, ctx), true);
});

test("rules: in operator + tag_contains work on arrays", () => {
  const ctx = { contact: { source: "PhoneCall", tags: ["vip", "shopmonkey"] } };
  assert.equal(evaluateRule({ field: "contact.source", operator: "in", value: "PhoneCall,Website" }, ctx), true);
  assert.equal(evaluateRule({ field: "contact.source", operator: "not_in", value: "Manual,Other" }, ctx), true);
  assert.equal(evaluateRule({ field: "contact.tags", operator: "tag_contains", value: "vip" }, ctx), true);
  assert.equal(evaluateRule({ field: "contact.tags", operator: "tag_contains", value: "cold" }, ctx), false);
});

test("rules: evaluateRules respects matchMode all vs any", () => {
  const ctx = { contact: { source: "Website", status: "New" } };
  const rules = [
    { field: "contact.source", operator: "equals", value: "Website" },
    { field: "contact.status", operator: "equals", value: "Converted" },
  ];
  assert.equal(evaluateRules(rules, ctx, "all"), false);
  assert.equal(evaluateRules(rules, ctx, "any"), true);
  assert.equal(evaluateRules([], ctx, "all"), true); // empty rule set = match everything
});

test("rules: compileRuleToWhere partitions SQL-capable vs memory-only", () => {
  assert.deepEqual(compileRuleToWhere({ field: "contact.status", operator: "equals", value: "New" }), { status: "New" });
  assert.equal(compileRuleToWhere({ field: "contact.tags", operator: "tag_contains", value: "vip" }), null);
  const { sql, memory } = partitionRules([
    { field: "contact.status", operator: "equals", value: "New" },
    { field: "contact.tags", operator: "tag_contains", value: "vip" },
  ]);
  assert.equal(sql.length, 1);
  assert.equal(memory.length, 1);
});

// ---------------------------------------------------------------------------
// normalizePhone + upsert dedupe
// ---------------------------------------------------------------------------

test("normalizePhone reduces formats to last-10 digits", () => {
  assert.equal(normalizePhone("+1 (416) 555-1234"), "4165551234");
  assert.equal(normalizePhone("416-555-1234"), "4165551234");
  assert.equal(normalizePhone("14165551234"), "4165551234");
  assert.equal(normalizePhone("123"), null); // too short = extension
  assert.equal(normalizePhone(null), null);
});

test("upsert creates then dedupes by email without overwriting filled fields", async () => {
  const first = await upsertCrmContact({
    clientId: CID, connector: "webhook", externalId: "x1",
    email: "Jane@Example.com", firstName: "Jane", lastName: "Doe", source: "FormBuilder",
  });
  assert.equal(first.created, true);
  assert.equal(first.contact.email, "jane@example.com"); // lowercased

  // same email, richer data in some fields, conflicting in others
  const second = await upsertCrmContact({
    clientId: CID, connector: "webhook", externalId: "x1",
    email: "jane@example.com", firstName: "Janet", phone: "416-555-0000", source: "FormBuilder",
  });
  assert.equal(second.created, false);
  assert.equal(second.contact.id, first.contact.id);
  assert.equal(second.contact.firstName, "Jane"); // never overwritten
  assert.equal(second.contact.phone, "416-555-0000"); // enriched (was empty)
});

test("upsert dedupes phone-only contacts by normalized digits across formats", async () => {
  const first = await upsertCrmContact({
    clientId: CID, connector: "ringcentral", externalId: "4165551234",
    phone: "+1 (416) 555-1234", firstName: "Caller", source: "PhoneCall",
  });
  assert.equal(first.created, true);
  assert.equal(first.contact.phoneNormalized, "4165551234");

  // same human, different format, no email
  const second = await upsertCrmContact({
    clientId: CID, connector: "ringcentral", externalId: "4165551234",
    phone: "416-555-1234", source: "PhoneCall",
  });
  assert.equal(second.created, false);
  assert.equal(second.contact.id, first.contact.id);

  const count = await prisma.wehowareCrmContact.count({ where: { clientId: CID } });
  assert.equal(count, 1);
});

test("upsert dedupes by externalRefs connector identity even with no email/phone", async () => {
  const first = await upsertCrmContact({
    clientId: CID, connector: "shopmonkey", externalId: "sm-99",
    firstName: "NoContact", source: "Other",
  });
  assert.equal(first.created, true);

  const second = await upsertCrmContact({
    clientId: CID, connector: "shopmonkey", externalId: "sm-99",
    email: "late@arrival.com", source: "Other",
  });
  assert.equal(second.created, false);
  assert.equal(second.contact.id, first.contact.id);
  assert.equal(second.contact.email, "late@arrival.com"); // enriched by identity match
  assert.equal(second.contact.externalRefs.shopmonkey, "sm-99");
});

test("upsert merges tags and customFields instead of replacing", async () => {
  const first = await upsertCrmContact({
    clientId: CID, connector: "webhook", externalId: "t1",
    email: "tag@test.com", tags: ["a", "b"], customFields: { x: "1" }, source: "Other",
  });
  await upsertCrmContact({
    clientId: CID, connector: "webhook", externalId: "t1",
    email: "tag@test.com", tags: ["b", "c"], customFields: { y: "2" }, source: "Other",
  });
  const contact = await prisma.wehowareCrmContact.findUnique({ where: { id: first.contact.id } });
  assert.deepEqual([...contact.tags].sort(), ["a", "b", "c"]);
  assert.deepEqual(contact.customFields, { x: "1", y: "2" });
});

// ---------------------------------------------------------------------------
// scoring
// ---------------------------------------------------------------------------

test("computeBaseScore: source+status+completeness+engagement compose deterministically", () => {
  const contact = { source: "Appointment", status: "Qualified", email: "x@y.z", phone: "123", company: "Co" };
  const expected =
    DEFAULT_SCORING.source.Appointment + // 20
    DEFAULT_SCORING.status.Qualified + // 25
    5 + 5 + 3 + // completeness
    Math.min(3, 10) * 2 + // 3 activities
    Math.min(1, 3) * 10; // 1 deal
  assert.equal(computeBaseScore({ contact, activityCount: 3, dealCount: 1 }), expected);
});

test("recomputeContactScore writes base + adjustment and respects cap rules", async () => {
  const { contact } = await upsertCrmContact({
    clientId: CID, connector: "webhook", externalId: "s1",
    email: "score@test.com", firstName: "S", source: "FormBuilder",
  });
  // adjustment survives recompute
  await prisma.wehowareCrmContact.update({
    where: { id: contact.id },
    data: { scoreAdjustment: 7 },
  });
  const result = await recomputeContactScore(CID, contact.id);
  const expectedBase = DEFAULT_SCORING.source.FormBuilder + DEFAULT_SCORING.status.New + 5; // email only
  assert.equal(result.base, expectedBase);
  assert.equal(result.score, expectedBase + 7);
});

// ---------------------------------------------------------------------------
// smart lists
// ---------------------------------------------------------------------------

test("smart list resolves SQL-compilable rules live", async () => {
  await upsertCrmContact({ clientId: CID, connector: "webhook", externalId: "l1", email: "q1@t.com", source: "FormBuilder" });
  await upsertCrmContact({ clientId: CID, connector: "webhook", externalId: "l2", email: "q2@t.com", source: "Website" });
  // make q1 qualified
  const q1 = await prisma.wehowareCrmContact.findFirst({ where: { clientId: CID, email: "q1@t.com" } });
  await prisma.wehowareCrmContact.update({ where: { id: q1.id }, data: { status: "Qualified" } });

  const list = await prisma.wehowareCrmContactList.create({
    data: {
      clientId: CID,
      name: "Qualified leads",
      isSmart: true,
      filters: { rules: [{ field: "status", operator: "equals", value: "Qualified" }], matchMode: "all" },
    },
  });
  const contacts = await resolveListContacts(list);
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].email, "q1@t.com");
});

test("smart list handles memory-only tag rules and matchMode any", async () => {
  await upsertCrmContact({ clientId: CID, connector: "webhook", externalId: "m1", email: "tagged@t.com", tags: ["vip"], source: "Other" });
  await upsertCrmContact({ clientId: CID, connector: "webhook", externalId: "m2", email: "plain@t.com", source: "Other" });

  const list = await prisma.wehowareCrmContactList.create({
    data: {
      clientId: CID,
      name: "VIPs or phone-sourced",
      isSmart: true,
      filters: {
        rules: [
          { field: "tags", operator: "tag_contains", value: "vip" },
          { field: "source", operator: "equals", value: "PhoneCall" },
        ],
        matchMode: "any",
      },
    },
  });
  const contacts = await resolveListContacts(list);
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].email, "tagged@t.com");
});

test("static list resolves memberships, validateSmartRules catches bad rules", async () => {
  const { contact } = await upsertCrmContact({ clientId: CID, connector: "webhook", externalId: "st1", email: "static@t.com", source: "Other" });
  const list = await prisma.wehowareCrmContactList.create({
    data: { clientId: CID, name: "Static", isSmart: false },
  });
  await prisma.wehowareCrmContactListMembership.create({
    data: { listId: list.id, contactId: contact.id, clientId: CID },
  });
  const contacts = await resolveListContacts(list);
  assert.equal(contacts.length, 1);

  assert.equal(validateSmartRules([{ field: "status", operator: "equals", value: "New" }]).length, 0);
  assert.ok(validateSmartRules([{ field: "", operator: "equals", value: "x" }]).length > 0);
  assert.ok(validateSmartRules([{ field: "status", operator: "bogus", value: "x" }]).length > 0);
  assert.ok(validateSmartRules([{ field: "status", operator: "equals", value: "" }]).length > 0);
});

// ---------------------------------------------------------------------------
// workflows
// ---------------------------------------------------------------------------

async function seedPipeline() {
  const pipeline = await prisma.wehowareCrmPipeline.create({
    data: { clientId: CID, name: "Sales", isDefault: true, active: true },
  });
  const stage = await prisma.wehowareCrmPipelineStage.create({
    data: { pipelineId: pipeline.id, name: "New", displayOrder: 0, active: true },
  });
  return { pipeline, stage };
}

test("workflow fires actions on contact_created and logs the run", async () => {
  const { pipeline } = await seedPipeline();
  await prisma.wehowareCrmWorkflow.create({
    data: {
      clientId: CID,
      name: "New lead intake",
      triggerType: "contact_created",
      actions: [
        { type: "add_tag", tag: "new-lead" },
        { type: "set_status", status: "Contacted" },
        { type: "adjust_score", points: 5 },
        { type: "create_deal" },
        { type: "create_activity", title: "Follow up", dueInDays: 2 },
      ],
      enabled: true,
      active: true,
    },
  });

  const { contact } = await upsertCrmContact({
    clientId: CID, connector: "webhook", externalId: "w1", email: "wf@t.com", source: "FormBuilder",
  });
  const result = await fireCrmTrigger(CID, "contact_created", { contact, source: "FormBuilder" });
  assert.equal(result.fired, 1);

  const updated = await prisma.wehowareCrmContact.findUnique({ where: { id: contact.id } });
  assert.ok(updated.tags.includes("new-lead"));
  assert.equal(updated.status, "Contacted");
  assert.equal(updated.scoreAdjustment, 5);

  const deal = await prisma.wehowareCrmDeal.findFirst({ where: { clientId: CID, contactId: contact.id } });
  assert.ok(deal, "deal should be created");
  assert.equal(deal.pipelineId, pipeline.id);

  const task = await prisma.wehowareCrmActivity.findFirst({ where: { clientId: CID, contactId: contact.id, type: "Task" } });
  assert.ok(task, "task activity should exist");
  assert.equal(task.completedAt, null);

  const runs = await prisma.wehowareCrmWorkflowRun.findMany({ where: { clientId: CID } });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "success");
  assert.equal(runs[0].actionsLog.length, 5);
});

test("workflow conditions gate execution — non-matching contacts skip", async () => {
  await prisma.wehowareCrmWorkflow.create({
    data: {
      clientId: CID,
      name: "Forms only",
      triggerType: "contact_created",
      triggerConfig: { sources: ["FormBuilder"] },
      actions: [{ type: "add_tag", tag: "form-lead" }],
      enabled: true,
      active: true,
    },
  });

  const { contact: phoneContact } = await upsertCrmContact({
    clientId: CID, connector: "ringcentral", externalId: "4165550000", phone: "416-555-0000", source: "PhoneCall",
  });
  const result = await fireCrmTrigger(CID, "contact_created", { contact: phoneContact, source: "PhoneCall" });
  assert.equal(result.fired, 0);

  const refreshed = await prisma.wehowareCrmContact.findUnique({ where: { id: phoneContact.id } });
  assert.ok(!refreshed.tags?.includes("form-lead"));
});

test("workflow action failure is isolated — other actions still run", async () => {
  await prisma.wehowareCrmWorkflow.create({
    data: {
      clientId: CID,
      name: "Mixed bag",
      triggerType: "contact_created",
      actions: [
        { type: "add_to_list", listId: "nonexistent-list" }, // fails
        { type: "add_tag", tag: "still-applied" }, // succeeds
      ],
      enabled: true,
      active: true,
    },
  });
  const { contact } = await upsertCrmContact({
    clientId: CID, connector: "webhook", externalId: "iso1", email: "iso@t.com", source: "Website",
  });
  const result = await fireCrmTrigger(CID, "contact_created", { contact });
  assert.equal(result.fired, 1);

  const runs = await prisma.wehowareCrmWorkflowRun.findMany({ where: { clientId: CID } });
  assert.equal(runs[0].status, "partial");
  const refreshed = await prisma.wehowareCrmContact.findUnique({ where: { id: contact.id } });
  assert.ok(refreshed.tags.includes("still-applied"));
});

test("create_deal is idempotent per contact per pipeline", async () => {
  await seedPipeline();
  await prisma.wehowareCrmWorkflow.create({
    data: {
      clientId: CID, name: "deal", triggerType: "contact_created",
      actions: [{ type: "create_deal" }], enabled: true, active: true,
    },
  });
  const { contact } = await upsertCrmContact({
    clientId: CID, connector: "webhook", externalId: "dd1", email: "dd@t.com", source: "Manual",
  });
  await fireCrmTrigger(CID, "contact_created", { contact });
  // second trigger fire (e.g. re-sync) must not pile up a duplicate open deal
  await fireCrmTrigger(CID, "contact_created", { contact });
  const deals = await prisma.wehowareCrmDeal.findMany({ where: { clientId: CID, contactId: contact.id, status: "Open" } });
  assert.equal(deals.length, 1);
});

// ---------------------------------------------------------------------------
// sync engine + ringcentral connector
// ---------------------------------------------------------------------------

test("processNormalizedEvent logs activity once — duplicates by type+time are dropped", async () => {
  const occurredAt = new Date("2025-12-01T15:00:00Z");
  const event = {
    kind: "activity",
    externalId: "4165551234",
    phone: "416-555-1234",
    firstName: "Sam",
    source: "PhoneCall",
    activityType: "PhoneCall",
    activityTitle: "Inbound call",
    direction: "Inbound",
    occurredAt,
    metadata: { connector: "ringcentral" },
  };
  const first = await processNormalizedEvent({ clientId: CID, connectorType: "ringcentral", event, fireTriggers: false });
  assert.equal(first.created, 1);
  assert.equal(first.activityLogged, 1);

  const second = await processNormalizedEvent({ clientId: CID, connectorType: "ringcentral", event, fireTriggers: false });
  assert.equal(second.created, 0);
  assert.equal(second.activityLogged, 0); // dedupe guard caught it

  const activities = await prisma.wehowareCrmActivity.findMany({ where: { clientId: CID } });
  assert.equal(activities.length, 1);
});

test("ringcentral connector bridges call events to normalized activity events", async () => {
  const integration = {
    id: "int-rc-1",
    clientId: CID,
    config: { crmSync: {} },
  };
  __seed("wehowareCallEvent", [
    {
      id: "call-1", clientId: CID, externalId: "rc-1", direction: "Inbound",
      fromNumber: "+14165551111", toNumber: "+14165550000", callerName: "John Smith",
      startTime: new Date("2025-12-10T10:00:00Z"), durationSec: 180, result: "Answered",
    },
    {
      id: "call-2", clientId: CID, externalId: "rc-2", direction: "Inbound",
      fromNumber: "100", toNumber: "101", callerName: null, // internal extension-to-extension
      startTime: new Date("2025-12-10T11:00:00Z"), durationSec: 30, result: "Answered",
    },
    {
      id: "call-3", clientId: CID, externalId: "rc-3", direction: "Outbound",
      fromNumber: "+14165550000", toNumber: "+14165552222", callerName: null,
      startTime: new Date("2025-12-10T12:00:00Z"), durationSec: 60, result: "Answered",
    },
  ]);

  const { events, itemsFetched, cursor } = await ringcentralConnector.pull(integration, null);
  assert.equal(itemsFetched, 3);
  assert.equal(events.length, 2); // extension-to-extension filtered out
  assert.equal(events[0].phone, "+14165551111");
  assert.equal(events[0].firstName, "John");
  assert.equal(events[0].lastName, "Smith");
  assert.equal(events[1].direction, "Outbound");
  assert.ok(cursor.lastBridgedAt);

  // second pull with the cursor returns nothing new
  const second = await ringcentralConnector.pull(integration, cursor);
  assert.equal(second.events.length, 0);
});

test("ringcentral connector honors per-client crmSync config filters", async () => {
  const integration = {
    id: "int-rc-2",
    clientId: CID,
    config: { crmSync: { includeOutbound: false, includeMissed: false } },
  };
  __seed("wehowareCallEvent", [
    {
      id: "call-o", clientId: CID, direction: "Outbound",
      fromNumber: "+14165550000", toNumber: "+14165552222",
      startTime: new Date(), durationSec: 60, result: "Answered",
    },
    {
      id: "call-m", clientId: CID, direction: "Inbound",
      fromNumber: "+14165553333", toNumber: "+14165550000",
      startTime: new Date(), durationSec: 0, result: "Missed",
    },
    {
      id: "call-i", clientId: CID, direction: "Inbound",
      fromNumber: "+14165554444", toNumber: "+14165550000",
      startTime: new Date(), durationSec: 90, result: "Answered",
    },
  ]);
  const { events } = await ringcentralConnector.pull(integration, null);
  assert.equal(events.length, 1); // only the answered inbound survives
  assert.equal(events[0].phone, "+14165554444");
});

// ---------------------------------------------------------------------------
// connector resolution
// ---------------------------------------------------------------------------

test("connectorTypeForIntegration: explicit config wins, legacy name-match works", () => {
  assert.equal(
    connectorTypeForIntegration({ config: { connector: "shopmonkey" }, name: "whatever" }),
    "shopmonkey"
  );
  assert.equal(
    connectorTypeForIntegration({ config: {}, name: "RingCentral prod", provider: { name: "RingCentral" } }),
    "ringcentral"
  );
  assert.equal(
    connectorTypeForIntegration({ config: {}, name: "Shop Monkey account" }),
    "shopmonkey"
  );
  assert.equal(
    connectorTypeForIntegration({ config: {}, name: "Zoom", provider: { name: "Zoom" } }),
    null
  );
});

// ---------------------------------------------------------------------------
// webhook mapping
// ---------------------------------------------------------------------------

test("webhook payload mapping handles field variants and extras", () => {
  const event = mapWebhookPayload({
    Name: "Jane Smith",
    mail: "jane@x.com",
    mobile: "416-555-0000",
    business: "Acme",
    vehicle: "2019 Honda Civic", // extra → customFields
    source_ignored: true,
  });
  assert.equal(event.email, "jane@x.com");
  assert.equal(event.phone, "416-555-0000");
  assert.equal(event.firstName, "Jane");
  assert.equal(event.lastName, "Smith");
  assert.equal(event.company, "Acme");
  assert.equal(event.customFields.vehicle, "2019 Honda Civic");

  assert.equal(mapWebhookPayload({ nothing: "usable" }), null);
  assert.equal(mapWebhookPayload(null), null);
});

// ---------------------------------------------------------------------------
// campaigns
// ---------------------------------------------------------------------------

test("personalize substitutes all tokens", () => {
  const contact = { firstName: "Jane", lastName: "Doe", email: "j@x.com", company: "Acme" };
  assert.equal(
    personalize("Hi {{firstName}} {{lastName}} of {{company}} ({{name}}, {{email}})", contact),
    "Hi Jane Doe of Acme (Jane Doe, j@x.com)"
  );
});

test("campaign expansion materializes emailable contacts once", async () => {
  await upsertCrmContact({ clientId: CID, connector: "webhook", externalId: "c1", email: "one@t.com", source: "Other" });
  await upsertCrmContact({ clientId: CID, connector: "webhook", externalId: "c2", email: "two@t.com", source: "Other" });
  await upsertCrmContact({ clientId: CID, connector: "webhook", externalId: "c3", phone: "416-555-9999", source: "Other" }); // no email — excluded

  const list = await prisma.wehowareCrmContactList.create({
    data: {
      clientId: CID, name: "All", isSmart: true,
      filters: { rules: [{ field: "status", operator: "equals", value: "New" }], matchMode: "all" },
    },
  });
  const campaign = await prisma.wehowareCrmCampaign.create({
    data: { clientId: CID, name: "Test", subject: "Hi", bodyHtml: "<p>hi</p>", listId: list.id, status: "draft" },
  });

  const expansion = await expandCampaignRecipients(campaign.id);
  assert.equal(expansion.emailable, 2);
  assert.equal(expansion.newRecipients, 2);

  // idempotent — re-expansion adds zero
  const again = await expandCampaignRecipients(campaign.id);
  assert.equal(again.newRecipients, 0);
});

test("processCampaignBatch sends, logs activities, and completes the campaign", async () => {
  await upsertCrmContact({ clientId: CID, connector: "webhook", externalId: "pc1", email: "rcpt@t.com", firstName: "Pat", source: "Other" });
  const list = await prisma.wehowareCrmContactList.create({
    data: {
      clientId: CID, name: "All", isSmart: true,
      filters: { rules: [{ field: "status", operator: "equals", value: "New" }], matchMode: "all" },
    },
  });
  const campaign = await prisma.wehowareCrmCampaign.create({
    data: {
      clientId: CID, name: "Greetings", subject: "Hi {{firstName}}",
      bodyHtml: "<p>Hello {{firstName}}</p>", listId: list.id, status: "sending",
    },
  });
  await expandCampaignRecipients(campaign.id);

  const batch = await processCampaignBatch(campaign.id);
  assert.equal(batch.status, "sent");

  const recipient = await prisma.wehowareCrmCampaignRecipient.findFirst({ where: { campaignId: campaign.id } });
  assert.equal(recipient.status, "sent");
  assert.ok(recipient.sentAt);

  // email went through the log-mode provider with personalization applied
  const logs = await prisma.wehowareEmailLog.findMany({ where: { clientId: CID } });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].subject, "Hi Pat");
  assert.ok(logs[0].bodyHtml.includes("Hello Pat"));

  // timeline activity recorded on the contact
  const activities = await prisma.wehowareCrmActivity.findMany({ where: { clientId: CID, type: "Email" } });
  assert.equal(activities.length, 1);

  const final = await prisma.wehowareCrmCampaign.findUnique({ where: { id: campaign.id } });
  assert.equal(final.status, "sent");
  assert.equal(final.sentCount, 1);
});
