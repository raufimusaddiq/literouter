"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Link } from "@/web/router";
import { Button, SegmentedControl, Skeleton } from "@/shared/components";
import { classifyConnection, getConnectionHealthStats, HEALTH } from "@/shared/utils/connectionHealth";
import { useOrigin } from "@/shared/hooks/useOrigin";
import RoutesBand from "./overview/RoutesBand";
import OverviewCards from "./usage/components/OverviewCards";

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
];
const LIST_ROWS = 5;

const fmtUpdatedTime = (date) => {
  if (!date) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
};

export default function DashboardOverview() {
  const trafficHeadingId = useId();
  const [data, setData] = useState({ connections: [], keys: [], settings: {}, nodes: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [period, setPeriod] = useState("24h");
  const [lastUpdated, setLastUpdated] = useState(null);
  const [traffic, setTraffic] = useState({ stats: null, loading: true, error: false });

  const load = useCallback(async () => {
    setError("");
    try {
      const nodesRequest = fetch("/api/provider-nodes").then((r) => (r.ok ? r.json() : {})).then((d) => d.nodes || []).catch(() => []);
      const responses = await Promise.all([
        fetch("/api/providers"),
        fetch("/api/keys"),
        fetch("/api/settings"),
      ]);
      if (responses.some((response) => !response.ok)) throw new Error("Workspace data unavailable");
      const [providers, keys, settings] = await Promise.all(responses.map((response) => response.json()));
      const nodes = await nodesRequest;
      setData({ connections: providers.connections || [], keys: keys.keys || [], settings, nodes });
      setLastUpdated(new Date());
    } catch {
      setError("Workspace data could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadTraffic = useCallback(async (p) => {
    try {
      const statsRes = await fetch(`/api/usage/stats?period=${p}`);
      if (!statsRes.ok) throw new Error("usage unavailable");
      const stats = await statsRes.json();
      setTraffic({ stats, loading: false, error: false });
      setLastUpdated(new Date());
    } catch {
      setTraffic((prev) => ({ ...prev, loading: false, error: true }));
    }
  }, []);

  useEffect(() => {
    const id = window.setTimeout(load, 0);
    return () => window.clearTimeout(id);
  }, [load]);

  useEffect(() => {
    const id = window.setTimeout(() => loadTraffic(period), 0);
    return () => window.clearTimeout(id);
  }, [period, loadTraffic]);

  const refresh = () => {
    load();
    loadTraffic(period);
  };

  const health = useMemo(() => getConnectionHealthStats(data.connections), [data.connections]);
  const activeKeys = useMemo(() => data.keys.filter((key) => key.isActive !== false).length, [data.keys]);

  const healthRows = useMemo(() => {
    const order = { [HEALTH.ATTENTION]: 0, [HEALTH.READY]: 1, [HEALTH.UNTESTED]: 2 };
    return data.connections
      .map((connection) => ({ connection, ...classifyConnection(connection) }))
      .filter((row) => row.status in order)
      .sort((a, b) => order[a.status] - order[b.status])
      .slice(0, LIST_ROWS);
  }, [data.connections]);

  const origin = useOrigin();
  const endpoint = `${origin}/v1`;
  const protectedEndpoint = data.settings.requireApiKey === true && data.settings.requireLogin !== false && data.settings.hasPassword === true;

  const copyEndpoint = async () => {
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const hasConnections = health.total > 0;
  const stats = traffic.stats;
  const recent = useMemo(() => (stats?.recentRequests || []).slice(0, LIST_ROWS), [stats?.recentRequests]);
  const periodLabel = PERIODS.find((p) => p.value === period)?.label || "24h";
  const updatedText = fmtUpdatedTime(lastUpdated);

  return (
    <div className="flex min-w-0 flex-col gap-7">
      <div className="flex flex-wrap items-center gap-3 sm:gap-5">
        <h1 className="text-[24px] leading-[30px] font-semibold tracking-[-0.025em] text-ink sm:text-[30px] sm:leading-[36px]">
          Overview
        </h1>
        <div className="inline-flex h-8 max-sm:h-[46px] w-full min-w-0 items-center overflow-hidden rounded-md border border-line-strong sm:w-auto sm:max-w-full">
          <code className="min-w-0 flex-1 truncate px-2.5 font-mono text-[11.5px] tracking-[-0.01em] text-ink sm:flex-initial sm:px-3 sm:text-[12.5px]">
            {endpoint}
          </code>
          <span
            className={`inline-flex h-full shrink-0 items-center gap-1.5 border-l border-line px-3 text-[12.5px] font-semibold ${
              protectedEndpoint ? "text-ok" : "text-warning"
            }`}
          >
            <span
              aria-hidden="true"
              className={`size-[7px] shrink-0 rounded-full ${protectedEndpoint ? "bg-ok" : "bg-warning"}`}
            />
            {protectedEndpoint ? "Protected" : "Open"}
          </span>
          <button
            type="button"
            onClick={copyEndpoint}
            className="h-full shrink-0 cursor-pointer border-l border-line bg-raise px-3 text-[12.5px] font-semibold text-ink transition-colors hover:bg-line"
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <div className="flex w-full items-center justify-between gap-3 text-[12.5px] text-faint sm:ml-auto sm:w-auto sm:justify-end">
          {updatedText ? <span className="tabular-nums">Updated {updatedText}</span> : null}
          <Button variant="secondary" onClick={refresh} loading={loading}>
            Refresh
          </Button>
        </div>
      </div>

      {error ? (
        <div
          className="flex items-center justify-between gap-4 rounded-md border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger"
          role="alert"
        >
          <span>{error}</span>
          <Button size="sm" variant="outline" onClick={refresh}>
            Retry
          </Button>
        </div>
      ) : null}

      <section className="border-t border-line pt-5" aria-labelledby={trafficHeadingId}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id={trafficHeadingId} className="text-[16px] font-semibold tracking-[-0.01em] text-ink">
            Traffic &amp; cache
          </h2>
          <SegmentedControl
            options={PERIODS}
            value={period}
            onChange={setPeriod}
            size="sm"
            className="ml-auto"
          />
        </div>

        {!loading && !hasConnections ? (
          <div className="flex min-h-[220px] flex-col items-center justify-center gap-3 px-4 py-10 text-center">
            <p className="text-sm text-muted">No traffic yet. Connect a provider to start routing.</p>
            <Link href="/dashboard/providers/new">
              <Button icon="add">Connect provider</Button>
            </Link>
          </div>
        ) : (
          <div>
            <div className="mt-4">
              {traffic.loading ? (
                <Skeleton className="h-[240px] w-full rounded-md" />
              ) : traffic.error ? (
                <p className="py-10 text-center text-sm text-muted">Usage data could not be loaded.</p>
              ) : (
                <OverviewCards stats={stats} periodLabel={periodLabel} />
              )}
            </div>

            <div className="mt-3 flex flex-col justify-between gap-1 text-[12.5px] text-faint sm:flex-row sm:items-center sm:gap-4">
              <span className="inline-flex min-w-0 items-center gap-2 text-muted">
                <span aria-hidden="true" className="size-[7px] shrink-0 rounded-full bg-ok" />
                <span className="min-w-0 truncate">
                  Route plane online · everything routes through <span className="font-mono text-ink">{endpoint}</span>
                </span>
              </span>
              <span className="shrink-0">
                {period === "7d" ? "Requests per day" : "Requests per hour"} · cost is an estimate, not billing
              </span>
            </div>
          </div>
        )}
      </section>

      <RoutesBand
        recent={recent}
        healthRows={healthRows}
        health={health}
        activeKeys={activeKeys}
        nodes={data.nodes}
        loading={loading}
        trafficLoading={traffic.loading}
        listRows={LIST_ROWS}
      />
    </div>
  );
}
