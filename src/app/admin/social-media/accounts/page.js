"use client";

import { useState, useEffect, useCallback } from "react";
import { useAuth } from "@/contexts/auth-context";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Share2, Plus, RefreshCw, Trash2, AlertCircle, CheckCircle, Pause, Wifi } from "lucide-react";
import { toast } from "react-hot-toast";
import { toastError } from "@/lib/toast-error";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const STATUS_CONFIG = {
  Active: { color: "bg-green-100 text-green-700 border-green-200", icon: CheckCircle },
  Disconnected: { color: "bg-gray-100 text-gray-600 border-gray-200", icon: Wifi },
  Error: { color: "bg-red-100 text-red-700 border-red-200", icon: AlertCircle },
  Paused: { color: "bg-yellow-100 text-yellow-700 border-yellow-200", icon: Pause },
};

export default function SocialAccountsPage() {
  const { user } = useAuth();
  const [accounts, setAccounts] = useState([]);
  const [platforms, setPlatforms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [syncing, setSyncing] = useState(null);
  const [mcOpen, setMcOpen] = useState(false);
  const [mcToken, setMcToken] = useState("");
  const [mcPageId, setMcPageId] = useState("");
  const [mcEmail, setMcEmail] = useState("");
  const [mcBusy, setMcBusy] = useState(false);
  const [mcResult, setMcResult] = useState(null);

  // Handle OAuth success/error from URL params
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const success = params.get("success");
    const error = params.get("error");
    const platform = params.get("platform");
    const count = params.get("count");
    if (success === "connected") {
      const msg = count && count !== "1"
        ? `${count} ${platform || ""} accounts connected successfully!`
        : `${platform || "Account"} connected successfully!`;
      toast.success(msg);
    }
    if (error) {
      const reason = params.get("reason");
      const detail = params.get("detail");
      console.error("[oauth] connection failed:", decodeURIComponent(error), reason ? `(reason: ${reason})` : "", detail ? decodeURIComponent(detail) : "");
      toast.error("Connection failed. Please try again.");
    }
    if (success || error) window.history.replaceState({}, "", window.location.pathname);
  }, []);

  const loadData = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    try {
      const [accountsRes, platformsRes] = await Promise.all([
        fetch("/api/v1/social/accounts"),
        fetch("/api/v1/social/platforms"),
      ]);
      if (accountsRes.ok) setAccounts((await accountsRes.json()).accounts || []);
      if (platformsRes.ok) setPlatforms((await platformsRes.json()).platforms || []);
    } catch {
      toast.error("Failed to load accounts");
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => { loadData(); }, [loadData]);

  // When the user returns to this tab after completing OAuth in a new tab,
  // refresh the accounts list so the newly connected account appears.
  useEffect(() => {
    const onFocus = () => loadData();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadData]);

  async function connectPlatform(platform) {
    setConnecting(platform.id);
    try {
      const res = await fetch(`/api/v1/social/platforms/${platform.platformCode}/oauth-url`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to generate OAuth URL");

      // Open OAuth in a new tab so the user doesn't lose their place in the admin dashboard.
      const popup = window.open(data.authUrl, "_blank");
      if (!popup) {
        // Popup was blocked — fall back to redirecting the current page
        toast.error("Popup blocked. Please allow popups for this site, or you'll be redirected.");
        window.location.assign(data.authUrl);
      }
    } catch (err) {
      toastError(err, "Failed to connect platform");
    } finally {
      setConnecting(null);
    }
  }

  async function syncAccount(accountId) {
    setSyncing(accountId);
    try {
      const res = await fetch(`/api/v1/social/accounts/${accountId}/sync`, { method: "POST" });
      if (!res.ok) throw new Error("Sync failed");
      toast.success("Account synced successfully");
      await loadData();
    } catch {
      toast.error("Failed to sync account");
    } finally {
      setSyncing(null);
    }
  }

  async function disconnectAccount() {
    if (!deleteTarget) return;
    try {
      const res = await fetch(`/api/v1/social/accounts/${deleteTarget}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed to delete");
      toast.success("Account deleted");
      setDeleteTarget(null);
      await loadData();
    } catch {
      toast.error("Failed to delete account");
    }
  }

  async function manualConnectFacebook() {
    if (!mcToken.trim()) {
      toast.error("Paste the access token first");
      return;
    }
    setMcBusy(true);
    setMcResult(null);
    try {
      const res = await fetch("/api/v1/social/platforms/facebook/manual-connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken: mcToken.trim(), pageId: mcPageId.trim() || undefined, notifyEmail: mcEmail.trim() || undefined }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.needsPageChoice && Array.isArray(data.pages)) {
          setMcResult({ error: `${data.error} Pages: ${data.pages.map((p) => `${p.name} (${p.id})`).join(", ")}` });
        } else {
          setMcResult({ error: data.error || "Connection failed" });
        }
        return;
      }
      setMcResult(data);
      if (data.ok) {
        toast.success(`Connected: ${data.page?.name || "Facebook page"}`);
        setMcToken("");
        loadData();
      }
    } catch {
      setMcResult({ error: "Network error — please try again" });
    } finally {
      setMcBusy(false);
    }
  }

  return (
    <>
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold">Social Media Accounts</h1>
            <p className="text-muted-foreground mt-1">Connect and manage your social media accounts</p>
          </div>
          <Button variant="outline" onClick={loadData} size="sm">
            <RefreshCw className="h-4 w-4 mr-2" />
            Refresh
          </Button>
        </div>

        {/* Available Platforms to Connect */}
        <div>
          <h2 className="text-sm font-medium text-muted-foreground mb-3">Available Platforms</h2>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {platforms.map((platform) => {
              const connectedCount = accounts.filter((a) => a.platform?.platformCode === platform.platformCode && a.status === "Active").length;
              return (
                <Card key={platform.id} className={`hover:shadow-md transition-shadow ${connectedCount > 0 ? "border-green-200 bg-green-50/30" : ""}`}>
                  <CardContent className="pt-4 pb-4">
                    <div className="flex flex-col items-center gap-2 text-center">
                      {platform.logoUrl ? (
                        <img src={platform.logoUrl} alt={platform.name} className="w-8 h-8 rounded object-contain" />
                      ) : (
                        <Share2 className="w-8 h-8 text-muted-foreground" />
                      )}
                      <span className="text-sm font-medium">{platform.name}</span>
                      {connectedCount > 0 && (
                        <Badge className="bg-green-100 text-green-700 text-xs">
                          {connectedCount} connected
                        </Badge>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        className="w-full text-xs"
                        disabled={connecting === platform.id}
                        onClick={() => connectPlatform(platform)}
                      >
                        <Plus className="h-3 w-3 mr-1" />
                        {connecting === platform.id ? "Connecting..." : "Connect"}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </div>

        {/* Direct Facebook connect — lead-ads integration path that bypasses OAuth */}
        <Card className="border-blue-200 bg-blue-50/30">
          <CardContent className="pt-4 pb-4">
            <button type="button" className="flex items-center justify-between w-full text-left" onClick={() => setMcOpen((v) => !v)}>
              <div>
                <h2 className="text-sm font-semibold">Connect Facebook directly — Meta lead ads</h2>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Paste a system-user access token to enable real-time lead sync + instant email alerts. Use this if the Connect button fails.
                </p>
              </div>
              <span className="text-xs text-blue-700 font-medium ml-4 shrink-0">{mcOpen ? "Hide" : "Set up"}</span>
            </button>
            {mcOpen && (
              <div className="mt-4 space-y-3">
                <div>
                  <label className="text-xs font-medium text-muted-foreground">Access token (system user — never expires)</label>
                  <textarea
                    className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-xs font-mono min-h-[68px]"
                    placeholder="Paste the token generated in Meta Business Settings → System Users"
                    value={mcToken}
                    onChange={(e) => setMcToken(e.target.value)}
                  />
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">Page ID (optional — auto-detected if blank)</label>
                    <input
                      className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-xs"
                      placeholder="e.g. 123456789012345"
                      value={mcPageId}
                      onChange={(e) => setMcPageId(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">Lead alert email</label>
                    <input
                      className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-xs"
                      placeholder="info@rapidfixauto.ca"
                      value={mcEmail}
                      onChange={(e) => setMcEmail(e.target.value)}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <Button size="sm" disabled={mcBusy} onClick={manualConnectFacebook}>
                    {mcBusy ? "Validating..." : "Validate & connect"}
                  </Button>
                  <span className="text-xs text-muted-foreground">Token is validated against Meta before storing — nothing is saved if it can't read leads.</span>
                </div>
                {mcResult?.error && (
                  <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">{mcResult.error}</div>
                )}
                {mcResult?.ok && (
                  <div className="rounded-md border border-green-200 bg-green-50 px-3 py-3 text-xs space-y-2">
                    <div className="font-semibold text-green-900">
                      Connected: {mcResult.page?.name} {mcResult.webhookSubscribed ? "— webhook subscribed" : ""}
                    </div>
                    {mcResult.leadsWarning && <div className="text-amber-800">{mcResult.leadsWarning}</div>}
                    {mcResult.webhookSetup && (
                      <div className="pt-1 space-y-1">
                        <div className="font-medium text-green-900">One-time Meta app setup — paste these in the app dashboard (Webhooks → Page):</div>
                        <div className="font-mono break-all">Callback URL: {mcResult.webhookSetup.callbackUrl}</div>
                        <div className="font-mono break-all select-all">Verify token: {mcResult.webhookSetup.verifyToken}</div>
                        <div>Subscribe field: <span className="font-mono">{mcResult.webhookSetup.subscribeField}</span></div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Connected Accounts List */}
        <div>
          <h2 className="text-sm font-medium text-muted-foreground mb-3">Connected Accounts</h2>
          {loading ? (
            <div className="space-y-3">
              {[1, 2].map((i) => (
                <div key={i} className="h-16 bg-muted rounded-lg animate-pulse" />
              ))}
            </div>
          ) : accounts.length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center justify-center py-12">
                <Share2 className="h-12 w-12 text-muted-foreground mb-4" />
                <h3 className="font-medium mb-1">No accounts connected</h3>
                <p className="text-sm text-muted-foreground">Connect a platform above to get started</p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {accounts.map((account) => {
                const statusCfg = STATUS_CONFIG[account.status] || STATUS_CONFIG.Disconnected;
                const StatusIcon = statusCfg.icon;
                return (
                  <Card key={account.id}>
                    <CardContent className="flex items-center justify-between py-4">
                      <div className="flex items-center gap-3">
                        {account.platform?.logoUrl ? (
                          <img src={account.platform.logoUrl} alt={account.platform.name} className="w-8 h-8 rounded object-contain" />
                        ) : (
                          <Share2 className="w-8 h-8 text-muted-foreground" />
                        )}
                        <div>
                          <p className="font-medium">{account.account_name}</p>
                          <p className="text-xs text-muted-foreground">
                            {account.platform?.name}
                            {account.account_handle ? ` · @${account.account_handle}` : ""}
                          </p>
                          {account.last_synced_at && (
                            <p className="text-xs text-muted-foreground">
                              Last sync: {new Date(account.last_synced_at).toLocaleDateString()}
                            </p>
                          )}
                          {account.sync_error && (
                            <p className="text-xs text-red-500 flex items-center gap-1 mt-0.5">
                              <AlertCircle className="h-3 w-3" />
                              {account.sync_error}
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" className={statusCfg.color}>
                          <StatusIcon className="h-3 w-3 mr-1" />
                          {account.status}
                        </Badge>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={syncing === account.id}
                          onClick={() => syncAccount(account.id)}
                        >
                          <RefreshCw className={`h-4 w-4 ${syncing === account.id ? "animate-spin" : ""}`} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-destructive hover:text-destructive"
                          onClick={() => setDeleteTarget(account.id)}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <AlertDialog open={!!deleteTarget} onOpenChange={() => setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Account?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the account, its access tokens, publish history, and inbox conversations. Scheduled posts for this account will be cancelled. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={disconnectAccount} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
