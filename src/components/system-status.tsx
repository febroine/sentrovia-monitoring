"use client";

import { useCallback, useEffect, useState, type ElementType } from "react";
import { Activity, HardDrive, LoaderCircle, Play, RefreshCw, Square, Wifi, WifiOff } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { formatPanelDateTime } from "@/lib/time";
import { useWorkerStore } from "@/stores/use-worker-store";
import { startVisiblePolling } from "@/lib/client/visible-polling";

interface SystemData {
  cpu: { usage: number; model: string; cores: number };
  memory: { total: number; used: number; free: number; usagePct: number };
  system: { platform: string; arch: string; hostname: string; nodeVersion: string };
}

const HEARTBEAT_STALE_MS = 180_000;
const REFRESH_INTERVAL_MS = 10_000;

export function SystemStatus({ use24HourClock = true }: { use24HourClock?: boolean }) {
  const { worker, loading, commandLoading, error, loadWorker, toggleWorker } = useWorkerStore();
  const [systemData, setSystemData] = useState<SystemData | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  // When the worker figures below were last measured; ages are counted from here rather than from
  // the render, which has to stay pure.
  const [measuredAt, setMeasuredAt] = useState<number | null>(null);

  const refreshAll = useCallback(async () => {
    try {
      const response = await fetch("/api/system", { cache: "no-store" });
      if (!response.ok) {
        throw new Error("Unable to refresh telemetry.");
      }

      const payload = (await response.json()) as SystemData;
      setSystemData(payload);
      await loadWorker();
      setLastUpdated(new Date());
    } finally {
      setMeasuredAt(Date.now());
    }
  }, [loadWorker]);

  async function refreshWithSpinner() {
    setRefreshing(true);
    try {
      await refreshAll();
    } finally {
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void refreshAll();
    return startVisiblePolling(() => void refreshAll(), REFRESH_INTERVAL_MS);
  }, [refreshAll]);

  const workerActive = worker?.running ?? false;
  const desiredRunning = worker?.desiredState === "running";
  const processAlive = worker?.processAlive ?? false;
  const connectivityOffline = desiredRunning && worker?.connectivityStatus === "offline";
  const shouldOfferStop = desiredRunning && (workerActive || processAlive);
  const uptimeSeconds = worker?.startedAt && measuredAt !== null
    ? Math.max(0, Math.floor((measuredAt - new Date(worker.startedAt).getTime()) / 1000))
    : 0;
  const heartbeatAgeMs = worker?.heartbeatAt && measuredAt !== null
    ? measuredAt - new Date(worker.heartbeatAt).getTime()
    : null;
  const heartbeatStale = Boolean(
    desiredRunning && measuredAt !== null && (heartbeatAgeMs === null || heartbeatAgeMs > HEARTBEAT_STALE_MS)
  );

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <CardTitle className="text-base">Worker runtime</CardTitle>
              <Badge
                variant="outline"
                className={cn(
                  connectivityOffline
                    ? "bg-destructive/10 text-destructive"
                    : workerActive
                    ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                    : desiredRunning
                      ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                      : "bg-muted/30 text-muted-foreground"
                )}
              >
                {loading
                  ? "Loading"
                  : connectivityOffline
                    ? "Connectivity degraded"
                    : workerActive
                      ? "Running"
                      : desiredRunning
                        ? "Starting"
                        : "Idle"}
              </Badge>
            </div>
          </div>

          <Button type="button" variant="outline" size="icon-sm" aria-label="Refresh worker runtime" title="Refresh" onClick={() => void refreshWithSpinner()}>
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
          </Button>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {error ? <InlineAlert tone="danger" message={error} /> : null}
        {heartbeatStale ? (
          <InlineAlert
            tone="warning"
            message={`Worker heartbeat is stale. No fresh heartbeat arrived in the last ${Math.floor(
              HEARTBEAT_STALE_MS / 1000
            )} seconds.`}
          />
        ) : null}
        {desiredRunning && !processAlive ? (
          <InlineAlert
            tone="danger"
            message="Worker process is offline. Use Start Worker to launch a fresh runner process."
          />
        ) : null}
        {connectivityOffline ? (
          <InlineAlert
            tone="danger"
            message={worker?.connectivityMessage ?? "Internet connectivity is unavailable. Probes continue without recording host-side failures; outbound deliveries are paused."}
          />
        ) : null}

        <div className="grid gap-4 lg:grid-cols-[1.4fr_0.9fr]">
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3">
              <Metric label="Host" value={systemData?.system.hostname ?? "--"} />
              <Metric label="Node" value={systemData?.system.nodeVersion ?? "--"} />
              <Metric
                label="Updated"
                value={
                  lastUpdated
                    ? formatPanelDateTime(lastUpdated, {
                        hour: "2-digit",
                        minute: "2-digit",
                        hourCycle: use24HourClock ? "h23" : "h12",
                      })
                    : "--:--"
                }
              />
            </div>

            <div className="space-y-4 rounded-md bg-muted/20 p-4">
              <StatusBar
                label="CPU"
                value={systemData?.cpu.usage ?? 0}
                detail={
                  systemData
                    ? `${systemData.cpu.cores} cores / ${systemData.system.platform}`
                    : "Waiting for telemetry"
                }
              />
              <StatusBar
                label="Memory"
                value={systemData?.memory.usagePct ?? 0}
                detail={
                  systemData
                    ? `${formatBytes(systemData.memory.used)} / ${formatBytes(systemData.memory.total)}`
                    : "Waiting for telemetry"
                }
              />
            </div>
          </div>

          <div className="rounded-md bg-muted/20 p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-medium">Worker</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {worker?.statusMessage ?? "Worker status will appear here."}
                </p>
              </div>
              <Activity className={cn("size-4", workerActive ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground")} />
            </div>

            <div className="mt-4 grid gap-1 rounded-md bg-background/25 p-2">
              <MetricPanel
                icon={connectivityOffline ? WifiOff : Wifi}
                label="Internet"
                value={formatConnectivityStatus(worker?.connectivityStatus)}
              />
              <MetricPanel icon={HardDrive} label="Uptime" value={workerActive ? formatDuration(uptimeSeconds) : "--"} />
              <MetricPanel
                icon={Activity}
                label="Heartbeat"
                value={heartbeatAgeMs === null ? "--" : `${Math.max(0, Math.floor(heartbeatAgeMs / 1000))}s ago`}
              />
              <MetricPanel
                icon={Activity}
                label="Process"
                value={processAlive ? `PID ${worker?.pid ?? "--"}` : "Offline"}
              />
            </div>

            <Button
              type="button"
              variant={shouldOfferStop ? "outline" : "default"}
              className={cn(
                "mt-4 w-full",
                shouldOfferStop
                  ? "border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  : "bg-emerald-600 text-white hover:bg-emerald-700"
              )}
              onClick={() => void toggleWorker()}
              disabled={commandLoading || !worker}
            >
              {commandLoading ? (
                <LoaderCircle data-icon="inline-start" className="size-4 animate-spin" />
              ) : shouldOfferStop ? (
                <Square data-icon="inline-start" className="size-4 fill-current" />
              ) : (
                <Play data-icon="inline-start" className="size-4 fill-current" />
              )}
              {commandLoading ? "Applying" : shouldOfferStop ? "Stop Worker" : "Start Worker"}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="px-1 py-2">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 text-sm font-medium">{value}</p>
    </div>
  );
}

function MetricPanel({
  icon: Icon,
  label,
  value,
}: {
  icon: ElementType;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <div className="text-muted-foreground">
        <div className="flex items-center gap-2">
          <Icon className="size-3.5" />
          <span className="text-xs font-medium">{label}</span>
        </div>
      </div>
      <p className="text-sm font-medium">{value}</p>
    </div>
  );
}

function StatusBar({ label, value, detail }: { label: string; value: number; detail: string }) {
  const tone = value >= 85 ? "bg-destructive" : value >= 70 ? "bg-amber-500" : "bg-emerald-500";

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="font-medium">{label}</span>
        <span className="tabular-nums text-muted-foreground">{value.toFixed(0)}%</span>
      </div>
      <div className="h-2 rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-all duration-500", tone)}
          style={{ width: `${Math.max(6, Math.min(value, 100))}%` }}
        />
      </div>
      <p className="text-xs text-muted-foreground">{detail}</p>
    </div>
  );
}

function InlineAlert({
  tone,
  message,
}: {
  tone: "danger" | "warning";
  message: string;
}) {
  return (
    <div
      className={cn(
        "rounded-md px-3 py-3 text-sm",
        tone === "danger" && "bg-destructive/10 text-destructive",
        tone === "warning" && "bg-amber-500/10 text-amber-700 dark:text-amber-300"
      )}
    >
      {message}
    </div>
  );
}

function formatBytes(bytes: number) {
  const gigabytes = bytes / 1024 ** 3;
  return gigabytes >= 1 ? `${gigabytes.toFixed(1)} GB` : `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}

function formatDuration(seconds: number) {
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function formatConnectivityStatus(status: "unknown" | "online" | "offline" | "disabled" | undefined) {
  if (status === "online") return "Online";
  if (status === "offline") return "Unavailable";
  if (status === "disabled") return "Not checked";
  return "Waiting";
}
