"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import { useAuth } from "@/contexts/auth-context";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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

export default function CallsPage() {
  const { activeClient, isLoading: authLoading } = useAuth();
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);

  const fetchCalls = useCallback(async () => {
    if (!activeClient) return;
    setLoading(true);
    try {
      const to = new Date();
      const from = new Date();
      from.setDate(from.getDate() - days);
      const res = await fetch(
        `/api/v1/calls?from=${from.toISOString()}&to=${to.toISOString()}&limit=500`
      );
      if (!res.ok) throw new Error(`Failed to load calls (${res.status})`);
      setData(await res.json());
    } catch (err) {
      toast.error(err.message || "Failed to load calls");
    } finally {
      setLoading(false);
    }
  }, [activeClient, days]);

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
        toast.success(`Sync done: ${r?.upserted ?? 0} calls imported, ${r?.correlated?.attributed ?? 0} attributed`);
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
      .map(([source, count]) => ({ name: sourceLabel(source), count }))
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
      <div className="flex items-center gap-2 mb-6">
        {RANGE_PRESETS.map((p) => (
          <Button
            key={p.days}
            size="sm"
            variant={days === p.days ? "default" : "outline"}
            onClick={() => setDays(p.days)}
          >
            {p.label}
          </Button>
        ))}
        <Button size="sm" variant="ghost" onClick={fetchCalls} disabled={loading}>
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
        </Button>
        <Button size="sm" variant="outline" onClick={runSync} disabled={syncing}>
          {syncing ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <PhoneCall className="h-4 w-4 mr-2" />}
          {syncing ? "Syncing…" : "Sync now"}
        </Button>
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
        <CardHeader>
          <CardTitle className="text-sm font-medium">Call log</CardTitle>
        </CardHeader>
        <CardContent>
          {loading && !data ? (
            <div className="space-y-2">
              {[...Array(5)].map((_, i) => <Skeleton key={i} className="h-10 w-full" />)}
            </div>
          ) : calls.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              No calls recorded yet — the RingCentral sync hasn&apos;t run or produced calls in this range.
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Caller</TableHead>
                  <TableHead>Duration</TableHead>
                  <TableHead>Result</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Confidence</TableHead>
                  <TableHead>Campaign</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {calls.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="whitespace-nowrap text-sm">
                      {new Date(c.startTime).toLocaleString(undefined, {
                        month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
                      })}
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
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
