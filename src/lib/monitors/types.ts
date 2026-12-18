import type { DnsMatchMode, DnsRecordType } from "@/lib/monitors/dns-records";
import type { NotificationLanguage, SettingsPayload } from "@/lib/settings/types";

export type SiteStatus = "up" | "down" | "pending";
export type NotificationPref = "email" | "telegram" | "both" | "none";
export type MonitorNotificationLanguage = "default" | NotificationLanguage;
export type IntervalUnit = "sn" | "dk" | "sa";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
export type IpFamily = "auto" | "ipv4" | "ipv6";
export type MonitorType = "http" | "keyword" | "json" | "port" | "postgres" | "ping" | "dns" | "heartbeat";
type JsonMatchMode = "equals" | "contains" | "exists";

export interface MonitorConfigBundle {
  version: 1;
  exportedAt: string;
  source: "sentrovia";
  monitors: Array<MonitorPayload & { id?: string; applyRedactedNotificationPref?: boolean }>;
}

export interface WorkspaceBackupBundle {
  version: 1;
  exportedAt: string;
  source: "sentrovia";
  publicStatusCompanyName?: string | null;
  publicStatusPages?: Array<{
    companyName: string | null;
    slug: string;
    title: string;
    summary: string;
    isEnabled: boolean;
  }>;
  settings: SettingsPayload;
  companies: Array<{
    name: string;
    description: string;
    notificationEmailRecipients?: string;
    // Address -> identity keys (type and target) of the monitors it is limited to.
    notificationEmailScopeTargets?: Record<string, string[]>;
    telegramBotToken?: string;
    telegramBotTokenConfigured?: boolean;
    telegramChatId?: string;
    isActive: boolean;
  }>;
  monitors: MonitorPayload[];
}

export interface MonitorRecord {
  id: string;
  name: string;
  monitorType: MonitorType;
  url: string;
  companyId: string | null;
  company: string | null;
  status: SiteStatus;
  statusCode: number | null;
  uptime: string;
  isActive: boolean;
  pausedUntil: string | null;
  publishOnStatusPage: boolean;
  isFavorite: boolean;
  isCritical: boolean;
  lastCheckedAt: string | null;
  nextCheckAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  sslExpiresAt: string | null;
  heartbeatLastReceivedAt: string | null;
  heartbeatToken: string | null;
  lastErrorMessage: string | null;
  consecutiveFailures: number;
  verificationMode: boolean;
  verificationFailureCount: number;
  recoverySuccessCount: number;
  latencyMs: number | null;
  notificationPref: NotificationPref;
  notificationLanguage: MonitorNotificationLanguage;
  notifEmail: string | null;
  telegramBotToken: string | null;
  telegramChatId: string | null;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  timeout: number;
  slowResponseThresholdMs: number | null;
  slowResponseAlertsEnabled: boolean;
  expectedStatusCodes: string | null;
  retries: number;
  recoveryThreshold: number;
  method: HttpMethod;
  tags: string[];
  renotifyCount: number | null;
  maxRedirects: number;
  ipFamily: IpFamily;
  databaseSsl: boolean;
  databaseTlsVerify: boolean;
  databasePasswordConfigured: boolean;
  keywordQuery: string | null;
  keywordInvert: boolean;
  jsonPath: string | null;
  jsonExpectedValue: string | null;
  jsonMatchMode: JsonMatchMode;
  dnsExpectedValues: string | null;
  dnsMatchMode: DnsMatchMode;
  checkSslExpiry: boolean;
  ignoreSslErrors: boolean;
  cacheBuster: boolean;
  saveErrorPages: boolean;
  saveSuccessPages: boolean;
  responseMaxLength: number;
  telegramTemplate: string | null;
  emailSubject: string | null;
  emailHeadline: string | null;
  emailBody: string | null;
  slowResponseEmailSubject: string | null;
  slowResponseEmailHeadline: string | null;
  slowResponseEmailBody: string | null;
  slowResponseTelegramTemplate: string | null;
  recoveryEmailSubject: string | null;
  recoveryEmailHeadline: string | null;
  recoveryEmailBody: string | null;
  recoveryTelegramTemplate: string | null;
  prolongedDowntimeEmailSubject: string | null;
  prolongedDowntimeEmailHeadline: string | null;
  prolongedDowntimeEmailBody: string | null;
  prolongedDowntimeTelegramTemplate: string | null;
  sslExpiryEmailSubject: string | null;
  sslExpiryEmailHeadline: string | null;
  sslExpiryEmailBody: string | null;
  sslExpiryTelegramTemplate: string | null;
  sendOutageScreenshot: boolean;
  lastDelivery?: {
    status: string;
    channel: string;
    kind: string;
    createdAt: string;
  } | null;
}

export interface MonitorSummary {
  total: number;
  active: number;
  paused: number;
  online: number;
  offline: number;
  pending: number;
  nextPauseExpiryAt: string | null;
}

