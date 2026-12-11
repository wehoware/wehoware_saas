"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  Card,
  CardContent,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Plus,
  Loader2,
  Zap,
  Trash2,
  Play,
  Pause,
  History,
  X,
} from "lucide-react";
import AdminPageHeader from "@/components/AdminPageHeader";
import { useAuth } from "@/contexts/auth-context";
import { toast } from "react-hot-toast";
import { toastError } from "@/lib/toast-error";

const TRIGGER_LABELS = {
  contact_created: "Contact created",
  contact_updated: "Contact updated",
  call_received: "Phone call received",
  form_submitted: "Form submitted",
  appointment_booked: "Appointment booked",
  social_message: "Social message received",
  deal_stage_changed: "Deal stage changed",
};

const ACTION_LABELS = {
  add_tag: "Add tag",
  remove_tag: "Remove tag",
  set_status: "Set status",
  set_type: "Set type",
  adjust_score: "Adjust score",
  assign_owner: "Assign owner",
  create_activity: "Create task",
  create_deal: "Create deal",
  add_to_list: "Add to list",
  send_notification: "Send email notification",
};

const OPERATORS = [
  "equals", "not_equals", "contains", "not_contains", "in", "not_in",
  "gt", "gte", "lt", "lte", "is_set", "is_not_set", "tag_contains", "tag_not_contains",
];

const CONDITION_FIELDS = [
  "contact.source", "contact.type", "contact.status", "contact.email",
  "contact.phone", "contact.company", "contact.score", "contact.tags",
];

const EMPTY_RULE = { field: "contact.source", operator: "equals", value: "" };
const EMPTY_ACTION = { type: "add_tag" };

