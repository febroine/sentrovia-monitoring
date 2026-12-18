import { CheckCircle2, CheckSquare, Clock, Copy, Flag, Globe, Mail, Play, Power, RadioTower, RefreshCw, Send, Settings2, Square, Star, XCircle } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getMonitorTargetDisplay, getMonitorTypeLabel } from "@/lib/monitors/targets";
import type { MonitorRecord, NotificationPref, SiteStatus } from "@/lib/monitors/types";
import { formatLastChecked, formatLatency } from "@/components/monitoring/utils";
import { isMonitorTemporarilyPaused } from "@/lib/monitors/pause";
import { getCheckScheduleIssue } from "@/lib/monitors/check-coverage";
import { formatPanelDateTime } from "@/lib/time";
import type { MonitorOptionalColumn } from "@/components/monitoring/monitor-table-columns";

function StatusBadge({
  status,
  code,
  isActive,
  pausedUntil,
  verificationMode,
  verificationFailureCount,
  threshold,
  slow,
}: {
  status: SiteStatus;
  code: number | null;
  isActive: boolean;
  pausedUntil: string | null;
  verificationMode: boolean;
  verificationFailureCount: number;
  threshold: number;
  slow: boolean;
}) {
  if (!isActive) {
    return <Badge variant="outline" className="text-muted-foreground">DISABLED</Badge>;
  }

  if (isMonitorTemporarilyPaused(pausedUntil)) {
    return <Badge variant="outline" className="gap-1 border-amber-500/30 text-amber-600 dark:text-amber-400"><Clock className="size-3" />PAUSED</Badge>;
  }

  if (verificationMode) {
    return (
      <Badge
        variant="outline"
        className="gap-1 border-amber-500/30 text-amber-600 dark:text-amber-400"
        aria-label={`Verifying monitor failure, attempt ${verificationFailureCount} of ${threshold}`}
      >
        <Clock className="size-3" />
        VERIFYING · {verificationFailureCount}/{threshold}
      </Badge>
    );
  }

  if (slow) {
    return (
      <Badge
        variant="outline"
        className="gap-1 border-amber-500/30 text-amber-600 dark:text-amber-400"
        aria-label="Online, slow response"
      >
        <Clock className="size-3" />
        ONLINE · SLOW
      </Badge>
    );
  }

  if (status === "up") {
    return <Badge variant="outline" className="gap-1 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"><CheckCircle2 className="size-3" />ONLINE</Badge>;
  }
  if (status === "down") {
    return <Badge variant="outline" className="gap-1 border-destructive/30 text-destructive"><XCircle className="size-3" />OFFLINE{code ? ` · ${code}` : ""}</Badge>;
  }
  return <Badge variant="outline" className="text-muted-foreground">PENDING</Badge>;
}

function NotificationBadge({ pref }: { pref: NotificationPref }) {
  const label = pref === "both" ? "Email + Telegram" : pref === "none" ? "None" : pref === "email" ? "Email" : "Telegram";

  return (
    <div className="flex items-center gap-1 text-muted-foreground" title={label} aria-label={label}>
      {pref === "email" || pref === "both" ? <Mail className="size-3.5" /> : null}
      {pref === "telegram" || pref === "both" ? <Send className="size-3.5" /> : null}
      {pref === "none" ? <span className="text-[10px]">--</span> : null}
    </div>
  );
}

