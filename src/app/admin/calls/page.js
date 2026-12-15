"use client";

import { useState, useEffect, useCallback, useMemo, Fragment } from "react";
import { BUSINESS_TZ, startOfDayInTz, startOfDayMinusDaysInTz, dateInputRangeInTz, dayKeyInTz } from "@/lib/timezone";
import { useAuth } from "@/contexts/auth-context";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import {
  PhoneCall,
  MousePointerClick,
  PhoneMissed,
  PhoneIncoming,
  PhoneOutgoing,
  CheckCircle2,
  DollarSign,
  RefreshCw,
  Loader2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Search,
  X,
  ArrowRight,
  Users,
  FileText,
  Download,
  Banknote,
  Star,
  MessageCircle,
  ListFilter,
} from "lucide-react";
import {
  BarChart,
  ComposedChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";
import AdminPageHeader from "@/components/AdminPageHeader";
import { toast } from "react-hot-toast";

// This dashboard is custom-built for exactly one client — RapidFix Auto.
const RAPIDFIX_CLIENT_ID = "fce75c6e-733c-4f25-a0dd-bf067cdb6bcb";

const RANGE_PRESETS = [
  { label: "Today", days: 0 },
  { label: "7 days", days: 7 },
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
  { label: "1 year", days: 365 },
];

const SOURCE_LABELS = {
  google_ads: "Google Ads",
  meta_ads: "Meta Ads",
  google_organic: "Google Organic",
  bing_organic: "Bing Organic",
  meta_organic: "Meta Organic",
  direct: "Direct",
  referral: "Referral",
  no_web_signal: "Offline / GBP",
  "gbp-offline": "Offline / GBP",
  "marketing-line": "Marketing line",
  "direct-line": "Direct line",
  offline: "Offline",
  pending: "Pending",
  unprocessed: "Pending",
};

// Values must match group-level displaySource keys — the scope filters on
// exactly these. no_web_signal never appears there (it resolves into the
// line-derived buckets), so it is not an option anymore.
const SOURCE_OPTIONS = [
  ["google_ads", "Google Ads"],
  ["meta_ads", "Meta Ads"],
  ["google_organic", "Google Organic"],
  ["direct", "Direct"],
  ["referral", "Referral"],
  ["gbp-offline", "Offline / GBP"],
  ["marketing-line", "Marketing line"],
  ["offline", "Offline (other)"],
  ["utm", "UTM tagged"],
  ["pending", "Pending (unattributed)"],
];

const FORM_TYPE_LABELS = {
  contact: "Contact form",
  quote: "Quote request",
  "lead-partial": "Partial lead",
  form: "Form",
};

function sourceLabel(source) {
  if (!source) return "Pending";
  if (source.startsWith("utm:")) return source.slice(4);
  return SOURCE_LABELS[source] || source;
}

function fmtDuration(sec) {
  if (sec == null) return "—";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function fmtMoney(cents) {
  if (!cents) return "$0";
  return `$${(cents / 100).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

function fmtDateTime(d) {
  if (!d) return "—";
  return new Date(d).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: BUSINESS_TZ,
  });
}

// "12 min" / "1h 5m" — gap between lead submit and first callback
function fmtCallbackDelta(submittedAt, callbackAt) {
  if (!submittedAt || !callbackAt) return null;
  const mins = Math.round((new Date(callbackAt) - new Date(submittedAt)) / 60000);
  if (mins < 0) return null;
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

// Expanded journey panel — adapts to lead kind.
// Call:  web click -> call -> ShopMonkey order
// Form:  ad/visit context -> form submission -> ShopMonkey order
function JourneyStages({ lead, onToggleQualified, onResetQualified }) {
  const isCall = lead.kind === "call";
  const stage = "flex-1 min-w-[200px] rounded-md border bg-background p-3";
  const label = "text-[11px] font-semibold uppercase tracking-wide text-muted-foreground mb-1.5";
  const kv = "text-xs text-muted-foreground leading-relaxed";

  let stage1;
  if (isCall) {
    const click = lead.matchedClick;
    stage1 = click ? (
      <div className={kv}>
        <div>{fmtDateTime(click.clickedAt)}</div>
        {click.utmCampaign && <div>Campaign: <span className="text-foreground">{click.utmCampaign}</span></div>}
        {(click.utmSource || click.utmMedium) && (
          <div>Source: {[click.utmSource, click.utmMedium].filter(Boolean).join(" / ")}</div>
        )}
        {click.utmTerm && <div>Keyword: {click.utmTerm}</div>}
        {click.gclid && <div>gclid: present</div>}
        {click.landingPage && <div className="truncate">Landing: {click.landingPage}</div>}
        {click.referrer && <div className="truncate">Referrer: {click.referrer}</div>}
      </div>
    ) : (
      <div className={kv}>No web click — caller likely came from Google Business Profile, maps, or offline.</div>
    );
  } else {
    stage1 = (
      <div className={kv}>
        {lead.utmCampaign && <div>Campaign: <span className="text-foreground">{lead.utmCampaign}</span></div>}
        {(lead.utmSource || lead.utmMedium) && (
          <div>Source: {[lead.utmSource, lead.utmMedium].filter(Boolean).join(" / ")}</div>
        )}
        {lead.utmTerm && <div>Keyword: {lead.utmTerm}</div>}
        {lead.gclid && <div>gclid: present</div>}
        {lead.landingPage && <div className="truncate">Landing: {lead.landingPage}</div>}
        {lead.referrer && <div className="truncate">Referrer: {lead.referrer}</div>}
        {!lead.utmCampaign && !lead.gclid && !lead.utmSource && <div>Direct / no ad attribution</div>}
      </div>
    );
  }

  const stage2 = isCall ? (
    <div className={kv}>
      <div>{fmtDateTime(lead.startTime)} — {lead.direction || "call"} {lead.direction === "Inbound" ? "from" : "to"} <span className="text-foreground">{lead.direction === "Inbound" ? (lead.fromNumber || "?") : (lead.toNumber || "?")}</span></div>
      <div>Duration: {fmtDuration(lead.durationSec)} · Result: {lead.result || "—"}</div>
      {lead.recordingUrl && lead.id && (
        <div><a href={`/api/call-analysis/recording?id=${lead.id}`} target="_blank" rel="noreferrer" className="underline">Recording</a></div>
      )}
    </div>
  ) : (
    <div className={kv}>
      <div>{fmtDateTime(lead.submittedAt)} — <span className="text-foreground">{FORM_TYPE_LABELS[lead.formType] || lead.formType || "Form"}</span></div>
      {lead.service && <div>Service: <span className="text-foreground">{lead.service}</span></div>}
      {lead.preferredDate && <div>Preferred: {lead.preferredDate}</div>}
      {lead.vehicleSummary && <div>Vehicle: {lead.vehicleSummary}</div>}
      {lead.message && <div className="line-clamp-3">Message: {lead.message}</div>}
      {lead.callbackAt && (
        <div className="text-emerald-600 dark:text-emerald-400">
          Called back in {fmtCallbackDelta(lead.submittedAt, lead.callbackAt)}
          {lead.callbackDurationSec != null && ` · ${fmtDuration(lead.callbackDurationSec)}`}
        </div>
      )}
    </div>
  );

  const stage3 = lead.converted ? (
    <div className={kv}>
      <div className="text-foreground font-medium">{lead.conversionNote || "Order linked"}</div>
      {lead.convertedAt && <div>Created: {fmtDateTime(lead.convertedAt)}</div>}
      {lead.orderPaidAt && <div className="text-emerald-600 dark:text-emerald-400">Paid: {fmtDateTime(lead.orderPaidAt)}</div>}
      {lead.revenueCents != null && (
        <div>
          Revenue: <span className="text-foreground font-medium">{fmtMoney(lead.revenueCents)}</span>
          {!lead.orderPaidAt && <span> · pipeline</span>}
        </div>
      )}
    </div>
  ) : (
    <div className={kv}>No order linked yet — the stitch matches on the next sync once an order exists for this contact.</div>
  );

  return (
    <div className="py-1">
      <div className="flex flex-col md:flex-row items-stretch gap-3">
        <div className={stage}>
          <div className={label}>1 · {isCall ? "Website click" : "Ad / visit"}</div>
          {stage1}
        </div>
        <div className="hidden md:flex items-center text-muted-foreground"><ArrowRight className="h-4 w-4" /></div>
        <div className={stage}>
          <div className={label}>2 · {isCall ? "Call" : "Form submission"}</div>
          {stage2}
        </div>
        <div className="hidden md:flex items-center text-muted-foreground"><ArrowRight className="h-4 w-4" /></div>
        <div className={stage}>
          <div className={label}>3 · ShopMonkey order</div>
          {stage3}
        </div>
      </div>
      {onToggleQualified && (
        <div className="flex items-center gap-3 pt-2 text-xs">
          <span className="text-muted-foreground">
            Qualified: <span className="text-foreground font-medium">{lead.qualified ? "yes" : "no"}</span>
            {lead.qualifiedManual ? " (manual — syncs won't change it)" : " (auto: matches ShopMonkey customer)"}
          </span>
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onToggleQualified(lead); }}
            className="underline text-muted-foreground hover:text-foreground"
          >
            {lead.qualified ? "Unmark" : "Mark qualified"}
          </button>
          {lead.qualifiedManual && onResetQualified && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onResetQualified(lead); }}
              className="underline text-muted-foreground hover:text-foreground"
            >
              Reset to auto
            </button>
          )}
        </div>
      )}
    </div>
  );
}



// Follow-ups worklist — the daily habit surface. Items are auto-suggested
// from call signals (missed calls, unbooked estimates, broken callbacks);
// humans only dispose. Dispositions persist server-side; no_answer snoozes
// to tomorrow because persistence is what follow-up means.
function FollowupsPanel({ onClose, query = "" }) {
  const [items, setItems] = useState(null);
  const [dormant, setDormant] = useState(false);
  const [busyKey, setBusyKey] = useState(null);

  const load = async () => {
    try {
      const res = await fetch(`/api/v1/leads/followups${query ? `?${query}` : ""}`);
      const out = await res.json().catch(() => ({}));
      if (res.ok && out?.ok) {
        setItems(out.items || []);
        setDormant(Boolean(out.dormant));
      } else {
        setItems([]);
      }
    } catch { setItems([]); }
  };
  useEffect(() => { load(); }, [query]);

  const dispose = async (item, outcome) => {
    setBusyKey(item.favKey + outcome);
    try {
      const res = await fetch("/api/v1/leads/followups", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.virtual ? undefined : item.id, favKey: item.favKey, outcome, reason: item.reason, sourceCallId: item.sourceCallId }),
      });
      if (!res.ok) throw new Error();
      toast.success({ booked: "Marked booked — nice close", spoke_no_luck: "Logged — no luck this time", no_answer: "No answer — back on tomorrow's list", not_worth_it: "Dismissed" }[outcome] || "Done");
      await load();
    } catch { toast.error("Update failed"); }
    setBusyKey(null);
  };

  const btn = "px-1.5 py-0.5 rounded text-[10px] font-medium border disabled:opacity-50";
  return (
    <div className="rounded-lg border border-blue-200 bg-blue-50/50 p-3 space-y-2">
      <div className="flex items-center gap-2">
        <span className="text-sm font-semibold">Today's follow-ups</span>
        <span className="text-xs text-muted-foreground">{items ? `${items.length} open` : "loading…"}</span>
        <button type="button" onClick={onClose} className="ml-auto text-xs underline text-muted-foreground hover:text-foreground">close</button>
      </div>
      {dormant ? (
        <div className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded p-2">
          Follow-up storage table is not created yet — run <code>npx prisma db push</code> once, then this activates. Suggestions still show below where computable.
        </div>
      ) : null}
      {!items ? null : items.length === 0 ? (
        <div className="text-xs text-muted-foreground py-2">Nobody needs a follow-up right now — the list rebuilds itself from yesterday's missed calls, unbooked estimates, and broken call-back promises.</div>
      ) : (
        <div className="space-y-1.5">
          {items.map((it) => (
            <div key={it.favKey} className="flex flex-wrap items-center gap-2 rounded-md border bg-background p-2 text-xs">
              <div className="min-w-[160px]">
                <div className="font-medium">{it.name || (it.phone ? `+${it.phone}` : it.favKey)}</div>
                {it.name && it.phone ? <div className="text-muted-foreground text-[10px]">+{it.phone}</div> : null}
              </div>
              <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${it.reason === "missed_call" ? "bg-red-100 text-red-700" : it.reason === "unbooked_estimate" ? "bg-amber-100 text-amber-800" : it.reason === "callback_promised" ? "bg-blue-100 text-blue-700" : "bg-muted text-muted-foreground"}`}>{it.label}</span>
              {it.verdict ? <span className="text-muted-foreground text-[10px]">{String(it.verdict).replace(/_/g, " ")}</span> : null}
              {it.summary ? <span className="text-muted-foreground italic truncate max-w-[280px]" title={it.summary}>{it.summary}</span> : null}
              <div className="ml-auto flex items-center gap-1">
                <button type="button" disabled={busyKey} onClick={() => dispose(it, "booked")} className={`${btn} bg-green-100 text-green-800 border-green-300 hover:bg-green-200`}>booked</button>
                <button type="button" disabled={busyKey} onClick={() => dispose(it, "spoke_no_luck")} className={`${btn} bg-muted hover:bg-muted/70`}>spoke — no luck</button>
                <button type="button" disabled={busyKey} onClick={() => dispose(it, "no_answer")} className={`${btn} bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100`} title="Stays on the list, due tomorrow">no answer → tomorrow</button>
                <button type="button" disabled={busyKey} onClick={() => dispose(it, "not_worth_it")} className={`${btn} text-muted-foreground hover:text-foreground`}>dismiss</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Compact per-call AI panel: audio playback + a 1-10 handling score + what
// was good/bad/how to improve — deliberately terse, written for a busy owner
// scanning whether staff handle calls properly. Handles prompt-v1 data
// (no score/goods/bads) gracefully by showing whatever exists.
function CallAnalysisPanel({ r: row }) {
  let r = row;
  const [queued, setQueued] = useState(false);
  const [busy, setBusy] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [fresh, setFresh] = useState(null);
  // after Analyze now completes the endpoint returns the full written record —
  // merge it over the stale row so the complete panel renders immediately,
  // no refresh needed
  if (fresh?.record) {
    r = { ...r, ...fresh.record };
  }
  const hasAnalysis = Boolean(r.aiAnalyzedAt);
  if (!r.recordingUrl && !hasAnalysis) return null;
  const d = r.aiDetails || {};
  const score = typeof d.score === "number" ? d.score : null;
  const goods = Array.isArray(d.goods) ? d.goods.filter(Boolean) : [];
  const bads = Array.isArray(d.bads) ? d.bads.filter(Boolean) : [];

  const analyzeNow = async (e) => {
    e.stopPropagation();
    setAnalyzing(true);
    try {
      const res = await fetch("/api/v1/calls/analyze-now", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callEventId: r.id }),
      });
      const out = await res.json().catch(() => ({}));
      if (res.ok && out?.ok) {
        setFresh(out);
        toast.success("Analysis complete");
      } else if (res.status === 202) {
        setQueued(true);
        toast.success(out?.reason ? `Queued — ${out.reason}` : "Queued — the worker picks it up next cycle");
      } else {
        toast.error(out?.error || "Analysis failed");
      }
    } catch {
      toast.error("Analysis failed");
    } finally {
      setAnalyzing(false);
    }
  };

  const reanalyze = async (e) => {
    e.stopPropagation();
    setBusy(true);
    try {
      const res = await fetch("/api/call-analysis/reanalyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callEventId: r.id }),
      });
      if (res.ok) {
        setQueued(true);
        toast.success("Queued — the worker re-analyzes it within ~15 min");
      } else {
        toast.error("Re-analyze failed");
      }
    } catch {
      toast.error("Re-analyze failed");
    }
    setBusy(false);
  };

  return (
    <div className="mt-1.5 mb-1 rounded-md border bg-muted/20 p-2 space-y-1.5 max-w-2xl" onClick={(e) => e.stopPropagation()}>
      {r.recordingUrl ? (
        <audio controls preload="none" src={`/api/call-analysis/recording?id=${r.id}`} className="w-full h-8" />
      ) : null}
      {hasAnalysis ? (
        <>
          <div className="flex items-center gap-2 flex-wrap">
            {score != null ? (
              <span className={`px-2 py-0.5 rounded text-[11px] font-semibold ${score >= 8 ? "bg-green-100 text-green-800" : score >= 5 ? "bg-amber-100 text-amber-800" : "bg-red-100 text-red-800"}`}>
                Call handling {score}/10
              </span>
            ) : null}
            {(r.aiDetails?.verdictOverride || r.aiVerdict) && (r.aiDetails?.verdictOverride || r.aiVerdict) !== "other" ? (
              <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${(r.aiDetails?.verdictOverride || r.aiVerdict) === "booked" ? "bg-green-100 text-green-800" : (r.aiDetails?.verdictOverride || r.aiVerdict) === "estimate_requested" ? "bg-blue-100 text-blue-800" : (r.aiDetails?.verdictOverride || r.aiVerdict) === "spam" ? "bg-red-100 text-red-700" : (r.aiDetails?.verdictOverride || r.aiVerdict) === "wrong_number" ? "bg-zinc-200 text-zinc-600" : "bg-muted text-muted-foreground"}`}>
                {(r.aiDetails?.verdictOverride || r.aiVerdict).replace(/_/g, " ")}{(r.aiDetails?.verdictOverride) ? " ✎" : ""}
              </span>
            ) : null}
            {(r.aiVerdict === "booked" || r.aiVerdict === "estimate_requested") && !r.converted ? (
              <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-100 text-amber-800">⚠ no SM order — possible leak</span>
            ) : null}
            {d.offeredBooking === false && (r.aiVerdict === "estimate_requested" || r.aiVerdict === "price_shopping") ? (
              <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-orange-100 text-orange-800">staff never offered a booking</span>
            ) : null}
            <button
              type="button"
              onClick={async (e) => {
                e.stopPropagation();
                const isWN = (r.aiDetails?.verdictOverride || r.aiVerdict) === "wrong_number";
                try {
                  const res = await fetch("/api/v1/leads/verdict", {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(isWN ? { id: r.id, auto: true } : { id: r.id, verdict: "wrong_number" }),
                  });
                  if (!res.ok) throw new Error();
                  const details = { ...(r.aiDetails || {}) };
                  if (isWN) { delete details.verdictOverride; delete details.verdictManual; }
                  else { details.verdictOverride = "wrong_number"; details.verdictManual = true; }
                  setFresh({ record: { aiDetails: details } });
                  toast.success(isWN ? "Wrong-number mark cleared" : "Marked as wrong number");
                } catch { toast.error("Update failed"); }
              }}
              className={`ml-auto text-[10px] underline hover:text-foreground ${(r.aiDetails?.verdictOverride || r.aiVerdict) === "wrong_number" ? "text-zinc-600 font-medium" : "text-muted-foreground"}`}
              title={(r.aiDetails?.verdictOverride || r.aiVerdict) === "wrong_number" ? "Clear the wrong-number mark" : "Mark this call as a wrong number — excluded from conversion analysis"}
            >
              {(r.aiDetails?.verdictOverride || r.aiVerdict) === "wrong_number" ? "✓ wrong number — undo" : "mark wrong #"}
            </button>
            <button
              type="button"
              onClick={reanalyze}
              disabled={busy || queued}
              className="text-[10px] underline text-muted-foreground hover:text-foreground disabled:no-underline disabled:opacity-60"
              title="Queue a fresh AI analysis (runs within ~15 min)"
            >
              {queued ? "re-analysis queued…" : busy ? "queueing…" : "re-analyze"}
            </button>
          </div>
          {r.aiSummary ? <div className="text-muted-foreground italic">&quot;{r.aiSummary}&quot;</div> : null}
          {goods.length ? (
            <div className="space-y-0.5">
              {goods.map((g, i) => <div key={i} className="text-green-700 dark:text-green-400">✓ {g}</div>)}
            </div>
          ) : null}
          {bads.length ? (
            <div className="space-y-0.5">
              {bads.map((b, i) => <div key={i} className="text-red-700 dark:text-red-400">✗ {b}</div>)}
            </div>
          ) : null}
          {d.improvement ? <div className="text-amber-700 dark:text-amber-400">→ Next time: {d.improvement}</div> : null}
          {d.outcomeDetail ? <div className="text-muted-foreground">not booked: {d.outcomeDetail}</div> : null}
          {r.transcript ? (
            <details className="text-muted-foreground">
              <summary className="cursor-pointer text-[10px] underline">transcript</summary>
              <div className="mt-1 whitespace-pre-wrap max-h-48 overflow-y-auto rounded bg-background p-1.5">{r.transcript}</div>
            </details>
          ) : null}
        </>
      ) : (
        <div className="flex items-center gap-2 flex-wrap">
          {fresh?.record ? null : fresh ? (
            <div className="text-xs">
              <span className="font-medium text-green-700">Analyzed just now:</span>{" "}
              <span className="text-foreground">{fresh.summary || fresh.verdict}</span>
            </div>
          ) : (
            <>
              <span className="text-muted-foreground text-[11px]">{queued ? "re-analysis queued…" : "AI analysis pending — runs automatically within ~15 min"}</span>
              {r.recordingUrl && !queued ? (
                <button
                  type="button"
                  onClick={analyzeNow}
                  disabled={analyzing}
                  className="rounded border border-blue-300 bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
                >
                  {analyzing ? "analyzing… (up to ~90s)" : "Analyze now"}
                </button>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}


// Lifetime customer strip — lazy-fetched when a row expands. One line of
// the stats that matter: how long they've been a customer, how they first
// found the shop, lifetime interactions/orders/revenue, and average call
// handling score across every conversation with them.
function LifetimeStrip({ phone, email }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    if (!phone && !email) return;
    const params = new URLSearchParams();
    if (phone) params.set("phone", phone);
    if (email) params.set("email", email);
    fetch(`/api/v1/leads/lifetime?${params}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setData)
      .catch(() => {});
  }, [phone, email]);

  if (!data || !data.customerSince) return null;
  const money = (cents) => `$${(cents / 100).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  const since = new Date(data.customerSince).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const chip = "px-1.5 py-0.5 rounded text-[10px] font-medium bg-muted text-muted-foreground";
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground rounded-md border bg-muted/20 px-2 py-1.5 mb-2">
      <span className="font-medium text-foreground">customer since {since}</span>
      {data.firstTouch ? (
        <span className={chip}>
          first touch: {data.firstTouch.channelLabel}{data.firstTouch.campaign ? ` — ${data.firstTouch.campaign}` : ""}{data.firstTouch.keyword ? ` ("${data.firstTouch.keyword}")` : ""}
        </span>
      ) : null}
      <span className={chip}>{data.counts.callsIn} in · {data.counts.callsOut} out{data.counts.forms ? ` · ${data.counts.forms} form${data.counts.forms > 1 ? "s" : ""}` : ""}</span>
      {data.ordersCount ? <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-green-100 text-green-800">{data.ordersCount} order{data.ordersCount > 1 ? "s" : ""} · {money(data.revenueCents)} lifetime</span> : null}
      {data.aiStats ? (
        <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${data.aiStats.avgScore >= 8 ? "bg-green-100 text-green-800" : data.aiStats.avgScore >= 5 ? "bg-amber-100 text-amber-800" : "bg-red-100 text-red-800"}`}>
          avg call handling {data.aiStats.avgScore}/10 across {data.aiStats.analyzedCount} call{data.aiStats.analyzedCount > 1 ? "s" : ""}
        </span>
      ) : null}
    </div>
  );
}

