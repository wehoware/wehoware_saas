"use client";

import { useState, useEffect, useCallback, useMemo, Fragment } from "react";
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
import {
  PhoneCall,
  MousePointerClick,
  PhoneMissed,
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
} from "lucide-react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";
import AdminPageHeader from "@/components/AdminPageHeader";
import { toast } from "react-hot-toast";

const RANGE_PRESETS = [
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
  unprocessed: "Pending",
};

const SOURCE_OPTIONS = [
  ["google_ads", "Google Ads"],
  ["meta_ads", "Meta Ads"],
  ["google_organic", "Google Organic"],
  ["direct", "Direct"],
  ["referral", "Referral"],
  ["no_web_signal", "Offline / GBP"],
  ["utm", "UTM tagged"],
  ["pending", "Pending (unattributed)"],
];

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
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

// Expanded journey panel: click -> call -> ShopMonkey order.
function JourneyStages({ call }) {
  const click = call.matchedClick;
  const stage = "flex-1 min-w-[200px] rounded-md border bg-background p-3";
  const label = "text-[11px] font-semibold uppercase tracking-wide text-muted-foreground mb-1.5";
  const kv = "text-xs text-muted-foreground leading-relaxed";
  return (
    <div className="flex flex-col md:flex-row items-stretch gap-3 py-1">
      <div className={stage}>
        <div className={label}>1 · Website click</div>
        {click ? (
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
        )}
      </div>
      <div className="hidden md:flex items-center text-muted-foreground"><ArrowRight className="h-4 w-4" /></div>
      <div className={stage}>
        <div className={label}>2 · Call</div>
        <div className={kv}>
          <div>{fmtDateTime(call.startTime)} — {call.direction || "call"} {call.direction === "Inbound" ? "from" : "to"} <span className="text-foreground">{call.direction === "Inbound" ? (call.fromNumber || "?") : (call.toNumber || "?")}</span></div>
          <div>Duration: {fmtDuration(call.durationSec)} · Result: {call.result || "—"}</div>
          {call.recordingUrl && (
            <div><a href={call.recordingUrl} target="_blank" rel="noreferrer" className="underline">Recording</a></div>
          )}
        </div>
      </div>
      <div className="hidden md:flex items-center text-muted-foreground"><ArrowRight className="h-4 w-4" /></div>
      <div className={stage}>
        <div className={label}>3 · ShopMonkey order</div>
        {call.converted ? (
          <div className={kv}>
            <div className="text-foreground font-medium">{call.conversionNote || "Order linked"}</div>
            {call.convertedAt && <div>Created: {fmtDateTime(call.convertedAt)}</div>}
            {call.revenueCents != null && <div>Revenue: <span className="text-foreground font-medium">{fmtMoney(call.revenueCents)}</span></div>}
          </div>
        ) : (
          <div className={kv}>No order linked yet — the stitch matches on the next sync once an order exists for this caller.</div>
        )}
      </div>
    </div>
  );
}

