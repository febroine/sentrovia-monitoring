import crypto from "node:crypto";
import { and, asc, desc, eq, exists, gt, gte, inArray, isNull, lt, lte, ne, or, sql, type AnyColumn } from "drizzle-orm";
import { AuthError } from "@/lib/auth/errors";
import { getCompanyById } from "@/lib/companies/service";
import { buildReportComparison, previousReportPeriod } from "@/lib/reports/comparison";
import { db } from "@/lib/db";
import { companies, monitorChecks, monitorEvents, monitorOutages, monitors, reportSchedules } from "@/lib/db/schema";
import { sendEmailDelivery } from "@/lib/delivery/service";
import { estimateReportCheckCoverage } from "@/lib/monitors/check-coverage";
import { sanitizeMonitorUrlForDisplay } from "@/lib/monitors/targets";
import { calculateMonitorReportDurationMs, calculateTimeUptimePct, summarizeOutages, type OutageMetrics } from "@/lib/outages/metrics";
import {
  buildReportAttachments,
  buildReportMessage,
  type ReportDeliveryOptions,
} from "@/lib/reports/message";
import { getSettings } from "@/lib/settings/service";
import type {
  GeneratedReport,
  ReportCadence,
  ReportLatencyPhase,
  ReportLatencyPhases,
  ReportPreviewInput,
  ReportScheduleInput,
  ReportScheduleRecord,
  ReportScheduleStatus,
  ReportTemplateVariant,
} from "@/lib/reports/types";
import { requireWorkspaceIdForUser } from "@/lib/workspaces/ownership";

const REPORT_PREVIEW_LIMIT = 12;
const RECENT_FAILURE_LIMIT = 8;
const DEFAULT_FIRST_RUN_DELAY_MS = 60 * 60 * 1000;
const REPORT_CLAIM_LEASE_MS = 15 * 60 * 1000;
const DUE_REPORT_BATCH_SIZE = 5;
const DEFAULT_REPORT_TEMPLATE: ReportTemplateVariant = "operations";
const REPORT_DAY_MS = 24 * 60 * 60 * 1000;

function reportOwnershipCondition(userId: string, workspaceId?: string) {
  return workspaceId
    ? eq(reportSchedules.workspaceId, workspaceId)
    : eq(reportSchedules.userId, userId);
}

function companyOwnershipCondition(userId: string, workspaceId?: string) {
  return workspaceId ? eq(companies.workspaceId, workspaceId) : eq(companies.userId, userId);
}

function monitorOwnershipCondition(userId: string, workspaceId?: string) {
  return workspaceId ? eq(monitors.workspaceId, workspaceId) : eq(monitors.userId, userId);
}

function checkOwnershipCondition(userId: string, workspaceId?: string) {
  return workspaceId
    ? eq(monitorChecks.workspaceId, workspaceId)
    : eq(monitorChecks.userId, userId);
}

function eventOwnershipCondition(userId: string, workspaceId?: string) {
  return workspaceId
    ? eq(monitorEvents.workspaceId, workspaceId)
    : eq(monitorEvents.userId, userId);
}

function outageOwnershipCondition(userId: string, workspaceId?: string) {
  return workspaceId
    ? eq(monitorOutages.workspaceId, workspaceId)
    : eq(monitorOutages.userId, userId);
}

function companySubject(userId: string, workspaceId?: string) {
  return workspaceId ? { userId, workspaceId } : userId;
}

type ReportCheckAggregate = {
  monitorId: string;
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  pendingChecks: number;
  latencySamples: number;
  averageLatencyMs: number;
  p95LatencyMs: number;
  lastFailureAt: Date | null;
  phases: ReportLatencyPhases | null;
};
type ReportCheckSummary = Omit<ReportCheckAggregate, "monitorId" | "lastFailureAt" | "phases">;
type ReportDailyMetric = {
  date: string;
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  latencySamples: number;
  averageLatencyMs: number | null;
  p95LatencyMs: number | null;
};

const DEFAULT_REPORT_DELIVERY_OPTIONS: ReportDeliveryOptions = {
  deliveryDetailLevel: "standard",
  includeOutageSummary: true,
  includeMonitorBreakdown: true,
  emailSubjectTemplate: null,
  emailIntroTemplate: null,
};

export async function listReportSchedules(
  userId: string,
  workspaceId?: string
): Promise<ReportScheduleRecord[]> {
  const rows = await db
    .select()
    .from(reportSchedules)
    .where(reportOwnershipCondition(userId, workspaceId))
    .orderBy(desc(reportSchedules.createdAt));

  const companyIds = Array.from(new Set(rows.map((row) => row.companyId).filter(Boolean))) as string[];
  const companyRows =
    companyIds.length === 0
      ? []
      : await db
          .select({ id: companies.id, name: companies.name })
          .from(companies)
          .where(and(
            companyOwnershipCondition(userId, workspaceId),
            inArray(companies.id, companyIds),
            isNull(companies.deletedAt)
          ));
  const companyNameMap = new Map<string, string>();

  for (const row of companyRows) {
    companyNameMap.set(row.id, row.name);
  }

  return rows.map((row) => serializeSchedule(row, companyNameMap.get(row.companyId ?? "") ?? null));
}

export async function createReportSchedule(
  userId: string,
  input: ReportScheduleInput,
  workspaceId?: string
) {
  const resolvedCompanyId = await resolveScopedCompanyId(userId, input, workspaceId);
  const resolvedWorkspaceId = workspaceId ?? await requireWorkspaceIdForUser(userId);
  const [created] = await db
    .insert(reportSchedules)
    .values({
      workspaceId: resolvedWorkspaceId,
      userId,
      name: input.name.trim(),
      scope: input.scope,
      cadence: input.cadence,
      template: input.template ?? DEFAULT_REPORT_TEMPLATE,
      companyId: resolvedCompanyId,
      recipientEmails: normalizeEmails(input.recipientEmails),
      isActive: input.isActive,
      nextRunAt: resolveNextRunAt(input.nextRunAt),
      lastStatus: "idle",
      reportBrandName: emptyTemplateToNull(input.reportBrandName),
      ...normalizeReportDeliveryOptions(input),
    })
    .returning();

  return serializeSchedule(created, await resolveCompanyName(userId, resolvedCompanyId, workspaceId));
}

async function getReportScheduleById(userId: string, scheduleId: string, workspaceId?: string) {
  const [row] = await db
    .select()
    .from(reportSchedules)
    .where(and(eq(reportSchedules.id, scheduleId), reportOwnershipCondition(userId, workspaceId)));

  if (!row) {
    return null;
  }

  return serializeSchedule(row, await resolveCompanyName(userId, row.companyId, workspaceId));
}

