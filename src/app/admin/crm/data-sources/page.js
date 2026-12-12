"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Plus,
  Loader2,
  Database,
  RefreshCw,
  Plug,
  Copy,
  CheckCircle2,
  XCircle,
  ChevronDown,
  ChevronUp,
  Webhook,
  Pause,
  Play,
  Trash2,
} from "lucide-react";
import AdminPageHeader from "@/components/AdminPageHeader";
import ConfirmDialog from "@/components/ui/confirm-dialog";
import { useAuth } from "@/contexts/auth-context";
import { toast } from "react-hot-toast";
import { toastError } from "@/lib/toast-error";

function StatusBadge({ status }) {
  const colors = {
    Active: "bg-green-100 text-green-800",
    Paused: "bg-yellow-100 text-yellow-800",
    Error: "bg-red-100 text-red-800",
  };
  return <Badge className={colors[status] || "bg-gray-100 text-gray-800"}>{status}</Badge>;
}

function RunStatusBadge({ status }) {
  const colors = {
    success: "bg-green-100 text-green-800",
    running: "bg-blue-100 text-blue-800",
    error: "bg-red-100 text-red-800",
  };
  return <Badge className={colors[status] || "bg-gray-100 text-gray-700"}>{status}</Badge>;
}

export default function DataSourcesPage() {
  const router = useRouter();
  const { activeClient, user, isLoading: authLoading } = useAuth();
  const [connectors, setConnectors] = useState([]);
  const [integrations, setIntegrations] = useState([]);
  const [isLoading, setIsLoading] = useState(true);

  const [addOpen, setAddOpen] = useState(false);
  const [selectedConnector, setSelectedConnector] = useState(null);
  const [credentials, setCredentials] = useState({});
  const [saving, setSaving] = useState(false);
  const [newWebhookSecret, setNewWebhookSecret] = useState(null);

  const [expandedId, setExpandedId] = useState(null);
  const [runHistory, setRunHistory] = useState({});
  const [busyAction, setBusyAction] = useState({});
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);

  const fetchData = useCallback(async () => {
    if (!activeClient) return;
    setIsLoading(true);
    try {
      const res = await fetch("/api/v1/crm/data-sources");
      if (!res.ok) throw new Error("Failed to load data sources");
      const { data } = await res.json();
      setConnectors(data?.connectors || []);
      setIntegrations(data?.integrations || []);
    } catch (err) {
      toastError(err, "Failed to load data sources");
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

  function openAdd(connector) {
    setSelectedConnector(connector);
    setCredentials({});
    setNewWebhookSecret(null);
    setAddOpen(true);
  }

  async function saveIntegration() {
    if (!selectedConnector) return;
    setSaving(true);
    try {
      const res = await fetch("/api/v1/crm/data-sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          connector: selectedConnector.type,
          credentials,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to create data source");
      if (json.webhook_secret) {
        setNewWebhookSecret({ secret: json.webhook_secret, id: json.data.id });
        toast.success("Webhook source created — copy the URL now");
      } else {
        toast.success(`${selectedConnector.label} connected`);
        setAddOpen(false);
      }
      fetchData();
    } catch (err) {
      toastError(err, "Failed to create data source");
    } finally {
      setSaving(false);
    }
  }

  async function testConnection(integration) {
    setBusyAction((b) => ({ ...b, [integration.id]: "test" }));
    try {
      const res = await fetch(`/api/v1/crm/data-sources/${integration.id}/test`, { method: "POST" });
      const json = await res.json();
      if (json.data?.ok) toast.success(json.data.detail || "Connection OK");
      else toast.error(json.data?.detail || "Connection failed");
    } catch (err) {
      toastError(err, "Connection test failed");
    } finally {
      setBusyAction((b) => ({ ...b, [integration.id]: null }));
    }
  }

  async function syncNow(integration) {
    setBusyAction((b) => ({ ...b, [integration.id]: "sync" }));
    try {
      const res = await fetch(`/api/v1/crm/data-sources/${integration.id}/sync`, { method: "POST" });
      const json = await res.json();
      if (json.data?.ok) {
        toast.success(
          `Synced: ${json.data.contacts_created} new, ${json.data.contacts_updated} updated, ${json.data.activities_logged} activities`
        );
      } else {
        toast.error(json.data?.error || "Sync failed");
      }
      fetchData();
    } catch (err) {
      toastError(err, "Sync failed");
    } finally {
      setBusyAction((b) => ({ ...b, [integration.id]: null }));
    }
  }

  async function toggleStatus(integration) {
    const next = integration.status === "Active" ? "Paused" : "Active";
    try {
      const res = await fetch(`/api/v1/crm/data-sources/${integration.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: next }),
      });
      if (!res.ok) throw new Error("Failed to update status");
      toast.success(`Integration ${next === "Active" ? "resumed" : "paused"}`);
      fetchData();
    } catch (err) {
      toastError(err, "Failed to update status");
    }
  }

  async function deleteIntegration() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/v1/crm/data-sources/${deleteTarget.id}`, { method: "DELETE" });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || "Failed to delete data source");
      }
      toast.success(`"${deleteTarget.name}" disconnected`);
      setDeleteTarget(null);
      if (expandedId === deleteTarget.id) setExpandedId(null);
      fetchData();
    } catch (err) {
      toastError(err, "Failed to delete data source");
    } finally {
      setDeleting(false);
    }
  }

  async function fullResync(integration) {
    setBusyAction((b) => ({ ...b, [integration.id]: "resync" }));
    try {
      const resetRes = await fetch(`/api/v1/crm/data-sources/${integration.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset_cursor: true }),
      });
      if (!resetRes.ok) throw new Error("Failed to reset sync cursor");
      const syncRes = await fetch(`/api/v1/crm/data-sources/${integration.id}/sync`, { method: "POST" });
      const json = await syncRes.json().catch(() => ({}));
      if (!syncRes.ok) throw new Error(json.error || "Resync failed");
      const d = json.data || {};
      toast.success(`Full resync done — ${d.contacts_created ?? 0} created, ${d.contacts_updated ?? 0} updated, ${d.activities_logged ?? 0} activities`);
      setRunHistory((h) => ({ ...h, [integration.id]: undefined }));
      fetchData();
    } catch (err) {
      toastError(err, "Full resync failed");
    } finally {
      setBusyAction((b) => ({ ...b, [integration.id]: null }));
    }
  }

  async function toggleExpand(integration) {
    if (expandedId === integration.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(integration.id);
    if (!runHistory[integration.id]) {
      try {
        const res = await fetch(`/api/v1/crm/data-sources/${integration.id}`);
        const json = await res.json();
        if (res.ok) setRunHistory((h) => ({ ...h, [integration.id]: json.data?.runs || [] }));
      } catch {
        // history stays empty — non-fatal
      }
    }
  }

  function webhookUrl(integration) {
    if (typeof window === "undefined") return "";
    return `${window.location.origin}/api/webhooks/crm/${integration.id}?key=${integration.config?.webhookSecret || "…"}`;
  }

  function copyText(text, label) {
    navigator.clipboard.writeText(text);
    toast.success(`${label} copied`);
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
        title="CRM Data Sources"
        description="Connect any client's tools — contacts and activities flow into the CRM automatically."
      />

      {/* Configured sources */}
      {integrations.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide">Connected sources</h2>
          {integrations.map((integration) => (
            <Card key={integration.id}>
              <CardContent className="py-4">
                <div className="flex items-center justify-between flex-wrap gap-3">
                  <div className="flex items-center gap-3">
                    {integration.connector === "webhook" ? (
                      <Webhook className="h-5 w-5 text-indigo-500" />
                    ) : (
                      <Database className="h-5 w-5 text-indigo-500" />
                    )}
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{integration.name}</span>
                        <StatusBadge status={integration.status} />
                        <Badge variant="outline" className="capitalize">{integration.connector}</Badge>
                      </div>
                      <div className="text-xs text-gray-500 mt-1">
                        {integration.last_sync_at
                          ? `Last synced ${new Date(integration.last_sync_at).toLocaleString()}`
                          : "Never synced"}
                        {integration.last_run && (
                          <>
                            {" · "}
                            {integration.last_run.contacts_created} new / {integration.last_run.contacts_updated} updated / {integration.last_run.activities_logged} activities last run
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busyAction[integration.id] === "test"}
                      onClick={() => testConnection(integration)}
                    >
                      {busyAction[integration.id] === "test" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plug className="h-4 w-4 mr-1" />}
                      Test
                    </Button>
                    {integration.connector !== "webhook" && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busyAction[integration.id] === "sync"}
                        onClick={() => syncNow(integration)}
                      >
                        {busyAction[integration.id] === "sync" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-1" />}
                        Sync now
                      </Button>
                    )}
                    <Button variant="outline" size="sm" onClick={() => toggleStatus(integration)}>
                      {integration.status === "Active" ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="text-red-600 hover:text-red-700 hover:bg-red-50 border-red-200"
                      onClick={() => setDeleteTarget(integration)}
                      title="Disconnect and delete this source"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => toggleExpand(integration)}>
                      {expandedId === integration.id ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                    </Button>
                  </div>
                </div>

                {expandedId === integration.id && (
                  <div className="mt-4 border-t pt-4 space-y-3">
                    {integration.connector === "webhook" && integration.config?.webhookSecret && (
                      <div className="bg-indigo-50 rounded-md p-3 text-sm">
                        <div className="font-medium text-indigo-900 mb-1">Webhook URL — point your external tool here:</div>
                        <div className="flex items-center gap-2">
                          <code className="text-xs bg-white px-2 py-1 rounded border flex-1 overflow-x-auto whitespace-nowrap">
                            {webhookUrl(integration)}
                          </code>
                          <Button variant="outline" size="sm" onClick={() => copyText(webhookUrl(integration), "Webhook URL")}>
                            <Copy className="h-3 w-3" />
                          </Button>
                        </div>
                        <p className="text-xs text-indigo-700 mt-2">
                          POST JSON with email, phone, name, company — works with Zapier, Make, n8n, or any tool that can send a webhook.
                        </p>
                      </div>
                    )}
                    {integration.connector !== "webhook" && (
                      <div className="flex items-center gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busyAction[integration.id] === "resync"}
                          onClick={() => fullResync(integration)}
                        >
                          {busyAction[integration.id] === "resync" ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <RefreshCw className="h-4 w-4 mr-1" />}
                          Full resync
                        </Button>
                        <span className="text-xs text-gray-500">Re-scans the entire source history — safe, duplicates are automatically skipped.</span>
                      </div>
                    )}
                    <div>
                      <div className="text-xs font-semibold text-gray-600 uppercase mb-2">Sync history</div>
                      {(runHistory[integration.id] || []).length === 0 ? (
                        <p className="text-sm text-gray-500">No sync runs yet.</p>
                      ) : (
                        <div className="space-y-1">
                          {(runHistory[integration.id] || []).slice(0, 10).map((run) => (
                            <div key={run.id} className="flex items-center gap-3 text-sm">
                              <RunStatusBadge status={run.status} />
                              <span className="text-gray-500 text-xs w-36">{new Date(run.started_at).toLocaleString()}</span>
                              <span className="text-xs">
                                {run.items_fetched} fetched · {run.contacts_created} created · {run.contacts_updated} updated · {run.activities_logged} activities
                              </span>
                              {run.error && <span className="text-xs text-red-600 truncate max-w-xs">{run.error}</span>}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Connector catalog */}
      <div>
        <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-3">Add a data source</h2>
        <div className="grid gap-4 md:grid-cols-3">
          {connectors.map((connector) => (
            <Card key={connector.type} className="hover:shadow-md transition-shadow">
              <CardHeader className="pb-2">
                <CardTitle className="text-base flex items-center gap-2">
                  {connector.type === "webhook" ? <Webhook className="h-4 w-4" /> : <Database className="h-4 w-4" />}
                  {connector.label}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-gray-600 mb-4 min-h-[40px]">{connector.description}</p>
                <Button size="sm" onClick={() => openAdd(connector)}>
                  <Plus className="h-4 w-4 mr-1" /> Connect
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      </div>

      {/* Add dialog */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Connect {selectedConnector?.label}</DialogTitle>
          </DialogHeader>

          {newWebhookSecret ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-green-700">
                <CheckCircle2 className="h-5 w-5" />
                <span className="font-medium">Webhook source created</span>
              </div>
              <p className="text-sm text-gray-600">
                This URL is shown once — copy it into your external tool now (it stays visible later in the source details too):
              </p>
              <code className="block text-xs bg-gray-50 border rounded p-2 break-all">
                {typeof window !== "undefined" &&
                  `${window.location.origin}/api/webhooks/crm/${newWebhookSecret.id}?key=${newWebhookSecret.secret}`}
              </code>
              <Button
                variant="outline"
                onClick={() =>
                  copyText(
                    `${window.location.origin}/api/webhooks/crm/${newWebhookSecret.id}?key=${newWebhookSecret.secret}`,
                    "Webhook URL"
                  )
                }
              >
                <Copy className="h-4 w-4 mr-1" /> Copy URL
              </Button>
            </div>
          ) : (
            <div className="space-y-4">
              {(selectedConnector?.credentialFields || []).length === 0 ? (
                <p className="text-sm text-gray-600">
                  No credentials needed — a webhook URL will be generated for your external tool.
                </p>
              ) : (
                (selectedConnector?.credentialFields || []).map((field) => (
                  <div key={field.key} className="space-y-1">
                    <Label>
                      {field.label}
                      {field.required && <span className="text-red-500 ml-1">*</span>}
                    </Label>
                    <Input
                      type={field.secret ? "password" : "text"}
                      value={credentials[field.key] || ""}
                      onChange={(e) => setCredentials((c) => ({ ...c, [field.key]: e.target.value }))}
                      placeholder={field.help || ""}
                    />
                    {field.help && <p className="text-xs text-gray-500">{field.help}</p>}
                  </div>
                ))
              )}
            </div>
          )}

          <DialogFooter>
            {newWebhookSecret ? (
              <Button onClick={() => setAddOpen(false)}>Done</Button>
            ) : (
              <>
                <Button variant="outline" onClick={() => setAddOpen(false)}>Cancel</Button>
                <Button onClick={saveIntegration} disabled={saving}>
                  {saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
                  Connect
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        title={`Disconnect "${deleteTarget?.name}"?`}
        message="This permanently removes the connection and its credentials — syncing and any webhook URL stop immediately. Contacts, deals and activities already imported into the CRM are NOT deleted."
        confirmLabel="Disconnect source"
        cancelLabel="Keep it"
        onConfirm={deleteIntegration}
        isLoading={deleting}
        loadingLabel="Disconnecting..."
      />
    </div>
  );
}