function InteractionComments({ interactionId, thread, onAddComment, onDeleteComment }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const comments = Array.isArray(thread) ? thread : (thread?.text ? [thread] : []);
  const count = comments.length;
  const post = async () => {
    if (!draft.trim()) return;
    setSaving(true);
    await onAddComment(interactionId, draft);
    setDraft("");
    setSaving(false);
  };
  return (
    <div className="mt-1.5" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className={`inline-flex items-center gap-1 text-[11px] ${count ? "text-amber-700 font-medium" : "text-muted-foreground"} hover:text-foreground`}
      >
        <MessageCircle className="h-3 w-3" />
        {count ? `${count} comment${count > 1 ? "s" : ""}` : "comment"}
        <span className="text-[9px]">{open ? "▲" : "▼"}</span>
      </button>
      {open ? (
        <div className="mt-1.5 rounded-md border bg-muted/30 p-2 space-y-2">
          {count === 0 ? (
            <div className="text-[11px] text-muted-foreground italic">No comments yet — start the thread for the team.</div>
          ) : (
            <div className="space-y-1.5 max-h-48 overflow-y-auto">
              {comments.map((c) => (
                <div key={c.id || c.createdAt} className="rounded-md border border-amber-200/70 bg-amber-50 px-2.5 py-1.5 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="whitespace-pre-wrap text-amber-950">{c.text}</div>
                    {onDeleteComment && c.id ? (
                      <button type="button" onClick={() => onDeleteComment(interactionId, c.id)} title="Delete comment" className="shrink-0 text-[10px] text-amber-500 hover:text-red-600">×</button>
                    ) : null}
                  </div>
                  <div className="mt-0.5 text-[10px] text-amber-600">{c.author} · {fmtDateTime(c.createdAt || c.updatedAt)}</div>
                </div>
              ))}
            </div>
          )}
          <div className="flex gap-1.5 items-end">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); post(); } }}
              rows={1}
              placeholder="Write a comment… (Enter to post, Shift+Enter for newline)"
              className="flex-1 resize-y rounded border border-input bg-background px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
            />
            <button type="button" onClick={post} disabled={saving || !draft.trim()} className="rounded bg-foreground px-2 py-1 text-[11px] font-medium text-background disabled:opacity-40 shrink-0">
              {saving ? "…" : "post"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function GroupTimeline({ lead, onToggleQualified, onResetQualified, notes, onAddComment, onDeleteComment }) {
  const icon = (r) => r.kind === "form"
    ? <FileText className="h-3.5 w-3.5 text-blue-500 shrink-0" />
    : r.direction === "Outbound"
      ? <PhoneOutgoing className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
      : r.missedCall
        ? <PhoneMissed className="h-3.5 w-3.5 text-red-500 shrink-0" />
        : <PhoneIncoming className="h-3.5 w-3.5 text-green-600 shrink-0" />;
  return (
    <div className="py-2 space-y-2">
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <span className="font-medium">
          {[
            lead.counts?.calls ? `${lead.counts.calls} call${lead.counts.calls > 1 ? "s" : ""}` : null,
            lead.counts?.forms ? `${lead.counts.forms} form${lead.counts.forms > 1 ? "s" : ""}` : null,
            lead.counts?.clicks ? `${lead.counts.clicks} ad click${lead.counts.clicks > 1 ? "s" : ""}` : null,
            lead.ordersCount ? `${lead.ordersCount} order${lead.ordersCount > 1 ? "s" : ""}` : null,
          ].filter(Boolean).join(" · ") || "Lead"}
        </span>
        {lead.repeatClicks ? <span className="text-amber-600 font-medium">repeat ad clicker — each click costs ad spend</span> : null}
        <span className="text-muted-foreground">
          Qualified: <span className="text-foreground font-medium">{lead.qualified ? "yes" : "no"}</span>
          {lead.qualifiedManual ? " (manual)" : " (auto: ShopMonkey match)"}
        </span>
        {onToggleQualified && (
          <button type="button" onClick={(e) => { e.stopPropagation(); onToggleQualified(lead); }} className="underline text-muted-foreground hover:text-foreground">
            {lead.qualified ? "Unmark" : "Mark qualified"}
          </button>
        )}
        {lead.favKey ? (
          <button
            type="button"
            onClick={async (e) => {
              e.stopPropagation();
              try {
                const res = await fetch("/api/v1/leads/followups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ favKey: lead.favKey }) });
                const out = await res.json().catch(() => ({}));
                if (res.ok) toast.success(out?.already ? "Already on the follow-up list" : "Added to follow-ups");
                else toast.error("Could not add");
              } catch { toast.error("Could not add"); }
            }}
            className="underline text-blue-600 hover:text-blue-800"
            title="Add this person to the follow-up worklist"
          >
            + follow-up
          </button>
        ) : null}
        {lead.qualifiedManual && onResetQualified && (
          <button type="button" onClick={(e) => { e.stopPropagation(); onResetQualified(lead); }} className="underline text-muted-foreground hover:text-foreground">
            Reset to auto
          </button>
        )}
      </div>
      <LifetimeStrip phone={lead.displayPhone} email={lead.displayEmail} />
      <div className="border-l-2 border-muted pl-3 space-y-1.5">
        {(lead.interactions || []).map((r) => (
          <div key={`${r.kind}-${r.id}`} className="flex items-start gap-2 text-xs">
            {icon(r)}
            <div className="flex-1">
              <span className="text-muted-foreground">{fmtDateTime(r.time)}</span>{" "}
              {r.kind === "form" ? (
                <span>form — {r.service || FORM_TYPE_LABELS[r.formType] || r.formType || "submission"}{r.converted && r.conversionNote ? <span className="text-green-700"> → {r.conversionNote}{r.revenueCents ? ` · ${fmtMoney(r.revenueCents)}` : ""}</span> : null}</span>
              ) : (
                <span>
                  {r.direction === "Outbound" ? "shop called out" : r.missedCall ? "missed call" : "call in"}
                  {r.line === "ext111" ? <span className="text-muted-foreground"> on 4848</span> : r.line === "ext110" ? <span className="text-muted-foreground"> on 3838</span> : null}
                  {r.durationSec ? ` · ${fmtDuration(r.durationSec)}` : ""}
                  {r.matchedClick ? <span className="text-muted-foreground"> — via ad click</span> : null}
                  {r.converted && r.conversionNote ? <span className="text-green-700"> → {r.conversionNote}{r.revenueCents ? ` · ${fmtMoney(r.revenueCents)}` : ""}{r.orderPaidAt ? " (paid)" : " (pipeline)"}</span> : null}
                  {r.channel === "google-ads" ? <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-100 text-blue-800">Google Ads</span>
                    : r.channel === "gbp-offline" ? <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-purple-100 text-purple-800">GBP / offline</span>
                    : r.channel === "gbp" ? <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-purple-100 text-purple-800">Google Business Profile</span>
                    : r.channel === "direct-line" ? <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-gray-100 text-gray-700">direct line</span>
                    : r.channel === "marketing-line" ? <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-orange-100 text-orange-800">marketing line</span>
                    : r.channel === "web-click" ? <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-teal-100 text-teal-800">web</span> : null}
                  {r.aiVerdict === "status_check" ? <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600">existing customer</span> : null}
                  {(r.effectiveVerdict || r.aiVerdict) === "wrong_number" ? <span className="ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-zinc-200 text-zinc-600">wrong number</span> : null}
                  {r.aiDetails?.score != null ? <span className={`ml-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${r.aiDetails.score >= 8 ? "bg-green-100 text-green-800" : r.aiDetails.score >= 5 ? "bg-amber-100 text-amber-800" : "bg-red-100 text-red-800"}`}>{r.aiDetails.score}/10</span> : null}
                </span>
              )}
              {r.kind !== "form" && r.matchedClick ? (
                <div className="mt-1 mb-1.5 rounded-md border border-blue-200 bg-blue-50/60 px-2 py-1.5 text-[11px] space-y-0.5">
                  <div className="font-medium text-blue-900">Ad click details — use for negative-keyword decisions</div>
                  {r.matchedClick.utmTerm ? (
                    <div>keyword: <span className="font-semibold text-foreground select-all">"{r.matchedClick.utmTerm}"</span></div>
                  ) : (
                    <div className="text-muted-foreground">keyword: not captured (auto-tagging without term, or call-only placement)</div>
                  )}
                  <div className="text-muted-foreground">
                    campaign id: <span className="text-foreground select-all">{r.matchedClick.utmCampaign || "—"}</span>
                    {r.matchedClick.utmContent ? <> · ad group/content: <span className="text-foreground select-all">{r.matchedClick.utmContent}</span></> : null}
                  </div>
                  <div className="text-muted-foreground">
                    clicked {fmtDateTime(r.matchedClick.clickedAt)}
                    {r.matchedClick.utmSource || r.matchedClick.utmMedium ? <> · {[r.matchedClick.utmSource, r.matchedClick.utmMedium].filter(Boolean).join(" / ")}</> : null}
                    {r.matchedClick.gclid ? " · gclid captured" : " · no gclid"}
                    {r.matchedClick.landingPage ? <> · landing: {r.matchedClick.landingPage}</> : null}
                  </div>
                </div>
              ) : null}
              {r.kind !== "form" ? <CallAnalysisPanel r={r} /> : null}
              <InteractionComments interactionId={r.id} thread={notes?.[r.id]} onAddComment={onAddComment} onDeleteComment={onDeleteComment} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}


// Google Ads campaign performance — spend vs what it actually produced.
// Ships dormant: renders a one-line setup hint until the Ads API sync lands
// campaign rows in the database.
function AdsPanel({ fromIso, toIso }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    const params = new URLSearchParams();
    if (fromIso) params.set("from", fromIso);
    if (toIso) params.set("to", toIso);
    fetch(`/api/v1/ads/campaigns?${params}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setData)
      .catch(() => {});
  }, [fromIso, toIso]);

  if (!data) return null;
  const money = (v) => `$${Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  return (
    <Card className="mb-6">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium flex items-center gap-2">
          Google Ads campaigns
          {data.configured && data.totals ? (
            <span className="text-[11px] font-normal text-muted-foreground">
              {money(data.totals.spend)} spend · {data.totals.clicks} clicks · {data.totals.leads} leads{data.totals.leads ? ` · ${money(data.totals.spend / data.totals.leads)}/lead` : ""}
            </span>
          ) : null}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {!data.configured ? (
          <div className="text-xs text-muted-foreground">Not connected yet — campaign performance appears here once the Google Ads API credentials are configured.</div>
        ) : data.campaigns.length === 0 ? (
          <div className="text-xs text-muted-foreground">No campaign data in this range yet — sync runs daily.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-muted-foreground text-left">
                  <th className="pb-1.5 font-medium">Campaign</th>
                  <th className="pb-1.5 font-medium text-right">Spend</th>
                  <th className="pb-1.5 font-medium text-right">Clicks</th>
                  <th className="pb-1.5 font-medium text-right">CTR</th>
                  <th className="pb-1.5 font-medium text-right">Leads</th>
                  <th className="pb-1.5 font-medium text-right">Cost/lead</th>
                  <th className="pb-1.5 font-medium text-right">Revenue</th>
                  <th className="pb-1.5 font-medium text-right">Verdict</th>
                </tr>
              </thead>
              <tbody>
                {data.campaigns.map((c) => {
                  const roi = c.revenueCents / 100 - c.spend;
                  return (
                    <tr key={c.id} className="border-t">
                      <td className="py-1.5 pr-2 max-w-[220px] truncate" title={c.name}>{c.name}</td>
                      <td className="py-1.5 text-right">{money(c.spend)}</td>
                      <td className="py-1.5 text-right">{c.clicks}</td>
                      <td className="py-1.5 text-right">{c.ctr}%</td>
                      <td className="py-1.5 text-right font-medium">{c.leads}</td>
                      <td className="py-1.5 text-right">{c.costPerLead != null ? money(c.costPerLead) : "—"}</td>
                      <td className="py-1.5 text-right">{money(c.revenueCents / 100)}</td>
                      <td className="py-1.5 text-right">
                        {c.leads === 0 && c.spend > 20 ? (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-red-100 text-red-800">spending, no leads</span>
                        ) : roi > 0 ? (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-green-100 text-green-800">profitable</span>
                        ) : c.leads > 0 ? (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-100 text-amber-800">unproven</span>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-muted text-muted-foreground">low data</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function LeadsPage() {
  const { activeClient, isLoading: authLoading } = useAuth();
  const [days, setDays] = useState(0); // default: Today — this is a daily-monitoring dashboard
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [type, setType] = useState("all");
  const [direction, setDirection] = useState("all");
  const [line, setLine] = useState("all");
  const [status, setStatus] = useState("all");
  const [flag, setFlag] = useState("all");
  const [campaign, setCampaign] = useState("all");
  const [keyword, setKeyword] = useState("all");
  const [verdict, setVerdict] = useState("all");
  const [favOnly, setFavOnly] = useState(false);
  const [favorites, setFavorites] = useState(() => new Set());
  const [source, setSource] = useState("all");
  // Staged filtering: inputs write draft state only; nothing refetches until
  // Apply. `applied` is the snapshot every data consumer reads — kills the
  // overlapping out-of-order fetch races that made numbers look inconsistent.
  const FILTER_DEFAULTS = { days: 0, customFrom: "", customTo: "", type: "all", direction: "all", line: "all", status: "all", flag: "all", source: "all", campaign: "all", keyword: "all", verdict: "all", favOnly: false };
  const [applied, setApplied] = useState(FILTER_DEFAULTS);
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [expandedId, setExpandedId] = useState(null);

  const customRange = Boolean(customFrom && customTo);

  // Debounce the search box before it hits the API.
  useEffect(() => {
    const t = setTimeout(() => { setQ(qInput.trim()); setPage(1); }, 400);
    return () => clearTimeout(t);
  }, [qInput]);

  const fetchSeq = useState(() => ({ n: 0 }))[0];
  const fetchLeads = useCallback(async () => {
    if (!activeClient) return;
    const { days, customFrom, customTo, type, direction, line, status, flag, source, campaign, keyword, verdict, favOnly } = applied;
    const customRange = Boolean(customFrom && customTo);
    // Sequence guard: rapid Apply-then-paginate fires overlapping fetches —
    // only the newest may write state, or the table renders stale data.
    const seq = ++fetchSeq.n;
    setLoading(true);
    try {
      // All range math is anchored to the shop timezone (BUSINESS_TZ) so
      // every viewer — regardless of their own timezone — sees identical
      // numbers for the same preset.
      let from, to;
      if (customRange) {
        ({ start: from, end: to } = dateInputRangeInTz(customFrom, customTo, BUSINESS_TZ));
      } else {
        to = new Date();
        if (days === 0) from = startOfDayInTz(new Date(), BUSINESS_TZ);
        else {
          // N-day presets mean N calendar days including today, in shop time.
          from = startOfDayMinusDaysInTz(new Date(), days - 1, BUSINESS_TZ);
        }
      }
      const params = new URLSearchParams({
        from: from.toISOString(),
        to: to.toISOString(),
        limit: String(pageSize),
        page: String(page),
      });
      if (type !== "all") params.set("type", type);
      if (direction !== "all" && type !== "form") params.set("direction", direction);
      if (line !== "all") params.set("line", line);
      if (status !== "all" && type !== "form") params.set("status", status);
      if (flag !== "all") params.set("flag", flag);
      if (source !== "all") params.set("source", source);
      if (campaign !== "all") params.set("campaign", campaign);
      if (keyword !== "all") params.set("keyword", keyword);
      if (verdict !== "all" && type !== "form") params.set("verdict", verdict);
      if (favOnly) params.set("favorite", "true");
      if (q) params.set("q", q);
      const res = await fetch(`/api/v1/leads?${params}`);
      if (!res.ok) throw new Error(`Failed to load leads (${res.status})`);
      const json = await res.json();
      if (seq === fetchSeq.n) setData(json);
    } catch (err) {
      if (seq === fetchSeq.n) toast.error(err.message || "Failed to load leads");
    } finally {
      if (seq === fetchSeq.n) setLoading(false);
    }
  }, [activeClient, applied, q, page, pageSize]);

  useEffect(() => {
    if (!authLoading && activeClient) fetchLeads();
  }, [authLoading, activeClient, fetchLeads]);

  // Export the currently loaded feed view as CSV — one row per INTERACTION
  // with the person's context carried along (the feed is grouped; flattening
  // here is deliberate). Respects the active filters, current page.
  const exportCsv = () => {
    const groups = data?.leads || [];
    if (!groups.length) return;
    const esc = (v) => {
      const s = v == null ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = ["person", "phone", "email", "new_or_returning", "interaction_type", "time", "direction", "result", "duration_sec", "verdict", "ai_score", "source", "campaign", "converted", "order_status", "revenue"];
    const lines = [];
    for (const g of groups) {
      for (const r of g.interactions || []) {
        lines.push([
          g.displayName || "",
          g.displayPhone ? `+${g.displayPhone}` : "",
          g.displayEmail || "",
          g.isNew ? "new" : "returning",
          r.kind,
          r.time || "",
          r.direction || "",
          r.kind === "call" ? (r.missedCall ? "missed" : "answered") : (FORM_TYPE_LABELS[r.formType] || r.formType || ""),
          r.durationSec ?? "",
          (r.aiDetails?.verdictOverride || r.aiVerdict || ""),
          r.aiDetails?.score ?? "",
          g.displaySource || g.attributedSource || "",
          g.utmCampaign || "",
          r.converted ? "yes" : "no",
          r.orderStatus || "",
          r.revenueCents != null ? (r.revenueCents / 100).toFixed(2) : "",
        ].map(esc).join(","));
      }
    }
    if (!lines.length) return;
    const blob = new Blob([[header.join(","), ...lines].join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `leads-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const runSync = useCallback(async () => {
    setSyncing(true);
    try {
      const res = await fetch("/api/v1/calls/sync", { method: "POST" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `Sync failed (${res.status})`);
      const r = json.results?.[0];
      if (json.sources === 0) {
        toast.error("No RingCentral source configured for this client — check env vars / integration");
      } else if (r?.ok === false) {
        toast.error(r.error || "Sync failed");
      } else {
        const sc = r?.stitched?.calls?.converted ?? 0;
        const sl = r?.stitched?.leads?.converted ?? 0;
        toast.success(
          `Sync done: ${r?.upserted ?? 0} calls imported, ${r?.correlated?.attributed ?? 0} attributed, ${sc + sl} converted`
        );
      }
      fetchLeads();
      // The heavy tail (attribution, ShopMonkey stitch) often outlives the
      // response — rows keep landing for a minute after. One delayed pass
      // picks them up without the user wondering.
      setTimeout(() => fetchLeads(), 45000);
    } catch (err) {
      // The platform cuts long responses at the edge, but the sync itself
      // keeps running server-side and completes — calls DO arrive. Say so
      // honestly instead of crying failure, and refresh to prove it.
      toast.error(`${err.message || "Sync timed out"} — the sync continues in the background; fresh calls appear within a minute`, { duration: 6000 });
      setTimeout(() => fetchLeads(), 30000);
      setTimeout(() => fetchLeads(), 75000);
    } finally {
      setSyncing(false);
    }
  }, [fetchLeads]);

  // Manual qualified override — applies to ALL of the person's interaction
  // rows (qualification is a property of the lead, not one call).
  const patchQualified = useCallback(async (lead, payload) => {
    try {
      const jobs = [];
      if (lead.callIds?.length) jobs.push({ kind: "call", ids: lead.callIds });
      if (lead.formIds?.length) jobs.push({ kind: "form", ids: lead.formIds });
      if (!jobs.length) jobs.push({ kind: lead.kind === "form" ? "form" : "call", ids: [lead.id] });
      for (const job of jobs) {
        const res = await fetch("/api/v1/leads/qualify", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...job, ...payload }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || `Failed (${res.status})`);
      }
      toast.success(payload.auto ? "Reset to automatic qualification" : payload.qualified ? "Marked qualified (manual)" : "Qualified removed (manual)");
      fetchLeads();
    } catch (err) {
      toast.error(err.message || "Failed to update");
    }
  }, [fetchLeads]);
  const toggleQualified = useCallback((lead) => patchQualified(lead, { qualified: !lead.qualified }), [patchQualified]);
  const resetQualified = useCallback((lead) => patchQualified(lead, { auto: true }), [patchQualified]);

  const leads = data?.leads || [];
  const summary = data?.summary || {};
  const total = data?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));


  // Favorite keys arrive with each payload — keep the local set in sync.
  useEffect(() => {
    if (!data?.favoriteKeys) return;
    const incoming = new Set(data.favoriteKeys);
    setFavorites((prev) => {
      if (prev.size === incoming.size && [...incoming].every((k) => prev.has(k))) return prev;
      return incoming;
    });
  }, [data?.favoriteKeys]);

  const [notes, setNotes] = useState({});
  useEffect(() => {
    if (data?.notesMap) setNotes((prev) => (JSON.stringify(prev) === JSON.stringify(data.notesMap) ? prev : data.notesMap));
  }, [data?.notesMap]);

  const addComment = async (interactionId, text) => {
    const optimistic = { id: `tmp-${Date.now()}`, text: text.trim(), author: "you", createdAt: new Date().toISOString() };
    setNotes((prev) => {
      const cur = prev[interactionId];
      const arr = Array.isArray(cur) ? cur : (cur?.text ? [cur] : []);
      return { ...prev, [interactionId]: [...arr, optimistic] };
    });
    try {
      const res = await fetch("/api/v1/leads/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ interactionId, text }),
      });
      const out = await res.json();
      if (out?.thread) setNotes((prev) => ({ ...prev, [interactionId]: out.thread }));
    } catch { /* next refetch corrects */ }
  };

  const deleteComment = async (interactionId, commentId) => {
    setNotes((prev) => {
      const arr = (Array.isArray(prev[interactionId]) ? prev[interactionId] : []).filter((c) => c.id !== commentId);
      const next = { ...prev };
      if (arr.length) next[interactionId] = arr; else delete next[interactionId];
      return next;
    });
    try {
      await fetch("/api/v1/leads/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ interactionId, commentId, remove: true }),
      });
    } catch { /* next refetch corrects */ }
  };

  const [report, setReport] = useState(null);
  const [reportBusy, setReportBusy] = useState(false);
  const [fuOpen, setFuOpen] = useState(false);
  const [fuCount, setFuCount] = useState(0);
  // The worklist follows the APPLIED filter snapshot — same scope math as
  // the feed itself, so what you view is what you work.
  const fuQuery = useMemo(() => {
    const { days, customFrom, customTo, direction, line, source, campaign, keyword, type } = applied;
    let from, to;
    if (customFrom && customTo) {
      ({ start: from, end: to } = dateInputRangeInTz(customFrom, customTo, BUSINESS_TZ));
    } else {
      to = new Date();
      if (days === 0) from = startOfDayInTz(new Date(), BUSINESS_TZ);
      else from = startOfDayMinusDaysInTz(new Date(), days - 1, BUSINESS_TZ);
    }
    const params = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
    if (direction !== "all") params.set("direction", direction);
    if (line !== "all") params.set("line", line);
    if (source !== "all") params.set("source", source);
    if (campaign !== "all") params.set("campaign", campaign);
    if (keyword !== "all") params.set("keyword", keyword);
    if (type !== "all") params.set("type", type);
    return params.toString();
  }, [applied]);
  useEffect(() => {
    if (!activeClient) return;
    fetch(`/api/v1/leads/followups?${fuQuery}`).then((r) => r.json()).then((o) => {
      if (o?.ok) setFuCount(o.dueNow ?? (o.items || []).length);
    }).catch(() => {});
  }, [activeClient, fuOpen, fuQuery]);
  const generateReport = async () => {
    const { days, customFrom, customTo, type, direction, line, status, source, campaign, keyword, favOnly } = applied;
    const customRange = Boolean(customFrom && customTo);
    setReportBusy(true);
    setReport(null);
    try {
      let from, to;
      if (customRange) {
        ({ start: from, end: to } = dateInputRangeInTz(customFrom, customTo, BUSINESS_TZ));
      } else {
        to = new Date();
        if (days === 0) from = startOfDayInTz(new Date(), BUSINESS_TZ);
        else from = startOfDayMinusDaysInTz(new Date(), days - 1, BUSINESS_TZ);
      }
      const res = await fetch("/api/v1/leads/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from: from?.toISOString(), to: to?.toISOString(),
          direction, line, status, source, type,
          campaign: campaign !== "all" ? campaign : undefined,
          keyword: keyword !== "all" ? keyword : undefined,
          favorite: favOnly || undefined,
        }),
      });
      const out = await res.json().catch(() => ({}));
      if (res.ok && out?.ok) setReport(out);
      else if (out?.needsConfig) toast.error("AI report needs the private-AI env vars in Amplify — same config as Analyze now");
      else toast.error(out?.error || "Report generation failed");
    } catch {
      toast.error("Report generation failed");
    } finally {
      setReportBusy(false);
    }
  };

  const toggleFavorite = async (lead) => {
    if (!lead.favKey) return;
    // optimistic flip
    setFavorites((prev) => {
      const next = new Set(prev);
      next.has(lead.favKey) ? next.delete(lead.favKey) : next.add(lead.favKey);
      return next;
    });
    try {
      await fetch("/api/v1/leads/favorites", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-client-id": activeClient?.id || "" },
        body: JSON.stringify({ favKey: lead.favKey }),
      });
    } catch { /* optimistic state stays — next refetch corrects */ }
  };

  const draftSnapshot = { days, customFrom, customTo, type, direction, line, status, flag, source, campaign, keyword, verdict, favOnly };
  const filtersDirty = JSON.stringify(draftSnapshot) !== JSON.stringify(applied);
  const applyFilters = () => { setApplied({ ...draftSnapshot }); setPage(1); };
  const hasFilters = applied.type !== "all" || applied.direction !== "all" || applied.line !== "all" || applied.status !== "all" || applied.flag !== "all" || applied.verdict !== "all" || applied.source !== "all" || applied.campaign !== "all" || applied.keyword !== "all" || applied.favOnly || q || Boolean(applied.customFrom && applied.customTo);
  const clearFilters = () => {
    setCampaign("all"); setKeyword("all"); setFavOnly(false);
    setType("all"); setDirection("all"); setLine("all"); setStatus("all"); setFlag("all"); setVerdict("all"); setSource("all");
    setQInput(""); setQ(""); setCustomFrom(""); setCustomTo(""); setPage(1);
    // Clear is an explicit act, not a draft edit — apply immediately instead
    // of stranding the user on a second Apply click.
    setApplied({ ...FILTER_DEFAULTS });
  };
  const onFilter = (setter) => (v) => { setter(v); };

  // Same shop-timezone range math as fetchLeads, exposed in render scope
  // so the AdsPanel queries the identical window.
  const { rangeFromIso, rangeToIso } = useMemo(() => {
    const { days, customFrom, customTo } = applied;
    const customRange = Boolean(customFrom && customTo);
    let from, to;
    if (customRange) {
      ({ start: from, end: to } = dateInputRangeInTz(customFrom, customTo, BUSINESS_TZ));
    } else {
      to = new Date();
      if (days === 0) from = startOfDayInTz(new Date(), BUSINESS_TZ);
      else from = startOfDayMinusDaysInTz(new Date(), days - 1, BUSINESS_TZ);
    }
    return { rangeFromIso: from.toISOString(), rangeToIso: to.toISOString() };
  }, [applied]);

  // Per-series visibility for the funnel chart — all on by default.
  const [seriesVis, setSeriesVis] = useState({ leads: true, qualified: true, converted: true });

  // Server-aggregated over every person in range (never the paginated slice)
  // — then zero-filled across the whole window so gaps read honestly instead
  // of compressing away quiet days.
  const dailySeries = useMemo(() => {
    const rows = data?.daily || [];
    const byDay = new Map(rows.map((r) => [r.day, r]));
    let fromD, toD;
    if (rangeFromIso && rangeToIso) {
      fromD = new Date(rangeFromIso);
      toD = new Date(rangeToIso);
    }
    if (!fromD || isNaN(fromD) || !toD || isNaN(toD)) {
      return rows.map((r) => ({ ...r, day: r.day.slice(5) }));
    }
    const out = [];
    const cursor = new Date(dayKeyInTz(fromD, BUSINESS_TZ) + "T12:00:00");
    const endKey = dayKeyInTz(toD, BUSINESS_TZ);
    let guard = 0;
    while (dayKeyInTz(cursor, BUSINESS_TZ) <= endKey && guard < 800) {
      const key = dayKeyInTz(cursor, BUSINESS_TZ);
      const hit = byDay.get(key);
      out.push({ day: key.slice(5), leads: hit?.leads || 0, qualified: hit?.qualified || 0, converted: hit?.converted || 0 });
      cursor.setDate(cursor.getDate() + 1);
      guard++;
    }
    return out;
  }, [data, rangeFromIso, rangeToIso]);

  const sourceSeries = useMemo(() => {
    return Object.entries(summary.bySource || {})
      .map(([s, count]) => ({ name: sourceLabel(s), count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
  }, [summary]);

  // Canonical ordering for the grouped multi-filter — serialized state stays
// deterministic so the draft-vs-applied dirty check never false-fires.
const RESULT_OPTIONS = [["answered", "Answered"], ["missed", "Missed"]];
const STAGE_OPTIONS = [["qualified", "Qualified"], ["converted", "Converted"]];
const VERDICT_OPTIONS = [
  ["booked", "Booked"],
  ["estimate_requested", "Estimate requested"],
  ["price_shopping", "Price shopping"],
  ["status_check", "Existing customer"],
  ["wrong_number", "Wrong number"],
  ["spam", "Spam"],
  ["vendor", "Vendor"],
];
// Stored as comma-joined strings in canonical order; "all" is the empty set.
// OR within a section, AND across sections — matches the server's split logic.
const toggleMulti = (current, canonical, val) => {
  const sel = new Set(current === "all" ? [] : current.split(",").filter(Boolean));
  if (sel.has(val)) sel.delete(val); else sel.add(val);
  const ordered = canonical.map(([k]) => k).filter((k) => sel.has(k));
  return ordered.length ? ordered.join(",") : "all";
};
const multiHas = (current, val) => current !== "all" && current.split(",").includes(val);
const multiCount = (...vals) => vals.reduce((a, v) => a + (v === "all" ? 0 : v.split(",").filter(Boolean).length), 0);

// Custom-built for RapidFix Auto only — other clients get a polite wall
  // instead of a dashboard shaped around someone else's business.
  if (!authLoading && activeClient && activeClient.id !== RAPIDFIX_CLIENT_ID) {
    return (
      <div className="p-6">
        <AdminPageHeader title="Leads &amp; Calls" description="" />
        <div className="rounded-lg border bg-muted/30 p-8 text-center text-sm text-muted-foreground max-w-lg mx-auto mt-10">
          This dashboard is custom-built for <span className="font-medium text-foreground">RapidFix Auto and Diesel Service</span>. Switch to that client to use it.
        </div>
      </div>
    );
  }

  return (
    <div className="p-6">
      <AdminPageHeader
        title="Leads &amp; Calls"
        description="Every lead in one feed — calls, form submissions, tel: clicks, attribution, and ShopMonkey revenue"
      />

      {/* Toolbar */}
      <div className="mb-6 space-y-2">
        {/* Row 1 — range presets, custom range, actions */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-lg border bg-muted/40 p-0.5">
            {RANGE_PRESETS.map((p) => {
              const active = !customRange && days === p.days;
              return (
                <button
                  key={p.days}
                  type="button"
                  onClick={() => { setDays(p.days); setCustomFrom(""); setCustomTo(""); }}
                  className={`h-7 px-3 rounded-md text-xs transition-all ${
                    active
                      ? "bg-background text-foreground font-medium shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
          <div className={`inline-flex items-center gap-1 rounded-lg border h-8 px-1.5 transition-colors ${customRange ? "border-primary/50 bg-primary/5" : "bg-background"}`}>
            <Input
              type="date"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="h-6 w-[118px] border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0"
            />
            <span className="text-xs text-muted-foreground">→</span>
            <Input
              type="date"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              className="h-6 w-[118px] border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0"
            />
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            <Button size="icon" variant="ghost" className="h-8 w-8" onClick={fetchLeads} disabled={loading} title="Refresh">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            </Button>
            <Button size="sm" variant="outline" className="h-8" onClick={runSync} disabled={syncing}>
              {syncing ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <PhoneCall className="h-4 w-4 mr-2" />}
              {syncing ? "Syncing…" : "Sync now"}
            </Button>
            <button
              type="button"
              onClick={() => setFuOpen(!fuOpen)}
              className={`h-8 px-2.5 inline-flex items-center gap-1.5 rounded-md border text-xs font-medium transition-colors ${fuOpen ? "bg-blue-600 text-white border-blue-600" : "bg-background hover:bg-muted"}`}
              title="Daily follow-up worklist — yesterday's missed calls, unbooked estimates, broken call-backs"
            >
              Follow-ups
              {fuCount > 0 ? <span className={`px-1.5 rounded-full text-[10px] font-bold ${fuOpen ? "bg-white text-blue-700" : "bg-red-600 text-white"}`}>{fuCount}</span> : null}
            </button>
            <Button size="sm" variant="ghost" className="h-8 text-xs" title="Re-queue AI analysis for calls scored before the scoring upgrade" onClick={async () => {
              try {
                const res = await fetch("/api/call-analysis/reanalyze", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ allUnscored: true }) });
                const d = await res.json().catch(() => ({}));
                if (res.ok) toast.success(d.queued ? `${d.queued} calls queued — scored within a few hours` : "Nothing to re-scan — all analyzed calls have scores");
                else toast.error("Re-scan failed");
              } catch { toast.error("Re-scan failed"); }
            }}>
              Re-scan AI
            </Button>
          </div>
        </div>

        {/* Row 2 — filters + search */}
        <div className="flex flex-wrap items-center gap-2">
          <Select value={type} onValueChange={onFilter(setType)}>
            <SelectTrigger className="h-8 w-[115px] text-xs bg-background">
              <SelectValue placeholder="Type" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All leads</SelectItem>
              <SelectItem value="call">Calls only</SelectItem>
              <SelectItem value="form">Forms only</SelectItem>
            </SelectContent>
          </Select>
          <Select value={direction} onValueChange={onFilter(setDirection)} disabled={type === "form"}>
            <SelectTrigger className="h-8 w-[120px] text-xs bg-background">
              <SelectValue placeholder="Direction" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All directions</SelectItem>
              <SelectItem value="Inbound">Inbound</SelectItem>
              <SelectItem value="Outbound">Outbound</SelectItem>
            </SelectContent>
          </Select>
          <Select value={line} onValueChange={onFilter(setLine)} disabled={type === "form"}>
            <SelectTrigger className="h-8 w-[185px] text-xs bg-background">
              <SelectValue placeholder="Line" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All lines</SelectItem>
              <SelectItem value="ext111">Ext 111 · (437) 836-4848 — ads/website</SelectItem>
              <SelectItem value="ext110">Ext 110 · (437) 567-3838 — marketing</SelectItem>
              <SelectItem value="other">Other / unregistered</SelectItem>
            </SelectContent>
          </Select>

          <Select value={source} onValueChange={onFilter(setSource)}>
            <SelectTrigger className="h-8 w-[150px] text-xs bg-background">
              <SelectValue placeholder="Source" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All sources</SelectItem>
              {SOURCE_OPTIONS.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}
            </SelectContent>
          </Select>
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="h-8 inline-flex items-center gap-1.5 rounded-md border bg-background px-2.5 text-xs font-medium hover:bg-accent/50 transition-colors"
              >
                <ListFilter className="h-3.5 w-3.5 text-muted-foreground" />
                Filter leads
                {multiCount(status, flag, verdict) > 0 ? (
                  <span className="ml-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground">
                    {multiCount(status, flag, verdict)}
                  </span>
                ) : null}
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-60 p-3">
              {[
                { title: "Result", opts: RESULT_OPTIONS, val: status, setter: setStatus, callOnly: true },
                { title: "Stage", opts: STAGE_OPTIONS, val: flag, setter: setFlag, callOnly: false },
                { title: "AI verdict", opts: VERDICT_OPTIONS, val: verdict, setter: setVerdict, callOnly: true },
              ].map((sec) => {
                const off = sec.callOnly && type === "form";
                return (
                  <div key={sec.title} className="mb-2.5 last:mb-0">
                    <div className={`text-[10px] font-semibold uppercase tracking-wide mb-1 ${off ? "text-muted-foreground/50" : "text-muted-foreground"}`}>
                      {sec.title}{off ? " — calls only" : ""}
                    </div>
                    <div className="grid grid-cols-1 gap-0.5">
                      {sec.opts.map(([k, label]) => {
                        const on = multiHas(sec.val, k);
                        return (
                          <label
                            key={k}
                            className={`flex items-center gap-2 rounded px-1.5 py-1 text-xs select-none ${
                              off ? "opacity-40 pointer-events-none" : "cursor-pointer hover:bg-accent/60"
                            }`}
                          >
                            <Checkbox
                              checked={on}
                              disabled={off}
                              onCheckedChange={() => sec.setter(toggleMulti(sec.val, sec.opts, k))}
                              className="h-3.5 w-3.5"
                            />
                            {label}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              <div className="border-t pt-2 mt-1 text-[10px] text-muted-foreground leading-snug">
                Any match within a section · must fit every section. Nothing checked = no filter.
              </div>
            </PopoverContent>
          </Popover>
          <Select value={campaign} onValueChange={onFilter(setCampaign)}>
            <SelectTrigger className="h-8 w-[170px] text-xs bg-background">
              <SelectValue placeholder="Campaign" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All campaigns</SelectItem>
              {(data?.campaignPerf || []).map((c) => (
                <SelectItem key={c.name} value={c.name}>{c.name} · {c.leads}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={keyword} onValueChange={onFilter(setKeyword)}>
            <SelectTrigger className="h-8 w-[180px] text-xs bg-background">
              <SelectValue placeholder="Keyword" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All keywords</SelectItem>
              {(data?.keywordPerf || []).map((k) => (
                <SelectItem key={k.name} value={k.name}>{k.name} · {k.leads}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <button
            type="button"
            onClick={applyFilters}
            disabled={!filtersDirty}
            title={filtersDirty ? "Apply the selected filters" : "Filters are applied"}
            className={`h-8 px-3 inline-flex items-center gap-1 rounded-md text-xs font-semibold transition-colors ${filtersDirty ? "bg-blue-600 text-white hover:bg-blue-700 shadow-sm" : "border bg-background text-muted-foreground"}`}
          >
            {filtersDirty ? "Apply filters" : "Filters applied"}
          </button>
          <button
            type="button"
            onClick={generateReport}
            disabled={reportBusy}
            title="AI operations report over the current filters"
            className="h-8 px-2.5 inline-flex items-center gap-1 rounded-md border border-purple-300 bg-purple-50 text-purple-700 text-xs font-medium hover:bg-purple-100 disabled:opacity-50"
          >
            {reportBusy ? "analyzing…" : "✦ AI report"}
          </button>
          <button
            type="button"
            onClick={() => { const nv = !favOnly; setFavOnly(nv); setApplied((a) => ({ ...a, favOnly: nv })); setPage(1); }}
            title="Show favorites only"
            className={`h-8 w-8 inline-flex items-center justify-center rounded-md border transition-colors ${favOnly ? "bg-amber-100 border-amber-300 text-amber-600" : "bg-background text-muted-foreground hover:text-amber-500"}`}
          >
            <Star className={`h-3.5 w-3.5 ${favOnly ? "fill-amber-500 text-amber-500" : ""}`} />
          </button>
          <div className="relative flex-1 min-w-[170px] max-w-[300px]">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
            <Input
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
              placeholder="Search name, phone, email"
              className="h-8 pl-8 text-xs bg-background"
            />
          </div>
          {hasFilters && (
            <Button size="sm" variant="ghost" onClick={clearFilters} className="h-8 text-xs text-muted-foreground hover:text-foreground">
              <X className="h-3.5 w-3.5 mr-1" /> Clear
            </Button>
          )}
        </div>
      </div>

      {/* Funnel strip — new-customer intake pipeline vs in-window results.
          Intake stages count first-time-ever people only; results stages
          count everything that closed in the window. */}
      <div className="mb-6 rounded-xl border bg-gradient-to-b from-card to-muted/30 p-5 shadow-sm">
        <div className="text-center text-[11px] font-medium uppercase tracking-wide text-muted-foreground mb-2">
          {applied.days === 0 && !(applied.customFrom && applied.customTo)
            ? "Today's new-customer pipeline"
            : `New-customer pipeline — ${applied.customFrom && applied.customTo ? "custom range" : `last ${applied.days} days`}`}
          {summary.returning ? <span className="normal-case font-normal"> · {summary.returning} returning-customer lead{summary.returning > 1 ? "s" : ""} excluded — they're in the activity cards below</span> : null}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-y-3 text-center">
          {(() => {
            const v = summary.visitors ?? 0;
            const pv = summary.pageviews ?? 0;
            const tc = summary.telClicks ?? 0;
            const ld = summary.leadsNew ?? 0;
            const qf = summary.qualifiedNew ?? 0;
            const cv = summary.convertedLeads ?? 0;
            const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");
            const rc = summary.requestClicks ?? 0;
            const spoke = summary.spokeCalls ?? 0;
            const bounce = summary.bounceRatePct;
            const stages = [
              { label: "Visitors", value: v, sub: bounce != null ? `${pv} views · ${bounce}% bounce` : `${pv} pageviews` },
              { label: "Call clicks", value: tc, sub: tc > 0 ? `${pct(tc, v)} of visitors · ${spoke} spoke` : `${pct(tc, v)} of visitors` },
              { label: "Book clicks", value: rc, sub: `${pct(rc, v)} of visitors` },
              { label: "New leads", value: ld, sub: `${pct(ld, v)} of visitors` },
              { label: "Qualified", value: qf, sub: `${pct(qf, ld)} of new leads` },
              { label: "Converted", value: cv, sub: "in window — any customer" },
              { label: "Revenue", value: fmtMoney(summary.collectedCents), sub: `${fmtMoney(summary.pipelineCents)} pipeline` },
            ];
            return stages.map((st, i) => (
              <div key={st.label} className="flex items-center">
                <div className="px-3 md:px-5">
                  <div className="text-xl font-bold">{st.value}</div>
                  <div className="text-xs font-medium text-muted-foreground">{st.label}</div>
                  <div className="text-[10px] text-muted-foreground">{st.sub}</div>
                </div>
                {i < stages.length - 1 && <ArrowRight className="h-4 w-4 text-muted-foreground shrink-0" />}
              </div>
            ));
          })()}
        </div>
      </div>

      {summary.truncated ? (
        <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs text-amber-900">
          This range holds more interactions than one scan can carry — the oldest rows are missing, so long-range totals understate slightly. Narrow the range for exact numbers.
        </div>
      ) : null}

      {/* Summary cards */}
      {fuOpen ? <FollowupsPanel onClose={() => setFuOpen(false)} query={fuQuery} /> : null}

      {report?.report ? (
        <div className="mb-6 rounded-xl border border-purple-200 bg-gradient-to-b from-purple-50/60 to-white p-5 shadow-sm">
          <div className="flex items-start justify-between gap-3 mb-3">
            <div>
              <div className="text-sm font-semibold text-purple-900">✦ AI operations report</div>
              <div className="text-[11px] text-muted-foreground">
                {report.stats?.people} people · {report.stats?.newLeads} first-time · {report.stats?.analyzedCalls} AI-analyzed
                {report.stats?.avgScore != null ? ` · avg handling ${report.stats.avgScore}/10` : ""}
                {report.stats?.converted ? ` · ${report.stats.converted} converted` : ""}
                {" — same numbers as the dashboard, by construction"}
              </div>
            </div>
            <button type="button" onClick={() => setReport(null)} className="text-muted-foreground hover:text-foreground text-xs">✕</button>
          </div>
          {report.report.headline ? (
            <div className="mb-3 rounded-lg bg-purple-100/70 border border-purple-200 px-3 py-2 text-sm font-medium text-purple-950">
              {report.report.headline}
            </div>
          ) : null}
          {Array.isArray(report.report.ceo_brief) && report.report.ceo_brief.length ? (
            <div className="mb-3 rounded-lg border bg-white px-3.5 py-3">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground mb-1.5">CEO brief — forwardable as-is</div>
              <ul className="space-y-1 text-sm font-medium">
                {report.report.ceo_brief.map((l, i) => <li key={i}>• {l}</li>)}
              </ul>
            </div>
          ) : null}
          {Array.isArray(report.report.conversion_losses) && report.report.conversion_losses.length ? (
            <div className="mb-3 rounded-lg border border-red-200 bg-red-50/70 px-3.5 py-3">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-red-800 mb-1.5">Money leaks — new leads that didn't book</div>
              <ul className="space-y-1.5 text-xs">
                {report.report.conversion_losses.map((l, i) => (
                  <li key={i}>
                    <span className="font-medium">{l.who}</span> — <span className="text-red-900">{l.why}</span>
                    {l.fix ? <span className="text-muted-foreground"> → {l.fix}</span> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <details className="rounded-lg border bg-white/70 px-3.5 py-2.5">
            <summary className="text-xs font-medium text-muted-foreground cursor-pointer select-none hover:text-foreground">
              Detailed breakdown — coaching, wins, marketing, notable calls
            </summary>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs mt-3">
              {[
                ["Staff coaching", report.report.staff_coaching, "text-blue-800", "bg-blue-50 border-blue-200"],
                ["What went well", report.report.what_went_well, "text-green-800", "bg-green-50 border-green-200"],
                ["Marketing / line quality", report.report.marketing_notes, "text-amber-800", "bg-amber-50 border-amber-200"],
                ["Notable calls", report.report.notable_calls, "text-slate-800", "bg-slate-50 border-slate-200"],
              ].map(([title, items, color, box]) =>
                Array.isArray(items) && items.length ? (
                  <div key={title} className={`rounded-lg border px-3 py-2.5 ${box}`}>
                    <div className={`font-semibold mb-1.5 ${color}`}>{title}</div>
                    <ul className="space-y-1 list-disc pl-4 text-foreground/90">
                      {items.map((it, i) => <li key={i}>{it}</li>)}
                    </ul>
                  </div>
                ) : null
              )}
            </div>
          </details>
        </div>
      ) : null}

      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-3 mb-6">
        {[
          { title: "Leads", value: summary.leads ?? 0, icon: Users, tint: "bg-blue-100 text-blue-700" },
          { title: "Calls", value: summary.calls ?? 0, icon: PhoneCall, tint: "bg-indigo-100 text-indigo-700" },
          { title: "Forms", value: summary.forms ?? 0, icon: FileText, tint: "bg-teal-100 text-teal-700" },
          { title: "Tel Clicks", value: summary.telClicks ?? 0, icon: MousePointerClick, tint: "bg-cyan-100 text-cyan-700" },
          { title: "Missed", value: summary.missed ?? 0, icon: PhoneMissed, tint: "bg-red-100 text-red-700" },
          { title: "Converted", value: summary.convertedLeads ?? 0, icon: CheckCircle2, tint: "bg-green-100 text-green-700" },
          { title: "Collected", value: fmtMoney(summary.collectedCents), icon: Banknote, tint: "bg-emerald-100 text-emerald-700" },
          { title: "Pipeline", value: fmtMoney(summary.pipelineCents), icon: DollarSign, tint: "bg-amber-100 text-amber-700" },
        ].map((s) => (
          <Card key={s.title} className="rounded-xl shadow-sm hover:shadow-md hover:-translate-y-0.5 transition-all duration-150 border-muted/60">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-1 pt-3 px-3.5">
              <CardTitle className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{s.title}</CardTitle>
              <div className={`h-6 w-6 rounded-md flex items-center justify-center ${s.tint}`}>
                <s.icon className="h-3.5 w-3.5" />
              </div>
            </CardHeader>
            <CardContent className="px-3.5 pb-3">
              {loading && !data ? (
                <Skeleton className="h-7 w-12" />
              ) : (
                <div className="text-xl font-bold tracking-tight">{s.value}</div>
              )}
              {s.sub ? <div className="text-[10px] text-muted-foreground mt-0.5">{s.sub}</div> : null}
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6">
        <Card>
          <CardHeader className="pb-1">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <CardTitle className="text-sm font-medium">Leads per day</CardTitle>
              <div className="flex items-center gap-1.5">
                {[
                  { key: "leads", label: "Leads", color: "#2563eb" },
                  { key: "qualified", label: "Qualified", color: "#f59e0b" },
                  { key: "converted", label: "Converted", color: "#16a34a" },
                ].map((s) => {
                  const on = seriesVis[s.key];
                  const total = dailySeries.reduce((a, d) => a + (d[s.key] || 0), 0);
                  return (
                    <button
                      key={s.key}
                      type="button"
                      onClick={() => setSeriesVis((v) => ({ ...v, [s.key]: !v[s.key] }))}
                      className={`flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-all ${
                        on ? "border-transparent text-white" : "border-muted-foreground/30 text-muted-foreground bg-transparent opacity-60 hover:opacity-100"
                      }`}
                      style={on ? { backgroundColor: s.color } : undefined}
                      title={on ? `Hide ${s.label}` : `Show ${s.label}`}
                    >
                      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: on ? "rgba(255,255,255,0.9)" : s.color }} />
                      {s.label}
                      <span className={on ? "opacity-80" : ""}>{total}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </CardHeader>
          <CardContent className="h-56">
            {dailySeries.length === 0 || dailySeries.every((d) => !d.leads) ? (
              <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
                No leads in this range yet
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={dailySeries} barCategoryGap={dailySeries.length > 45 ? "8%" : "25%"} barGap={1}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="day" fontSize={10} tickLine={false} minTickGap={dailySeries.length > 20 ? 24 : 4} />
                  <YAxis allowDecimals={false} fontSize={11} tickLine={false} width={24} />
                  <Tooltip
                    cursor={{ fill: "rgba(0,0,0,0.04)" }}
                    contentStyle={{ fontSize: 12, borderRadius: 8, border: "1px solid #e5e7eb" }}
                  />
                  {seriesVis.leads && <Bar dataKey="leads" name="Leads" fill="#2563eb" fillOpacity={0.85} radius={[2, 2, 0, 0]} />}
                  {seriesVis.qualified && <Bar dataKey="qualified" name="Qualified" fill="#f59e0b" fillOpacity={0.85} radius={[2, 2, 0, 0]} />}
                  {seriesVis.converted && <Bar dataKey="converted" name="Converted" fill="#16a34a" fillOpacity={0.85} radius={[2, 2, 0, 0]} />}
                  {seriesVis.leads && (
                    <Line type="monotone" dataKey="leads" name="Leads trend" stroke="#1d4ed8" strokeWidth={1.5}
                      strokeDasharray="4 3" dot={dailySeries.length <= 31 ? { r: 1.5, fill: "#1d4ed8", strokeWidth: 0 } : false} legendType="none" tooltipType="none" />
                  )}
                  {seriesVis.qualified && (
                    <Line type="monotone" dataKey="qualified" name="Qualified trend" stroke="#d97706" strokeWidth={1.5}
                      strokeDasharray="4 3" dot={dailySeries.length <= 31 ? { r: 1.5, fill: "#d97706", strokeWidth: 0 } : false} legendType="none" tooltipType="none" />
                  )}
                  {seriesVis.converted && (
                    <Line type="monotone" dataKey="converted" name="Converted trend" stroke="#15803d" strokeWidth={1.5}
                      strokeDasharray="4 3" dot={dailySeries.length <= 31 ? { r: 1.5, fill: "#15803d", strokeWidth: 0 } : false} legendType="none" tooltipType="none" />
                  )}
                </ComposedChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium">Leads by source</CardTitle>
          </CardHeader>
          <CardContent className="h-56">
            {sourceSeries.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
                No attribution data yet
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={sourceSeries} layout="vertical">
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} />
                  <XAxis type="number" allowDecimals={false} fontSize={11} />
                  <YAxis type="category" dataKey="name" fontSize={11} width={110} tickLine={false} />
                  <Tooltip />
                  <Bar dataKey="count" fill="#E03A3A" radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>
      </div>

      <AdsPanel fromIso={rangeFromIso} toIso={rangeToIso} />

      {/* Lead feed */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-sm font-medium">Lead feed</CardTitle>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={exportCsv} disabled={!data?.leads?.length}>
              <Download className="h-3.5 w-3.5 mr-1" /> CSV
            </Button>
            <Select value={String(pageSize)} onValueChange={(v) => { setPageSize(Number(v)); setPage(1); }}>
              <SelectTrigger className="h-7 w-[80px] text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[25, 50, 100, 200].map((n) => <SelectItem key={n} value={String(n)}>{n} / page</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent>
          {loading && !data ? (
            <div className="space-y-2">
              {[...Array(5)].map((_, i) => <Skeleton key={i} className="h-10 w-full" />)}
            </div>
          ) : leads.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              No leads match — adjust the filters or run a sync.
            </div>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8" />
                    <TableHead>Type</TableHead>
                    <TableHead>Time</TableHead>
                    <TableHead>Contact</TableHead>
                    <TableHead>Detail</TableHead>
                    <TableHead>Source</TableHead>
                    <TableHead>Campaign</TableHead>
                    <TableHead>Revenue</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {leads.map((l) => (
                    <Fragment key={`${l.kind}-${l.id}`}>
                      <TableRow
                        className={`cursor-pointer ${l.latestAiVerdict === "wrong_number" ? "bg-zinc-100/70 hover:bg-zinc-100" : ""}`}
                        onClick={() => setExpandedId(expandedId === l.id ? null : l.id)}
                      >
                        <TableCell className="w-8 pr-0">
                          {expandedId === l.id ? (
                            <ChevronUp className="h-4 w-4 text-muted-foreground" />
                          ) : (
                            <ChevronDown className="h-4 w-4 text-muted-foreground" />
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            {l.counts?.calls ? (
                              <Badge variant="outline" className="gap-1 w-fit"><PhoneCall className="h-3 w-3" />{l.counts.calls} call{l.counts.calls > 1 ? "s" : ""}</Badge>
                            ) : null}
                            {l.counts?.forms ? (
                              <Badge variant="outline" className="gap-1 w-fit"><FileText className="h-3 w-3" />{l.counts.forms} form{l.counts.forms > 1 ? "s" : ""}</Badge>
                            ) : null}
                            {(l.lines || []).includes("ext111") ? (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-50 text-blue-700 border border-blue-200 w-fit">ext 111 · 4848</span>
                            ) : null}
                            {(l.lines || []).includes("ext110") ? (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-orange-50 text-orange-700 border border-orange-200 w-fit">ext 110 · 3838</span>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-sm">
                          <div>{fmtDateTime(l.time)}</div>
                          {l.isNew ? (
                            <div className="text-[10px] font-semibold text-blue-700">first-time customer</div>
                          ) : (
                            <div className="text-[10px] text-muted-foreground">returning customer</div>
                          )}
                        </TableCell>
                        <TableCell className="text-sm">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); toggleFavorite(l); }}
                              title={favorites.has(l.favKey) ? "Remove from favorites" : "Add to favorites"}
                              className="shrink-0 text-muted-foreground hover:text-amber-500 transition-colors"
                            >
                              <Star className={`h-3.5 w-3.5 ${favorites.has(l.favKey) ? "fill-amber-400 text-amber-400" : ""}`} />
                            </button>
                            <span>{l.displayName || "Unknown"}</span>
                            {(l.interactions || []).some((r) => notes[r.id]) ? (
                              <span className="inline-flex items-center rounded bg-amber-100 px-1 py-0.5 text-[9px] font-semibold text-amber-800" title="Has team comments">comment</span>
                            ) : null}
                          </div>
                          {(l.displayPhone || l.displayEmail) && (
                            <div className="text-xs text-muted-foreground">{l.displayEmail || `+${l.displayPhone}`}</div>
                          )}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground max-w-[200px]">
                          <div>
                            {[
                              l.counts?.inbound ? `${l.counts.inbound} in` : null,
                              l.counts?.outbound ? `${l.counts.outbound} out` : null,
                              l.counts?.missed ? `${l.counts.missed} missed` : null,
                            ].filter(Boolean).join(" · ") || "—"}
                          </div>
                          {l.repeatClicks && (
                            <div className="text-amber-600 font-medium">⚠ {l.counts.clicks} ad clicks — repeat clicker</div>
                          )}
                          {!l.repeatClicks && l.counts?.clicks ? (
                            <div>{l.counts.clicks} ad click</div>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          {l.kind === "call" && l.direction === "Outbound" ? (
                            <span className="text-xs text-muted-foreground">—</span>
                          ) : (
                            <Badge variant="outline">{sourceLabel(l.displaySource ?? l.attributedSource)}</Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground max-w-[140px] truncate">
                          {l.utmCampaign || "—"}
                        </TableCell>
                        <TableCell className="text-sm">
                          {l.revenueCents ? fmtMoney(l.revenueCents) : "—"}
                        </TableCell>
                        <TableCell className="text-xs">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {l.latestAiVerdict === "wrong_number" ? (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-zinc-700 text-white" title="Wrong number — not a real lead, excluded from analysis">wrong #</span>
                            ) : null}
                            {l.converted ? (
                              <Badge>Converted</Badge>
                            ) : l.missedOpen ? (
                              <Badge variant="destructive">Missed</Badge>
                            ) : l.qualified ? (
                              <span className="text-muted-foreground">
                                Qualified{l.qualifiedManual ? " ✱" : ""}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                            {l.latestAiScore != null && l.latestAiVerdict !== "wrong_number" ? (
                              <span
                                title={`AI call handling ${l.latestAiScore}/10${l.latestAiVerdict ? ` — ${l.latestAiVerdict.replace(/_/g, " ")}` : ""}`}
                                className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${l.latestAiScore >= 8 ? "bg-green-100 text-green-800" : l.latestAiScore >= 5 ? "bg-amber-100 text-amber-800" : "bg-red-100 text-red-800"}`}
                              >
                                {l.latestAiScore}/10
                              </span>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                      {expandedId === l.id && (
                        <TableRow>
                          <TableCell colSpan={9} className="bg-muted/30">
                            <GroupTimeline lead={l} onToggleQualified={toggleQualified} onResetQualified={resetQualified} notes={notes} onAddComment={addComment} onDeleteComment={deleteComment} />
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  ))}
                </TableBody>
              </Table>
              <div className="flex items-center justify-between pt-4">
                <div className="text-xs text-muted-foreground">
                  Showing {leads.length ? (page - 1) * pageSize + 1 : 0}–{(page - 1) * pageSize + leads.length} of {total}
                </div>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="outline" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>
                    <ChevronLeft className="h-4 w-4" />
                  </Button>
                  <span className="text-xs text-muted-foreground">Page {page} / {totalPages}</span>
                  <Button size="sm" variant="outline" disabled={page >= totalPages || loading} onClick={() => setPage(page + 1)}>
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