export async function updateReportSchedule(
  userId: string,
  scheduleId: string,
  input: Partial<ReportScheduleInput>,
  workspaceId?: string
) {
  const [existing] = await db
    .select()
    .from(reportSchedules)
    .where(and(eq(reportSchedules.id, scheduleId), reportOwnershipCondition(userId, workspaceId)));

  if (!existing) {
    return null;
  }

  const hasNextRunAtUpdate = Object.prototype.hasOwnProperty.call(input, "nextRunAt");
  const scope = input.scope ?? (existing.scope as ReportPreviewInput["scope"]);
  const cadence = input.cadence ?? normalizeReportScheduleCadence(existing.cadence);
  const template = input.template ?? (existing.template as ReportTemplateVariant);
  const companyId = await resolveScopedCompanyId(userId, {
    scope,
    cadence,
    template,
    companyId: input.companyId ?? existing.companyId,
    name: input.name ?? existing.name,
    recipientEmails: input.recipientEmails ?? existing.recipientEmails,
    isActive: input.isActive ?? existing.isActive,
    nextRunAt: hasNextRunAtUpdate ? input.nextRunAt : existing.nextRunAt?.toISOString() ?? null,
    reportBrandName: input.reportBrandName ?? existing.reportBrandName,
  }, workspaceId);

  const [updated] = await db
    .update(reportSchedules)
    .set({
      name: input.name?.trim() ?? existing.name,
      scope,
      cadence,
      template,
      companyId,
      recipientEmails: input.recipientEmails ? normalizeEmails(input.recipientEmails) : existing.recipientEmails,
      isActive: input.isActive ?? existing.isActive,
      nextRunAt: hasNextRunAtUpdate ? resolveNextRunAt(input.nextRunAt) : existing.nextRunAt,
      reportBrandName: Object.prototype.hasOwnProperty.call(input, "reportBrandName")
        ? emptyTemplateToNull(input.reportBrandName)
        : existing.reportBrandName,
      ...normalizeReportDeliveryOptions({ ...existing, ...input }),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(reportSchedules.id, scheduleId),
        reportOwnershipCondition(userId, workspaceId),
        reportScheduleClaimAvailable(new Date())
      )
    )
    .returning();

  if (!updated) {
    const [current] = await db
      .select({ id: reportSchedules.id })
      .from(reportSchedules)
      .where(and(eq(reportSchedules.id, scheduleId), reportOwnershipCondition(userId, workspaceId)));

    if (current) {
      throw new AuthError("Wait for the current report delivery to finish before updating this schedule.", 409);
    }

    return null;
  }

  return serializeSchedule(updated, await resolveCompanyName(userId, companyId, workspaceId));
}

export async function duplicateReportSchedule(userId: string, scheduleId: string, workspaceId?: string) {
  const [existing] = await db
    .select()
    .from(reportSchedules)
    .where(and(eq(reportSchedules.id, scheduleId), reportOwnershipCondition(userId, workspaceId)));

  if (!existing) {
    return null;
  }

  const companyName = await resolveCompanyName(userId, existing.companyId, workspaceId);
  assertReportScheduleCompanyAvailable(existing.scope, companyName);

  const [created] = await db
    .insert(reportSchedules)
    .values({
      workspaceId: existing.workspaceId,
      userId,
      name: `${existing.name} Copy`,
      scope: existing.scope,
      cadence: existing.cadence,
      template: existing.template,
      companyId: existing.companyId,
      recipientEmails: existing.recipientEmails,
      isActive: false,
      nextRunAt: resolveNextRunAt(null),
      lastStatus: "idle",
      lastRunAt: null,
      lastDeliveredAt: null,
      lastErrorMessage: null,
      deliveryDetailLevel: existing.deliveryDetailLevel,
      includeOutageSummary: existing.includeOutageSummary,
      includeMonitorBreakdown: existing.includeMonitorBreakdown,
      emailSubjectTemplate: existing.emailSubjectTemplate,
      emailIntroTemplate: existing.emailIntroTemplate,
      reportBrandName: existing.reportBrandName,
    })
    .returning();

  return serializeSchedule(created, companyName);
}

export async function deleteReportSchedule(userId: string, scheduleId: string, workspaceId?: string) {
  const now = new Date();
  const [deleted] = await db
    .delete(reportSchedules)
    .where(
      and(
        eq(reportSchedules.id, scheduleId),
        reportOwnershipCondition(userId, workspaceId),
        reportScheduleClaimAvailable(now)
      )
    )
    .returning({ id: reportSchedules.id });

  if (deleted) {
    return deleted;
  }

  const [existing] = await db
    .select({ id: reportSchedules.id })
    .from(reportSchedules)
    .where(and(eq(reportSchedules.id, scheduleId), reportOwnershipCondition(userId, workspaceId)));

  if (existing) {
    throw new AuthError("Wait for the current report delivery to finish before deleting this schedule.", 409);
  }

  return null;
}

export async function generateReportPreview(
  userId: string,
  input: ReportPreviewInput,
  now = new Date(),
  workspaceId?: string
): Promise<GeneratedReport> {
  const scoped = await loadScopedReportData(userId, input, now, workspaceId);
  const workspaceName = await resolveReportBrandName(userId, input.reportBrandName, workspaceId);
  const period = resolveReportPeriod(now, input.cadence, input);
  const template = input.template ?? DEFAULT_REPORT_TEMPLATE;
  const checksByMonitor = new Map(scoped.checkAggregates.map((item) => [item.monitorId, item]));
  const currentStates = summarizeCurrentMonitorStates(scoped.monitorRows);
  const slowMonitors = buildSlowMonitorSummary(scoped.monitorRows, checksByMonitor);
  const periodEnd = new Date(Math.min(period.endedAt.getTime(), now.getTime()));
  const outagesByMonitor = summarizeOutages(scoped.outageRows, period.startedAt, periodEnd);
  const monitorBreakdown = buildMonitorBreakdown(scoped.monitorRows, checksByMonitor, outagesByMonitor, period.startedAt, periodEnd);
  const failingMonitors = buildFailingMonitorSummary(monitorBreakdown);
  const observedMs = monitorBreakdown.reduce((total, monitor) => total + monitor.observedMs, 0);
  const incompleteOutageHistory = monitorBreakdown.some(
    (monitor) => monitor.downChecks > 0 && monitor.incidentCount === 0
  );
  const uptimeDowntimeMs = monitorBreakdown.reduce(
    (total, monitor) => total + (monitor.hasUptimeData ? monitor.downtimeMs : 0),
    0
  );
  const downtimeMs = monitorBreakdown.reduce((total, monitor) => total + monitor.downtimeMs, 0);
  const incidentCount = monitorBreakdown.reduce((total, monitor) => total + monitor.incidentCount, 0);
  const { totalChecks, upChecks, downChecks, pendingChecks, latencySamples, averageLatencyMs, p95LatencyMs } = scoped.checkSummary;
  const reportMetrics = calculateReportSummaryMetrics({
    totalChecks,
    downChecks,
    latencySamples,
    averageLatencyMs,
    p95LatencyMs,
    currentlyDown: currentStates.currentlyDown,
    observedMs,
    downtimeMs: uptimeDowntimeMs,
    incompleteOutageHistory,
  });
  const comparison = buildReportComparison(period, scoped.checkSummary, scoped.previousCheckSummary);
  const checkCoverage = estimateReportCheckCoverage(period, now, scoped.monitorRows, checksByMonitor);
  const impactedMonitors = failingMonitors.length;
  const currentlyDown = currentStates.currentlyDown;
  const recentFailures = buildRecentFailures(scoped.recentFailureEvents, scoped.monitorRows);
  const recommendations = buildRecommendations({
    summary: {
      currentlyDown,
      impactedMonitors,
      p95LatencyMs: reportMetrics.p95LatencyMs,
    },
    failingMonitors,
    slowMonitors,
  });

  return {
    title: resolveReportTitle(input.cadence, input.scope, scoped.companyName, input.periodRange),
    scope: input.scope,
    cadence: input.cadence,
    template,
    companyId: scoped.companyId,
    companyName: scoped.companyName,
    monitorId: scoped.selectedMonitor?.id ?? null,
    monitorName: scoped.selectedMonitor?.name ?? null,
    workspaceName,
    brandName: workspaceName,
    templateLabel: resolveTemplateLabel(template),
    generatedAt: now.toISOString(),
    periodStartedAt: period.startedAt.toISOString(),
    periodEndedAt: period.endedAt.toISOString(),
    periodLabel: period.label,
    timeZone: period.timeZone,
    summary: {
      monitorCount: scoped.monitorRows.length,
      ...currentStates,
      totalChecks,
      upChecks,
      downChecks,
      pendingChecks,
      hasCompletedChecks: reportMetrics.hasCompletedChecks,
      hasUptimeData: reportMetrics.hasUptimeData,
      incompleteOutageHistory,
      hasLatencySamples: reportMetrics.hasLatencySamples,
      uptimePct: reportMetrics.uptimePct,
      averageLatencyMs,
      p95LatencyMs,
      failureEvents: downChecks,
      incidentCount,
      downtimeMs,
      impactedMonitors,
      failureRatePct: reportMetrics.failureRatePct,
      healthScore: reportMetrics.healthScore,
      healthStatus: reportMetrics.healthStatus,
    },
    comparison,
    checkCoverage,
    recommendations,
    statusCodes: scoped.statusCodes,
    dailyMetrics: completeDailyMetrics(scoped.dailyMetrics, period).map((metric) => ({
      ...metric,
      uptimePct: metric.totalChecks > 0 ? (metric.upChecks / metric.totalChecks) * 100 : 0,
    })),
    slowMonitors: slowMonitors.slice(0, REPORT_PREVIEW_LIMIT),
    failingMonitors: failingMonitors.slice(0, REPORT_PREVIEW_LIMIT),
    recentFailures,
    monitorBreakdown,
  };
}

