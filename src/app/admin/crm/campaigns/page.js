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
  Mail,
  Send,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import AdminPageHeader from "@/components/AdminPageHeader";
import { useAuth } from "@/contexts/auth-context";
import { toast } from "react-hot-toast";
import { toastError } from "@/lib/toast-error";

function CampaignStatusBadge({ status }) {
  const colors = {
    draft: "bg-gray-100 text-gray-700",
    scheduled: "bg-blue-100 text-blue-800",
    sending: "bg-yellow-100 text-yellow-800",
    sent: "bg-green-100 text-green-800",
    paused: "bg-orange-100 text-orange-800",
  };
  return <Badge className={colors[status] || "bg-gray-100 text-gray-700"}>{status}</Badge>;
}

export default function CampaignsPage() {
  const router = useRouter();
  const { activeClient, user, isLoading: authLoading } = useAuth();
  const [campaigns, setCampaigns] = useState([]);
  const [lists, setLists] = useState([]);
  const [isLoading, setIsLoading] = useState(true);

  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);

  const [expandedId, setExpandedId] = useState(null);
  const [recipients, setRecipients] = useState({});
  const [sendingId, setSendingId] = useState(null);

  const fetchData = useCallback(async () => {
    if (!activeClient) return;
    setIsLoading(true);
    try {
      const [campaignsRes, listsRes] = await Promise.all([
        fetch("/api/v1/crm/campaigns"),
        fetch("/api/v1/crm/lists"),
      ]);
      if (!campaignsRes.ok) throw new Error("Failed to load campaigns");
      const campaignsJson = await campaignsRes.json();
      const listsJson = listsRes.ok ? await listsRes.json() : { data: [] };
      setCampaigns(campaignsJson.data || []);
      setLists(listsJson.data || []);
    } catch (err) {
      toastError(err, "Failed to load campaigns");
    } finally {
      setIsLoading(false);
    }
  }, [activeClient]);

  useEffect(() => {
    if (!authLoading) {
      if (!user) router.push("/login");
      else if (activeClient) fetchData();
    }
  }, [authLoading, user, activeClient, router, fetchData]);

  function openCreate() {
    setForm({
      name: "",
      subject: "",
      body_html: "",
      from_name: "",
      list_id: "",
      mode: "draft",
      scheduled_at: "",
    });
    setCreateOpen(true);
  }

  async function save() {
    if (!form?.name?.trim() || !form?.subject?.trim() || !form?.body_html?.trim() || !form?.list_id) {
      toast.error("Name, subject, body and target list are all required");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/v1/crm/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to create campaign");
      toast.success(
        form.mode === "send_now"
          ? "Campaign launched — sending in progress"
          : form.mode === "scheduled"
            ? "Campaign scheduled"
            : "Campaign saved as draft"
      );
      setCreateOpen(false);
      fetchData();
    } catch (err) {
      toastError(err, "Failed to create campaign");
    } finally {
      setSaving(false);
    }
  }

  async function sendNow(campaign) {
    setSendingId(campaign.id);
    try {
      const res = await fetch(`/api/v1/crm/campaigns/${campaign.id}/send`, { method: "POST" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to send");
      toast.success(`Sending — first batch: ${json.data?.batch?.sent ?? 0} sent`);
      fetchData();
    } catch (err) {
      toastError(err, "Failed to send campaign");
    } finally {
      setSendingId(null);
    }
  }

  async function toggleExpand(campaign) {
    if (expandedId === campaign.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(campaign.id);
    if (!recipients[campaign.id]) {
      try {
        const res = await fetch(`/api/v1/crm/campaigns/${campaign.id}/recipients`);
        const json = await res.json();
        if (res.ok) setRecipients((r) => ({ ...r, [campaign.id]: json.data || [] }));
      } catch {
        // non-fatal
      }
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
        title="Email Campaigns"
        description="Send personalized email to static or smart lists. Tokens: {{firstName}} {{lastName}} {{name}} {{email}} {{company}}"
        action={
          <Button onClick={openCreate}>
            <Plus className="h-4 w-4 mr-1" /> New campaign
          </Button>
        }
      />

      {campaigns.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-gray-500">
            <Mail className="h-10 w-10 mx-auto mb-3 text-gray-300" />
            <p className="font-medium">No campaigns yet</p>
            <p className="text-sm mt-1">Build a list (static or smart), write your email, send or schedule.</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {campaigns.map((campaign) => (
            <Card key={campaign.id}>
              <CardContent className="py-4">
                <div className="flex items-center justify-between flex-wrap gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{campaign.name}</span>
                      <CampaignStatusBadge status={campaign.status} />
                    </div>
                    <div className="text-sm text-gray-500 mt-1">{campaign.subject}</div>
                    <div className="text-xs text-gray-400 mt-1">
                      {campaign.total_recipients} recipients · {campaign.sent_count} sent · {campaign.failed_count} failed
                      {campaign.scheduled_at && campaign.status === "scheduled" && (
                        <> · scheduled {new Date(campaign.scheduled_at).toLocaleString()}</>
                      )}
                      {campaign.sent_at && <> · completed {new Date(campaign.sent_at).toLocaleString()}</>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {["draft", "scheduled"].includes(campaign.status) && (
                      <Button size="sm" disabled={sendingId === campaign.id} onClick={() => sendNow(campaign)}>
                        {sendingId === campaign.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4 mr-1" />}
                        Send now
                      </Button>
                    )}
                    <Button variant="ghost" size="sm" onClick={() => toggleExpand(campaign)}>
                      {expandedId === campaign.id ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                    </Button>
                  </div>
                </div>

                {expandedId === campaign.id && (
                  <div className="mt-4 border-t pt-4">
                    <div className="text-xs font-semibold text-gray-600 uppercase mb-2">Recipients</div>
                    {(recipients[campaign.id] || []).length === 0 ? (
                      <p className="text-sm text-gray-500">No recipients materialized yet.</p>
                    ) : (
                      <div className="space-y-1 max-h-64 overflow-y-auto">
                        {(recipients[campaign.id] || []).map((r) => (
                          <div key={r.id} className="flex items-center gap-3 text-sm">
                            <Badge className={
                              r.status === "sent" ? "bg-green-100 text-green-800"
                                : r.status === "failed" ? "bg-red-100 text-red-800"
                                : r.status === "skipped" ? "bg-gray-100 text-gray-600"
                                : "bg-blue-100 text-blue-800"
                            }>{r.status}</Badge>
                            <span className="text-xs">{r.contact_name || r.email}</span>
                            <span className="text-xs text-gray-400">{r.email}</span>
                            {r.sent_at && <span className="text-xs text-gray-400">{new Date(r.sent_at).toLocaleString()}</span>}
                            {r.error && <span className="text-xs text-red-600 truncate max-w-xs">{r.error}</span>}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Create dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>New campaign</DialogTitle>
          </DialogHeader>

          {form && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>Campaign name</Label>
                  <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="January promo" />
                </div>
                <div className="space-y-1">
                  <Label>Target list</Label>
                  <Select value={form.list_id} onValueChange={(v) => setForm({ ...form, list_id: v })}>
                    <SelectTrigger><SelectValue placeholder="Pick a list" /></SelectTrigger>
                    <SelectContent>
                      {lists.map((list) => (
                        <SelectItem key={list.id} value={list.id}>
                          {list.name}{list.is_smart ? " (smart)" : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>Subject</Label>
                  <Input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} placeholder="{{firstName}}, a quick question" />
                </div>
                <div className="space-y-1">
                  <Label>From name (optional)</Label>
                  <Input value={form.from_name} onChange={(e) => setForm({ ...form, from_name: e.target.value })} placeholder="Rapid Fix Auto" />
                </div>
              </div>

              <div className="space-y-1">
                <Label>Email body (HTML allowed, tokens: {"{{firstName}} {{name}} {{company}}"})</Label>
                <Textarea
                  rows={10}
                  value={form.body_html}
                  onChange={(e) => setForm({ ...form, body_html: e.target.value })}
                  placeholder={"<p>Hi {{firstName}},</p>\n<p>…</p>"}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>When</Label>
                  <Select value={form.mode} onValueChange={(v) => setForm({ ...form, mode: v })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="draft">Save as draft</SelectItem>
                      <SelectItem value="send_now">Send immediately</SelectItem>
                      <SelectItem value="scheduled">Schedule</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {form.mode === "scheduled" && (
                  <div className="space-y-1">
                    <Label>Send at</Label>
                    <Input
                      type="datetime-local"
                      value={form.scheduled_at}
                      onChange={(e) => setForm({ ...form, scheduled_at: e.target.value })}
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button onClick={save} disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
              {form?.mode === "send_now" ? "Create & send" : form?.mode === "scheduled" ? "Schedule" : "Save draft"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