function ActionFields({ action, onChange }) {
  const set = (key, value) => onChange({ ...action, [key]: value });
  switch (action.type) {
    case "add_tag":
    case "remove_tag":
      return <Input placeholder="Tag name" value={action.tag || ""} onChange={(e) => set("tag", e.target.value)} />;
    case "set_status":
      return (
        <Select value={action.status || ""} onValueChange={(v) => set("status", v)}>
          <SelectTrigger><SelectValue placeholder="Status" /></SelectTrigger>
          <SelectContent>
            {["New", "Contacted", "Qualified", "Unqualified", "Converted"].map((s) => (
              <SelectItem key={s} value={s}>{s}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    case "set_type":
      return (
        <Select value={action.contactType || ""} onValueChange={(v) => set("contactType", v)}>
          <SelectTrigger><SelectValue placeholder="Type" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="Lead">Lead</SelectItem>
            <SelectItem value="Customer">Customer</SelectItem>
          </SelectContent>
        </Select>
      );
    case "adjust_score":
      return <Input type="number" placeholder="Points (e.g. 10 or -5)" value={action.points ?? ""} onChange={(e) => set("points", Number(e.target.value))} />;
    case "assign_owner":
      return <Input placeholder="User ID" value={action.userId || ""} onChange={(e) => set("userId", e.target.value)} />;
    case "create_activity":
      return (
        <div className="space-y-2 flex-1">
          <Input placeholder="Task title" value={action.title || ""} onChange={(e) => set("title", e.target.value)} />
          <Input type="number" placeholder="Due in N days (optional)" value={action.dueInDays ?? ""} onChange={(e) => set("dueInDays", e.target.value === "" ? undefined : Number(e.target.value))} />
        </div>
      );
    case "create_deal":
      return (
        <div className="space-y-2 flex-1">
          <Input placeholder="Deal title (optional)" value={action.title || ""} onChange={(e) => set("title", e.target.value)} />
          <Input type="number" placeholder="Value (optional)" value={action.value ?? ""} onChange={(e) => set("value", e.target.value === "" ? undefined : Number(e.target.value))} />
        </div>
      );
    case "add_to_list":
      return <Input placeholder="List ID (copy from Lists page)" value={action.listId || ""} onChange={(e) => set("listId", e.target.value)} />;
    case "send_notification":
      return (
        <div className="space-y-2 flex-1">
          <Input placeholder="Recipient email" value={action.to || ""} onChange={(e) => set("to", e.target.value)} />
          <Input placeholder="Subject (optional)" value={action.subject || ""} onChange={(e) => set("subject", e.target.value)} />
          <Textarea placeholder="Message — tokens: {{name}} {{email}} {{phone}} {{source}}" value={action.message || ""} onChange={(e) => set("message", e.target.value)} rows={2} />
        </div>
      );
    default:
      return null;
  }
}

export default function WorkflowsPage() {
  const router = useRouter();
  const { activeClient, user, isLoading: authLoading } = useAuth();
  const [workflows, setWorkflows] = useState([]);
  const [isLoading, setIsLoading] = useState(true);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);

  const [runsFor, setRunsFor] = useState(null);
  const [runs, setRuns] = useState([]);
  const [runsLoading, setRunsLoading] = useState(false);

  const fetchWorkflows = useCallback(async () => {
    if (!activeClient) return;
    setIsLoading(true);
    try {
      const res = await fetch("/api/v1/crm/workflows");
      if (!res.ok) throw new Error("Failed to load workflows");
      const { data } = await res.json();
      setWorkflows(data || []);
    } catch (err) {
      toastError(err, "Failed to load workflows");
    } finally {
      setIsLoading(false);
    }
  }, [activeClient]);

  useEffect(() => {
    if (!authLoading) {
      if (!user) router.push("/login");
      else if (activeClient) fetchWorkflows();
    }
  }, [authLoading, user, activeClient, router, fetchWorkflows]);

  function openCreate() {
    setEditing(null);
    setForm({
      name: "",
      description: "",
      trigger_type: "contact_created",
      conditions: { rules: [], matchMode: "all" },
      actions: [{ ...EMPTY_ACTION }],
    });
    setEditorOpen(true);
  }

  function openEdit(workflow) {
    setEditing(workflow);
    setForm({
      name: workflow.name,
      description: workflow.description || "",
      trigger_type: workflow.trigger_type,
      conditions: workflow.conditions?.rules
        ? workflow.conditions
        : { rules: [], matchMode: "all" },
      actions: workflow.actions || [],
    });
    setEditorOpen(true);
  }

  async function save() {
    if (!form?.name?.trim()) {
      toast.error("Name is required");
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: form.name,
        description: form.description,
        trigger_type: form.trigger_type,
        conditions: form.conditions.rules.length > 0 ? form.conditions : null,
        actions: form.actions,
      };
      const res = editing
        ? await fetch(`/api/v1/crm/workflows/${editing.id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          })
        : await fetch("/api/v1/crm/workflows", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to save workflow");
      toast.success(editing ? "Workflow updated" : "Workflow created");
      setEditorOpen(false);
      fetchWorkflows();
    } catch (err) {
      toastError(err, "Failed to save workflow");
    } finally {
      setSaving(false);
    }
  }

  async function toggleEnabled(workflow) {
    try {
      const res = await fetch(`/api/v1/crm/workflows/${workflow.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !workflow.enabled }),
      });
      if (!res.ok) throw new Error("Failed to toggle workflow");
      toast.success(workflow.enabled ? "Workflow paused" : "Workflow enabled");
      fetchWorkflows();
    } catch (err) {
      toastError(err, "Failed to toggle workflow");
    }
  }

  async function openRuns(workflow) {
    setRunsFor(workflow);
    setRunsLoading(true);
    try {
      const res = await fetch(`/api/v1/crm/workflows/${workflow.id}/runs`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to load runs");
      setRuns(json.data || []);
    } catch (err) {
      toastError(err, "Failed to load runs");
    } finally {
      setRunsLoading(false);
    }
  }

  if (authLoading || isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Workflow Automation"
        description="Automate what happens when contacts, calls, forms, and deals move — per client, no code."
        action={
          <Button onClick={openCreate}>
            <Plus className="h-4 w-4 mr-1" /> New workflow
          </Button>
        }
      />

      {workflows.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-gray-500">
            <Zap className="h-10 w-10 mx-auto mb-3 text-gray-300" />
            <p className="font-medium">No workflows yet</p>
            <p className="text-sm mt-1">Example: when a contact is created from a form, tag them and notify the sales team.</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {workflows.map((workflow) => (
            <Card key={workflow.id}>
              <CardContent className="py-4 flex items-center justify-between flex-wrap gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{workflow.name}</span>
                    <Badge className={workflow.enabled ? "bg-green-100 text-green-800" : "bg-gray-100 text-gray-600"}>
                      {workflow.enabled ? "Active" : "Paused"}
                    </Badge>
                  </div>
                  <div className="text-sm text-gray-500 mt-1">
                    When <span className="font-medium">{TRIGGER_LABELS[workflow.trigger_type] || workflow.trigger_type}</span>
                    {" → "}
                    {(workflow.actions || []).map((a) => ACTION_LABELS[a.type] || a.type).join(", ")}
                  </div>
                  <div className="text-xs text-gray-400 mt-1">
                    {workflow.run_count} runs{workflow.last_run_at ? ` · last ${new Date(workflow.last_run_at).toLocaleString()}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => openRuns(workflow)}>
                    <History className="h-4 w-4 mr-1" /> Runs
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => openEdit(workflow)}>Edit</Button>
                  <Button variant="outline" size="sm" onClick={() => toggleEnabled(workflow)}>
                    {workflow.enabled ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Editor dialog */}
      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit workflow" : "New workflow"}</DialogTitle>
          </DialogHeader>

          {form && (
            <div className="space-y-5">
              <div className="space-y-1">
                <Label>Name</Label>
                <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Tag new form leads and notify sales" />
              </div>

              <div className="space-y-1">
                <Label>When this happens (trigger)</Label>
                <Select value={form.trigger_type} onValueChange={(v) => setForm({ ...form, trigger_type: v })} disabled={Boolean(editing)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {Object.entries(TRIGGER_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>{label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Conditions */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>Only if these conditions match (optional)</Label>
                  <div className="flex items-center gap-2">
                    <Select
                      value={form.conditions.matchMode}
                      onValueChange={(v) => setForm({ ...form, conditions: { ...form.conditions, matchMode: v } })}
                    >
                      <SelectTrigger className="w-32 h-8"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">Match ALL</SelectItem>
                        <SelectItem value="any">Match ANY</SelectItem>
                      </SelectContent>
                    </Select>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        setForm({
                          ...form,
                          conditions: { ...form.conditions, rules: [...form.conditions.rules, { ...EMPTY_RULE }] },
                        })
                      }
                    >
                      <Plus className="h-3 w-3 mr-1" /> Condition
                    </Button>
                  </div>
                </div>
                {form.conditions.rules.map((rule, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <Select value={rule.field} onValueChange={(v) => {
                      const rules = [...form.conditions.rules];
                      rules[index] = { ...rule, field: v };
                      setForm({ ...form, conditions: { ...form.conditions, rules } });
                    }}>
                      <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {CONDITION_FIELDS.map((f) => <SelectItem key={f} value={f}>{f.replace("contact.", "")}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    <Select value={rule.operator} onValueChange={(v) => {
                      const rules = [...form.conditions.rules];
                      rules[index] = { ...rule, operator: v };
                      setForm({ ...form, conditions: { ...form.conditions, rules } });
                    }}>
                      <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {OPERATORS.map((op) => <SelectItem key={op} value={op}>{op}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    {!["is_set", "is_not_set"].includes(rule.operator) && (
                      <Input value={rule.value ?? ""} placeholder="value" onChange={(e) => {
                        const rules = [...form.conditions.rules];
                        rules[index] = { ...rule, value: e.target.value };
                        setForm({ ...form, conditions: { ...form.conditions, rules } });
                      }} />
                    )}
                    <Button variant="ghost" size="sm" onClick={() => {
                      const rules = form.conditions.rules.filter((_, i) => i !== index);
                      setForm({ ...form, conditions: { ...form.conditions, rules } });
                    }}>
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>

              {/* Actions */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>Do these actions</Label>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setForm({ ...form, actions: [...form.actions, { ...EMPTY_ACTION }] })}
                  >
                    <Plus className="h-3 w-3 mr-1" /> Action
                  </Button>
                </div>
                {form.actions.map((action, index) => (
                  <div key={index} className="flex items-start gap-2 border rounded-md p-2">
                    <Select value={action.type} onValueChange={(v) => {
                      const actions = [...form.actions];
                      actions[index] = { type: v };
                      setForm({ ...form, actions });
                    }}>
                      <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {Object.entries(ACTION_LABELS).map(([value, label]) => (
                          <SelectItem key={value} value={value}>{label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <div className="flex-1">
                      <ActionFields action={action} onChange={(updated) => {
                        const actions = [...form.actions];
                        actions[index] = updated;
                        setForm({ ...form, actions });
                      }} />
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => {
                      setForm({ ...form, actions: form.actions.filter((_, i) => i !== index) });
                    }}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setEditorOpen(false)}>Cancel</Button>
            <Button onClick={save} disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
              {editing ? "Save changes" : "Create workflow"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Runs dialog */}
      <Dialog open={Boolean(runsFor)} onOpenChange={() => setRunsFor(null)}>
        <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Run history — {runsFor?.name}</DialogTitle>
          </DialogHeader>
          {runsLoading ? (
            <div className="flex justify-center py-8"><Loader2 className="h-6 w-6 animate-spin text-gray-400" /></div>
          ) : runs.length === 0 ? (
            <p className="text-sm text-gray-500 py-4">No runs yet — the workflow fires when its trigger happens.</p>
          ) : (
            <div className="space-y-3">
              {runs.map((run) => (
                <div key={run.id} className="border rounded-md p-3 text-sm">
                  <div className="flex items-center gap-2 mb-1">
                    <Badge className={
                      run.status === "success" ? "bg-green-100 text-green-800"
                        : run.status === "partial" ? "bg-yellow-100 text-yellow-800"
                        : "bg-red-100 text-red-800"
                    }>{run.status}</Badge>
                    <span className="text-xs text-gray-500">{new Date(run.created_at).toLocaleString()}</span>
                    {run.contact && <span className="text-xs font-medium">{run.contact.name}</span>}
                  </div>
                  {(run.actions_log || []).map((entry, i) => (
                    <div key={i} className="text-xs text-gray-600 ml-2">
                      {entry.status === "success" ? "✓" : "✗"} {ACTION_LABELS[entry.action] || entry.action}: {entry.detail}
                    </div>
                  ))}
                  {run.error && <div className="text-xs text-red-600 mt-1">{run.error}</div>}
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