export async function dispatchReportNow(
  userId: string,
  input: ReportPreviewInput,
  recipientEmails: string[],
  workspaceId?: string
) {
  const normalizedRecipients = normalizeEmails(recipientEmails);
  if (normalizedRecipients.length === 0) {
    throw new Error("At least one recipient email is required.");
  }

  const report = await generateReportPreview(userId, input, new Date(), workspaceId);
  const deliveryOptions = normalizeReportDeliveryOptions(input);
  const attachments = await buildReportAttachments(report);
  const message = buildReportMessage(report, deliveryOptions);
  const delivery = await sendEmailDelivery({
    userId,
    workspaceId,
    kind: "report",
    destinationOverride: normalizedRecipients.join(", "),
    subject: message.subject,
    textBody: message.textBody,
    htmlBody: message.htmlBody,
    attachments,
  });
  assertReportEmailDelivered(delivery);

  return {
    report,
    delivery: serializeDeliveryResult(delivery),
  };
}

export async function runDueReportSchedules(now = new Date()) {
  const dueSchedules = await db
    .select()
    .from(reportSchedules)
    .where(
      and(
        eq(reportSchedules.isActive, true),
        lte(reportSchedules.nextRunAt, now),
        reportScheduleCompanyAvailable(),
        reportScheduleClaimAvailable(now)
      )
    )
    .orderBy(asc(reportSchedules.nextRunAt))
    .limit(DUE_REPORT_BATCH_SIZE);

  for (const schedule of dueSchedules) {
    const cadence = normalizeReportScheduleCadence(schedule.cadence);
    const nextRunAt = scheduleNextRunAfter(schedule.nextRunAt, cadence, now);
    const claimedSchedule = await claimDueReportSchedule(schedule, now);
    if (!claimedSchedule) {
      continue;
    }

    try {
      await dispatchReportNow(
        claimedSchedule.userId,
        {
          scope: claimedSchedule.scope as ReportPreviewInput["scope"],
          cadence,
          template: claimedSchedule.template as ReportTemplateVariant,
          companyId: claimedSchedule.companyId,
          ...scheduleToDeliveryInput(claimedSchedule),
        },
        claimedSchedule.recipientEmails,
        claimedSchedule.workspaceId
      );

      await completeClaimedReportSchedule(claimedSchedule.id, claimedSchedule.claimToken, {
          lastRunAt: now,
          lastDeliveredAt: now,
          lastStatus: "delivered",
          lastErrorMessage: null,
          nextRunAt,
      });
    } catch (error) {
      await completeClaimedReportSchedule(claimedSchedule.id, claimedSchedule.claimToken, {
          lastRunAt: now,
          lastStatus: "failed",
          lastErrorMessage: toMessage(error),
          nextRunAt,
      });
    }
  }
}

export async function sendReportScheduleNow(
  userId: string,
  scheduleId: string,
  now = new Date(),
  workspaceId?: string
) {
  const schedule = await getReportScheduleById(userId, scheduleId, workspaceId);
  if (!schedule) {
    return null;
  }

  assertReportScheduleCompanyAvailable(schedule.scope, schedule.companyName);

  const claimedSchedule = await claimReportScheduleForManualSend(userId, scheduleId, now, workspaceId);
  if (!claimedSchedule) {
    throw new AuthError("This report schedule is already being delivered.", 409);
  }

  let result: Awaited<ReturnType<typeof dispatchReportNow>>;
  try {
    result = await dispatchReportNow(
      userId,
      {
        scope: claimedSchedule.scope as ReportPreviewInput["scope"],
        cadence: normalizeReportScheduleCadence(claimedSchedule.cadence),
        template: claimedSchedule.template as ReportTemplateVariant,
        companyId: claimedSchedule.companyId,
        ...scheduleToDeliveryInput(claimedSchedule),
      },
      claimedSchedule.recipientEmails,
      claimedSchedule.workspaceId
    );
  } catch (error) {
    const updatedSchedule = await completeManualReportSchedule(userId, claimedSchedule, {
      lastRunAt: now,
      lastStatus: "failed",
      lastErrorMessage: toMessage(error),
    }, workspaceId);

    return {
      report: null,
      delivery: null,
      schedule: serializeCompletedManualSchedule(updatedSchedule, schedule.companyName),
      message: toMessage(error),
    };
  }

  const updatedSchedule = await completeManualReportSchedule(userId, claimedSchedule, {
    lastRunAt: now,
    lastDeliveredAt: now,
    lastStatus: "delivered",
    lastErrorMessage: null,
  }, workspaceId);

  return {
    ...result,
    schedule: serializeCompletedManualSchedule(updatedSchedule, schedule.companyName),
  };
}

export function assertReportScheduleCompanyAvailable(scope: string, companyName: string | null) {
  if (scope === "company" && !companyName) {
    throw new AuthError("The company assigned to this report schedule is unavailable.", 409);
  }
}

