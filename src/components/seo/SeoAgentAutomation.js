"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { toast } from "react-hot-toast";
import { useAuth } from "@/contexts/auth-context";
import { Bot, CheckCircle2, XCircle, Loader2, Sparkles, RefreshCw } from "lucide-react";

const STATUS_BADGES = {
  queued: "bg-gray-100 text-gray-700",
  generating: "bg-blue-100 text-blue-700",
  pending_approval: "bg-amber-100 text-amber-800",
  published: "bg-green-100 text-green-700",
  rejected: "bg-red-100 text-red-700",
  failed: "bg-red-100 text-red-700",
};

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function Section({ title, description, children }) {
  return (
    <div className="rounded-lg border p-4 space-y-3">
      <div>
        <h4 className="font-medium text-sm">{title}</h4>
        {description && <p className="text-xs text-muted-foreground mt-0.5">{description}</p>}
      </div>
      {children}
    </div>
  );
}

function LinesInput({ label, value, onChange, placeholder, rows = 3 }) {
  return (
    <div>
      <Label>{label}</Label>
      <Textarea rows={rows} value={(value || []).join("\n")} placeholder={placeholder}
        onChange={(e) => onChange(e.target.value.split("\n").map((s) => s.trim()).filter(Boolean))} />
    </div>
  );
}

function parseCommaList(text) {
  const seen = new Set();
  const out = [];
  for (const part of String(text || "").split(",")) {
    const kw = part.trim().replace(/\s+/g, " ");
    if (!kw) continue;
    const key = kw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
  }
  return out;
}

/**
 * Comma-separated keyword input with a live count badge.
 * Keeps raw text while editing (so commas/cursor behave naturally);
 * the parsed array is derived for display and on save.
 */
function CommaKeywordsInput({ label, text, onChange, placeholder, rows = 3, hint }) {
  const keywords = parseCommaList(text);
  return (
    <div>
      <div className="flex items-center justify-between">
        <Label>{label}</Label>
        <span className={`text-xs rounded-full px-2 py-0.5 ${keywords.length ? "bg-primary/10 text-primary font-medium" : "text-muted-foreground"}`}>
          {keywords.length} keyword{keywords.length === 1 ? "" : "s"}
        </span>
      </div>
      <Textarea rows={rows} value={text} placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)} />
      {hint && <p className="text-xs text-muted-foreground mt-1">{hint}</p>}
    </div>
  );
}

function kwTextFromStored(seedKeywords, role) {
  // Server stores either legacy array (treated as primary) or structured object.
  if (Array.isArray(seedKeywords)) return role === "primary" ? seedKeywords.join(", ") : "";
  if (seedKeywords && typeof seedKeywords === "object") {
    const list = seedKeywords[role];
    return Array.isArray(list) ? list.join(", ") : "";
  }
  return "";
}

