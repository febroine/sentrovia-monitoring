"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { showToast, type ToastTone } from "@/lib/client-toast";
import { subscribeToMonitorHistoryReset } from "@/lib/client/monitor-history-events";
import type { CompanyRecord } from "@/lib/companies/types";
import type { GeneratedReport, ReportScheduleRecord } from "@/lib/reports/types";
import {
  createReportSchedule,
  deleteReportSchedule,
  duplicateReportSchedule,
  exportReportPreview,
  generateReportPreview,
  loadReportSchedule,
  sendReportPreview,
  updateReportScheduleFromDraft,
  sendScheduledReport,
  toggleReportSchedule,
} from "@/components/reports/reports-page-actions";
import {
  buildScheduleName,
  EMPTY_REPORT_DRAFT,
  EMPTY_SCHEDULE_DRAFT,
  filterSchedules,
  parseRecipients,
  type DeliveryResult,
  type DraftReport,
  type DraftSchedule,
  type ReportsTab,
  type ScheduleFilter,
} from "@/components/reports/reports-page-model";

type Setter<T> = Dispatch<SetStateAction<T>>;
type Notice = { text: string; tone: ToastTone } | null;
type ReportsResponse = { schedules?: ReportScheduleRecord[]; message?: string };

function useReportNotice() {
  const [message, setMessage] = useState<Notice>(null);
  const notify = useCallback((text: string, tone: ToastTone) => {
    setMessage({ text, tone });
    showToast(text, tone);
  }, []);
  return { message, notify, setMessage };
}

function useReportsCatalog(setMessage: Setter<Notice>) {
  const [companies, setCompanies] = useState<CompanyRecord[]>([]);
  const [schedules, setSchedules] = useState<ReportScheduleRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const refreshPage = useCallback(async (options: { clearMessage?: boolean } = {}) => {
    setLoading(true);
    try {
      const [reportsResponse, companiesResponse] = await Promise.all([
        fetch("/api/reports", { cache: "no-store" }),
        fetch("/api/companies", { cache: "no-store" }),
      ]);
      const reportsData = (await reportsResponse.json().catch(() => ({}))) as ReportsResponse;
      const companiesData = (await companiesResponse.json().catch(() => ({}))) as { companies?: CompanyRecord[]; message?: string };
      if (!reportsResponse.ok) throw new Error(reportsData.message ?? "Unable to load report schedules.");
      if (!companiesResponse.ok) throw new Error(companiesData.message ?? "Unable to load companies.");
      setSchedules(reportsData.schedules ?? []);
      setCompanies(companiesData.companies ?? []);
      if (options.clearMessage !== false) setMessage(null);
    } catch (error) {
      const text = error instanceof Error ? error.message : "Unable to load reports.";
      setMessage({ text, tone: "error" });
      showToast(text, "error");
    } finally {
      setLoading(false);
    }
  }, [setMessage]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first load on mount: the loading flag already starts true, and the rest of the state is set after the request resolves.
    void refreshPage();
  }, [refreshPage]);
  return { companies, loading, refreshPage, schedules, setSchedules };
}

function useReportsActiveTab() {
  const [activeTab, setActiveTab] = useState<ReportsTab>("analytics");
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const mode = params.get("mode");
    if (mode !== "analytics" && mode !== "schedules" && mode !== "preview") return;
    const frameId = window.requestAnimationFrame(() => setActiveTab(mode));
    return () => window.cancelAnimationFrame(frameId);
  }, []);
  return { activeTab, setActiveTab };
}

function useScheduleWorkspace(companies: CompanyRecord[], schedules: ReportScheduleRecord[]) {
  const [scheduleDraft, setScheduleDraftState] = useState<DraftSchedule>(EMPTY_SCHEDULE_DRAFT);
  const [scheduleSearch, setScheduleSearch] = useState("");
  const [scheduleFilter, setScheduleFilter] = useState<ScheduleFilter>("all");
  const [scheduleToDelete, setScheduleToDelete] = useState<ReportScheduleRecord | null>(null);
  // The schedule the builder is editing; null when it creates a new one.
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const filteredSchedules = useMemo(
    () => filterSchedules(schedules, scheduleSearch, scheduleFilter),
    [scheduleFilter, scheduleSearch, schedules]
  );
  const activeSchedules = useMemo(
    () => schedules.filter((schedule) => schedule.isActive)
      .sort((left, right) => new Date(left.nextRunAt).getTime() - new Date(right.nextRunAt).getTime()),
    [schedules]
  );
  const setScheduleDraft = useCallback<Setter<DraftSchedule>>((update) => {
    setScheduleDraftState((current) => {
      const next = typeof update === "function" ? update(current) : update;
      const namingScopeChanged = next.scope !== current.scope
        || next.cadence !== current.cadence
        || next.companyId !== current.companyId;
      return namingScopeChanged
        ? { ...next, name: buildScheduleName(next.scope, next.cadence, next.companyId, companies) }
        : next;
    });
  }, [companies]);
  return {
    activeSchedules, filteredSchedules, scheduleDraft, scheduleFilter, scheduleSearch, scheduleToDelete,
    setScheduleDraft, setScheduleFilter, setScheduleSearch, setScheduleToDelete,
    editingScheduleId, setEditingScheduleId,
  };
}