export function MonitorTable({
  monitors,
  visibleColumns,
  readOnly = false,
  loading,
  selectedIds,
  activeTogglePendingId,
  pausePendingId,
  flagPendingId,
  recheckPendingId,
  allPageSelected,
  somePageSelected,
  onToggleAll,
  onToggleOne,
  onToggleActive,
  onPause,
  onResumePause,
  onToggleFlag,
  onRecheck,
  onEdit,
  onDuplicate,
  onOpenTimeline,
  emptyState,
}: {
  monitors: MonitorRecord[];
  visibleColumns: MonitorOptionalColumn[];
  readOnly?: boolean;
  loading: boolean;
  selectedIds: Set<string>;
  activeTogglePendingId: string | null;
  pausePendingId: string | null;
  flagPendingId: string | null;
  recheckPendingId: string | null;
  allPageSelected: boolean;
  somePageSelected: boolean;
  onToggleAll: () => void;
  onToggleOne: (id: string) => void;
  onToggleActive: (monitor: MonitorRecord) => void;
  onPause: (monitor: MonitorRecord) => void;
  onResumePause: (monitor: MonitorRecord) => void;
  onToggleFlag: (monitor: MonitorRecord, field: "isFavorite" | "isCritical" | "publishOnStatusPage") => void;
  onRecheck: (monitor: MonitorRecord) => void;
  onEdit: (monitor: MonitorRecord) => void;
  onDuplicate?: (monitor: MonitorRecord) => void;
  onOpenTimeline: (monitor: MonitorRecord) => void;
  emptyState?: { title: string; description?: string; action?: ReactNode };
}) {
  return (
    <div className="relative" aria-busy={loading}>
      {loading && monitors.length > 0 ? (
        <div role="status" className="absolute right-2 top-2 z-10 rounded-md border border-border bg-background px-3 py-1 text-xs text-muted-foreground">
          Updating monitors…
        </div>
      ) : null}
      <div inert={loading && monitors.length > 0} className={loading && monitors.length > 0 ? "opacity-60" : undefined}>
      <div className="hidden min-w-0 max-w-full rounded-lg bg-card xl:block [&>[data-slot=table-container]]:overflow-x-hidden">
      <Table className="min-w-0 table-fixed text-xs">
        <colgroup>
          <col className="w-[3%]" />
          <col className="w-[14%]" />
          {visibleColumns.includes("target") ? <col className="w-[16%]" /> : null}
          <col className="w-[14%]" />
          {visibleColumns.includes("state") ? <col className="w-[7%]" /> : null}
          {visibleColumns.includes("notify") ? <col className="w-[5%]" /> : null}
          {visibleColumns.includes("company") ? <col className="w-[9%]" /> : null}
          {visibleColumns.includes("observed") ? <col className="w-[8%]" /> : null}
          {visibleColumns.includes("delivery") ? <col className="w-[7%]" /> : null}
          <col className="w-[17%]" />
        </colgroup>
        <TableHeader>
          <TableRow className="bg-surface-high hover:bg-surface-high">
            <TableHead className="px-1 pl-2">
              <button type="button" disabled={readOnly} onClick={onToggleAll} className="-m-2 flex items-center justify-center rounded-sm p-2 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-30" aria-label={allPageSelected ? "Clear visible monitor selection" : "Select all visible monitors"}>
                {allPageSelected ? <CheckSquare className="size-4 text-primary" /> : somePageSelected ? <Square className="size-4 text-primary opacity-60" /> : <Square className="size-4" />}
              </button>
            </TableHead>
            <TableHead className="px-1.5">Monitor</TableHead>
            {visibleColumns.includes("target") ? <TableHead className="px-1">Target</TableHead> : null}
            <TableHead className="px-1">Health</TableHead>
            {visibleColumns.includes("state") ? <TableHead className="px-1">State</TableHead> : null}
            {visibleColumns.includes("notify") ? <TableHead className="px-1">Notify</TableHead> : null}
            {visibleColumns.includes("company") ? <TableHead className="px-1.5">Company</TableHead> : null}
            {visibleColumns.includes("observed") ? <TableHead className="px-1">Observed</TableHead> : null}
            {visibleColumns.includes("delivery") ? <TableHead className="px-1">Last delivery</TableHead> : null}
            <TableHead className="pr-2 text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {loading && monitors.length === 0 ? (
            <TableRow>
              <TableCell colSpan={4 + visibleColumns.length} className="py-8 text-center text-sm text-muted-foreground">Loading monitors…</TableCell>
            </TableRow>
          ) : monitors.length === 0 ? (
            <TableRow>
              <TableCell colSpan={4 + visibleColumns.length}>
                <EmptyState
                  title={emptyState?.title ?? "No monitors in this view"}
                  description={emptyState?.description}
                  action={emptyState?.action}
                />
              </TableCell>
            </TableRow>
          ) : (
            monitors.map((monitor) => (
              <TableRow key={monitor.id} className={selectedIds.has(monitor.id) ? "bg-primary/5" : ""}>
                <TableCell className="px-1 pl-2">
                  <button type="button" disabled={readOnly} onClick={() => onToggleOne(monitor.id)} className="-m-2 flex items-center justify-center rounded-sm p-2 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-30" aria-label={selectedIds.has(monitor.id) ? `Deselect ${monitor.name}` : `Select ${monitor.name}`}>
                    {selectedIds.has(monitor.id) ? <CheckSquare className="size-4 text-primary" /> : <Square className="size-4" />}
                  </button>
                </TableCell>
                <TableCell className="overflow-hidden px-1.5">
                  <div className="flex min-w-0 items-center gap-1.5" title={`${monitor.name} · ${getMonitorTypeLabel(monitor.monitorType)}`}>
                    <span className={`size-1.5 rounded-full ${monitor.status === "up" ? "bg-emerald-500" : monitor.status === "down" ? "bg-destructive" : "bg-muted-foreground"}`} />
                    <div className="min-w-0">
                      {readOnly ? (
                        <p className="truncate font-medium">{monitor.name}</p>
                      ) : (
                        <button type="button" className="block max-w-full truncate rounded-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40" onClick={() => onEdit(monitor)}>
                          {monitor.name}
                        </button>
                      )}
                      <p className="truncate text-[10px] text-muted-foreground">{getMonitorTypeLabel(monitor.monitorType)}</p>
                      <p className="truncate text-[10px] text-muted-foreground" title={monitor.tags.join(", ") || "No tags"}>
                        {monitor.tags.length > 0 ? monitor.tags.join(" · ") : "No tags"}
                      </p>
                    </div>
                  </div>
                </TableCell>
                {visibleColumns.includes("target") ? <TableCell className="overflow-hidden px-1.5">
                  <div className="flex min-w-0 items-center gap-1 text-muted-foreground" title={getMonitorTargetDisplay(monitor)}>
                    <Globe className="size-3 shrink-0" />
                    <span className="min-w-0 truncate font-mono">{getMonitorTargetDisplay(monitor)}</span>
                  </div>
                </TableCell> : null}
                <TableCell className="overflow-hidden px-1">
                  <div className="min-w-0" title={getStatusDescription(monitor)}>
                    <StatusBadge
                      status={monitor.status}
                      code={monitor.statusCode}
                      isActive={monitor.isActive}
                      pausedUntil={monitor.pausedUntil}
                      verificationMode={monitor.verificationMode}
                      verificationFailureCount={monitor.verificationFailureCount}
                      threshold={Math.max(1, monitor.retries)}
                      slow={isSlowMonitor(monitor)}
                    />
                    <CheckScheduleIssue monitor={monitor} />
                    <p className="mt-1 truncate text-[10px] tabular-nums text-muted-foreground" title={formatResponseSummary(monitor)}>
                      {formatResponseSummary(monitor)}
                    </p>
                  </div>
                </TableCell>
                {visibleColumns.includes("state") ? <TableCell className="px-1">
                  <div className="flex items-center">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      disabled={readOnly || activeTogglePendingId === monitor.id}
                      aria-label={monitor.isActive ? `Disable ${monitor.name}` : `Enable ${monitor.name}`}
                      title={monitor.isActive ? "Disable monitor" : "Enable monitor"}
                      onClick={() => onToggleActive(monitor)}
                    >
                      <Power className={`size-3.5 ${monitor.isActive ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}`} />
                    </Button>
                    {monitor.isActive ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 w-7 p-0"
                        disabled={readOnly || pausePendingId === monitor.id}
                        aria-label={isMonitorTemporarilyPaused(monitor.pausedUntil) ? `Resume ${monitor.name} now` : `Temporarily pause ${monitor.name}`}
                        title={isMonitorTemporarilyPaused(monitor.pausedUntil) ? "Resume monitoring now" : "Pause for a duration"}
                        onClick={() => isMonitorTemporarilyPaused(monitor.pausedUntil) ? onResumePause(monitor) : onPause(monitor)}
                      >
                        {isMonitorTemporarilyPaused(monitor.pausedUntil) ? <Play className="size-3.5 text-emerald-600 dark:text-emerald-400" /> : <Clock className="size-3.5 text-muted-foreground" />}
                      </Button>
                    ) : null}
                  </div>
                </TableCell> : null}
                {visibleColumns.includes("notify") ? <TableCell className="px-1.5"><NotificationBadge pref={monitor.notificationPref} /></TableCell> : null}
                {visibleColumns.includes("company") ? <TableCell className="overflow-hidden px-1.5"><span className="block truncate" title={monitor.company ?? undefined}>{monitor.company ?? "--"}</span></TableCell> : null}
                {visibleColumns.includes("observed") ? <TableCell className="overflow-hidden px-1.5 tabular-nums">
                  <span className="block truncate text-muted-foreground" title={formatLastChecked(monitor.lastCheckedAt)}>{formatLastChecked(monitor.lastCheckedAt)}</span>
                  <span className="mt-1 block truncate text-[10px] text-muted-foreground" title={`${monitor.uptime} uptime over 7 days from recorded outages; historical pauses may count as uptime`}>{monitor.uptime} uptime</span>
                </TableCell> : null}
                {visibleColumns.includes("delivery") ? <TableCell className="overflow-hidden px-1.5">
                  <LastDelivery monitor={monitor} />
                </TableCell> : null}
                <TableCell className="px-1 pr-2">
                  <div className="flex items-center justify-end gap-0.5">
                    {!readOnly && monitor.monitorType !== "heartbeat" ? <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      disabled={getRecheckUnavailableReason(monitor) !== null || recheckPendingId !== null}
                      aria-label={`Check ${monitor.name} now`}
                      title={getRecheckUnavailableReason(monitor) ?? (recheckPendingId !== null ? "Queueing a check" : "Queue check now")}
                      onClick={() => onRecheck(monitor)}
                    ><RefreshCw className="size-3.5 text-muted-foreground" /></Button> : null}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      aria-label={`View timeline for ${monitor.name}`}
                      title="View timeline"
                      onClick={() => onOpenTimeline(monitor)}
                    >
                      <Clock className="size-3.5 text-muted-foreground" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      disabled={readOnly || flagPendingId === monitor.id}
                      aria-label={monitor.publishOnStatusPage ? `Remove ${monitor.name} from public status pages` : `Publish ${monitor.name} on public status pages`}
                      title={monitor.publishOnStatusPage ? "Remove from public status" : "Publish on public status"}
                      onClick={() => onToggleFlag(monitor, "publishOnStatusPage")}
                    >
                      <RadioTower className={`size-3.5 ${monitor.publishOnStatusPage ? "text-sky-600 dark:text-sky-400" : "text-muted-foreground"}`} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      disabled={readOnly || flagPendingId === monitor.id}
                      aria-label={monitor.isFavorite ? `Remove ${monitor.name} from favorites` : `Add ${monitor.name} to favorites`}
                      title={monitor.isFavorite ? "Remove favorite" : "Add favorite"}
                      onClick={() => onToggleFlag(monitor, "isFavorite")}
                    >
                      <Star className={`size-3.5 ${monitor.isFavorite ? "fill-amber-400 text-amber-500" : "text-muted-foreground"}`} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      disabled={readOnly || flagPendingId === monitor.id}
                      aria-label={monitor.isCritical ? `Remove critical flag from ${monitor.name}` : `Mark ${monitor.name} as critical`}
                      title={monitor.isCritical ? "Remove critical flag" : "Mark critical"}
                      onClick={() => onToggleFlag(monitor, "isCritical")}
                    >
                      <Flag className={`size-3.5 ${monitor.isCritical ? "fill-rose-500 text-rose-500" : "text-muted-foreground"}`} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 w-7 p-0"
                      disabled={readOnly}
                      aria-label={`Edit ${monitor.name}`}
                      title="Edit monitor"
                      onClick={() => onEdit(monitor)}
                    >
                      <Settings2 className="size-3.5 text-muted-foreground" />
                    </Button>
                    {onDuplicate ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 w-7 p-0"
                        disabled={readOnly}
                        aria-label={`Duplicate ${monitor.name}`}
                        title="Duplicate monitor"
                        onClick={() => onDuplicate(monitor)}
                      >
                        <Copy className="size-3.5 text-muted-foreground" />
                      </Button>
                    ) : null}
                  </div>
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
      </div>
      <MobileMonitorList
      monitors={monitors}
      readOnly={readOnly}
      loading={loading}
      selectedIds={selectedIds}
      activeTogglePendingId={activeTogglePendingId}
      pausePendingId={pausePendingId}
      flagPendingId={flagPendingId}
      recheckPendingId={recheckPendingId}
      allPageSelected={allPageSelected}
      somePageSelected={somePageSelected}
      onToggleAll={onToggleAll}
      onToggleOne={onToggleOne}
      onToggleActive={onToggleActive}
      onPause={onPause}
      onResumePause={onResumePause}
      onToggleFlag={onToggleFlag}
      onRecheck={onRecheck}
      onEdit={onEdit}
      onDuplicate={onDuplicate}
      onOpenTimeline={onOpenTimeline}
      emptyState={emptyState}
      />
      </div>
    </div>
  );
}