export default function SeoAgentAutomation() {
  const { activeClient } = useAuth();
  const [settings, setSettings] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [counts, setCounts] = useState({});
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [actionId, setActionId] = useState(null);
  const [expandedJob, setExpandedJob] = useState(null);
  const [initialized, setInitialized] = useState(false);
  const [kwPrimaryText, setKwPrimaryText] = useState("");
  const [kwSecondaryText, setKwSecondaryText] = useState("");
  const [areasText, setAreasText] = useState("");

  const load = useCallback(async () => {
    if (!activeClient?.id) return;
    try {
      const [sRes, jRes, cRes] = await Promise.all([
        fetch("/api/v1/seo-agent/settings"),
        fetch("/api/v1/seo-agent/jobs?limit=30"),
        fetch("/api/v1/blogs/categories").catch(() => null),
      ]);
      if (sRes.ok) {
        const loaded = (await sRes.json()).settings;
        const stored = loaded?.seedKeywords;
        const isObj = stored && typeof stored === "object" && !Array.isArray(stored);
        setSettings({
          ...loaded,
          kwPrimaryPerPost: isObj ? stored.primaryPerPost ?? 1 : 1,
          kwSecondaryPerPost: isObj ? stored.secondaryPerPost ?? 2 : 2,
          kwMixing: isObj ? stored.mixing ?? "strict" : "strict",
          kwAreasPerPost: isObj ? stored.areasPerPost ?? 1 : 1,
        });
        setKwPrimaryText(kwTextFromStored(stored, "primary"));
        setKwSecondaryText(kwTextFromStored(stored, "secondary"));
        setAreasText(Array.isArray(loaded?.serviceAreas) ? loaded.serviceAreas.join(", ") : "");
      }
      if (jRes.ok) {
        const data = await jRes.json();
        setJobs(data.items || []);
        setCounts(data.counts || {});
      }
      if (cRes?.ok) {
        const raw = await cRes.json();
        const list = Array.isArray(raw) ? raw : raw?.items || raw?.data || raw?.categories || [];
        setCategories(Array.isArray(list) ? list : []);
      }
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, [activeClient?.id]);

  useEffect(() => {
    if (!initialized) {
      setInitialized(true);
      load();
    }
  }, [initialized, load]);

  const update = (key, value) => setSettings((s) => ({ ...s, [key]: value }));
  const num = (v, fallback) => parseInt(v, 10) || fallback;

  const save = async () => {
    setSaving(true);
    try {
      const primary = parseCommaList(kwPrimaryText);
      const secondary = parseCommaList(kwSecondaryText);
      const payload = {
        ...settings,
        serviceAreas: parseCommaList(areasText),
        seedKeywords: {
          primary,
          secondary,
          primaryPerPost: Math.min(3, Math.max(1, num(settings.kwPrimaryPerPost, 1))),
          secondaryPerPost: Math.min(6, Math.max(0, num(settings.kwSecondaryPerPost, 2))),
          mixing: settings.kwMixing === "flexible" ? "flexible" : "strict",
          areasPerPost: Math.min(5, Math.max(1, num(settings.kwAreasPerPost, 1))),
        },
      };
      const res = await fetch("/api/v1/seo-agent/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error((await res.json())?.error || "Save failed");
      toast.success(`Settings saved for ${activeClient?.name || "client"}`);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const generateNow = async () => {
    setGenerating(true);
    try {
      const res = await fetch("/api/v1/seo-agent/generate", { method: "POST" });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error || "Generation failed");
      toast.success(
        body.job?.status === "published"
          ? "Post generated and published!"
          : "Draft generated — review it in the queue below"
      );
      await load();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setGenerating(false);
    }
  };

  const act = async (jobId, action) => {
    setActionId(jobId);
    try {
      const res = await fetch(`/api/v1/seo-agent/jobs/${jobId}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: action === "reject" ? JSON.stringify({ reason: "Rejected via UI" }) : undefined,
      });
      if (!res.ok) throw new Error((await res.json())?.error || `${action} failed`);
      toast.success(action === "approve" ? "Published!" : "Rejected");
      await load();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setActionId(null);
    }
  };

  if (loading) return <div className="py-8 text-center text-muted-foreground">Loading automation…</div>;
  if (!settings) return <div className="py-8 text-center text-muted-foreground">Select a client to configure automation.</div>;

  const pendingCount = counts.pending_approval || 0;

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div>
              <CardTitle className="flex items-center gap-2"><Bot className="h-5 w-5" /> SEO Agent — {activeClient?.name}</CardTitle>
              <CardDescription>
                All settings below are per-client and apply only to <strong>{activeClient?.name}</strong>. Switch clients to configure others.
              </CardDescription>
            </div>
            <div className="flex items-center gap-3 rounded-lg border px-3 py-2">
              <Label className="text-sm">Automation {settings.enabled ? "ON" : "OFF"}</Label>
              <Switch checked={Boolean(settings.enabled)} onCheckedChange={(v) => update("enabled", v)} />
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">

          <Section title="Volume & schedule" description="How much content the agent produces and when it publishes.">
            <div className="grid gap-4 md:grid-cols-4">
              <div>
                <Label>Blogs per week</Label>
                <Input type="number" min={1} max={7} value={settings.postsPerWeek}
                  onChange={(e) => update("postsPerWeek", num(e.target.value, 1))} />
              </div>
              <div>
                <Label>Max per day</Label>
                <Input type="number" min={1} max={5} value={settings.maxPostsPerDay}
                  onChange={(e) => update("maxPostsPerDay", num(e.target.value, 1))} />
              </div>
              <div>
                <Label>Publish hour (UTC, 0-23)</Label>
                <Input type="number" min={0} max={23} value={settings.publishHour}
                  onChange={(e) => update("publishHour", num(e.target.value, 9))} />
              </div>
              <div>
                <Label>Publish days</Label>
                <div className="flex gap-1 mt-1 flex-wrap">
                  {DAY_LABELS.map((label, dow) => (
                    <button key={dow} type="button"
                      onClick={() => {
                        const cur = new Set(settings.publishDays || []);
                        if (cur.has(dow)) cur.delete(dow); else cur.add(dow);
                        update("publishDays", [...cur].sort());
                      }}
                      className={`px-2 py-0.5 rounded-full text-xs border ${(settings.publishDays || []).includes(dow) ? "bg-primary text-primary-foreground" : "bg-background"}`}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </Section>

          <Section title="Approval workflow" description="How much the agent can do without a human. Start strict, loosen as quality proves out.">
            <div className="grid gap-2">
              {[
                ["draft_only", "Draft only", "Agent writes, human reviews & edits in Blogs, human publishes. Strictest."],
                ["approve_then_publish", "Approve & publish", "Agent writes, one click in the queue below publishes. Recommended."],
                ["full_auto", "Full auto", "Publishes immediately — but ONLY if the quality gate passes. Use after the client has a strong approval track record."],
              ].map(([value, label, desc]) => (
                <label key={value} className={`flex items-start gap-2 rounded-lg border p-3 cursor-pointer ${settings.contentAutonomy === value ? "border-primary bg-primary/5" : ""}`}>
                  <input type="radio" className="mt-1" checked={settings.contentAutonomy === value}
                    onChange={() => update("contentAutonomy", value)} />
                  <span className="text-sm"><strong>{label}</strong> — {desc}</span>
                </label>
              ))}
            </div>
            {settings.contentAutonomy === "full_auto" && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">
                Safety invariant: posts failing the quality gate are never auto-published — they drop into the review queue.
              </p>
            )}
            <div className="grid gap-4 md:grid-cols-3">
              <div>
                <Label>Notification email</Label>
                <Input type="email" value={settings.notifyEmail || ""} placeholder="approver@agency.com"
                  onChange={(e) => update("notifyEmail", e.target.value)} />
              </div>
              <div>
                <Label>Remind after (hours) if draft unreviewed</Label>
                <Input type="number" min={1} max={336} value={settings.approvalReminderHours}
                  onChange={(e) => update("approvalReminderHours", num(e.target.value, 48))} />
              </div>
              <div className="flex items-end gap-2 pb-1">
                <Switch checked={Boolean(settings.notifyOnDraftReady)} onCheckedChange={(v) => update("notifyOnDraftReady", v)} />
                <Label>Email when a draft is ready</Label>
              </div>
            </div>
          </Section>

          <Section title="Content shape" description="What generated posts look like.">
            <div className="grid gap-4 md:grid-cols-4">
              <div>
                <Label>Min words</Label>
                <Input type="number" min={300} max={3000} step={100} value={settings.targetWordCountMin}
                  onChange={(e) => update("targetWordCountMin", num(e.target.value, 900))} />
              </div>
              <div>
                <Label>Max words</Label>
                <Input type="number" min={500} max={5000} step={100} value={settings.targetWordCountMax}
                  onChange={(e) => update("targetWordCountMax", num(e.target.value, 1400))} />
              </div>
              <div>
                <Label>Blog category</Label>
                <select className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  value={settings.blogCategoryId || ""}
                  onChange={(e) => update("blogCategoryId", e.target.value || null)}>
                  <option value="">No category</option>
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div className="flex items-end gap-4 pb-1">
                <div className="flex items-center gap-2">
                  <Switch checked={settings.includeFaq !== false} onCheckedChange={(v) => update("includeFaq", v)} />
                  <Label>FAQ section</Label>
                </div>
                <div className="flex items-center gap-2">
                  <Switch checked={settings.includeCta !== false} onCheckedChange={(v) => update("includeCta", v)} />
                  <Label>Call-to-action</Label>
                </div>
              </div>
            </div>
            {settings.includeCta !== false && (
              <div className="grid gap-4 md:grid-cols-3">
                <div>
                  <Label>CTA heading</Label>
                  <Input value={settings.ctaHeading || ""} placeholder="Book your service today"
                    onChange={(e) => update("ctaHeading", e.target.value)} />
                </div>
                <div>
                  <Label>CTA body / angle</Label>
                  <Input value={settings.ctaBody || ""} placeholder="Same-week appointments, free inspection"
                    onChange={(e) => update("ctaBody", e.target.value)} />
                </div>
                <div>
                  <Label>CTA button text</Label>
                  <Input value={settings.ctaButtonText || ""} placeholder="Call now"
                    onChange={(e) => update("ctaButtonText", e.target.value)} />
                </div>
              </div>
            )}
          </Section>

          <Section title="Brand safety & quality bar" description="The guardrails every post must pass.">
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <Label>Brand voice</Label>
                <Textarea rows={3} value={settings.brandVoice || ""}
                  placeholder="Friendly, straightforward, no jargon. We speak like a trusted local mechanic, not a corporation."
                  onChange={(e) => update("brandVoice", e.target.value)} />
              </div>
              <div className="space-y-3">
                <div>
                  <Label>Min quality score to pass the gate (0-100)</Label>
                  <Input type="number" min={0} max={100} value={settings.minQualityScore}
                    onChange={(e) => update("minQualityScore", num(e.target.value, 70))} />
                  <p className="text-xs text-muted-foreground mt-1">Gate checks: length, keyword placement, structure, meta quality, banned phrases, AI clichés, duplicate titles.</p>
                </div>
              </div>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <LinesInput label="Banned phrases — never allowed in any post (one per line)" rows={2}
                value={settings.bannedPhrases} onChange={(v) => update("bannedPhrases", v)}
                placeholder={"cheap\nbest in the world"} />
              <LinesInput label="Banned topics — never write about these (one per line)" rows={2}
                value={settings.bannedTopics} onChange={(v) => update("bannedTopics", v)}
                placeholder={"competitor names\npolitics"} />
            </div>
          </Section>

          <Section title="Topic strategy" description="The keywords every post is built around — comma-separated. The agent rotates through them so posts never repeat the same target.">
            <div className="grid gap-4 md:grid-cols-2">
              <CommaKeywordsInput label="Primary keywords — the money keywords posts are built around"
                text={kwPrimaryText} onChange={setKwPrimaryText}
                placeholder="brake repair, oil change, winter tires"
                hint="Each post targets these as its main search terms, one (or more) at a time, rotating through the list." />
              <CommaKeywordsInput label="Secondary keywords — supporting terms woven into posts"
                text={kwSecondaryText} onChange={setKwSecondaryText}
                placeholder="car maintenance cost, auto shop scarborough, mechanic near me"
                hint="Supporting phrases the writer works naturally into each post alongside the primary target." />
            </div>
            <div className="grid gap-4 md:grid-cols-3">
              <div>
                <Label>Primary keywords per post</Label>
                <Input type="number" min={1} max={3} value={settings.kwPrimaryPerPost ?? 1}
                  onChange={(e) => update("kwPrimaryPerPost", num(e.target.value, 1))} />
                <p className="text-xs text-muted-foreground mt-1">Best practice is 1 — one page, one main keyword. Raise to 2-3 only for closely-related variants.</p>
              </div>
              <div>
                <Label>Secondary keywords per post</Label>
                <Input type="number" min={0} max={6} value={settings.kwSecondaryPerPost ?? 2}
                  onChange={(e) => update("kwSecondaryPerPost", num(e.target.value, 2))} />
                <p className="text-xs text-muted-foreground mt-1">How many supporting keywords each post weaves in. 0 disables secondary targeting.</p>
              </div>
              <div>
                <Label>Keyword mixing</Label>
                <select className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  value={settings.kwMixing || "strict"}
                  onChange={(e) => update("kwMixing", e.target.value)}>
                  <option value="strict">Strict — roles never mix</option>
                  <option value="flexible">Flexible — pools can mix</option>
                </select>
                <p className="text-xs text-muted-foreground mt-1">
                  {settings.kwMixing === "flexible"
                    ? "Flexible: primary and secondary merge into one pool — any keyword can become a post's main target. Use when your lists overlap."
                    : "Strict: primaries are always the main target, secondaries only support. Use when the roles are clearly different."}
                </p>
              </div>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <CommaKeywordsInput label="Service areas — towns/neighbourhoods posts target"
                text={areasText} onChange={setAreasText}
                placeholder="Scarborough, Toronto, North York"
                hint="Each post focuses on one area at a time (rotating) — keyword+location targeting is what wins local search." />
              <div className="grid gap-4">
                <div>
                  <Label>Service areas per post</Label>
                  <Input type="number" min={1} max={5} value={settings.kwAreasPerPost ?? 1}
                    onChange={(e) => update("kwAreasPerPost", num(e.target.value, 1))} />
                  <p className="text-xs text-muted-foreground mt-1">Best practice is 1 — each post targets one location, rotating through your list so every area gets covered.</p>
                </div>
                <div className="flex items-center gap-2">
                  <Switch checked={settings.useAnalyserKeywords !== false} onCheckedChange={(v) => update("useAnalyserKeywords", v)} />
                  <Label>Also use keywords from the SEO analyser&apos;s keyword tracker for topic context</Label>
                </div>
              </div>
            </div>
          </Section>

          <Section title="On-page fixes & internal linking" description="Separate automation for fixing existing content — independent of blog writing.">
            <div className="grid gap-4 md:grid-cols-3">
              <div>
                <Label>On-page fixes (meta/alt/schema)</Label>
                <select className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  value={settings.onpageAutonomy}
                  onChange={(e) => update("onpageAutonomy", e.target.value)}>
                  <option value="suggest">Suggest only — I apply manually</option>
                  <option value="auto_apply">Auto-apply safe metadata fixes</option>
                </select>
                <p className="text-xs text-muted-foreground mt-1">Auto-apply only ever touches metadata — never post body copy. Every change is reversible.</p>
              </div>
              <div>
                <Label>Internal links in generated posts</Label>
                <select className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  value={settings.includeInternalLinks === false ? "off" : "on"}
                  onChange={(e) => update("includeInternalLinks", e.target.value === "on")}>
                  <option value="on">Include related-reading links</option>
                  <option value="off">No automatic internal links</option>
                </select>
              </div>
              <div>
                <Label>Max internal links per post</Label>
                <Input type="number" min={0} max={8} value={settings.maxInternalLinksPerPost}
                  onChange={(e) => update("maxInternalLinksPerPost", num(e.target.value, 3))} />
              </div>
            </div>
          </Section>

          <div className="flex gap-2 pt-2 border-t">
            <Button onClick={save} disabled={saving}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />} Save settings for {activeClient?.name}
            </Button>
            <Button variant="outline" onClick={generateNow} disabled={generating}>
              {generating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}
              Generate one now
            </Button>
            <Button variant="ghost" onClick={load}><RefreshCw className="h-4 w-4" /></Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Content queue {pendingCount > 0 && <span className="ml-2 rounded-full bg-amber-100 text-amber-800 px-2 py-0.5 text-sm">{pendingCount} awaiting review</span>}</CardTitle>
          <CardDescription>Approve publishes immediately. Reject archives the job. Edit the draft itself in Blogs before approving if needed.</CardDescription>
        </CardHeader>
        <CardContent>
          {jobs.length === 0 ? (
            <p className="py-6 text-center text-muted-foreground">No generated content yet — use &quot;Generate one now&quot; to test the pipeline.</p>
          ) : (
            <div className="space-y-3">
              {jobs.map((job) => (
                <div key={job.id} className="rounded-lg border p-3">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="min-w-0">
                      <div className="font-medium truncate">{job.topic}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {new Date(job.createdAt).toLocaleString()} · keywords: {(job.targetKeywords || []).join(", ") || "—"}
                        {job.qualityScore != null && <> · quality <strong>{job.qualityScore}</strong>/100</>}
                      </div>
                      {job.error && <div className="text-xs text-red-600 mt-1">{job.error}</div>}
                    </div>
                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      <span className={`rounded-full px-2 py-0.5 text-xs ${STATUS_BADGES[job.status] || ""}`}>{job.status.replace(/_/g, " ")}</span>
                      {job.status === "pending_approval" && (
                        <>
                          <Button size="sm" onClick={() => act(job.id, "approve")} disabled={actionId === job.id}>
                            {actionId === job.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="mr-1 h-4 w-4" />} Publish
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => act(job.id, "reject")} disabled={actionId === job.id}>
                            <XCircle className="mr-1 h-4 w-4" /> Reject
                          </Button>
                        </>
                      )}
                      {job.blogId && (
                        <Button size="sm" variant="ghost" asChild>
                          <a href={`/admin/blogs/edit/${job.blogId}`}>Edit draft</a>
                        </Button>
                      )}
                      {job.qualityReport && (
                        <Button size="sm" variant="ghost" onClick={() => setExpandedJob(expandedJob === job.id ? null : job.id)}>
                          {expandedJob === job.id ? "Hide" : "Quality"}
                        </Button>
                      )}
                    </div>
                  </div>
                  {expandedJob === job.id && job.qualityReport && (
                    <div className="mt-3 border-t pt-3 text-xs space-y-1">
                      <div>Words: {job.qualityReport.words} · Internal links added: {(job.qualityReport.internalLinks || []).length}
                        {job.qualityReport.autoPublishSuppressed && <span className="ml-2 text-amber-700 font-medium">auto-publish suppressed — quality below threshold</span>}
                      </div>
                      <div className="grid gap-0.5">
                        {(job.qualityReport.checks || []).map((c) => (
                          <div key={c.name} className={c.ok ? "text-green-700" : "text-red-600"}>
                            {c.ok ? "✓" : "✗"} {c.name.replace(/_/g, " ")}{c.detail ? ` (${c.detail})` : ""}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