export interface MonitorHistoryPoint {
  id: string;
  monitorId: string;
  status: SiteStatus;
  statusCode: number | null;
  latencyMs: number | null;
  createdAt: string;
}

export interface MonitorDiagnosticRecord {
  id: string;
  monitorId: string;
  status: "ok" | "failed" | "partial";
  failedPhase: string | null;
  failureCategory: string | null;
  summary: string;
  dnsStatus: string | null;
  resolvedIps: string[];
  tcpStatus: string | null;
  tlsStatus: string | null;
  httpStatus: string | null;
  httpStatusCode: number | null;
  responseTimeMs: number | null;
  timeoutMs: number;
  errorMessage: string | null;
  createdAt: string;
}

export interface MonitorOutageEventRecord {
  id: string;
  outageId: string | null;
  monitorId: string;
  eventType: string;
  title: string;
  detail: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface CompanySlaReport {
  companyId: string;
  companyName: string;
  monitorCount: number;
  activeCount: number;
  averageLatencyMs: number;
  hasLatencySamples: boolean;
  periods: Array<{
    label: string;
    hasData: boolean;
    uptimePct: number;
    outages: number;
    totalChecks: number;
  }>;
  statusCodes: Array<{
    statusCode: number;
    count: number;
  }>;
}

export interface CompanyMonthlyReport {
  companyId: string;
  companyName: string;
  months: Array<{
    label: string;
    hasData: boolean;
    uptimePct: number;
    checks: number;
  }>;
}

interface WorkerCycleMetricRecord {
  id: string;
  cycleStartedAt: string;
  cycleFinishedAt: string;
  durationMs: number;
  backlogAtStart: number;
  claimedMonitors: number;
  completedMonitors: number;
  successCount: number;
  failureCount: number;
  pendingCount: number;
  averageLatencyMs: number | null;
  maxLatencyMs: number | null;
  averageScheduleLagMs: number | null;
  maxScheduleLagMs: number | null;
  errorMessage: string | null;
}

export type WorkerObservabilityRange = "1h" | "24h" | "7d";

export interface WorkerObservability {
  range: WorkerObservabilityRange;
  summary: {
    dueBacklog: number;
    checksInRange: number;
    failuresInRange: number;
    averageLatencyMsInRange: number;
    lastCycleDurationMs: number | null;
    lastCycleMonitorCount: number;
    lastCycleSuccessCount: number;
    lastCycleFailureCount: number;
    lastCyclePendingCount: number;
    lastCycleAverageLatencyMs: number | null;
    // How long the most overdue monitor has been waiting for a worker slot right now.
    oldestDueWaitMs: number | null;
    // How long monitors had been due when their check started, over the selected range.
    averageScheduleLagMsInRange: number | null;
    maxScheduleLagMsInRange: number | null;
    // Alerts raised by checks and not sent yet (screenshot or delivery still running, or retrying).
    queuedNotifications: number;
    oldestQueuedNotificationWaitMs: number | null;
  };
  recentCycles: WorkerCycleMetricRecord[];
  trend: Array<{
    label: string;
    checks: number;
    failures: number;
    averageCycleDurationMs: number;
  }>;
  slowMonitors: Array<{
    monitorId: string;
    name: string;
    status: SiteStatus;
    averageLatencyMs: number;
    sampleCount: number;
  }>;
  failingMonitors: Array<{
    monitorId: string;
    name: string;
    status: SiteStatus;
    failureCount: number;
    lastFailureAt: string | null;
  }>;
  unstableMonitors: Array<{
    monitorId: string;
    name: string;
    status: SiteStatus;
    transitionCount: number;
    lastStatusChangeAt: string | null;
  }>;
  staleMonitors: Array<{
    monitorId: string;
    name: string;
    status: SiteStatus;
    minutesSinceLastCheck: number | null;
    lastCheckedAt: string | null;
  }>;
  failureReasons: Array<{
    reason: string;
    count: number;
  }>;
  recentErrors: Array<{
    message: string;
    createdAt: string;
  }>;
}

export interface MonitorPayload {
  name: string;
  monitorType: MonitorType;
  url: string;
  portHost: string;
  portNumber: number;
  heartbeatToken: string;
  heartbeatLastReceivedAt: string | null;
  databaseHost: string;
  databasePort: number;
  databaseName: string;
  databaseUsername: string;
  databasePassword: string;
  databasePasswordConfigured: boolean;
  databaseSsl: boolean;
  databaseTlsVerify: boolean;
  keywordQuery: string;
  keywordInvert: boolean;
  jsonPath: string;
  jsonExpectedValue: string;
  jsonMatchMode: JsonMatchMode;
  dnsRecordType: DnsRecordType;
  dnsServer: string;
  dnsExpectedValues: string;
  dnsMatchMode: DnsMatchMode;
  companyId: string;
  company: string;
  notificationPref: NotificationPref;
  notificationLanguage: MonitorNotificationLanguage;
  notifEmail: string;
  telegramBotToken: string;
  telegramChatId: string;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  timeout: number;
  slowResponseThresholdMs: number | null;
  slowResponseAlertsEnabled: boolean;
  expectedStatusCodes: string;
  retries: number;
  recoveryThreshold: number;
  method: HttpMethod;
  tags: string[];
  renotifyCount: number | null;
  maxRedirects: number;
  ipFamily: IpFamily;
  checkSslExpiry: boolean;
  ignoreSslErrors: boolean;
  cacheBuster: boolean;
  saveErrorPages: boolean;
  saveSuccessPages: boolean;
  responseMaxLength: number;
  telegramTemplate: string;
  emailSubject: string;
  emailHeadline: string;
  emailBody: string;
  slowResponseEmailSubject: string;
  slowResponseEmailHeadline: string;
  slowResponseEmailBody: string;
  slowResponseTelegramTemplate: string;
  recoveryEmailSubject: string;
  recoveryEmailHeadline: string;
  recoveryEmailBody: string;
  recoveryTelegramTemplate: string;
  prolongedDowntimeEmailSubject: string;
  prolongedDowntimeEmailHeadline: string;
  prolongedDowntimeEmailBody: string;
  prolongedDowntimeTelegramTemplate: string;
  sslExpiryEmailSubject: string;
  sslExpiryEmailHeadline: string;
  sslExpiryEmailBody: string;
  sslExpiryTelegramTemplate: string;
  sendOutageScreenshot: boolean;
  isActive: boolean;
  publishOnStatusPage: boolean;
}

export interface WorkerStatus {
  desiredState: string;
  running: boolean;
  processAlive: boolean;
  checkedCount: number;
  lastCycleAt: string | null;
  lastCycleDurationMs: number | null;
  lastCycleMonitorCount: number;
  lastCycleSuccessCount: number;
  lastCycleFailureCount: number;
  lastCyclePendingCount: number;
  lastCycleAverageLatencyMs: number | null;
  lastCycleBacklog: number;
  lastErrorAt: string | null;
  lastErrorMessage: string | null;
  heartbeatAt: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  pid: number | null;
  statusMessage: string | null;
  connectivityStatus: "unknown" | "online" | "offline" | "disabled";
  connectivityCheckedAt: string | null;
  connectivityMessage: string | null;
  pollIntervalMs?: number;
  observability?: WorkerObservability;
}

export const DEFAULT_MONITOR_FORM: MonitorPayload = {
  name: "",
  monitorType: "http",
  url: "",
  portHost: "",
  portNumber: 443,
  heartbeatToken: "",
  heartbeatLastReceivedAt: null,
  databaseHost: "",
  databasePort: 5432,
  databaseName: "",
  databaseUsername: "",
  databasePassword: "",
  databasePasswordConfigured: false,
  databaseSsl: true,
  databaseTlsVerify: true,
  keywordQuery: "",
  keywordInvert: false,
  jsonPath: "",
  jsonExpectedValue: "",
  jsonMatchMode: "equals",
  dnsRecordType: "A",
  dnsServer: "",
  dnsExpectedValues: "",
  dnsMatchMode: "includes",
  companyId: "",
  company: "",
  notificationPref: "both",
  notificationLanguage: "default",
  notifEmail: "",
  telegramBotToken: "",
  telegramChatId: "",
  intervalValue: 5,
  intervalUnit: "dk",
  timeout: 60000,
  slowResponseThresholdMs: null,
  slowResponseAlertsEnabled: true,
  expectedStatusCodes: "",
  retries: 3,
  recoveryThreshold: 1,
  method: "GET",
  tags: [],
  renotifyCount: null,
  maxRedirects: 5,
  ipFamily: "auto",
  checkSslExpiry: false,
  ignoreSslErrors: false,
  cacheBuster: false,
  saveErrorPages: false,
  saveSuccessPages: false,
  responseMaxLength: 1024,
  telegramTemplate: "",
  emailSubject: "",
  emailHeadline: "",
  emailBody: "",
  slowResponseEmailSubject: "",
  slowResponseEmailHeadline: "",
  slowResponseEmailBody: "",
  slowResponseTelegramTemplate: "",
  recoveryEmailSubject: "",
  recoveryEmailHeadline: "",
  recoveryEmailBody: "",
  recoveryTelegramTemplate: "",
  prolongedDowntimeEmailSubject: "",
  prolongedDowntimeEmailHeadline: "",
  prolongedDowntimeEmailBody: "",
  prolongedDowntimeTelegramTemplate: "",
  sslExpiryEmailSubject: "",
  sslExpiryEmailHeadline: "",
  sslExpiryEmailBody: "",
  sslExpiryTelegramTemplate: "",
  sendOutageScreenshot: true,
  isActive: true,
  publishOnStatusPage: true,
};