function MobileMonitorList({
  monitors,
  readOnly,
  loading,
  selectedIds,
  activeTogglePendingId,
  pausePendingId,
  flagPendingId,
  recheckPendingId,
  allPageSelected,
  somePageSelected,
  onToggleAll,
  onToggleOne,
  onToggleActive,
  onPause,
  onResumePause,
  onToggleFlag,
  onRecheck,
  onEdit,
  onDuplicate,
  onOpenTimeline,
  emptyState,
}: {
  monitors: MonitorRecord[];
  readOnly: boolean;
  loading: boolean;
  selectedIds: Set<string>;
  activeTogglePendingId: string | null;
  pausePendingId: string | null;
  flagPendingId: string | null;
  recheckPendingId: string | null;
  allPageSelected: boolean;
  somePageSelected: boolean;
  onToggleAll: () => void;
  onToggleOne: (id: string) => void;
  onToggleActive: (monitor: MonitorRecord) => void;
  onPause: (monitor: MonitorRecord) => void;
  onResumePause: (monitor: MonitorRecord) => void;
  onToggleFlag: (monitor: MonitorRecord, field: "isFavorite" | "isCritical" | "publishOnStatusPage") => void;
  onRecheck: (monitor: MonitorRecord) => void;
  onEdit: (monitor: MonitorRecord) => void;
  onDuplicate?: (monitor: MonitorRecord) => void;
  onOpenTimeline: (monitor: MonitorRecord) => void;
  emptyState?: { title: string; description?: string; action?: ReactNode };
}) {
  if (loading && monitors.length === 0) {
    return <div className="rounded-md bg-muted/25 px-4 py-8 text-center text-sm text-muted-foreground xl:hidden">Loading monitors…</div>;
  }

  if (monitors.length === 0) {
    return (
      <div className="xl:hidden">
        <EmptyState
          title={emptyState?.title ?? "No monitors in this view"}
          description={emptyState?.description}
          action={emptyState?.action}
        />
      </div>
    );
  }

  return (
    <div className="space-y-3 xl:hidden">
      <div className="flex items-center justify-between rounded-md bg-muted/20 px-3 py-2">
        <button type="button" disabled={readOnly} onClick={onToggleAll} className="inline-flex min-h-11 items-center gap-2 rounded-sm text-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-30">
          {allPageSelected ? <CheckSquare className="size-4 text-primary" /> : somePageSelected ? <Square className="size-4 text-primary opacity-60" /> : <Square className="size-4" />}
          Select page
        </button>
        <span className="text-xs text-muted-foreground">{readOnly ? "Read-only access" : "Use Edit to change a monitor"}</span>
      </div>
      {monitors.map((monitor) => (
        <MobileMonitorCard
          key={monitor.id}
          monitor={monitor}
          readOnly={readOnly}
          selected={selectedIds.has(monitor.id)}
          activePending={activeTogglePendingId === monitor.id}
          pausePending={pausePendingId === monitor.id}
          flagPending={flagPendingId === monitor.id}
          recheckPending={recheckPendingId !== null}
          onToggleOne={onToggleOne}
          onToggleActive={onToggleActive}
          onPause={onPause}
          onResumePause={onResumePause}
          onToggleFlag={onToggleFlag}
          onRecheck={onRecheck}
          onEdit={onEdit}
      onDuplicate={onDuplicate}
          onOpenTimeline={onOpenTimeline}
        />
      ))}
    </div>
  );
}