export default function CallsPage() {
  const { activeClient, isLoading: authLoading } = useAuth();
  const [days, setDays] = useState(30);
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [direction, setDirection] = useState("all");
  const [status, setStatus] = useState("all");
  const [flag, setFlag] = useState("all");
  const [source, setSource] = useState("all");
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

  const fetchCalls = useCallback(async () => {
    if (!activeClient) return;
    setLoading(true);
    try {
      let from, to;
      if (customRange) {
        from = new Date(`${customFrom}T00:00:00`);
        to = new Date(`${customTo}T23:59:59.999`);
      } else {
        to = new Date();
        from = new Date();
        from.setDate(from.getDate() - days);
      }
      const params = new URLSearchParams({
        from: from.toISOString(),
        to: to.toISOString(),
        limit: String(pageSize),
        page: String(page),
      });
      if (direction !== "all") params.set("direction", direction);
      if (status !== "all") params.set("status", status);
      if (flag !== "all") params.set("flag", flag);
      if (source !== "all") params.set("source", source);
      if (q) params.set("q", q);
      const res = await fetch(`/api/v1/calls?${params}`);
      if (!res.ok) throw new Error(`Failed to load calls (${res.status})`);
      setData(await res.json());
    } catch (err) {
      toast.error(err.message || "Failed to load calls");
    } finally {
      setLoading(false);
    }
  }, [activeClient, days, customRange, customFrom, customTo, direction, status, flag, source, q, page, pageSize]);

  useEffect(() => {
    if (!authLoading && activeClient) fetchCalls();
  }, [authLoading, activeClient, fetchCalls]);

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
        toast.success(
          `Sync done: ${r?.upserted ?? 0} calls imported, ${r?.correlated?.attributed ?? 0} attributed, ${r?.stitched?.converted ?? 0} converted`
        );
      }
      fetchCalls();
    } catch (err) {
      toast.error(err.message || "Sync failed");
    } finally {
      setSyncing(false);
    }
  }, [fetchCalls]);

  const calls = data?.calls || [];
  const summary = data?.summary || {};
  const total = data?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const hasFilters = direction !== "all" || status !== "all" || flag !== "all" || source !== "all" || q || customRange;
  const clearFilters = () => {
    setDirection("all"); setStatus("all"); setFlag("all"); setSource("all");
    setQInput(""); setQ(""); setCustomFrom(""); setCustomTo(""); setPage(1);
  };
  const onFilter = (setter) => (v) => { setter(v); setPage(1); };

  const dailySeries = useMemo(() => {
    const buckets = {};
    for (const c of calls) {
      const day = new Date(c.startTime).toISOString().slice(0, 10);
      buckets[day] = (buckets[day] || 0) + 1;
    }
    return Object.entries(buckets)
      .map(([day, count]) => ({ day: day.slice(5), count }))
      .sort((a, b) => a.day.localeCompare(b.day));
  }, [calls]);

  const sourceSeries = useMemo(() => {
    return Object.entries(summary.bySource || {})
      .map(([s, count]) => ({ name: sourceLabel(s), count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
  }, [summary]);

  return (
    <div className="p-6">
      <AdminPageHeader
        title="Call Tracking"
        description="Phone leads by source — tel: clicks, call volume, and attribution"
      />

      {/* Range selector */}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        {RANGE_PRESETS.map((p) => (
          <Button
            key={p.days}
            size="sm"
            variant={!customRange && days === p.days ? "default" : "outline"}
            onClick={() => { setDays(p.days); setCustomFrom(""); setCustomTo(""); setPage(1); }}
          >
            {p.label}
          </Button>
        ))}
        <div className="flex items-center gap-1.5 ml-1">
          <Input
            type="date"
            value={customFrom}
            onChange={(e) => { setCustomFrom(e.target.value); setPage(1); }}
            className="h-8 w-[140px] text-xs"
          />
          <span className="text-xs text-muted-foreground">to</span>
          <Input
            type="date"
            value={customTo}
            onChange={(e) => { setCustomTo(e.target.value); setPage(1); }}
            className="h-8 w-[140px] text-xs"
          />
        </div>
        <Button size="sm" variant="ghost" onClick={fetchCalls} disabled={loading}>
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
        </Button>
        <Button size="sm" variant="outline" onClick={runSync} disabled={syncing}>
          {syncing ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <PhoneCall className="h-4 w-4 mr-2" />}
          {syncing ? "Syncing…" : "Sync now"}
        </Button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 mb-6">
        <Select value={direction} onValueChange={onFilter(setDirection)}>
          <SelectTrigger className="h-8 w-[130px] text-xs">
            <SelectValue placeholder="Direction" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All directions</SelectItem>
            <SelectItem value="Inbound">Inbound</SelectItem>
            <SelectItem value="Outbound">Outbound</SelectItem>
          </SelectContent>
        </Select>
        <Select value={status} onValueChange={onFilter(setStatus)}>
          <SelectTrigger className="h-8 w-[130px] text-xs">
            <SelectValue placeholder="Result" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All results</SelectItem>
            <SelectItem value="answered">Answered</SelectItem>
            <SelectItem value="missed">Missed</SelectItem>
          </SelectContent>
        </Select>
        <Select value={source} onValueChange={onFilter(setSource)}>
          <SelectTrigger className="h-8 w-[160px] text-xs">
            <SelectValue placeholder="Source" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All sources</SelectItem>
            {SOURCE_OPTIONS.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={flag} onValueChange={onFilter(setFlag)}>
          <SelectTrigger className="h-8 w-[130px] text-xs">
            <SelectValue placeholder="Stage" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All stages</SelectItem>
            <SelectItem value="qualified">Qualified</SelectItem>
            <SelectItem value="converted">Converted</SelectItem>
          </SelectContent>
        </Select>
        <div className="relative">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            value={qInput}
            onChange={(e) => setQInput(e.target.value)}
            placeholder="Search number or name"
            className="h-8 w-[190px] pl-7 text-xs"
          />
        </div>
        {hasFilters && (
          <Button size="sm" variant="ghost" onClick={clearFilters} className="h-8 text-xs">
            <X className="h-3.5 w-3.5 mr-1" /> Clear
          </Button>
        )}
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 mb-6">
        {[
          { title: "Calls", value: summary.calls ?? 0, icon: PhoneCall },
          { title: "Tel Clicks", value: summary.telClicks ?? 0, icon: MousePointerClick },
          { title: "Missed", value: summary.missed ?? 0, icon: PhoneMissed },
          { title: "Qualified", value: summary.qualified ?? 0, icon: CheckCircle2 },
          { title: "Converted", value: summary.converted ?? 0, icon: CheckCircle2 },
          { title: "Revenue", value: fmtMoney(summary.revenueCents), icon: DollarSign },
        ].map((s) => (
          <Card key={s.title}>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">{s.title}</CardTitle>
              <s.icon className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent>
              {loading && !data ? (
                <Skeleton className="h-7 w-12" />
              ) : (
                <div className="text-2xl font-bold">{s.value}</div>
              )}
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium">Calls per day</CardTitle>
          </CardHeader>
          <CardContent className="h-56">
            {dailySeries.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
                No calls in this range yet
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={dailySeries}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="day" fontSize={11} tickLine={false} />
                  <YAxis allowDecimals={false} fontSize={11} tickLine={false} width={24} />
                  <Tooltip />
                  <Bar dataKey="count" fill="#E03A3A" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium">Calls by source</CardTitle>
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

      {/* Call log */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle className="text-sm font-medium">Call log</CardTitle>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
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
          ) : calls.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              No calls match — adjust the filters or run a sync.
            </div>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8" />
                    <TableHead>Time</TableHead>
                    <TableHead>Dir</TableHead>
                    <TableHead>Caller</TableHead>
                    <TableHead>Duration</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead>Source</TableHead>
                    <TableHead>Confidence</TableHead>
                    <TableHead>Campaign</TableHead>
                    <TableHead>Revenue</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {calls.map((c) => (
                    <Fragment key={c.id}>
                      <TableRow
                        className="cursor-pointer"
                        onClick={() => setExpandedId(expandedId === c.id ? null : c.id)}
                      >
                        <TableCell className="w-8 pr-0">
                          {expandedId === c.id ? (
                            <ChevronUp className="h-4 w-4 text-muted-foreground" />
                          ) : (
                            <ChevronDown className="h-4 w-4 text-muted-foreground" />
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-sm">
                          {new Date(c.startTime).toLocaleString(undefined, {
                            month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
                          })}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {c.direction === "Outbound" ? "Out" : c.direction === "Inbound" ? "In" : "—"}
                        </TableCell>
                        <TableCell className="text-sm">
                          <div>{c.callerName || c.fromNumber || "Unknown"}</div>
                          {c.callerName && c.fromNumber && (
                            <div className="text-xs text-muted-foreground">{c.fromNumber}</div>
                          )}
                        </TableCell>
                        <TableCell className="text-sm">{fmtDuration(c.durationSec)}</TableCell>
                        <TableCell>
                          <Badge variant={c.missedCall ? "destructive" : "secondary"}>
                            {c.result || "—"}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline">{sourceLabel(c.attributedSource)}</Badge>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {c.attributionConfidence || "—"}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground max-w-[160px] truncate">
                          {c.matchedClick?.utmCampaign || "—"}
                        </TableCell>
                        <TableCell className="text-sm">
                          {c.revenueCents ? fmtMoney(c.revenueCents) : "—"}
                        </TableCell>
                        <TableCell className="text-xs">
                          {c.converted ? (
                            <Badge>Converted</Badge>
                          ) : c.qualified ? (
                            <span className="text-muted-foreground">Qualified</span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                      </TableRow>
                      {expandedId === c.id && (
                        <TableRow>
                          <TableCell colSpan={11} className="bg-muted/30">
                            <JourneyStages call={c} />
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  ))}
                </TableBody>
              </Table>
              <div className="flex items-center justify-between pt-4">
                <div className="text-xs text-muted-foreground">
                  Showing {calls.length ? (page - 1) * pageSize + 1 : 0}–{(page - 1) * pageSize + calls.length} of {total}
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