async function loadScopedReportData(
  userId: string,
  input: ReportPreviewInput,
  now: Date,
  workspaceId?: string
) {
  const period = resolveReportPeriod(now, input.cadence, input);
  const company =
    input.scope === "company" && input.companyId
      ? await getCompanyById(companySubject(userId, workspaceId), input.companyId)
      : null;

  if (input.scope === "company" && !company) {
    throw new Error("The selected company could not be found.");
  }

  const monitorRows = await db
    .select({
      id: monitors.id,
      name: monitors.name,
      url: monitors.url,
      status: monitors.status,
      statusCode: monitors.statusCode,
      companyId: monitors.companyId,
      company: monitors.company,
      companyName: companies.name,
      tags: monitors.tags,
      lastCheckedAt: monitors.lastCheckedAt,
      nextCheckAt: monitors.nextCheckAt,
      lastErrorMessage: monitors.lastErrorMessage,
      pausedUntil: monitors.pausedUntil,
      createdAt: monitors.createdAt,
      intervalValue: monitors.intervalValue,
      intervalUnit: monitors.intervalUnit,
      monitorType: monitors.monitorType,
    })
    .from(monitors)
    .leftJoin(companies, eq(monitors.companyId, companies.id))
    .where(
      input.scope === "company" && company
        ? and(
            monitorOwnershipCondition(userId, workspaceId),
            eq(monitors.companyId, company.id),
            eq(monitors.isActive, true),
            isNull(monitors.deletedAt)
          )
        : and(
            monitorOwnershipCondition(userId, workspaceId),
            eq(monitors.isActive, true),
            isNull(monitors.deletedAt)
          )
    )
    .orderBy(asc(monitors.name));

  const normalizedMonitorRows = monitorRows.map((monitor) => ({
    ...monitor,
    status: normalizeReportStatus(monitor.status),
    temporarilyPaused: Boolean(monitor.pausedUntil && monitor.pausedUntil > now),
  }));
  const reportMonitorRows = normalizedMonitorRows.filter((monitor) => !isReportMonitorExcluded(monitor, input));
  const requestedMonitorIds = Array.from(new Set([
    ...(input.monitorIds ?? []),
    ...(input.monitorId ? [input.monitorId] : []),
  ]));
  const requestedMonitorIdSet = new Set(requestedMonitorIds);
  const availableMonitorIds = new Set(normalizedMonitorRows.map((monitor) => monitor.id));
  const includedMonitorIds = new Set(reportMonitorRows.map((monitor) => monitor.id));
  if (requestedMonitorIds.some((monitorId) => !availableMonitorIds.has(monitorId))) {
    throw new AuthError("One or more selected monitors could not be found in this report scope.", 404);
  }
  if (requestedMonitorIds.some((monitorId) => !includedMonitorIds.has(monitorId))) {
    throw new AuthError("One or more selected monitors are excluded by the current analytics filters.", 400);
  }

  const scopedMonitorRows = requestedMonitorIds.length > 0
    ? reportMonitorRows.filter((monitor) => requestedMonitorIdSet.has(monitor.id))
    : reportMonitorRows;
  const selectedMonitor = scopedMonitorRows.length === 1 && requestedMonitorIds.length === 1
    ? scopedMonitorRows[0]
    : undefined;
  const monitorIds = scopedMonitorRows.map((monitor) => monitor.id);

  const [reportMetrics, previousCheckSummary, outageRows] = monitorIds.length === 0
    ? [emptyReportMetrics(), emptyCheckSummary(), []]
    : await Promise.all([
        loadReportMetrics(userId, monitorIds, period, workspaceId),
        loadCheckSummaryForPeriod(userId, monitorIds, previousReportPeriod(period), workspaceId),
        db.select({
          monitorId: monitorOutages.monitorId,
          startedAt: monitorOutages.startedAt,
          resolvedAt: monitorOutages.resolvedAt,
        }).from(monitorOutages).where(and(
          outageOwnershipCondition(userId, workspaceId),
          inArray(monitorOutages.monitorId, monitorIds),
          lt(monitorOutages.startedAt, new Date(Math.min(period.endedAt.getTime(), now.getTime()))),
          or(isNull(monitorOutages.resolvedAt), gt(monitorOutages.resolvedAt, period.startedAt))
        )),
      ]);

  return {
    companyId: company?.id ?? null,
    companyName: company?.name ?? null,
    selectedMonitor: selectedMonitor ?? null,
    monitorRows: scopedMonitorRows,
    previousCheckSummary,
    outageRows,
    ...reportMetrics,
  };
}

function reportCheckSummarySelection() {
  return {
    totalChecks: sql<number>`count(*) filter (where ${monitorChecks.status} in ('up', 'down'))::integer`,
    upChecks: sql<number>`count(*) filter (where ${monitorChecks.status} = 'up')::integer`,
    downChecks: sql<number>`count(*) filter (where ${monitorChecks.status} = 'down')::integer`,
    pendingChecks: sql<number>`count(*) filter (where ${monitorChecks.status} not in ('up', 'down'))::integer`,
    latencySamples: sql<number>`count(${monitorChecks.latencyMs}) filter (where ${monitorChecks.status} in ('up', 'down'))::integer`,
    averageLatencyMs: sql<number>`coalesce(round(avg(${monitorChecks.latencyMs}) filter (where ${monitorChecks.status} in ('up', 'down'))), 0)::integer`,
    p95LatencyMs: sql<number>`coalesce(round(percentile_cont(0.95) within group (order by ${monitorChecks.latencyMs}) filter (where ${monitorChecks.status} in ('up', 'down'))), 0)::integer`,
  };
}

async function loadCheckSummaryForPeriod(
  userId: string,
  monitorIds: string[],
  period: { startedAt: Date; endedAt: Date },
  workspaceId?: string
) {
  const [row] = await db.select(reportCheckSummarySelection()).from(monitorChecks).where(and(
    checkOwnershipCondition(userId, workspaceId),
    inArray(monitorChecks.monitorId, monitorIds),
    gte(monitorChecks.createdAt, period.startedAt),
    lt(monitorChecks.createdAt, period.endedAt)
  ));
  return row ? toCheckSummary(row) : emptyCheckSummary();
}

export function isReportMonitorExcluded(
  monitor: { id: string; companyId: string | null; tags: string[] },
  input: Pick<ReportPreviewInput, "excludeMonitorIds" | "excludeTags" | "excludeCompanyIds">
) {
  if (input.excludeMonitorIds?.includes(monitor.id)) return true;
  if (monitor.companyId && input.excludeCompanyIds?.includes(monitor.companyId)) return true;
  if (!input.excludeTags?.length) return false;

  const excludedTags = new Set(input.excludeTags.map((tag) => tag.toLowerCase()));
  return monitor.tags.some((tag) => excludedTags.has(tag.toLowerCase()));
}

async function loadReportMetrics(
  userId: string,
  monitorIds: string[],
  period: { startedAt: Date; endedAt: Date; timeZone: string },
  workspaceId?: string
) {
  const checkWhere = and(
    checkOwnershipCondition(userId, workspaceId),
    inArray(monitorChecks.monitorId, monitorIds),
    gte(monitorChecks.createdAt, period.startedAt),
    lt(monitorChecks.createdAt, period.endedAt)
  );
  const failureWhere = and(
    eventOwnershipCondition(userId, workspaceId),
    inArray(monitorEvents.monitorId, monitorIds),
    eq(monitorEvents.eventType, "failure"),
    gte(monitorEvents.createdAt, period.startedAt),
    lt(monitorEvents.createdAt, period.endedAt)
  );
  const statusCodeCount = sql<number>`count(*)::integer`;
  const dailyBucket = sql<string>`to_char(${monitorChecks.createdAt} at time zone ${period.timeZone}, 'YYYY-MM-DD')`;

  const [checkAggregateRows, checkSummaryRows, recentFailureEvents, statusCodeRows, dailyMetricRows] =
    await Promise.all([
      db
        .select({
          monitorId: monitorChecks.monitorId,
          totalChecks: sql<number>`count(*) filter (where ${monitorChecks.status} in ('up', 'down'))::integer`,
          upChecks: sql<number>`count(*) filter (where ${monitorChecks.status} = 'up')::integer`,
          downChecks: sql<number>`count(*) filter (where ${monitorChecks.status} = 'down')::integer`,
          pendingChecks: sql<number>`count(*) filter (where ${monitorChecks.status} not in ('up', 'down'))::integer`,
          latencySamples: sql<number>`count(${monitorChecks.latencyMs}) filter (where ${monitorChecks.status} in ('up', 'down'))::integer`,
          averageLatencyMs: sql<number>`coalesce(round(avg(${monitorChecks.latencyMs}) filter (where ${monitorChecks.status} in ('up', 'down'))), 0)::integer`,
          p95LatencyMs: sql<number>`coalesce(round(percentile_cont(0.95) within group (order by ${monitorChecks.latencyMs}) filter (where ${monitorChecks.status} in ('up', 'down'))), 0)::integer`,
          lastFailureAt: sql<Date | null>`max(${monitorChecks.createdAt}) filter (where ${monitorChecks.status} = 'down')`,
          ...latencyPhaseSelection(),
        })
        .from(monitorChecks)
        .where(checkWhere)
        .groupBy(monitorChecks.monitorId),
      db
        .select(reportCheckSummarySelection())
        .from(monitorChecks)
        .where(checkWhere),
      db
        .select({
          monitorId: monitorEvents.monitorId,
          statusCode: monitorEvents.statusCode,
          message: monitorEvents.message,
          rcaSummary: monitorEvents.rcaSummary,
          createdAt: monitorEvents.createdAt,
        })
        .from(monitorEvents)
        .where(failureWhere)
        .orderBy(desc(monitorEvents.createdAt))
        .limit(RECENT_FAILURE_LIMIT),
      db
        .select({ statusCode: monitorChecks.statusCode, count: statusCodeCount })
        .from(monitorChecks)
        .where(and(checkWhere, sql`${monitorChecks.statusCode} is not null`))
        .groupBy(monitorChecks.statusCode)
        .orderBy(desc(statusCodeCount))
        .limit(6),
      db
        .select({
          date: dailyBucket,
          totalChecks: sql<number>`count(*) filter (where ${monitorChecks.status} in ('up', 'down'))::integer`,
          upChecks: sql<number>`count(*) filter (where ${monitorChecks.status} = 'up')::integer`,
          downChecks: sql<number>`count(*) filter (where ${monitorChecks.status} = 'down')::integer`,
          latencySamples: sql<number>`count(${monitorChecks.latencyMs}) filter (where ${monitorChecks.status} in ('up', 'down'))::integer`,
          averageLatencyMs: sql<number | null>`round(avg(${monitorChecks.latencyMs}) filter (where ${monitorChecks.status} in ('up', 'down')))::integer`,
          p95LatencyMs: sql<number | null>`round(percentile_cont(0.95) within group (order by ${monitorChecks.latencyMs}) filter (where ${monitorChecks.status} in ('up', 'down')))::integer`,
        })
        .from(monitorChecks)
        .where(checkWhere)
        .groupBy(sql`1`)
        .orderBy(sql`1`),
    ]);

  const checkAggregates = checkAggregateRows.map(toCheckAggregate);
  const summary = checkSummaryRows[0];

  return {
    checkAggregates,
    checkSummary: summary ? toCheckSummary(summary) : emptyCheckSummary(),
    recentFailureEvents,
    statusCodes: statusCodeRows.flatMap((row) =>
      typeof row.statusCode === "number" ? [{ statusCode: row.statusCode, count: Number(row.count) }] : []
    ),
    dailyMetrics: dailyMetricRows.map(toDailyMetric),
  };
}

