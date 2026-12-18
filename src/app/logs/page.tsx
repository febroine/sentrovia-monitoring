"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, RefreshCw, Search, Trash2 } from "lucide-react";
import { LogsFiltersPanel, type LogsFilterOptions } from "@/components/logs/logs-filters-panel";
import { LogsTable } from "@/components/logs/logs-table";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { buildCsv, EXPORT_PRESETS } from "@/lib/logs/presets";
import type { LogFilters, LogPresetRecord, LogRecord } from "@/lib/logs/types";
import { showToast } from "@/lib/client-toast";
import { createLogPreset, deleteLogPreset, loadLogPresets } from "@/lib/logs/client-presets";
import { startVisiblePolling } from "@/lib/client/visible-polling";

const DEFAULT_FILTERS: LogFilters = {
  search: "",
  level: "all",
  companyQuery: "",
  monitorQuery: "",
  from: "",
  to: "",
  statusCode: "",
};

const AUTO_REFRESH_MS = 15000;

export default function LogsPage() {
  const [filters, setFilters] = useState<LogFilters>(DEFAULT_FILTERS);
  // Search text being typed; it becomes a filter after a short pause instead of on every keystroke.
  const [searchDraft, setSearchDraft] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [clearableTotal, setClearableTotal] = useState(0);
  const [canClear, setCanClear] = useState(false);
  const [options, setOptions] = useState<LogsFilterOptions>({ companies: [], monitors: [] });
  const [presets, setPresets] = useState<LogPresetRecord[]>([]);
  // The list is loading until the current filters and page have been fetched once; a manual refresh
  // shows the spinner too, while background polling does not.
  const [loadedQueryKey, setLoadedQueryKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [highlightIds, setHighlightIds] = useState<Set<string>>(new Set());
  const [presetName, setPresetName] = useState("");
  const [selectedPresetId, setSelectedPresetId] = useState("placeholder");
  const [exportPreset, setExportPreset] =
    useState<(typeof EXPORT_PRESETS)[number]["id"]>("csv-filtered");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [clearConfirmationOpen, setClearConfirmationOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const previousIdsRef = useRef<string[]>([]);
  const latestLogsRequestRef = useRef(0);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const search = params.get("search")?.trim() ?? "";
    const monitorQuery = params.get("monitorQuery")?.trim() ?? "";
    if (!search && !monitorQuery) return;
    const frameId = window.requestAnimationFrame(() => setFilters((current) => ({ ...current, search, monitorQuery })));
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  const loadPresets = useCallback(async () => {
    try {
      setPresets(await loadLogPresets());
      setPresetError(null);
    } catch (caughtError) {
      setPresetError(caughtError instanceof Error ? caughtError.message : "Unable to load log presets.");
    }
  }, []);

  const queryKey = buildLogsQueryKey(filters, page, pageSize);
  const loading = refreshing || loadedQueryKey !== queryKey;

  const loadLogs = useCallback(async (mode: "load" | "refresh" | "poll" = "load") => {
    const requestId = ++latestLogsRequestRef.current;
    const requestKey = buildLogsQueryKey(filters, page, pageSize);

    try {
      const response = await fetch(`/api/logs?${buildLogsSearchParams(filters, page, pageSize).toString()}`, { cache: "no-store" });
      const data = (await response.json().catch(() => ({}))) as {
        message?: string;
        logs?: LogRecord[];
        filters?: LogsFilterOptions;
        pagination?: { total: number; clearableTotal: number; page: number; pageSize: number };
        canClear?: boolean;
      };

      if (!response.ok) {
        throw new Error(data.message ?? "Unable to load logs.");
      }
      if (requestId !== latestLogsRequestRef.current) {
        return;
      }

      const nextLogs = data.logs ?? [];
      const previousIds = new Set(previousIdsRef.current);
      const incomingIds = nextLogs.map((log) => log.id);
      const newIds = incomingIds.filter((id) => !previousIds.has(id));

      previousIdsRef.current = incomingIds;
      setLogs(nextLogs);
      setOptions(data.filters ?? { companies: [], monitors: [] });
      setTotal(data.pagination?.total ?? 0);
      setClearableTotal(data.pagination?.clearableTotal ?? 0);
      setCanClear(data.canClear === true);
      setError(null);

      if (newIds.length > 0 && mode === "poll") {
        setHighlightIds(new Set(newIds));
        window.setTimeout(() => setHighlightIds(new Set()), 4000);
      }
    } catch (caughtError) {
      if (requestId === latestLogsRequestRef.current) {
        setError(caughtError instanceof Error ? caughtError.message : "Unable to load logs.");
      }
    } finally {
      if (requestId === latestLogsRequestRef.current) {
        setRefreshing(false);
        setLoadedQueryKey(requestKey);
      }
    }
  }, [filters, page, pageSize]);

  // A refresh the user asked for (or one after clearing) shows the spinner even though the query is unchanged.
  const refreshLogs = useCallback(async () => {
    setRefreshing(true);
    await loadLogs("refresh");
  }, [loadLogs]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the loader sets state only after its request resolves; the rule counts async callbacks as synchronous.
    void Promise.all([loadLogs(), loadPresets()]);
  }, [loadLogs, loadPresets]);

  useEffect(() => {
    return startVisiblePolling(() => void loadLogs("poll"), AUTO_REFRESH_MS);
  }, [loadLogs]);

  async function clearAllLogs() {
    if (clearing) return;
    setClearing(true);

    try {
      const response = await fetch("/api/logs", { method: "DELETE" });
      const data = (await response.json().catch(() => ({}))) as { message?: string };

      if (!response.ok) {
        throw new Error(data.message ?? "Unable to clear logs.");
      }

      setSelectedIds(new Set());
      setClearConfirmationOpen(false);
      if (page === 1) {
        await refreshLogs();
      } else {
        setPage(1);
      }
      showToast("Event logs cleared.", "success");
    } catch (caughtError) {
      const message = caughtError instanceof Error ? caughtError.message : "Unable to clear logs.";
      setError(message);
      showToast(message, "error");
    } finally {
      setClearing(false);
    }
  }

  async function savePreset() {
    if (!presetName.trim()) {
      return;
    }

    try {
      setPresets(await createLogPreset(presetName, filters));
      setPresetName("");
      setPresetError(null);
    } catch (caughtError) {
      setPresetError(caughtError instanceof Error ? caughtError.message : "Unable to save the preset.");
    }
  }

  async function removePreset(presetId: string) {
    try {
      setPresets(await deleteLogPreset(presetId));
      if (selectedPresetId === presetId) {
        setSelectedPresetId("placeholder");
      }
      setPresetError(null);
    } catch (caughtError) {
      setPresetError(caughtError instanceof Error ? caughtError.message : "Unable to delete the preset.");
    }
  }

  function applyPreset(presetId: string) {
    const preset = presets.find((item) => item.id === presetId);
    if (!preset) {
      return;
    }

    setFilters(preset.filters);
    setSelectedPresetId(presetId);
    setSelectedIds(new Set());
    setPage(1);
  }

  useEffect(() => {
    if (searchDraft === null) return;
    const timer = window.setTimeout(() => {
      setFilters((current) => ({ ...current, search: searchDraft }));
      setSelectedIds(new Set());
      setPage(1);
      setSearchDraft(null);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchDraft]);

  function updateFilter<K extends keyof LogFilters>(key: K, value: LogFilters[K]) {
    setFilters((current) => ({ ...current, [key]: value }));
    setSelectedIds(new Set());
    setPage(1);
  }

  function resetFilters() {
    setFilters(DEFAULT_FILTERS);
    setSelectedIds(new Set());
    setPage(1);
  }

  function toggleSelect(id: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function toggleVisibleSelection(ids: string[]) {
    const allSelected = ids.length > 0 && ids.every((id) => selectedIds.has(id));
    setSelectedIds((current) => {
      if (allSelected) {
        const next = new Set(current);
        ids.forEach((id) => next.delete(id));
        return next;
      }

      return new Set([...current, ...ids]);
    });
  }

  function exportLogs(preset: (typeof EXPORT_PRESETS)[number]["id"]) {
    const rows = preset.endsWith("selected") ? logs.filter((log) => selectedIds.has(log.id)) : logs;
    if (rows.length === 0) {
      return;
    }

    const payload = preset.startsWith("json") ? JSON.stringify(rows, null, 2) : buildCsv(rows);
    const blob = new Blob([payload], {
      type: preset.startsWith("json") ? "application/json;charset=utf-8" : "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    const scope = preset.endsWith("selected") ? "selected_rows" : "current_page";
    anchor.download = `logs_${scope}.${preset.startsWith("json") ? "json" : "csv"}`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div>
          <h1 className="mb-1 text-2xl font-semibold tracking-tight">Event logs</h1>
          <p className="text-sm text-muted-foreground">
            Worker checks, delivery attempts, and system events.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 xl:justify-end">
          <Select
            value={exportPreset}
            onValueChange={(value) => setExportPreset(value as (typeof EXPORT_PRESETS)[number]["id"])}
          >
            <SelectTrigger className="w-[220px]">
              <SelectValue placeholder="Export preset" />
            </SelectTrigger>
            <SelectContent>
              {EXPORT_PRESETS.map((preset) => (
                <SelectItem key={preset.id} value={preset.id}>
                  {preset.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            onClick={() => exportLogs(exportPreset)}
            disabled={loading || (exportPreset.endsWith("selected")
              ? !logs.some((log) => selectedIds.has(log.id))
              : logs.length === 0)}
          >
            <Download data-icon="inline-start" className="h-4 w-4" />
            Export
          </Button>
          <Button variant="outline" size="icon" aria-label="Refresh event logs" title="Refresh" onClick={() => void refreshLogs()} disabled={loading}>
            <RefreshCw className={loading ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
          </Button>
          {canClear ? (
            <Button variant="outline" className="text-destructive hover:text-destructive" onClick={() => setClearConfirmationOpen(true)} disabled={clearableTotal === 0}>
              <Trash2 data-icon="inline-start" className="h-4 w-4" />
              Clear logs
            </Button>
          ) : null}
        </div>
      </header>

      {error ? <AlertBanner message={error} /> : null}
      {presetError ? <AlertBanner message={presetError} /> : null}

      <div className="relative">
        <Search className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
        <Input
          value={searchDraft ?? filters.search}
          onChange={(event) => setSearchDraft(event.target.value)}
          placeholder="Search event logs"
          aria-label="Search event logs"
          className="h-9 pl-9"
        />
      </div>

      <LogsFiltersPanel
        filters={filters}
        filtersOpen={filtersOpen}
        presets={presets}
        presetName={presetName}
        selectedPresetId={selectedPresetId}
        options={options}
        onToggleOpen={() => setFiltersOpen((current) => !current)}
        onUpdateFilter={updateFilter}
        onResetFilters={resetFilters}
        onSavePresetName={setPresetName}
        onApplyPreset={applyPreset}
        onRemovePreset={removePreset}
        onSavePreset={() => void savePreset()}
      />

      {selectedIds.size > 0 ? (
        <div className="flex items-center justify-between rounded-md bg-primary/10 px-4 py-3">
          <div>
            <p className="text-sm font-medium">{selectedIds.size} log selected</p>
          </div>
          <Button variant="outline" size="sm" onClick={() => setSelectedIds(new Set())}>
            Clear selection
          </Button>
        </div>
      ) : null}

      <LogsTable
        logs={logs}
        total={total}
        loading={loading}
        loadFailed={Boolean(error)}
        selectedIds={selectedIds}
        highlightIds={highlightIds}
        page={page}
        pageSize={pageSize}
        hasActiveFilters={Object.values(filters).some((value) => Boolean(value) && value !== "all")}
        onToggleSelect={toggleSelect}
        onToggleAll={toggleVisibleSelection}
        onPageChange={(value) => {
          setSelectedIds(new Set());
          setPage(value);
        }}
        onPageSizeChange={(value) => {
          setSelectedIds(new Set());
          setPageSize(value);
          setPage(1);
        }}
        emptyAction={
          <Button variant="outline" size="sm" onClick={resetFilters}>
            Reset log filters
          </Button>
        }
      />

      <Dialog open={clearConfirmationOpen} onOpenChange={setClearConfirmationOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Clear event logs?</DialogTitle>
            <DialogDescription>
              This permanently removes {clearableTotal.toLocaleString("en-GB")} stored event log records from this workspace. Current healthy monitor summaries remain.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setClearConfirmationOpen(false)} disabled={clearing}>Cancel</Button>
            <Button variant="destructive" onClick={() => void clearAllLogs()} disabled={clearing}>
              {clearing ? "Clearing…" : "Clear logs"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function getLocalCalendarBoundaryOffset(value: string, dayOffset = 0) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day + dayOffset).getTimezoneOffset();
}

function AlertBanner({ message }: { message: string }) {
  return (
    <div className="rounded-md bg-destructive/10 px-4 py-3 text-sm text-destructive">
      {message}
    </div>
  );
}

function buildLogsQueryKey(filters: LogFilters, page: number, pageSize: number) {
  return JSON.stringify([filters, page, pageSize]);
}

function buildLogsSearchParams(filters: LogFilters, page: number, pageSize: number) {
  const params = new URLSearchParams();
  Object.entries(filters).forEach(([key, value]) => {
    if (value && value !== "all") {
      params.set(key, value);
    }
  });
  params.set("page", String(page));
  params.set("pageSize", String(pageSize));
  params.set("timezoneOffsetMinutes", String(new Date().getTimezoneOffset()));
  if (filters.from) {
    params.set("fromTimezoneOffsetMinutes", String(getLocalCalendarBoundaryOffset(filters.from)));
  }
  if (filters.to) {
    params.set("toExclusiveTimezoneOffsetMinutes", String(getLocalCalendarBoundaryOffset(filters.to, 1)));
  }
  return params;
}