function MobileMonitorCard({
  monitor,
  readOnly,
  selected,
  activePending,
  pausePending,
  flagPending,
  recheckPending,
  onToggleOne,
  onToggleActive,
  onPause,
  onResumePause,
  onToggleFlag,
  onRecheck,
  onEdit,
  onDuplicate,
  onOpenTimeline,
}: {
  monitor: MonitorRecord;
  readOnly: boolean;
  selected: boolean;
  activePending: boolean;
  pausePending: boolean;
  flagPending: boolean;
  recheckPending: boolean;
  onToggleOne: (id: string) => void;
  onToggleActive: (monitor: MonitorRecord) => void;
  onPause: (monitor: MonitorRecord) => void;
  onResumePause: (monitor: MonitorRecord) => void;
  onToggleFlag: (monitor: MonitorRecord, field: "isFavorite" | "isCritical" | "publishOnStatusPage") => void;
  onRecheck: (monitor: MonitorRecord) => void;
  onEdit: (monitor: MonitorRecord) => void;
  onDuplicate?: (monitor: MonitorRecord) => void;
  onOpenTimeline: (monitor: MonitorRecord) => void;
}) {
  return (
    <div
      className={`rounded-lg p-4 ${selected ? "bg-primary/10" : "bg-card"}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-medium">{monitor.name}</p>
          <p className="mt-1 truncate text-xs text-muted-foreground">{getMonitorTypeLabel(monitor.monitorType)}</p>
        </div>
        <div>
          <StatusBadge
            status={monitor.status}
            code={monitor.statusCode}
            isActive={monitor.isActive}
            pausedUntil={monitor.pausedUntil}
            verificationMode={monitor.verificationMode}
            verificationFailureCount={monitor.verificationFailureCount}
            threshold={Math.max(1, monitor.retries)}
            slow={isSlowMonitor(monitor)}
          />
          <CheckScheduleIssue monitor={monitor} />
        </div>
      </div>
      <p className="mt-3 break-all text-xs text-muted-foreground">{getMonitorTargetDisplay(monitor)}</p>
      <div className={`mt-3 grid gap-2 rounded-md bg-muted/25 p-3 text-xs ${usesHttpResponse(monitor) ? "grid-cols-3" : "grid-cols-2"}`}>
        {usesHttpResponse(monitor) ? <MobileMetric label="HTTP" value={monitor.statusCode ? String(monitor.statusCode) : "--"} /> : null}
        <MobileMetric label="Latency" value={formatLatency(monitor.latencyMs)} />
        <MobileMetric label="Uptime" value={monitor.uptime} />
      </div>
      <div className="mt-2 text-xs text-muted-foreground">Last delivery: <LastDelivery monitor={monitor} /></div>
      <div className="mt-3">
        <Button variant="outline" size="sm" onClick={() => onOpenTimeline(monitor)}>
          View timeline
        </Button>
      </div>
      {!readOnly ? <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <button type="button" onClick={() => onToggleOne(monitor.id)} aria-label={selected ? `Deselect ${monitor.name}` : `Select ${monitor.name}`} className="inline-flex min-h-11 items-center gap-2 rounded-sm text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
          {selected ? <CheckSquare className="size-4 text-primary" /> : <Square className="size-4" />}
          Select
        </button>
        <div className="flex flex-wrap items-center justify-end gap-1">
          {monitor.monitorType !== "heartbeat" ? <Button variant="ghost" size="sm" className="h-10 w-10 p-0" disabled={getRecheckUnavailableReason(monitor) !== null || recheckPending} aria-label={`Check ${monitor.name} now`} title={getRecheckUnavailableReason(monitor) ?? (recheckPending ? "Queueing a check" : "Queue check now")} onClick={() => onRecheck(monitor)}>
            <RefreshCw className="size-4 text-muted-foreground" />
          </Button> : null}
          <Button variant="ghost" size="sm" className="h-10 w-10 p-0" disabled={activePending} aria-label={monitor.isActive ? `Disable ${monitor.name}` : `Enable ${monitor.name}`} onClick={() => onToggleActive(monitor)}>
            <Power className={`size-4 ${monitor.isActive ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground"}`} />
          </Button>
          {monitor.isActive ? (
            <Button variant="ghost" size="sm" className="h-10 w-10 p-0" disabled={pausePending} aria-label={isMonitorTemporarilyPaused(monitor.pausedUntil) ? `Resume ${monitor.name} now` : `Temporarily pause ${monitor.name}`} onClick={() => isMonitorTemporarilyPaused(monitor.pausedUntil) ? onResumePause(monitor) : onPause(monitor)}>
              {isMonitorTemporarilyPaused(monitor.pausedUntil) ? <Play className="size-4 text-emerald-600 dark:text-emerald-400" /> : <Clock className="size-4 text-muted-foreground" />}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" className="h-10 w-10 p-0" disabled={flagPending} aria-label={monitor.publishOnStatusPage ? `Remove ${monitor.name} from public status pages` : `Publish ${monitor.name} on public status pages`} onClick={() => onToggleFlag(monitor, "publishOnStatusPage")}>
            <RadioTower className={`size-4 ${monitor.publishOnStatusPage ? "text-sky-600 dark:text-sky-400" : "text-muted-foreground"}`} />
          </Button>
          <Button variant="ghost" size="sm" className="h-10 w-10 p-0" disabled={flagPending} aria-label={monitor.isFavorite ? `Remove ${monitor.name} from favorites` : `Add ${monitor.name} to favorites`} onClick={() => onToggleFlag(monitor, "isFavorite")}>
            <Star className={`size-4 ${monitor.isFavorite ? "fill-amber-400 text-amber-500" : "text-muted-foreground"}`} />
          </Button>
          <Button variant="ghost" size="sm" className="h-10 w-10 p-0" disabled={flagPending} aria-label={monitor.isCritical ? `Remove critical flag from ${monitor.name}` : `Mark ${monitor.name} as critical`} onClick={() => onToggleFlag(monitor, "isCritical")}>
            <Flag className={`size-4 ${monitor.isCritical ? "fill-rose-500 text-rose-500" : "text-muted-foreground"}`} />
          </Button>
          {onDuplicate ? (
            <Button variant="ghost" size="sm" className="h-10 w-10 p-0" aria-label={`Duplicate ${monitor.name}`} onClick={() => onDuplicate(monitor)}>
              <Copy className="size-4 text-muted-foreground" />
            </Button>
          ) : null}
          <Button variant="outline" size="sm" className="h-10 px-3" onClick={() => onEdit(monitor)}>
            Edit
          </Button>
        </div>
      </div> : null}
    </div>
  );
}

function MobileMetric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 font-medium">{value}</p>
    </div>
  );
}

function LastDelivery({ monitor }: { monitor: MonitorRecord }) {
  const delivery = monitor.lastDelivery;
  if (!delivery) return <span className="text-muted-foreground">No delivery</span>;

  const label = delivery.status === "delivered" ? "Delivered"
    : delivery.status === "failed" ? "Failed"
    : delivery.status === "pending" || delivery.status === "retrying" || delivery.status === "processing" ? "Pending"
    : delivery.status;
  const tone = delivery.status === "failed" ? "text-destructive"
    : delivery.status === "delivered" ? "text-emerald-600 dark:text-emerald-400"
    : "text-muted-foreground";
  return <span className="block" title={`${delivery.kind} · ${delivery.channel} · ${formatPanelDateTime(delivery.createdAt, { dateStyle: "medium", timeStyle: "short" })}`}>
    <span className={`block truncate ${tone}`}>{label}</span>
    <span className="block truncate text-[10px] text-muted-foreground">{delivery.channel}</span>
  </span>;
}

function CheckScheduleIssue({ monitor }: { monitor: MonitorRecord }) {
  const issue = getCheckScheduleIssue(monitor);
  if (!issue) return null;
  return <p className="mt-1 text-[10px] font-medium text-amber-700 dark:text-amber-400">
    {issue === "missing" ? "Check schedule missing" : "Check overdue"}
  </p>;
}

function getRecheckUnavailableReason(monitor: MonitorRecord): string | null {
  if (!monitor.isActive) return "Enable monitor before checking";
  if (isMonitorTemporarilyPaused(monitor.pausedUntil)) return "Resume monitor before checking";
  if (monitor.verificationMode) return "Wait for failure verification";
  if (!monitor.nextCheckAt || Date.parse(monitor.nextCheckAt) <= Date.now()) return "Check already scheduled";
  return null;
}

function isSlowMonitor(monitor: MonitorRecord) {
  return (
    monitor.status === "up" &&
    typeof monitor.latencyMs === "number" &&
    typeof monitor.slowResponseThresholdMs === "number" &&
    monitor.latencyMs > monitor.slowResponseThresholdMs
  );
}

function getStatusDescription(monitor: MonitorRecord) {
  if (!monitor.isActive) return "Disabled";
  if (isMonitorTemporarilyPaused(monitor.pausedUntil)) return `Paused until ${formatPauseUntil(monitor.pausedUntil!)}`;
  if (monitor.verificationMode) return `Verification pending · ${monitor.verificationFailureCount}/${Math.max(1, monitor.retries)}`;
  if (isSlowMonitor(monitor)) return "Online but above the configured latency threshold";
  if (monitor.status === "up") return "Online";
  if (monitor.status === "down" && monitor.recoverySuccessCount > 0) {
    return `Recovering · ${monitor.recoverySuccessCount}/${Math.max(1, monitor.recoveryThreshold)} successful checks`;
  }
  if (monitor.status === "down") return monitor.statusCode ? `Offline · HTTP ${monitor.statusCode}` : "Offline";
  return "Pending first check";
}

function formatPauseUntil(value: string) {
  return formatPanelDateTime(value, { dateStyle: "medium", timeStyle: "short" });
}

// Only HTTP-based monitors receive an HTTP status; the others show their latency alone.
function usesHttpResponse(monitor: MonitorRecord) {
  return monitor.monitorType === "http" || monitor.monitorType === "keyword" || monitor.monitorType === "json";
}

function formatResponseSummary(monitor: MonitorRecord) {
  const latency = formatLatency(monitor.latencyMs);
  return usesHttpResponse(monitor) ? `HTTP ${monitor.statusCode ?? "--"} · ${latency}` : latency;
}