type ReportsActionContext = {
  activeTab: ReturnType<typeof useReportsActiveTab>;
  catalog: ReturnType<typeof useReportsCatalog>;
  notify: (message: string, tone: ToastTone) => void;
  preview: GeneratedReport | null;
  schedule: ReturnType<typeof useScheduleWorkspace>;
  setLastDeliveryResult: Setter<DeliveryResult | null>;
  setSaving: Setter<boolean>;
};

function buildReportsPageActions(context: ReportsActionContext) {
  const base = { notify: context.notify, setSaving: context.setSaving };
  const scheduleRuntime = { ...base, setSchedules: context.catalog.setSchedules };
  return {
    createSchedule: () => context.schedule.editingScheduleId
      ? updateReportScheduleFromDraft(context.schedule.editingScheduleId, context.schedule.scheduleDraft, {
        ...scheduleRuntime,
        setScheduleDraft: context.schedule.setScheduleDraft,
        setEditingScheduleId: context.schedule.setEditingScheduleId,
      })
      : createReportSchedule(context.schedule.scheduleDraft, {
        ...scheduleRuntime,
        setActiveTab: context.activeTab.setActiveTab,
        setScheduleDraft: context.schedule.setScheduleDraft,
      }),
    deleteSchedule: (id: string) => deleteReportSchedule(id, scheduleRuntime),
    duplicateSchedule: (item: ReportScheduleRecord) => duplicateReportSchedule(item, scheduleRuntime),
    exportPreviewHtml: () => exportReportPreview(context.preview),
    loadScheduleIntoBuilder: (item: ReportScheduleRecord) => loadReportSchedule(
      item,
      context.schedule.setScheduleDraft,
      context.activeTab.setActiveTab,
      context.schedule.setEditingScheduleId
    ),
    sendScheduleNow: (id: string) => sendScheduledReport(id, {
      ...scheduleRuntime,
      refreshPage: context.catalog.refreshPage,
      setLastDeliveryResult: context.setLastDeliveryResult,
    }),
    toggleSchedule: (item: ReportScheduleRecord) => toggleReportSchedule(item, scheduleRuntime),
  };
}

export function useReportsPageState() {
  const notice = useReportNotice();
  const catalog = useReportsCatalog(notice.setMessage);
  const activeTab = useReportsActiveTab();
  const schedule = useScheduleWorkspace(catalog.companies, catalog.schedules);
  const [previewDraft, setPreviewDraftState] = useState<DraftReport>(EMPTY_REPORT_DRAFT);
  const [preview, setPreview] = useState<GeneratedReport | null>(null);
  const [lastDeliveryResult, setLastDeliveryResult] = useState<DeliveryResult | null>(null);
  const [saving, setSaving] = useState(false);
  const previewRequestVersion = useRef(0);
  const setPreviewDraft: Setter<DraftReport> = (value) => {
    previewRequestVersion.current += 1;
    setPreview(null);
    setLastDeliveryResult(null);
    setPreviewDraftState(value);
  };
  const generatePreview = () => {
    const requestVersion = ++previewRequestVersion.current;
    return generateReportPreview(previewDraft, {
      isCurrent: () => requestVersion === previewRequestVersion.current,
      notify: notice.notify,
      setLastDeliveryResult,
      setPreview,
      setSaving,
    });
  };
  const sendPreviewNow = () => {
    const requestVersion = ++previewRequestVersion.current;
    return sendReportPreview(previewDraft, {
      isCurrent: () => requestVersion === previewRequestVersion.current,
      notify: notice.notify,
      setLastDeliveryResult,
      setPreview,
      setSaving,
    });
  };
  useEffect(() => subscribeToMonitorHistoryReset(() => {
    previewRequestVersion.current += 1;
    setPreview(null);
    setLastDeliveryResult(null);
  }), []);
  const actions = buildReportsPageActions({
    activeTab, catalog, notify: notice.notify, preview, schedule,
    setLastDeliveryResult, setSaving,
  });
  return {
    ...actions,
    ...schedule,
    activeTab: activeTab.activeTab,
    companies: catalog.companies,
    generatePreview,
    lastDeliveryResult,
    loading: catalog.loading,
    message: notice.message,
    preview,
    previewDraft,
    previewNeedsCompany: previewDraft.scope === "company" && !previewDraft.companyId,
    previewNeedsPeriod: previewDraft.periodRange === "custom" && (
      !previewDraft.periodStartedAt
      || !previewDraft.periodEndedAt
      || previewDraft.periodStartedAt > previewDraft.periodEndedAt
    ),
    previewRecipients: parseRecipients(previewDraft.recipients),
    saving,
    sendPreviewNow,
    scheduleNeedsCompany: schedule.scheduleDraft.scope === "company" && !schedule.scheduleDraft.companyId,
    scheduleRecipients: parseRecipients(schedule.scheduleDraft.recipients),
    schedules: catalog.schedules,
    setActiveTab: activeTab.setActiveTab,
    setLastDeliveryResult,
    setPreview,
    setPreviewDraft,
  };
}