function toDailyMetric(row: Record<keyof ReportDailyMetric, unknown>): ReportDailyMetric {
  const latencySamples = Number(row.latencySamples);
  return {
    date: String(row.date),
    totalChecks: Number(row.totalChecks),
    upChecks: Number(row.upChecks),
    downChecks: Number(row.downChecks),
    latencySamples,
    averageLatencyMs: latencySamples > 0 ? Number(row.averageLatencyMs) : null,
    p95LatencyMs: latencySamples > 0 ? Number(row.p95LatencyMs) : null,
  };
}

export function completeDailyMetrics(
  metrics: ReportDailyMetric[],
  period: { startedAt: Date; endedAt: Date; timeZone: string }
) {
  const byDate = new Map(metrics.map((metric) => [metric.date, metric]));
  const startKey = formatDateKey(period.startedAt, period.timeZone);
  const endKey = formatDateKey(new Date(period.endedAt.getTime() - 1), period.timeZone);
  const cursor = new Date(`${startKey}T00:00:00.000Z`);
  const end = new Date(`${endKey}T00:00:00.000Z`);
  const complete: ReportDailyMetric[] = [];

  while (cursor <= end && complete.length < 366) {
    const date = cursor.toISOString().slice(0, 10);
    complete.push(byDate.get(date) ?? {
      date,
      totalChecks: 0,
      upChecks: 0,
      downChecks: 0,
      latencySamples: 0,
      averageLatencyMs: null,
      p95LatencyMs: null,
    });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return complete;
}

function formatDateKey(value: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function toCheckAggregate(row: Record<Exclude<keyof ReportCheckAggregate, "phases">, unknown> & Record<string, unknown>): ReportCheckAggregate {
  return {
    monitorId: String(row.monitorId),
    totalChecks: Number(row.totalChecks),
    upChecks: Number(row.upChecks),
    downChecks: Number(row.downChecks),
    pendingChecks: Number(row.pendingChecks),
    latencySamples: Number(row.latencySamples),
    averageLatencyMs: Number(row.averageLatencyMs),
    p95LatencyMs: Number(row.p95LatencyMs),
    lastFailureAt: row.lastFailureAt instanceof Date ? row.lastFailureAt : null,
    phases: toLatencyPhases(row),
  };
}

const LATENCY_PHASE_COLUMNS: Record<ReportLatencyPhase, AnyColumn> = {
  dns: monitorChecks.dnsMs,
  connect: monitorChecks.connectMs,
  tls: monitorChecks.tlsMs,
  firstByte: monitorChecks.firstByteMs,
};
const LATENCY_PHASES = Object.keys(LATENCY_PHASE_COLUMNS) as ReportLatencyPhase[];

// Successful checks only: a failed check stops part-way and would pull the averages toward zero.
function latencyPhaseSelection() {
  const healthy = sql`${monitorChecks.status} = 'up'`;
  return {
    phaseSamples: sql<number>`count(*) filter (where ${healthy} and ${monitorChecks.firstByteMs} is not null)::integer`,
    ...Object.fromEntries(LATENCY_PHASES.flatMap((phase) => {
      const column = LATENCY_PHASE_COLUMNS[phase];
      return [
        [`${phase}AverageMs`, sql<number | null>`round(avg(${column}) filter (where ${healthy}))::integer`],
        [`${phase}P95Ms`, sql<number | null>`round(percentile_cont(0.95) within group (order by ${column}) filter (where ${healthy}))::integer`],
      ];
    })),
  };
}

function toLatencyPhases(row: Record<string, unknown>): ReportLatencyPhases | null {
  const samples = Number(row.phaseSamples ?? 0);
  if (!Number.isFinite(samples) || samples <= 0) return null;
  const read = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  return {
    samples,
    averageMs: Object.fromEntries(LATENCY_PHASES.map((phase) => [phase, read(row[`${phase}AverageMs`])])) as ReportLatencyPhases["averageMs"],
    p95Ms: Object.fromEntries(LATENCY_PHASES.map((phase) => [phase, read(row[`${phase}P95Ms`])])) as ReportLatencyPhases["p95Ms"],
  };
}

function toCheckSummary(row: Record<keyof ReportCheckSummary, unknown>): ReportCheckSummary {
  return {
    totalChecks: Number(row.totalChecks),
    upChecks: Number(row.upChecks),
    downChecks: Number(row.downChecks),
    pendingChecks: Number(row.pendingChecks),
    latencySamples: Number(row.latencySamples),
    averageLatencyMs: Number(row.averageLatencyMs),
    p95LatencyMs: Number(row.p95LatencyMs),
  };
}

function emptyCheckSummary() {
  return { totalChecks: 0, upChecks: 0, downChecks: 0, pendingChecks: 0, latencySamples: 0, averageLatencyMs: 0, p95LatencyMs: 0 };
}

function emptyReportMetrics() {
  return {
    checkAggregates: [] as ReportCheckAggregate[],
    checkSummary: emptyCheckSummary(),
    recentFailureEvents: [],
    statusCodes: [],
    dailyMetrics: [],
  };
}

export function resolveReportPeriod(
  now: Date,
  cadence: ReportCadence = "weekly",
  input: Pick<ReportPreviewInput, "periodRange" | "periodStartedAt" | "periodEndedAt" | "timeZone"> = {}
) {
  const timeZone = input.timeZone || "UTC";
  if (input.periodRange === "custom" && input.periodStartedAt && input.periodEndedAt) {
    const startedAt = new Date(input.periodStartedAt);
    const endedAt = new Date(input.periodEndedAt);
    const inclusiveEnd = new Date(endedAt.getTime() - 1);
    return {
      startedAt,
      endedAt,
      label: `${formatReportBoundary(startedAt, timeZone)} – ${formatReportBoundary(inclusiveEnd, timeZone)}`,
      timeZone,
    };
  }

  const windowDays = input.periodRange === "30d" || cadence !== "weekly" ? 30 : 7;
  return {
    startedAt: new Date(now.getTime() - windowDays * REPORT_DAY_MS),
    endedAt: now,
    label: `Last ${windowDays} days`,
    timeZone,
  };
}

function formatReportBoundary(value: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(value);
}

export function resolveReportTitle(
  cadence: ReportCadence,
  scope: ReportPreviewInput["scope"],
  companyName: string | null,
  periodRange?: ReportPreviewInput["periodRange"]
) {
  const cadenceLabel = periodRange === "custom" ? "Custom" : cadence === "weekly" ? "Weekly" : "Monthly";
  return scope === "company" ? `${cadenceLabel} ${companyName ?? "Company"} Report` : `${cadenceLabel} Workspace Report`;
}

function buildSlowMonitorSummary(
  monitorRows: Array<{
    id: string;
    name: string;
    url: string;
  }>,
  checksByMonitor: Map<string, ReportCheckAggregate>
) {
  return monitorRows
    .map((monitor) => {
      const aggregate = checksByMonitor.get(monitor.id);

      return {
        monitorId: monitor.id,
        name: monitor.name,
        url: sanitizeMonitorUrlForDisplay(monitor.url),
        averageLatencyMs: aggregate?.averageLatencyMs ?? 0,
        checks: aggregate?.latencySamples ?? 0,
        phases: aggregate?.phases ?? null,
      };
    })
    .filter((item) => item.checks > 0)
    .sort((left, right) => right.averageLatencyMs - left.averageLatencyMs);
}

function buildFailingMonitorSummary(monitorRows: GeneratedReport["monitorBreakdown"]) {
  return monitorRows
    .filter((monitor) => monitor.incidentCount > 0)
    .map((monitor) => ({
      monitorId: monitor.monitorId,
      name: monitor.name,
      url: monitor.url,
      incidentCount: monitor.incidentCount,
      downtimeMs: monitor.downtimeMs,
      lastFailureAt: monitor.lastFailureAt,
    }))
    .sort((left, right) => right.incidentCount - left.incidentCount || right.downtimeMs - left.downtimeMs);
}

export function summarizeCurrentMonitorStates(
  monitorRows: Array<{ status: string; temporarilyPaused: boolean }>
) {
  const current = monitorRows.filter((monitor) => !monitor.temporarilyPaused);
  return {
    currentlyUp: current.filter((monitor) => monitor.status === "up").length,
    currentlyDown: current.filter((monitor) => monitor.status === "down").length,
    currentlyPending: current.filter((monitor) => monitor.status === "pending").length,
    currentlyPaused: monitorRows.length - current.length,
  };
}

function buildMonitorBreakdown(
  monitorRows: Array<{
    id: string;
    name: string;
    url: string;
    company: string | null;
    companyName: string | null;
    status: string;
    statusCode: number | null;
    lastCheckedAt: Date | null;
    lastErrorMessage: string | null;
    pausedUntil: Date | null;
    temporarilyPaused: boolean;
    createdAt: Date;
  }>,
  checksByMonitor: Map<string, ReportCheckAggregate>,
  outagesByMonitor: Map<string, OutageMetrics>,
  periodStart: Date,
  periodEnd: Date
) {
  return monitorRows
    .map((monitor) => {
      const checks = checksByMonitor.get(monitor.id);
      const totalChecks = checks?.totalChecks ?? 0;
      const upChecks = checks?.upChecks ?? 0;
      const hasCompletedChecks = totalChecks > 0;
      const hasLatencySamples = (checks?.latencySamples ?? 0) > 0;
      const outage = outagesByMonitor.get(monitor.id);
      const downtimeMs = outage?.downtimeMs ?? 0;
      const hasUptimeData = (hasCompletedChecks || (outage?.incidentCount ?? 0) > 0)
        && !((checks?.downChecks ?? 0) > 0 && !outage?.incidentCount);
      const observedMs = hasUptimeData
        ? calculateMonitorReportDurationMs(periodStart, periodEnd, monitor.createdAt)
        : 0;

      return {
        monitorId: monitor.id,
        name: monitor.name,
        url: sanitizeMonitorUrlForDisplay(monitor.url),
        companyName: monitor.companyName ?? monitor.company,
        status: monitor.status,
        pausedUntil: monitor.temporarilyPaused ? monitor.pausedUntil?.toISOString() ?? null : null,
        currentStatusCode: monitor.statusCode,
        lastCheckedAt: monitor.lastCheckedAt?.toISOString() ?? null,
        lastFailureAt: checks?.lastFailureAt?.toISOString() ?? null,
        lastErrorMessage: monitor.lastErrorMessage
          ? formatFailureDetail({
              message: monitor.lastErrorMessage,
              rcaSummary: null,
              statusCode: monitor.statusCode,
            })
          : null,
        hasCompletedChecks,
        hasUptimeData: hasUptimeData && observedMs > 0,
        hasLatencySamples,
        uptimePct: calculateTimeUptimePct(observedMs, downtimeMs),
        observedMs,
        incidentCount: outage?.incidentCount ?? 0,
        downtimeMs,
        averageLatencyMs: checks?.averageLatencyMs ?? 0,
        p95LatencyMs: checks?.p95LatencyMs ?? 0,
        totalChecks,
        upChecks,
        downChecks: checks?.downChecks ?? 0,
        pendingChecks: checks?.pendingChecks ?? 0,
      };
    })
    .sort((left, right) => {
      if (right.incidentCount !== left.incidentCount) {
        return right.incidentCount - left.incidentCount;
      }
      return right.downtimeMs - left.downtimeMs;
    });
}

function buildRecentFailures(
  failureEvents: Array<{
    monitorId: string;
    statusCode: number | null;
    message: string | null;
    rcaSummary: string | null;
    createdAt: Date;
  }>,
  monitorRows: Array<{
    id: string;
    name: string;
    url: string;
  }>
) {
  const monitorLookup = new Map(monitorRows.map((monitor) => [monitor.id, monitor]));

  return failureEvents.slice(0, RECENT_FAILURE_LIMIT).map((event) => ({
    monitorId: event.monitorId,
    name: monitorLookup.get(event.monitorId)?.name ?? "Unknown monitor",
    url: sanitizeMonitorUrlForDisplay(monitorLookup.get(event.monitorId)?.url ?? "Unknown URL"),
    statusCode: event.statusCode,
    message: event.message,
    rcaSummary: event.rcaSummary,
    detail: formatFailureDetail({
      message: event.message,
      rcaSummary: event.rcaSummary,
      statusCode: event.statusCode,
    }),
    createdAt: event.createdAt.toISOString(),
  }));
}

function buildRecommendations({
  summary,
  failingMonitors,
  slowMonitors,
}: {
  summary: {
    currentlyDown: number;
    impactedMonitors: number;
    p95LatencyMs: number;
  };
  failingMonitors: Array<{ url: string; incidentCount: number }>;
  slowMonitors: Array<{ url: string; averageLatencyMs: number }>;
}) {
  const recommendations: string[] = [];

  if (summary.currentlyDown > 0) {
    recommendations.push(`${formatUrlCount(summary.currentlyDown)} currently ${summary.currentlyDown === 1 ? "is" : "are"} down. Prioritize active outages and restore service health.`);
  }

  if (summary.impactedMonitors > 0) {
    recommendations.push(`${formatUrlCount(summary.impactedMonitors)} had at least one outage in this period. Review incident timing and duration.`);
  }

  if (summary.p95LatencyMs >= 1_500) {
    recommendations.push(`P95 latency is ${summary.p95LatencyMs}ms. Investigate slow endpoints and external dependencies before they become outages.`);
  }

  const topFailing = failingMonitors[0];
  if (topFailing && topFailing.incidentCount >= 2) {
    recommendations.push(`${topFailing.url} had ${topFailing.incidentCount} separate outages in this period.`);
  }

  const topSlow = slowMonitors[0];
  if (topSlow && topSlow.averageLatencyMs >= 1_000) {
    recommendations.push(`${topSlow.url} has the highest average latency at ${topSlow.averageLatencyMs}ms.`);
  }

  if (recommendations.length === 0) {
    recommendations.push("No immediate operational action is required based on this report window.");
  }

  return recommendations.slice(0, 5);
}

function formatUrlCount(count: number) {
  return `${count} ${count === 1 ? "URL" : "URLs"}`;
}

function formatFailureDetail({
  message,
  rcaSummary,
  statusCode,
}: {
  message: string | null;
  rcaSummary: string | null;
  statusCode: number | null;
}) {
  const rawDetail = rcaSummary?.trim() || message?.trim();
  if (!rawDetail) {
    return statusCode
      ? `The URL returned HTTP ${statusCode}, but no additional error detail was recorded.`
      : "The URL failed, but no additional error detail was recorded.";
  }

  const timedOut = rawDetail.match(/connect\s+ETIMEDOUT\s+([^\s]+)/i);
  if (timedOut) {
    return `The service did not accept a TCP connection before the timeout. Target: ${timedOut[1]}. Original error: ${rawDetail}`;
  }

  const refused = rawDetail.match(/connect\s+ECONNREFUSED\s+([^\s]+)/i);
  if (refused) {
    return `The host was reachable, but the target port refused the connection. Target: ${refused[1]}. Original error: ${rawDetail}`;
  }

  if (/\b(ENOTFOUND|EAI_AGAIN)\b/i.test(rawDetail)) {
    return `DNS resolution failed for the target URL. Verify the domain name and DNS provider health. Original error: ${rawDetail}`;
  }

  if (/certificate|self[-\s]?signed|CERT_|TLS|SSL/i.test(rawDetail)) {
    return `TLS or certificate validation failed while connecting to the service. Review the certificate chain, expiry, and hostname. Original error: ${rawDetail}`;
  }

  if (statusCode && statusCode >= 500) {
    return `The service returned HTTP ${statusCode}, which usually points to an upstream application or server-side failure. Detail: ${rawDetail}`;
  }

  if (statusCode && statusCode >= 400) {
    return `The service returned HTTP ${statusCode}. Check whether the monitored endpoint now requires auth, changed route, or rejects the request. Detail: ${rawDetail}`;
  }

  return rawDetail;
}

export function calculateReportSummaryMetrics({
  totalChecks,
  downChecks,
  latencySamples,
  averageLatencyMs,
  p95LatencyMs,
  currentlyDown,
  observedMs,
  downtimeMs,
  incompleteOutageHistory,
}: {
  totalChecks: number;
  downChecks: number;
  latencySamples: number;
  averageLatencyMs: number;
  p95LatencyMs: number;
  currentlyDown: number;
  observedMs: number;
  downtimeMs: number;
  incompleteOutageHistory: boolean;
}) {
  const hasCompletedChecks = totalChecks > 0;
  const hasUptimeData = observedMs > 0 && !incompleteOutageHistory;
  const hasLatencySamples = latencySamples > 0;
  const resolvedUptimePct = calculateTimeUptimePct(observedMs, downtimeMs);
  const failureRatePct = hasCompletedChecks ? roundToTwoDecimals((downChecks / totalChecks) * 100) : 0;
  const healthScore = hasUptimeData
    ? buildHealthScore({ uptimePct: resolvedUptimePct, p95LatencyMs, currentlyDown })
    : 0;

  return {
    hasCompletedChecks,
    hasUptimeData,
    hasLatencySamples,
    uptimePct: resolvedUptimePct,
    averageLatencyMs,
    p95LatencyMs,
    failureRatePct,
    healthScore,
    healthStatus: buildHealthStatus(healthScore, hasUptimeData),
  };
}

function buildHealthScore({
  uptimePct,
  p95LatencyMs,
  currentlyDown,
}: {
  uptimePct: number;
  p95LatencyMs: number;
  currentlyDown: number;
}) {
  const latencyPenalty = Math.min(12, Math.floor(p95LatencyMs / 500));
  const downPenalty = currentlyDown * 8;

  return Math.max(0, Math.min(100, Math.round(uptimePct - latencyPenalty - downPenalty)));
}

function buildHealthStatus(score: number, hasCompletedChecks: boolean) {
  if (!hasCompletedChecks) {
    return "No data";
  }

  if (score >= 95) {
    return "Excellent";
  }

  if (score >= 85) {
    return "Stable";
  }

  if (score >= 70) {
    return "Watch";
  }

  return "Critical";
}

function resolveNextRunAt(nextRunAt: string | null | undefined) {
  return nextRunAt ? new Date(nextRunAt) : new Date(Date.now() + DEFAULT_FIRST_RUN_DELAY_MS);
}

async function resolveScopedCompanyId(
  userId: string,
  input: ReportScheduleInput,
  workspaceId?: string
) {
  if (input.scope !== "company") {
    return null;
  }

  if (!input.companyId) {
    throw new Error("A company must be selected for company reports.");
  }

  const company = await getCompanyById(companySubject(userId, workspaceId), input.companyId);
  if (!company) {
    throw new Error("The selected company could not be found.");
  }

  return company.id;
}

async function resolveCompanyName(userId: string, companyId: string | null, workspaceId?: string) {
  if (!companyId) {
    return null;
  }

  const company = await getCompanyById(companySubject(userId, workspaceId), companyId);
  return company?.name ?? null;
}

function serializeSchedule(
  row: typeof reportSchedules.$inferSelect,
  companyName: string | null
): ReportScheduleRecord {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope as ReportScheduleRecord["scope"],
    cadence: normalizeReportScheduleCadence(row.cadence),
    template: row.template as ReportTemplateVariant,
    companyId: row.companyId,
    companyName,
    recipientEmails: row.recipientEmails,
    isActive: row.isActive,
    nextRunAt: row.nextRunAt.toISOString(),
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    lastDeliveredAt: row.lastDeliveredAt?.toISOString() ?? null,
    lastStatus: normalizeReportScheduleStatus(row.lastStatus),
    lastErrorMessage: row.lastErrorMessage,
    deliveryDetailLevel: resolveDeliveryDetailLevel(row.deliveryDetailLevel),
    includeOutageSummary: row.includeOutageSummary,
    includeMonitorBreakdown: row.includeMonitorBreakdown,
    emailSubjectTemplate: row.emailSubjectTemplate,
    emailIntroTemplate: row.emailIntroTemplate,
    reportBrandName: row.reportBrandName,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function normalizeReportScheduleStatus(value: unknown): ReportScheduleStatus {
  if (value === "running" || value === "delivered" || value === "failed") {
    return value;
  }

  return value === "error" ? "failed" : "idle";
}

export function normalizeReportScheduleCadence(
  value: unknown
): Exclude<ReportCadence, "all_time"> {
  return value === "weekly" ? "weekly" : "monthly";
}

function scheduleToDeliveryInput(schedule: typeof reportSchedules.$inferSelect | ReportScheduleRecord) {
  return {
    deliveryDetailLevel: resolveDeliveryDetailLevel(schedule.deliveryDetailLevel),
    includeOutageSummary: schedule.includeOutageSummary,
    includeMonitorBreakdown: schedule.includeMonitorBreakdown,
    emailSubjectTemplate: schedule.emailSubjectTemplate,
    emailIntroTemplate: schedule.emailIntroTemplate,
    reportBrandName: schedule.reportBrandName,
  };
}

function normalizeReportDeliveryOptions(input: Partial<ReportPreviewInput> | Record<string, unknown>): ReportDeliveryOptions {
  return {
    deliveryDetailLevel: resolveDeliveryDetailLevel(input.deliveryDetailLevel),
    includeOutageSummary:
      booleanOption(input.includeOutageSummary, DEFAULT_REPORT_DELIVERY_OPTIONS.includeOutageSummary),
    includeMonitorBreakdown:
      booleanOption(input.includeMonitorBreakdown, DEFAULT_REPORT_DELIVERY_OPTIONS.includeMonitorBreakdown),
    emailSubjectTemplate: emptyTemplateToNull(input.emailSubjectTemplate),
    emailIntroTemplate: emptyTemplateToNull(input.emailIntroTemplate),
  };
}

function resolveDeliveryDetailLevel(value: unknown): ReportDeliveryOptions["deliveryDetailLevel"] {
  return value === "summary" || value === "full" ? value : "standard";
}

export function normalizeReportStatus(status: string) {
  if (status === "up" || status === "down" || status === "pending") {
    return status;
  }

  return "pending";
}

function emptyTemplateToNull(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function booleanOption(value: unknown, fallback: boolean) {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeEmails(recipientEmails: string[]) {
  return Array.from(new Set(recipientEmails.map((email) => email.trim().toLowerCase()).filter(Boolean)));
}

function resolveTemplateLabel(template: ReportTemplateVariant) {
  if (template === "executive") {
    return "Executive Summary";
  }

  if (template === "client") {
    return "Client Report";
  }

  return "Operations Report";
}

function roundToTwoDecimals(value: number) {
  return Math.round(value * 100) / 100;
}

export function scheduleNextRunAfter(currentRunAt: Date, cadence: ReportCadence, after: Date) {
  const nextRunAt = new Date(currentRunAt);
  const monthlyAnchorDay = currentRunAt.getUTCDate();
  const staysAtMonthEnd = isLastDayOfUtcMonth(currentRunAt);

  while (nextRunAt <= after) {
    if (cadence === "weekly") {
      nextRunAt.setUTCDate(nextRunAt.getUTCDate() + 7);
    } else {
      advanceOneMonthClamped(nextRunAt, monthlyAnchorDay, staysAtMonthEnd);
    }
  }

  return nextRunAt;
}

async function claimDueReportSchedule(
  schedule: typeof reportSchedules.$inferSelect,
  now: Date
) {
  const claimToken = crypto.randomUUID();
  const [claimed] = await db
    .update(reportSchedules)
    .set({
      lastRunAt: now,
      lastStatus: "running",
      claimToken,
      claimExpiresAt: new Date(now.getTime() + REPORT_CLAIM_LEASE_MS),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(reportSchedules.id, schedule.id),
        eq(reportSchedules.isActive, true),
        eq(reportSchedules.nextRunAt, schedule.nextRunAt),
        reportScheduleCompanyAvailable(),
        reportScheduleClaimAvailable(now)
      )
    )
    .returning();

  return claimed ?? null;
}

async function claimReportScheduleForManualSend(
  userId: string,
  scheduleId: string,
  now: Date,
  workspaceId?: string
) {
  const claimToken = crypto.randomUUID();
  const [claimed] = await db
    .update(reportSchedules)
    .set({
      lastRunAt: now,
      lastStatus: "running",
      lastErrorMessage: null,
      claimToken,
      claimExpiresAt: new Date(now.getTime() + REPORT_CLAIM_LEASE_MS),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(reportSchedules.id, scheduleId),
        reportOwnershipCondition(userId, workspaceId),
        reportScheduleCompanyAvailable(),
        reportScheduleClaimAvailable(now)
      )
    )
    .returning();

  return claimed ?? null;
}

function reportScheduleClaimAvailable(now: Date) {
  return or(
    ne(reportSchedules.lastStatus, "running"),
    isNull(reportSchedules.claimExpiresAt),
    lte(reportSchedules.claimExpiresAt, now)
  );
}

function reportScheduleCompanyAvailable() {
  return or(
    ne(reportSchedules.scope, "company"),
    exists(
      db
        .select({ id: companies.id })
        .from(companies)
        .where(and(
          eq(companies.id, reportSchedules.companyId),
          eq(companies.workspaceId, reportSchedules.workspaceId),
          isNull(companies.deletedAt)
        ))
    )
  );
}

async function completeClaimedReportSchedule(
  scheduleId: string,
  claimToken: string | null,
  values: {
    lastRunAt: Date;
    lastDeliveredAt?: Date | null;
    lastStatus: ReportScheduleStatus;
    lastErrorMessage: string | null;
    nextRunAt: Date;
  }
) {
  if (!claimToken) {
    return null;
  }

  const [updated] = await db
    .update(reportSchedules)
    .set({
      ...values,
      claimToken: null,
      claimExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(and(eq(reportSchedules.id, scheduleId), eq(reportSchedules.claimToken, claimToken)))
    .returning();

  return updated ?? null;
}

function advanceOneMonthClamped(value: Date, anchorDay: number, staysAtMonthEnd: boolean) {
  value.setUTCDate(1);
  value.setUTCMonth(value.getUTCMonth() + 1);
  const lastDayOfTargetMonth = new Date(Date.UTC(
    value.getUTCFullYear(),
    value.getUTCMonth() + 1,
    0
  )).getUTCDate();
  value.setUTCDate(staysAtMonthEnd ? lastDayOfTargetMonth : Math.min(anchorDay, lastDayOfTargetMonth));
}

function isLastDayOfUtcMonth(value: Date) {
  return value.getUTCDate() === new Date(Date.UTC(
    value.getUTCFullYear(),
    value.getUTCMonth() + 1,
    0
  )).getUTCDate();
}

async function completeManualReportSchedule(
  userId: string,
  claimedSchedule: typeof reportSchedules.$inferSelect,
  values: {
    lastRunAt: Date;
    lastDeliveredAt?: Date | null;
    lastStatus: ReportScheduleStatus;
    lastErrorMessage: string | null;
  },
  workspaceId?: string
) {
  const [updated] = await db
    .update(reportSchedules)
    .set({
      ...values,
      claimToken: null,
      claimExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(reportSchedules.id, claimedSchedule.id),
        reportOwnershipCondition(userId, workspaceId),
        eq(reportSchedules.claimToken, claimedSchedule.claimToken ?? "")
      )
    )
    .returning();

  return updated ?? null;
}

function serializeCompletedManualSchedule(
  schedule: typeof reportSchedules.$inferSelect | null,
  companyName: string | null
) {
  if (!schedule) {
    throw new Error("The report delivery finished, but its schedule state could not be finalized.");
  }

  return serializeSchedule(schedule, companyName);
}

async function resolveReportBrandName(
  userId: string,
  override: string | null | undefined,
  workspaceId?: string
) {
  const brandName = emptyTemplateToNull(override);
  if (brandName) {
    return brandName;
  }

  const settings = await getSettings(userId, true, workspaceId);
  return settings?.profile.organization || "Sentrovia";
}

function serializeDeliveryResult(delivery: {
  status: string;
  deliveredAt?: Date | string | null;
}) {
  return {
    status: delivery.status,
    deliveredAt:
      delivery.deliveredAt instanceof Date
        ? delivery.deliveredAt.toISOString()
        : delivery.deliveredAt ?? null,
  };
}

function assertReportEmailDelivered(
  delivery: { status: string; errorMessage?: string | null } | null
): asserts delivery is { status: string; deliveredAt?: Date | string | null } {
  if (delivery?.status === "delivered") {
    return;
  }

  throw new Error(delivery?.errorMessage || "Report email delivery failed.");
}

function toMessage(error: unknown) {
  return error instanceof Error ? error.message : "Unexpected report delivery failure.";
}

export { buildReportMessage };
