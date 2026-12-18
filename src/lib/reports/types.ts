export type ReportCadence = "weekly" | "monthly" | "all_time";
export type ReportScope = "global" | "company";
export type ReportScheduleStatus = "idle" | "running" | "delivered" | "failed";
export type ReportTemplateVariant = "executive" | "operations" | "client";
export type ReportPeriodRange = "7d" | "30d" | "custom";

export interface ReportPreviewInput {
  scope: ReportScope;
  cadence: ReportCadence;
  companyId?: string | null;
  monitorId?: string | null;
  monitorIds?: string[];
  excludeMonitorIds?: string[];
  excludeTags?: string[];
  excludeCompanyIds?: string[];
  template?: ReportTemplateVariant;
  deliveryDetailLevel?: "summary" | "standard" | "full";
  includeOutageSummary?: boolean;
  includeMonitorBreakdown?: boolean;
  emailSubjectTemplate?: string | null;
  emailIntroTemplate?: string | null;
  reportBrandName?: string | null;
  periodRange?: ReportPeriodRange;
  periodStartedAt?: string;
  periodEndedAt?: string;
  timeZone?: string;
}

export interface ReportScheduleInput extends ReportPreviewInput {
  name: string;
  recipientEmails: string[];
  isActive: boolean;
  nextRunAt?: string | null;
}

export interface ReportScheduleRecord {
  id: string;
  name: string;
  scope: ReportScope;
  cadence: ReportCadence;
  template: ReportTemplateVariant;
  companyId: string | null;
  companyName: string | null;
  recipientEmails: string[];
  isActive: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastDeliveredAt: string | null;
  lastStatus: ReportScheduleStatus;
  lastErrorMessage: string | null;
  deliveryDetailLevel: "summary" | "standard" | "full";
  includeOutageSummary: boolean;
  includeMonitorBreakdown: boolean;
  emailSubjectTemplate: string | null;
  emailIntroTemplate: string | null;
  reportBrandName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GeneratedReport {
  title: string;
  scope: ReportScope;
  cadence: ReportCadence;
  template: ReportTemplateVariant;
  companyId: string | null;
  companyName: string | null;
  monitorId: string | null;
  monitorName: string | null;
  workspaceName: string;
  brandName: string;
  templateLabel: string;
  generatedAt: string;
  periodStartedAt: string;
  periodEndedAt: string;
  periodLabel: string;
  timeZone: string;
  summary: {
    monitorCount: number;
    currentlyUp: number;
    currentlyDown: number;
    currentlyPending: number;
    currentlyPaused: number;
    totalChecks: number;
    upChecks: number;
    downChecks: number;
    pendingChecks: number;
    hasCompletedChecks: boolean;
    hasUptimeData: boolean;
    incompleteOutageHistory: boolean;
    hasLatencySamples: boolean;
    uptimePct: number;
    averageLatencyMs: number;
    p95LatencyMs: number;
    failureEvents: number;
    incidentCount: number;
    downtimeMs: number;
    impactedMonitors: number;
    failureRatePct: number;
    healthScore: number;
    healthStatus: string;
  };
  comparison?: {
    previousPeriodStartedAt: string;
    previousPeriodEndedAt: string;
    previousCompletedChecks: number;
    previousUptimePct: number | null;
    uptimeChangePoints: number | null;
    previousP95LatencyMs: number | null;
    p95LatencyChangeMs: number | null;
    referenceUptimePct: number;
    budgetUsedPct: number | null;
    budgetRemainingPct: number | null;
  };
  checkCoverage?: {
    actualChecks: number;
    expectedChecks: number;
    eligibleMonitors: number;
    excludedMonitors: number;
  };
  recommendations: string[];
  statusCodes: Array<{
    statusCode: number;
    count: number;
  }>;
  dailyMetrics: Array<{
    date: string;
    totalChecks: number;
    upChecks: number;
    downChecks: number;
    uptimePct: number;
    latencySamples: number;
    averageLatencyMs: number | null;
    p95LatencyMs: number | null;
  }>;
  slowMonitors: Array<{
    monitorId: string;
    name: string;
    url: string;
    averageLatencyMs: number;
    checks: number;
    // Where an HTTP monitor's time went on successful checks; absent for other check types and for
    // reports generated before the steps were recorded.
    phases?: ReportLatencyPhases | null;
  }>;
  failingMonitors: Array<{
    monitorId: string;
    name: string;
    url: string;
    incidentCount: number;
    downtimeMs: number;
    lastFailureAt: string | null;
  }>;
  recentFailures: Array<{
    monitorId: string;
    name: string;
    url: string;
    statusCode: number | null;
    message: string | null;
    rcaSummary: string | null;
    detail: string;
    createdAt: string;
  }>;
  monitorBreakdown: Array<{
    monitorId: string;
    name: string;
    url: string;
    companyName: string | null;
    status: string;
    pausedUntil: string | null;
    currentStatusCode: number | null;
    lastCheckedAt: string | null;
    lastFailureAt: string | null;
    lastErrorMessage: string | null;
    hasCompletedChecks: boolean;
    hasUptimeData: boolean;
    hasLatencySamples: boolean;
    uptimePct: number;
    averageLatencyMs: number;
    p95LatencyMs: number;
    totalChecks: number;
    upChecks: number;
    downChecks: number;
    pendingChecks: number;
    incidentCount: number;
    downtimeMs: number;
    observedMs: number;
  }>;
}

export type ReportLatencyPhase = "dns" | "connect" | "tls" | "firstByte";

export type ReportLatencyPhases = {
  samples: number;
  averageMs: Record<ReportLatencyPhase, number | null>;
  p95Ms: Record<ReportLatencyPhase, number | null>;
};
