import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Monitor } from "@/lib/db/schema";
import { calculateVerificationTimeout } from "@/lib/monitors/verification";
import type { NotificationJob } from "@/lib/db/schema";
import type { NotificationContext } from "@/worker/types";

type CheckResult = {
  ok: boolean;
  status: "up" | "down";
  statusCode: number | null;
  latencyMs: number | null;
  errorMessage: string | null;
  failureReason?: null | "timeout" | "http_status" | "dns" | "tls" | "connection" | "assertion" | "redirect" | "network" | "database" | "configuration";
  checkedAt: Date;
  sslExpiresAt: Date | null;
  evidence?: unknown;
  timings?: { dnsMs: number | null; connectMs: number | null; tlsMs: number | null; firstByteMs: number | null } | null;
};

const mocks = vi.hoisted(() => ({
  dueMonitors: [] as Monitor[],
  checkResult: {
    ok: false,
    status: "down" as "up" | "down",
    statusCode: 500,
    latencyMs: 120,
    errorMessage: "HTTP 500" as string | null,
    failureReason: "http_status" as null | "timeout" | "http_status" | "dns" | "tls" | "connection" | "assertion" | "redirect" | "network" | "database" | "configuration",
    checkedAt: new Date("2026-05-08T07:00:00.000Z"),
    sslExpiresAt: null,
  } as CheckResult,
  checkResults: [] as CheckResult[],
  checkMonitor: vi.fn(),
  appendOutageEvent: vi.fn(),
  appendMonitorCheck: vi.fn(),
  appendMonitorDiagnostic: vi.fn(),
  appendMonitorEvent: vi.fn(),
  claimDueMonitors: vi.fn(),
  countDueMonitors: vi.fn(),
  incrementWorkerCheckedCount: vi.fn(),
  isMonitorLeaseActive: vi.fn(),
  openOrUpdateOutage: vi.fn(),
  recordMonitorResult: vi.fn(),
  refreshMonitorUptime: vi.fn(),
  releaseMonitorLease: vi.fn(),
  renewMonitorLease: vi.fn(),
  recordWorkerCycleMetric: vi.fn(),
  resolveOutage: vi.fn(),
  sendMonitorNotifications: vi.fn(),
  buildFailureScreenshotAttachment: vi.fn(),
  updateWorkerState: vi.fn(),
  withMonitorClaimHistoryLock: vi.fn(),
  runMonitorDiagnostics: vi.fn(),
  ensureWorkerConnectivity: vi.fn(),
  getRecentMonitorEventMessage: vi.fn(),
  hasRecentFailedNotificationDelivery: vi.fn(),
  canUserAccessPrivateTargets: vi.fn(),
  evaluateNotificationDecision: vi.fn(),
  hasAcceptedNotificationDeliverySince: vi.fn(),
  enqueueNotificationJob: vi.fn(),
  // The notification outbox, kept in memory; alerts are sent by flushQueuedNotifications().
  notificationJobs: [] as NotificationJob[],
}));

vi.mock("@/lib/env", () => ({
  env: {
    workerConcurrency: 20,
    workerPollIntervalMs: 10_000,
    screenshotConcurrency: 3,
    notificationConcurrency: 5,
  },
  getAppEncryptionSecret: () => "scheduler-test-encryption-secret-with-32-characters",
}));

vi.mock("@/lib/db", () => ({
  db: { transaction: (operation: (tx: unknown) => Promise<unknown>) => operation({}) },
}));

vi.mock("@/lib/notifications/outbox", () => {
  const findJob = (job: Pick<NotificationJob, "id">) => mocks.notificationJobs.find((item) => item.id === job.id);
  const isOpen = (job: NotificationJob) => job.status === "pending" || job.status === "processing";
  return {
    MAX_NOTIFICATION_JOB_ATTEMPTS: 5,
    NOTIFICATION_JOB_CLAIM_MS: 600_000,
    enqueueNotificationJob: mocks.enqueueNotificationJob,
    hasOpenNotificationJob: async (monitorId: string, kind: string) =>
      mocks.notificationJobs.some((job) => job.monitorId === monitorId && job.kind === kind && isOpen(job)),
    claimNotificationJobs: async () => [],
    markNotificationDeliveryStarted: async () => undefined,
    lockOwnedNotificationJob: async (_database: unknown, job: NotificationJob) => findJob(job)?.status === "processing",
    isNotificationJobOwned: async (job: NotificationJob) => findJob(job)?.status === "processing",
    completeNotificationJob: async (_database: unknown, job: NotificationJob, outcome: string) => {
      Object.assign(findJob(job) ?? {}, { status: "done", outcome });
      return true;
    },
    failNotificationJob: async (job: NotificationJob, errorMessage: string) => {
      Object.assign(findJob(job) ?? {}, { status: "failed", lastError: errorMessage });
      return true;
    },
  };
});

vi.mock("@/lib/outages/service", () => ({
  openOrUpdateOutage: mocks.openOrUpdateOutage,
  resolveOutage: mocks.resolveOutage,
}));

vi.mock("@/lib/security/network-policy", () => ({
  canUserAccessPrivateTargets: mocks.canUserAccessPrivateTargets,
}));

vi.mock("@/lib/diagnostics/service", () => ({
  runMonitorDiagnostics: mocks.runMonitorDiagnostics,
}));

vi.mock("@/lib/monitoring/rca", () => ({
  analyzeRootCause: () => ({
    type: "http-server",
    title: "Server Error",
    summary: "Server failed",
    details: "HTTP 500",
  }),
}));

vi.mock("@/lib/monitors/service", () => ({
  // The default check watchdog; long enough that no test check reaches it.
  calculateMonitorLeaseMs: () => 600_000,
  appendOutageEvent: mocks.appendOutageEvent,
  appendMonitorCheck: mocks.appendMonitorCheck,
  appendMonitorDiagnostic: mocks.appendMonitorDiagnostic,
  // Markers are written in the job's transaction; the tests only look at what was written.
  appendMonitorEvent: (input: unknown) => mocks.appendMonitorEvent(input),
  claimDueMonitors: mocks.claimDueMonitors,
  countDueMonitors: mocks.countDueMonitors,
  incrementWorkerCheckedCount: mocks.incrementWorkerCheckedCount,
  isMonitorLeaseActive: mocks.isMonitorLeaseActive,
  recordMonitorResult: mocks.recordMonitorResult,
  refreshMonitorUptime: mocks.refreshMonitorUptime,
  releaseMonitorLease: mocks.releaseMonitorLease,
  renewMonitorLease: mocks.renewMonitorLease,
  updateWorkerState: mocks.updateWorkerState,
  withMonitorClaimHistoryLock: mocks.withMonitorClaimHistoryLock,
  withMonitorHistoryLock: (_monitorId: string, operation: () => Promise<unknown>) => operation(),
  getRecentMonitorEventMessage: mocks.getRecentMonitorEventMessage,
}));

vi.mock("@/lib/delivery/service", () => ({
  hasRecentFailedNotificationDelivery: mocks.hasRecentFailedNotificationDelivery,
  hasAcceptedNotificationDeliverySince: mocks.hasAcceptedNotificationDeliverySince,
}));

vi.mock("@/lib/worker/observability", () => ({
  recordWorkerCycleMetric: mocks.recordWorkerCycleMetric,
}));

vi.mock("@/worker/checker", () => ({
  calculateNextCheckAt: (monitor: Monitor, checkedAt: Date) =>
    new Date(checkedAt.getTime() + monitor.intervalValue * 60_000),
  calculateOutageRecheckAt: (monitor: Monitor, checkedAt: Date) => {
    const intervalMs = monitor.intervalUnit === "sn"
      ? monitor.intervalValue * 1_000
      : monitor.intervalUnit === "sa"
        ? monitor.intervalValue * 60 * 60_000
        : monitor.intervalValue * 60_000;
    return new Date(checkedAt.getTime() + Math.min(intervalMs, 60_000));
  },
  calculateVerificationCheckAt: (_monitor: Monitor, checkedAt: Date) => new Date(checkedAt.getTime() + 60_000),
  checkMonitor: mocks.checkMonitor,
}));

vi.mock("@/worker/notifier", () => ({
  sendMonitorNotifications: mocks.sendMonitorNotifications,
  evaluateNotificationDecision: mocks.evaluateNotificationDecision,
}));

vi.mock("@/worker/connectivity", () => ({
  ensureWorkerConnectivity: mocks.ensureWorkerConnectivity,
}));

vi.mock("@/worker/screenshot", () => ({
  buildFailureScreenshotAttachment: mocks.buildFailureScreenshotAttachment,
}));

import { processNotificationJob } from "@/worker/notification-outbox";
import { calculateScheduleLagMs, createMonitorDispatcher, runMonitoringCycle } from "@/worker/scheduler";

describe("monitoring scheduler verification flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkResult = {
      ok: false,
      status: "down",
      statusCode: 500,
      latencyMs: 120,
      errorMessage: "HTTP 500",
      failureReason: "http_status",
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.checkResults = [];
    mocks.dueMonitors = [];
    mocks.claimDueMonitors.mockImplementation(() => Promise.resolve(mocks.dueMonitors));
    mocks.checkMonitor.mockImplementation(() => {
      const nextResult = mocks.checkResults.shift();
      if (nextResult) {
        mocks.checkResult = nextResult;
      }
      return Promise.resolve(mocks.checkResult);
    });
    mocks.countDueMonitors.mockImplementation(() => Promise.resolve(mocks.dueMonitors.length));
    mocks.appendOutageEvent.mockResolvedValue(null);
    mocks.appendMonitorDiagnostic.mockResolvedValue(null);
    mocks.incrementWorkerCheckedCount.mockResolvedValue(null);
    mocks.isMonitorLeaseActive.mockResolvedValue(true);
    mocks.recordMonitorResult.mockResolvedValue({ id: "monitor-1" } as Monitor);
    mocks.refreshMonitorUptime.mockResolvedValue(true);
    mocks.releaseMonitorLease.mockResolvedValue(true);
    mocks.renewMonitorLease.mockResolvedValue(true);
    mocks.recordWorkerCycleMetric.mockResolvedValue(null);
    mocks.buildFailureScreenshotAttachment.mockResolvedValue(null);
    mocks.runMonitorDiagnostics.mockResolvedValue({
      status: "failed",
      failedPhase: "http",
      failureCategory: "http_error",
      summary: "HTTP diagnostics failed.",
      dnsStatus: "ok",
      resolvedIps: ["203.0.113.10"],
      tcpStatus: "ok",
      tlsStatus: "ok",
      httpStatus: "failed",
      httpStatusCode: 500,
      responseTimeMs: 100,
      timeoutMs: 3000,
      errorMessage: "HTTP 500",
      createdAt: new Date("2026-05-08T07:00:00.000Z"),
    });
    mocks.updateWorkerState.mockResolvedValue(null);
    mocks.withMonitorClaimHistoryLock.mockImplementation((_monitorId, _leaseToken, operation) => operation());
    mocks.sendMonitorNotifications.mockResolvedValue(false);
    mocks.getRecentMonitorEventMessage.mockResolvedValue(null);
    mocks.hasRecentFailedNotificationDelivery.mockResolvedValue(false);
    mocks.canUserAccessPrivateTargets.mockResolvedValue(true);
    mocks.notificationJobs = [];
    mocks.evaluateNotificationDecision.mockResolvedValue({ wouldNotify: true, reason: "Allowed in tests." });
    mocks.hasAcceptedNotificationDeliverySince.mockResolvedValue(false);
    mocks.enqueueNotificationJob.mockImplementation(async (input: Omit<NotificationJob, "id" | "seq">) => {
      const duplicate = input.dedupeKey !== null && mocks.notificationJobs.some((job) =>
        job.monitorId === input.monitorId
        && job.dedupeKey === input.dedupeKey
        && (job.status === "pending" || job.status === "processing"));
      if (duplicate) return "duplicate";
      mocks.notificationJobs.push({
        ...input,
        id: `job-${mocks.notificationJobs.length + 1}`,
        seq: mocks.notificationJobs.length + 1,
        status: "pending",
        attempts: 0,
        nextAttemptAt: new Date(0),
        claimToken: null,
        claimExpiresAt: null,
        deliveryStartedAt: null,
        outcome: null,
        lastError: null,
        completedAt: null,
        createdAt: new Date(0),
      } as NotificationJob);
      return "queued";
    });
    mocks.ensureWorkerConnectivity.mockResolvedValue({
      available: true,
      status: "online",
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      successfulTargets: 3,
      totalTargets: 3,
      message: "Internet connectivity confirmed.",
    });
  });

  it("schedules failed first verification attempts one minute later", async () => {
    mocks.dueMonitors = [buildMonitor({ status: "up", retries: 3 })];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "pending",
        nextCheckAt: new Date("2026-05-08T07:01:00.000Z"),
        verificationMode: true,
        verificationFailureCount: 1,
      }),
      "lease-1"
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalled();
    expect(mocks.refreshMonitorUptime).not.toHaveBeenCalled();
  });

  it("keeps what each failed check saw with the check", async () => {
    const evidence = { version: 1 as const, phase: "first-byte" as const, hops: [], certificate: null, body: null, error: "timeout" };
    mocks.checkResult = { ...mocks.checkResult, evidence } as CheckResult;
    mocks.dueMonitors = [buildMonitor({ status: "up", retries: 3 })];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorCheck).toHaveBeenCalledWith(expect.objectContaining({ status: "pending", evidence }));
  });

  it("keeps no failure evidence for a check counted as up", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 90,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [buildMonitor({ status: "up" })];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorCheck).toHaveBeenCalledWith(expect.objectContaining({ status: "up", evidence: null }));
  });

  it("keeps checking every minute when verification confirms an outage", async () => {
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        retries: 2,
        intervalValue: 15,
        verificationMode: true,
        verificationFailureCount: 1,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "down",
        nextCheckAt: new Date("2026-05-08T07:01:00.000Z"),
        verificationMode: false,
        verificationFailureCount: 0,
      }),
      "lease-1"
    );
  });

  it("records diagnostics and outage timeline events for failed verification attempts", async () => {
    mocks.dueMonitors = [buildMonitor({ status: "up", retries: 3 })];

    await runCycleAndSendAlerts();

    expect(mocks.runMonitorDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ id: "monitor-1" }));
    expect(mocks.appendMonitorDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        monitorId: "monitor-1",
        userId: "user-1",
        diagnostic: expect.objectContaining({ failedPhase: "http" }),
      })
    );
    expect(mocks.appendOutageEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "verification_started" })
    );
    expect(mocks.appendOutageEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "diagnostic_completed" })
    );
  });

  it("does not re-confirm an already down monitor while retrying an unsent outage notification", async () => {
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        retries: 1,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:55:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "down",
        nextCheckAt: new Date("2026-05-08T07:01:00.000Z"),
        verificationMode: false,
        verificationFailureCount: 0,
      }),
      "lease-1"
    );
    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "failure" })
    );
    expect(mocks.appendOutageEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "outage_confirmed" })
    );
    expect(mocks.refreshMonitorUptime).toHaveBeenCalledWith(
      "user-1",
      "monitor-1",
      "lease-1",
      new Date("2026-05-08T07:00:00.000Z")
    );
  });

  it("marks a retried outage notification and avoids a same-cycle downtime reminder", async () => {
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:55:00.000Z"),
      }),
    ];
    mocks.sendMonitorNotifications.mockResolvedValue(true);

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "failure-notification", status: "down" })
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "downtime-reminder" })
    );
  });

  it("sends recovery without a duplicate status-change notification", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 95,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        statusCode: 500,
        lastFailureAt: new Date("2026-05-08T06:55:00.000Z"),
      }),
    ];
    mocks.sendMonitorNotifications.mockResolvedValue(true);

    await runCycleAndSendAlerts();

    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "recovery" })
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "status-change" })
    );
    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "up",
        lastFailureAt: null,
      }),
      "lease-1"
    );
  });

  it("keeps an outage open until the recovery threshold of successful checks is reached", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 95,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        statusCode: 500,
        recoveryThreshold: 3,
        recoverySuccessCount: 1,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:55:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "down",
        recoverySuccessCount: 2,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:55:00.000Z"),
        nextCheckAt: new Date("2026-05-08T07:01:00.000Z"),
      }),
      "lease-1"
    );
    expect(mocks.appendMonitorCheck).toHaveBeenCalledWith(expect.objectContaining({ status: "up" }));
    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "recovery-pending", status: "down" })
    );
    expect(mocks.resolveOutage).not.toHaveBeenCalled();
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "recovery" })
    );
  });

  it("closes the outage and sends recovery on the success that reaches the threshold", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 95,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        statusCode: 500,
        recoveryThreshold: 3,
        recoverySuccessCount: 2,
        lastFailureAt: new Date("2026-05-08T06:55:00.000Z"),
      }),
    ];
    mocks.sendMonitorNotifications.mockResolvedValue(true);

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({ status: "up", recoverySuccessCount: 0 }),
      "lease-1"
    );
    expect(mocks.resolveOutage).toHaveBeenCalled();
    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "recovery" })
    );
  });

  it("restarts the recovery count when the service fails again during recovery", async () => {
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        retries: 1,
        recoveryThreshold: 3,
        recoverySuccessCount: 2,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:55:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({ status: "down", recoverySuccessCount: 0 }),
      "lease-1"
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "recovery" })
    );
  });

  it("retries a failed recovery notification on a later successful check", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 95,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        statusCode: 500,
        lastFailureAt: new Date("2026-05-08T06:55:00.000Z"),
      }),
    ];
    mocks.sendMonitorNotifications.mockResolvedValue(false);

    await runCycleAndSendAlerts();

    mocks.dueMonitors = [buildMonitor({ status: "up", statusCode: 200 })];
    mocks.getRecentMonitorEventMessage.mockImplementation(({ eventType }: { eventType: string }) =>
      Promise.resolve(eventType === "recovery" ? "Service recovered and is responding again." : null));
    mocks.hasRecentFailedNotificationDelivery.mockResolvedValue(true);
    mocks.sendMonitorNotifications.mockResolvedValue(true);

    await runCycleAndSendAlerts();

    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "recovery" })
    );
    expect(mocks.hasRecentFailedNotificationDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ monitorId: "monitor-1", kind: "recovery" })
    );
    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "recovery-notification" })
    );
  });

  it("keeps slow successful responses online and sends a latency warning", async () => {
    mocks.sendMonitorNotifications.mockResolvedValue(true);
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 21,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "up",
        latencyMs: 10,
        notificationPref: "email",
        slowResponseThresholdMs: 20,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "up",
        verificationMode: false,
        verificationFailureCount: 0,
        latencyMs: 21,
      }),
      "lease-1"
    );
    expect(mocks.appendMonitorCheck).toHaveBeenCalledWith(
      expect.objectContaining({ status: "up", latencyMs: 21 })
    );
    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "latency",
        status: "up",
        message: "Service is online but slow: 21ms exceeded the 20ms threshold.",
      })
    );
    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "latency" })
    );
    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "latency-notification", status: "up" })
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "failure" })
    );
  });

  it("sends a latency warning on the first slow successful response", async () => {
    mocks.sendMonitorNotifications.mockResolvedValue(true);
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 21,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "up",
        latencyMs: 10,
        notificationPref: "email",
        slowResponseThresholdMs: 20,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "latency",
        status: "up",
        message: "Service is online but slow: 21ms exceeded the 20ms threshold.",
      })
    );
    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "latency" })
    );
  });

  it("warns after a pending timeout because it was not a previous slow success", async () => {
    mocks.sendMonitorNotifications.mockResolvedValue(true);
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 21,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        verificationMode: true,
        verificationFailureCount: 1,
        latencyMs: 5000,
        notificationPref: "email",
        slowResponseThresholdMs: 20,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "latency", status: "up" })
    );
    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "latency" })
    );
  });

  it("does not repeat the latency warning while the monitor remains slow", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 21,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "up",
        latencyMs: 25,
        notificationPref: "email",
        slowResponseThresholdMs: 20,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "latency", status: "up" })
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "latency" })
    );
  });

  it("records slow responses without notifying when monitor slow alerts are disabled", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 21,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "up",
        latencyMs: 25,
        notificationPref: "email",
        slowResponseThresholdMs: 20,
        slowResponseAlertsEnabled: false,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "latency",
        status: "up",
      })
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "latency" })
    );
  });

  it("sends and records an approaching SSL certificate expiry warning", async () => {
    mocks.sendMonitorNotifications.mockResolvedValue(true);
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 80,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: new Date("2026-05-18T07:00:00.000Z"),
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "up",
        statusCode: 200,
        notificationPref: "email",
        checkSslExpiry: true,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "ssl-expiry",
        message: "TLS certificate expires in 10 days on 2026-05-18.",
      })
    );
    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "ssl-expiry",
        status: "up",
        message: "TLS certificate expires in 10 days on 2026-05-18.",
      })
    );
    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "ssl-expiry-notification", status: "up" })
    );
  });

  it("does not warn when the SSL certificate is outside the expiry window", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 80,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: new Date("2026-07-08T07:00:00.000Z"),
    };
    mocks.dueMonitors = [buildMonitor({ status: "up", statusCode: 200, checkSslExpiry: true })];

    await runCycleAndSendAlerts();

    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "ssl-expiry" })
    );
    expect(mocks.appendMonitorEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "ssl-expiry" })
    );
  });

  it("sends confirmed timeout failures with timeout-specific language", async () => {
    mocks.checkResults = [
      {
        ok: false,
        status: "down",
        statusCode: null,
        latencyMs: 7500,
        errorMessage: "Service did not respond within 7.5s.",
        failureReason: "timeout",
        checkedAt: new Date("2026-05-08T07:00:01.000Z"),
        sslExpiresAt: null,
      },
    ];
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        statusCode: 200,
        retries: 2,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
        lastFailureAt: new Date("2026-05-08T06:59:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.openOrUpdateOutage).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: null,
        errorMessage: "Service did not respond within 7.5s.",
      })
    );
    expect(mocks.appendOutageEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "outage_confirmed",
        detail: "Service did not respond within 7.5s.",
        metadata: expect.objectContaining({ failureReason: "timeout" }),
      })
    );
    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "failure",
        message: "Service did not respond within 7.5s.",
      })
    );
  });

  it("sends confirmed failure without a duplicate status-change notification", async () => {
    mocks.checkResults = [
      {
        ok: false,
        status: "down",
        statusCode: 500,
        latencyMs: 130,
        errorMessage: "HTTP 500",
        failureReason: "http_status",
        checkedAt: new Date("2026-05-08T07:00:01.000Z"),
        sslExpiresAt: null,
      },
    ];
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        statusCode: 200,
        retries: 2,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "failure" })
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "status-change" })
    );
  });

  it("attaches a screenshot to confirmed down notifications when capture succeeds", async () => {
    const screenshot = {
      filename: "sentrovia-api.jpg",
      content: Buffer.from("image"),
      contentType: "image/jpeg",
    };
    mocks.buildFailureScreenshotAttachment.mockResolvedValue(screenshot);
    mocks.checkResults = [
      {
        ok: false,
        status: "down",
        statusCode: 500,
        latencyMs: 130,
        errorMessage: "HTTP 500",
        failureReason: "http_status",
        checkedAt: new Date("2026-05-08T07:00:01.000Z"),
        sslExpiresAt: null,
      },
    ];
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        statusCode: 200,
        retries: 2,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
      }),
    ];

    await runCycleAndSendAlerts();

    const notificationContext = getNotificationContext("failure");
    expect(notificationContext.emailAttachments).toBeUndefined();
    expect(notificationContext.buildEmailAttachments).toEqual(expect.any(Function));
    expect(mocks.buildFailureScreenshotAttachment).not.toHaveBeenCalled();

    await expect(notificationContext.buildEmailAttachments?.("en")).resolves.toEqual([screenshot]);
    expect(mocks.buildFailureScreenshotAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ id: "monitor-1" }),
      new Date("2026-05-08T07:00:01.000Z"),
      expect.any(Function),
      { checkStatusCode: 500, skipWhenSiteResponds: true, language: "en" }
    );
  });

  it("records a monitor event when screenshot capture is skipped", async () => {
    mocks.buildFailureScreenshotAttachment.mockImplementation(async (_monitor, _checkedAt, onSkipped) => {
      onSkipped?.("screenshot queue timed out");
      return null;
    });
    mocks.checkResults = [
      {
        ok: false,
        status: "down",
        statusCode: 500,
        latencyMs: 130,
        errorMessage: "HTTP 500",
        failureReason: "http_status",
        checkedAt: new Date("2026-05-08T07:00:01.000Z"),
        sslExpiresAt: null,
      },
    ];
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        statusCode: 200,
        retries: 2,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
        sendOutageScreenshot: true,
      }),
    ];

    // The screenshot is taken while the queued alert is being sent.
    mocks.sendMonitorNotifications.mockImplementation(async (context: NotificationContext) => {
      await expect(context.buildEmailAttachments?.("en")).resolves.toBeUndefined();
      return true;
    });

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "screenshot-skipped",
        message: "Failure screenshot skipped: screenshot queue timed out",
      })
    );
  });

  it("attaches a screenshot to downtime reminder notifications when capture succeeds", async () => {
    const screenshot = {
      filename: "sentrovia-api-reminder.jpg",
      content: Buffer.from("image"),
      contentType: "image/jpeg",
    };
    mocks.buildFailureScreenshotAttachment.mockResolvedValue(screenshot);
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        notificationPref: "email",
        sendOutageScreenshot: true,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:00:00.000Z"),
      }),
    ];
    // The outage alert already went out an hour ago.
    mocks.evaluateNotificationDecision.mockImplementation(async (context: NotificationContext) => ({
      wouldNotify: context.kind !== "failure",
      reason: "test",
    }));

    await runCycleAndSendAlerts();

    const notificationContext = getNotificationContext("downtime-reminder");
    expect(notificationContext.emailAttachments).toBeUndefined();
    expect(notificationContext.buildEmailAttachments).toEqual(expect.any(Function));
    expect(mocks.buildFailureScreenshotAttachment).not.toHaveBeenCalled();

    await expect(notificationContext.buildEmailAttachments?.("en")).resolves.toEqual([screenshot]);
    expect(mocks.buildFailureScreenshotAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ id: "monitor-1" }),
      new Date("2026-05-08T07:00:00.000Z"),
      expect.any(Function),
      { checkStatusCode: 500, skipWhenSiteResponds: true, language: "en" }
    );
  });

  it("does not queue a downtime reminder while the outage alert is on its way", async () => {
    const screenshot = {
      filename: "sentrovia-api-outage.jpg",
      content: Buffer.from("image"),
      contentType: "image/jpeg",
    };
    mocks.buildFailureScreenshotAttachment.mockResolvedValue(screenshot);
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        notificationPref: "email",
        sendOutageScreenshot: true,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:00:00.000Z"),
      }),
    ];

    mocks.sendMonitorNotifications.mockResolvedValue(true);
    // An earlier check queued the outage alert and it is still waiting to be sent.
    await runMonitoringCycle();
    mocks.dueMonitors = [mocks.dueMonitors[0]];
    await runCycleAndSendAlerts();

    expect(mocks.notificationJobs.map((job) => job.kind)).toEqual(["failure"]);
    expect(mocks.sendMonitorNotifications).toHaveBeenCalledOnce();
    await expect(getNotificationContext("failure").buildEmailAttachments?.("en")).resolves.toEqual([screenshot]);
    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "failure-notification", createdAt: new Date("2026-05-08T07:00:00.000Z") })
    );
  });

  it("captures the screenshot in the alert's notification language", async () => {
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        notificationPref: "email",
        sendOutageScreenshot: true,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:00:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();
    await getNotificationContext("failure").buildEmailAttachments?.("tr");

    expect(mocks.buildFailureScreenshotAttachment).toHaveBeenCalledOnce();
    expect(mocks.buildFailureScreenshotAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ id: "monitor-1" }),
      expect.any(Date),
      expect.any(Function),
      expect.objectContaining({ language: "tr" })
    );
  });

  it("keeps the screenshot for keyword failures even when the page loads", async () => {
    mocks.dueMonitors = [
      buildMonitor({
        monitorType: "keyword",
        status: "down",
        notificationPref: "email",
        sendOutageScreenshot: true,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:00:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();
    await getNotificationContext("failure").buildEmailAttachments?.("en");

    expect(mocks.buildFailureScreenshotAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ monitorType: "keyword" }),
      expect.any(Date),
      expect.any(Function),
      { checkStatusCode: 500, skipWhenSiteResponds: false, language: "en" }
    );
  });

  it("keeps the screenshot for redirect-limit failures because the browser follows the redirect", async () => {
    mocks.checkResult = {
      ...mocks.checkResult,
      statusCode: 301,
      errorMessage: "HTTP 301 redirect response was not followed within the configured redirect limit.",
      failureReason: "redirect",
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        notificationPref: "email",
        sendOutageScreenshot: true,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:00:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();
    await getNotificationContext("failure").buildEmailAttachments?.("en");

    expect(mocks.buildFailureScreenshotAttachment).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Date),
      expect.any(Function),
      { checkStatusCode: 301, skipWhenSiteResponds: false, language: "en" }
    );
  });

  it("keeps the screenshot for a refused redirect reported as an HTTP status failure", async () => {
    // With custom expected codes the check reports a redirect it may not follow as http_status.
    mocks.checkResult = { ...mocks.checkResult, statusCode: 301, errorMessage: "Service returned HTTP 301.", failureReason: "http_status" };
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        notificationPref: "email",
        sendOutageScreenshot: true,
        expectedStatusCodes: "200",
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:00:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();
    await getNotificationContext("failure").buildEmailAttachments?.("en");

    expect(mocks.buildFailureScreenshotAttachment).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Date),
      expect.any(Function),
      { checkStatusCode: 301, skipWhenSiteResponds: false, language: "en" }
    );
  });

  it("keeps the screenshot for POST monitors because the browser can only load the page with GET", async () => {
    mocks.dueMonitors = [
      buildMonitor({
        method: "POST",
        status: "down",
        notificationPref: "email",
        sendOutageScreenshot: true,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:00:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();
    await getNotificationContext("failure").buildEmailAttachments?.("en");

    expect(mocks.buildFailureScreenshotAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ method: "POST" }),
      expect.any(Date),
      expect.any(Function),
      { checkStatusCode: 500, skipWhenSiteResponds: false, language: "en" }
    );
  });

  it("attaches a screenshot to status-change notifications when capture succeeds", async () => {
    const screenshot = {
      filename: "sentrovia-api-status-change.jpg",
      content: Buffer.from("image"),
      contentType: "image/jpeg",
    };
    mocks.buildFailureScreenshotAttachment.mockResolvedValue(screenshot);
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 204,
      latencyMs: 90,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [
      buildMonitor({
        status: "up",
        statusCode: 200,
        notificationPref: "email",
        sendOutageScreenshot: true,
      }),
    ];

    await runCycleAndSendAlerts();

    const notificationContext = getNotificationContext("status-change");
    expect(notificationContext.emailAttachments).toBeUndefined();
    expect(notificationContext.buildEmailAttachments).toEqual(expect.any(Function));
    expect(mocks.buildFailureScreenshotAttachment).not.toHaveBeenCalled();

    await expect(notificationContext.buildEmailAttachments?.("en")).resolves.toEqual([screenshot]);
    expect(mocks.buildFailureScreenshotAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ id: "monitor-1" }),
      new Date("2026-05-08T07:00:00.000Z"),
      expect.any(Function),
      { checkStatusCode: 204, skipWhenSiteResponds: false, language: "en" }
    );
  });

  it("does not send a down alert when final verification already recovered", async () => {
    mocks.checkResults = [
      {
        ok: true,
        status: "up",
        statusCode: 200,
        latencyMs: 80,
        errorMessage: null,
        checkedAt: new Date("2026-05-08T07:00:00.000Z"),
        sslExpiresAt: null,
      },
    ];
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        retries: 2,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
        lastFailureAt: new Date("2026-05-08T06:59:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "up",
        nextCheckAt: new Date("2026-05-08T07:05:00.000Z"),
        lastFailureAt: null,
        verificationMode: false,
        verificationFailureCount: 0,
        consecutiveFailures: 0,
      }),
      "lease-1"
    );
    expect(mocks.incrementWorkerCheckedCount).toHaveBeenCalledWith(1);
    expect(mocks.appendMonitorEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "verification",
        status: "up",
        message: "Verification recovered before outage confirmation.",
      })
    );
    expect(mocks.appendOutageEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "verification_recovered",
        title: "Verification recovered",
      })
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "failure" })
    );
  });

  it("rechecks the final failed verification and suppresses a stale outage when the service recovers", async () => {
    mocks.checkResults = [
      {
        ok: false,
        status: "down",
        statusCode: null,
        latencyMs: 7500,
        errorMessage: "Connection failed before the service returned a response.",
        failureReason: "connection",
        checkedAt: new Date("2026-05-08T07:00:00.000Z"),
        sslExpiresAt: null,
      },
      {
        ok: true,
        status: "up",
        statusCode: 200,
        latencyMs: 90,
        errorMessage: null,
        failureReason: null,
        checkedAt: new Date("2026-05-08T07:00:02.000Z"),
        sslExpiresAt: null,
      },
    ];
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        retries: 2,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
        lastFailureAt: new Date("2026-05-08T06:59:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.checkMonitor).toHaveBeenCalledTimes(2);
    expect(mocks.incrementWorkerCheckedCount).toHaveBeenCalledWith(2);
    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "up",
        statusCode: 200,
        lastFailureAt: null,
        verificationMode: false,
        verificationFailureCount: 0,
        consecutiveFailures: 0,
      }),
      "lease-1"
    );
    expect(mocks.appendOutageEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "verification_recovered",
        detail: "Final confirmation recovered before outage confirmation.",
        metadata: expect.objectContaining({ recoveredDuringFinalConfirmation: true }),
      })
    );
    expect(mocks.openOrUpdateOutage).not.toHaveBeenCalled();
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "failure" })
    );
    expect(mocks.buildFailureScreenshotAttachment).not.toHaveBeenCalled();
  });

  it("confirms an outage only after the final probe fails and reports the latest failure", async () => {
    mocks.checkResults = [
      {
        ok: false,
        status: "down",
        statusCode: null,
        latencyMs: 120,
        errorMessage: "Connection failed before the service returned a response.",
        failureReason: "connection",
        checkedAt: new Date("2026-05-08T07:00:00.000Z"),
        sslExpiresAt: null,
      },
      {
        ok: false,
        status: "down",
        statusCode: null,
        latencyMs: 10_000,
        errorMessage: "Service did not respond within 10s.",
        failureReason: "timeout",
        checkedAt: new Date("2026-05-08T07:00:10.000Z"),
        sslExpiresAt: null,
      },
    ];
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        retries: 2,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
        lastFailureAt: new Date("2026-05-08T06:59:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.checkMonitor).toHaveBeenCalledTimes(2);
    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "down",
        lastCheckedAt: new Date("2026-05-08T07:00:10.000Z"),
        lastErrorMessage: "Service did not respond within 10s.",
        verificationMode: false,
      }),
      "lease-1"
    );
    expect(mocks.openOrUpdateOutage).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: "Service did not respond within 10s." })
    );
    expect(mocks.sendMonitorNotifications).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "failure",
        message: "Service did not respond within 10s.",
        result: expect.objectContaining({ failureReason: "timeout" }),
      })
    );
  });

  it("releases the monitor without changing state or notifying when internet connectivity is unavailable", async () => {
    mocks.ensureWorkerConnectivity.mockResolvedValue({
      available: false,
      status: "offline",
      checkedAt: new Date("2026-05-08T07:00:01.000Z"),
      successfulTargets: 0,
      totalTargets: 3,
      message: "Internet connectivity unavailable.",
    });
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        retries: 2,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
        lastFailureAt: new Date("2026-05-08T06:59:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.checkMonitor).toHaveBeenCalledTimes(1);
    expect(mocks.releaseMonitorLease).toHaveBeenCalledWith("monitor-1", "lease-1");
    expect(mocks.recordMonitorResult).not.toHaveBeenCalled();
    expect(mocks.appendMonitorCheck).not.toHaveBeenCalled();
    expect(mocks.openOrUpdateOutage).not.toHaveBeenCalled();
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalled();
  });

  it("does not run a monitor whose lease was claimed by another worker while queued", async () => {
    mocks.renewMonitorLease.mockResolvedValueOnce(false);
    mocks.dueMonitors = [buildMonitor()];

    await runCycleAndSendAlerts();

    expect(mocks.renewMonitorLease).toHaveBeenCalledWith(
      "monitor-1",
      "lease-1",
      expect.objectContaining({ id: "monitor-1" })
    );
    expect(mocks.checkMonitor).not.toHaveBeenCalled();
    expect(mocks.recordMonitorResult).not.toHaveBeenCalled();
    expect(mocks.releaseMonitorLease).toHaveBeenCalledWith("monitor-1", "lease-1");
  });

  it("queues alerts while holding the lease and sends them after releasing it", async () => {
    mocks.sendMonitorNotifications.mockResolvedValue(true);
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        retries: 2,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
      }),
    ];

    await runCycleAndSendAlerts();

    const releaseOrder = mocks.releaseMonitorLease.mock.invocationCallOrder[0];
    const resultOrder = mocks.recordMonitorResult.mock.invocationCallOrder[0];
    const queuedOrder = mocks.enqueueNotificationJob.mock.invocationCallOrder[0];
    const notificationOrder = mocks.sendMonitorNotifications.mock.invocationCallOrder[0];
    expect(releaseOrder).toBeGreaterThan(resultOrder);
    expect(releaseOrder).toBeGreaterThan(queuedOrder);
    // A slow screenshot or mail server no longer keeps the monitor leased.
    expect(notificationOrder).toBeGreaterThan(releaseOrder);
  });

  it("releases the monitor lease when a check throws unexpectedly", async () => {
    mocks.checkMonitor.mockRejectedValueOnce(new Error("Checker crashed."));
    mocks.dueMonitors = [buildMonitor()];

    await runCycleAndSendAlerts();

    expect(mocks.releaseMonitorLease).toHaveBeenCalledWith("monitor-1", "lease-1");
    expect(mocks.recordWorkerCycleMetric).toHaveBeenCalledWith(
      expect.objectContaining({ claimedMonitors: 1, completedMonitors: 0, errorMessage: "Checker crashed." })
    );
  });

  it("records configuration failures as pending checks without opening an outage", async () => {
    mocks.checkResult = {
      ok: false,
      status: "down",
      statusCode: null,
      latencyMs: 4,
      errorMessage: "Unsupported monitor type: legacy.",
      failureReason: "configuration",
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [buildMonitor()];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorCheck).toHaveBeenCalledWith(
      expect.objectContaining({ status: "pending", statusCode: null })
    );
    expect(mocks.openOrUpdateOutage).not.toHaveBeenCalled();
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalled();
  });

  it("keeps the one-minute verification schedule after a configuration failure", async () => {
    mocks.checkResult = {
      ok: false,
      status: "down",
      statusCode: null,
      latencyMs: 4,
      errorMessage: "Checker failed unexpectedly.",
      failureReason: "configuration",
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [buildMonitor({
      status: "pending",
      intervalValue: 15,
      retries: 3,
      verificationMode: true,
      verificationFailureCount: 1,
    })];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "pending",
        nextCheckAt: new Date("2026-05-08T07:01:00.000Z"),
        verificationMode: true,
        verificationFailureCount: 1,
      }),
      "lease-1"
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalled();
  });

  it("keeps rechecking a confirmed outage after a configuration failure", async () => {
    mocks.checkResult = {
      ok: false,
      status: "down",
      statusCode: null,
      latencyMs: 4,
      errorMessage: "Checker failed unexpectedly.",
      failureReason: "configuration",
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [buildMonitor({ status: "down", intervalValue: 15 })];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalledWith(
      "monitor-1",
      expect.objectContaining({
        status: "down",
        nextCheckAt: new Date("2026-05-08T07:01:00.000Z"),
      }),
      "lease-1"
    );
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalled();
  });

  it("uses longer timeouts for verification rechecks", async () => {
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        timeout: 5000,
        retries: 3,
        verificationMode: true,
        verificationFailureCount: 1,
        consecutiveFailures: 1,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.checkMonitor).toHaveBeenCalledWith(
      expect.objectContaining({ timeout: 7500 }),
      { allowPrivateTargets: false }
    );
  });

  it("uses the capped escalation for the final configured verification attempt", async () => {
    mocks.dueMonitors = [
      buildMonitor({
        status: "pending",
        timeout: 5000,
        retries: 3,
        verificationMode: true,
        verificationFailureCount: 2,
        consecutiveFailures: 2,
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.checkMonitor).toHaveBeenCalledTimes(2);
    expect(mocks.checkMonitor).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ timeout: 10000 }),
      { allowPrivateTargets: false }
    );
    expect(mocks.checkMonitor).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ timeout: 10000 }),
      { allowPrivateTargets: false }
    );
  });

  it("does not write events or notifications when a claimed monitor was paused mid-cycle", async () => {
    mocks.recordMonitorResult.mockResolvedValue(null);
    mocks.dueMonitors = [buildMonitor({ status: "up", retries: 3 })];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorCheck).not.toHaveBeenCalled();
    expect(mocks.appendMonitorEvent).not.toHaveBeenCalled();
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalled();
    expect(mocks.recordWorkerCycleMetric).toHaveBeenCalledWith(
      expect.objectContaining({ claimedMonitors: 1, completedMonitors: 0 })
    );
    expect(mocks.updateWorkerState).toHaveBeenLastCalledWith(
      expect.objectContaining({ statusMessage: "Completed 0 of 1 monitor check(s)." })
    );
  });

  it("does not queue an alert when the monitor lease was revoked after its result was recorded", async () => {
    mocks.isMonitorLeaseActive.mockResolvedValue(false);
    mocks.dueMonitors = [
      buildMonitor({
        status: "down",
        retries: 1,
        consecutiveFailures: 4,
        lastFailureAt: new Date("2026-05-08T06:55:00.000Z"),
      }),
    ];

    await runCycleAndSendAlerts();

    expect(mocks.recordMonitorResult).toHaveBeenCalled();
    expect(mocks.enqueueNotificationJob).not.toHaveBeenCalled();
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalled();
    expect(mocks.isMonitorLeaseActive).toHaveBeenCalledWith("monitor-1", "lease-1");
  });

  it("stops writing once a revoked lease is rechecked after the confirmation window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-05-08T07:00:05.000Z"));
      mocks.isMonitorLeaseActive.mockResolvedValue(false);
      // A slow write moves past the window in which a confirmed lease is trusted.
      mocks.appendMonitorCheck.mockImplementation(async () => {
        vi.setSystemTime(new Date(Date.now() + 2_000));
        return null;
      });
      mocks.checkResult = {
        ok: true,
        status: "up",
        statusCode: 200,
        latencyMs: 80,
        errorMessage: null,
        failureReason: null,
        checkedAt: new Date("2026-05-08T07:00:00.000Z"),
        sslExpiresAt: null,
      };
      mocks.dueMonitors = [buildMonitor({ status: "up", retries: 3 })];

      await runCycleAndSendAlerts();

      expect(mocks.appendMonitorCheck).toHaveBeenCalledTimes(1);
      expect(mocks.appendMonitorEvent).not.toHaveBeenCalled();
      expect(mocks.isMonitorLeaseActive).toHaveBeenCalledWith("monitor-1", "lease-1");
    } finally {
      mocks.appendMonitorCheck.mockReset();
      vi.useRealTimers();
    }
  });

  it("stores the request step timings with each check", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 80,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
      timings: { dnsMs: 4, connectMs: 11, tlsMs: 20, firstByteMs: 40 },
    };
    mocks.dueMonitors = [buildMonitor({ status: "up" })];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorCheck).toHaveBeenCalledWith(expect.objectContaining({
      status: "up",
      timings: { dnsMs: 4, connectMs: 11, tlsMs: 20, firstByteMs: 40 },
    }));
  });

  it("checks a healthy monitor's lease without a query per write", async () => {
    mocks.checkResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 80,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };
    mocks.dueMonitors = [buildMonitor({ status: "up", retries: 3 })];

    await runCycleAndSendAlerts();

    expect(mocks.appendMonitorCheck).toHaveBeenCalled();
    expect(mocks.appendMonitorEvent).toHaveBeenCalled();
    // The history lock and the fenced result update already confirm the lease.
    expect(mocks.isMonitorLeaseActive).not.toHaveBeenCalled();
  });

  it("does not persist a completed probe when reset wins the history lock", async () => {
    mocks.withMonitorClaimHistoryLock.mockResolvedValueOnce(null);
    mocks.dueMonitors = [buildMonitor({ status: "up" })];

    await runCycleAndSendAlerts();

    expect(mocks.withMonitorClaimHistoryLock).toHaveBeenCalledWith(
      "monitor-1",
      "lease-1",
      expect.any(Function)
    );
    expect(mocks.recordMonitorResult).not.toHaveBeenCalled();
    expect(mocks.appendMonitorCheck).not.toHaveBeenCalled();
    expect(mocks.appendMonitorEvent).not.toHaveBeenCalled();
    expect(mocks.sendMonitorNotifications).not.toHaveBeenCalled();
  });


  describe("independent monitor slots", () => {
    const healthyResult: CheckResult = {
      ok: true,
      status: "up",
      statusCode: 200,
      latencyMs: 80,
      errorMessage: null,
      failureReason: null,
      checkedAt: new Date("2026-05-08T07:00:00.000Z"),
      sslExpiresAt: null,
    };

    // Monitors whose id starts with "slow" stay in their check until released.
    function holdSlowChecks() {
      const releases: Array<() => void> = [];
      mocks.checkMonitor.mockImplementation((monitor: Monitor) => monitor.id.startsWith("slow")
        ? new Promise<CheckResult>((resolve) => releases.push(() => resolve(healthyResult)))
        : Promise.resolve(healthyResult));
      return {
        async releaseAll() {
          await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
          for (const release of releases.splice(0)) release();
        },
        count: () => releases.length,
      };
    }

    it("checks other monitors while a slow monitor is still running", async () => {
      const slowChecks = holdSlowChecks();
      mocks.claimDueMonitors
        .mockResolvedValueOnce([buildMonitor({ id: "slow-site" })])
        .mockResolvedValueOnce([buildMonitor({ id: "fast-site" })]);
      const dispatcher = createMonitorDispatcher({ concurrency: 4 });

      const slowDispatch = await dispatcher.dispatch();
      const fastDispatch = await dispatcher.dispatch();
      await fastDispatch.completion;

      expect(mocks.releaseMonitorLease).toHaveBeenCalledWith("fast-site", "lease-1");
      expect(mocks.releaseMonitorLease).not.toHaveBeenCalledWith("slow-site", "lease-1");
      expect(dispatcher.getActiveCheckCount()).toBe(1);

      await slowChecks.releaseAll();
      await slowDispatch.completion;
      expect(mocks.releaseMonitorLease).toHaveBeenCalledWith("slow-site", "lease-1");
      expect(dispatcher.getActiveCheckCount()).toBe(0);
    });

    it("claims only as many monitors as there are free slots", async () => {
      const slowChecks = holdSlowChecks();
      mocks.claimDueMonitors
        .mockResolvedValueOnce([buildMonitor({ id: "slow-a" }), buildMonitor({ id: "slow-b" })])
        .mockResolvedValueOnce([]);
      const dispatcher = createMonitorDispatcher({ concurrency: 3 });

      await dispatcher.dispatch();
      await dispatcher.dispatch();

      expect(mocks.claimDueMonitors).toHaveBeenNthCalledWith(1, expect.any(Date), { limit: 3, verificationLimit: 1 });
      expect(mocks.claimDueMonitors).toHaveBeenNthCalledWith(2, expect.any(Date), { limit: 1, verificationLimit: 1 });

      dispatcher.stop();
      await slowChecks.releaseAll();
      await dispatcher.drain();
    });

    it("keeps half of the slots free of long verification probes", async () => {
      const slowChecks = holdSlowChecks();
      mocks.claimDueMonitors
        .mockResolvedValueOnce([
          buildMonitor({ id: "slow-verify-a", status: "pending", verificationMode: true, verificationFailureCount: 1 }),
          buildMonitor({ id: "slow-verify-b", status: "pending", verificationMode: true, verificationFailureCount: 1 }),
        ])
        .mockResolvedValueOnce([]);
      const dispatcher = createMonitorDispatcher({ concurrency: 4 });

      await dispatcher.dispatch();
      await dispatcher.dispatch();

      expect(mocks.claimDueMonitors).toHaveBeenNthCalledWith(2, expect.any(Date), { limit: 2, verificationLimit: 0 });

      dispatcher.stop();
      await slowChecks.releaseAll();
      await dispatcher.drain();
    });

    it("does not claim while every slot is busy and refills a slot as soon as it frees", async () => {
      const slowChecks = holdSlowChecks();
      mocks.claimDueMonitors
        .mockResolvedValueOnce([buildMonitor({ id: "slow-site" })])
        .mockResolvedValueOnce([buildMonitor({ id: "next-site" })]);
      const dispatcher = createMonitorDispatcher({ concurrency: 1, refillDelayMs: 0 });

      await dispatcher.dispatch();
      await expect(dispatcher.dispatch()).resolves.toMatchObject({ claimed: 0 });
      expect(mocks.claimDueMonitors).toHaveBeenCalledOnce();

      await slowChecks.releaseAll();
      await vi.waitFor(() => expect(mocks.releaseMonitorLease).toHaveBeenCalledWith("next-site", "lease-1"));
      await dispatcher.drain();

      // The refilled slot was full again, so it looks once more; nothing is due, and it settles there.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const claimsAfterSettling = mocks.claimDueMonitors.mock.calls.length;
      expect(claimsAfterSettling).toBe(3);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mocks.claimDueMonitors).toHaveBeenCalledTimes(claimsAfterSettling);
    });

    it("stops refilling and waits for running checks when stopped", async () => {
      const slowChecks = holdSlowChecks();
      mocks.claimDueMonitors.mockResolvedValueOnce([buildMonitor({ id: "slow-site" })]);
      const dispatcher = createMonitorDispatcher({ concurrency: 1, refillDelayMs: 0 });
      await dispatcher.dispatch();

      dispatcher.stop();
      let drained = false;
      const drain = dispatcher.drain().then(() => { drained = true; });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(drained).toBe(false);

      await slowChecks.releaseAll();
      await drain;
      await new Promise((resolve) => setTimeout(resolve, 10));
      await expect(dispatcher.dispatch()).resolves.toMatchObject({ claimed: 0 });
      expect(mocks.claimDueMonitors).toHaveBeenCalledOnce();
    });

    it("does not refill slots while the worker is paused", async () => {
      const slowChecks = holdSlowChecks();
      mocks.claimDueMonitors.mockResolvedValueOnce([buildMonitor({ id: "slow-site" })]);
      const dispatcher = createMonitorDispatcher({ concurrency: 1, refillDelayMs: 0 });
      dispatcher.setDispatchGuard(async () => false);
      await dispatcher.dispatch();

      await slowChecks.releaseAll();
      await dispatcher.drain();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(mocks.claimDueMonitors).toHaveBeenCalledOnce();
    });

    it("does not keep reclaiming monitors whose checks end without a result while offline", async () => {
      mocks.ensureWorkerConnectivity.mockResolvedValue({ available: false, message: "Internet connectivity unavailable." });
      // The failed check leaves the monitor due, so every claim would return it again.
      mocks.claimDueMonitors.mockResolvedValue([buildMonitor({ id: "offline-site" })]);
      mocks.countDueMonitors.mockResolvedValue(30);
      const dispatcher = createMonitorDispatcher({ concurrency: 1, refillDelayMs: 0 });

      await (await dispatcher.dispatch()).completion;
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(mocks.recordMonitorResult).not.toHaveBeenCalled();
      expect(mocks.claimDueMonitors).toHaveBeenCalledOnce();
    });

    it("does not clear an error recorded elsewhere when a batch finishes cleanly", async () => {
      mocks.checkMonitor.mockResolvedValue(healthyResult);
      mocks.claimDueMonitors.mockResolvedValueOnce([buildMonitor({ id: "healthy-site" })]);
      const dispatcher = createMonitorDispatcher({ concurrency: 4 });

      await (await dispatcher.dispatch()).completion;

      const finalState = mocks.updateWorkerState.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(finalState).toMatchObject({ statusMessage: "Completed 1 monitor check(s)." });
      expect(finalState).not.toHaveProperty("lastErrorAt");
      expect(finalState).not.toHaveProperty("lastErrorMessage");
    });

    it("keeps renewing the lease of a long check and stops before releasing it", async () => {
      const slowChecks = holdSlowChecks();
      mocks.claimDueMonitors.mockResolvedValueOnce([buildMonitor({ id: "slow-site" })]);
      const dispatcher = createMonitorDispatcher({ concurrency: 1, leaseHeartbeatMs: 5 });

      const dispatch = await dispatcher.dispatch();
      await vi.waitFor(() => expect(
        mocks.renewMonitorLease.mock.calls.filter((call) => call[3]?.heartbeat === true).length
      ).toBeGreaterThanOrEqual(3));

      await slowChecks.releaseAll();
      await dispatch.completion;
      const renewalsAtRelease = mocks.renewMonitorLease.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(mocks.renewMonitorLease).toHaveBeenCalledTimes(renewalsAtRelease);
      const lastRenewal = Math.max(...mocks.renewMonitorLease.mock.invocationCallOrder);
      const release = mocks.releaseMonitorLease.mock.invocationCallOrder[0];
      expect(release).toBeGreaterThan(lastRenewal);
    });

    it("records how long the batch's monitors had been due when their checks started", async () => {
      mocks.checkMonitor.mockResolvedValue(healthyResult);
      const now = Date.now();
      mocks.claimDueMonitors.mockResolvedValueOnce([
        buildMonitor({ id: "on-time", nextCheckAt: new Date(now - 1_000) }),
        buildMonitor({ id: "late", nextCheckAt: new Date(now - 41_000) }),
        buildMonitor({ id: "new", nextCheckAt: null }),
      ]);
      const dispatcher = createMonitorDispatcher({ concurrency: 4 });

      await (await dispatcher.dispatch()).completion;

      const metric = mocks.recordWorkerCycleMetric.mock.calls[0][0];
      // The monitor without a due time is left out of the average, and the sample count says so.
      expect(metric.scheduleLagSamples).toBe(2);
      expect(metric.maxScheduleLagMs).toBeGreaterThanOrEqual(41_000);
      expect(metric.maxScheduleLagMs).toBeLessThan(42_000);
      expect(metric.averageScheduleLagMs).toBeGreaterThanOrEqual(21_000);
      expect(metric.averageScheduleLagMs).toBeLessThan(22_000);
    });

    it("abandons a hung check, frees its slot and lets its lease expire", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      // The check never returns, like a query waiting on a lock forever.
      mocks.checkMonitor.mockImplementation(() => new Promise<CheckResult>(() => undefined));
      mocks.claimDueMonitors.mockResolvedValueOnce([buildMonitor({ id: "hung-site", name: "Hung site" })]);
      const dispatcher = createMonitorDispatcher({ concurrency: 1, leaseHeartbeatMs: 5, checkWatchdogMs: () => 40 });

      await (await dispatcher.dispatch()).completion;
      const renewalsAfterAbandon = mocks.renewMonitorLease.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(dispatcher.getActiveCheckCount()).toBe(0);
      expect(mocks.renewMonitorLease).toHaveBeenCalledTimes(renewalsAfterAbandon);
      expect(mocks.recordWorkerCycleMetric).toHaveBeenCalledWith(expect.objectContaining({
        claimedMonitors: 1,
        completedMonitors: 0,
        errorMessage: expect.stringContaining("The check of monitor Hung site did not finish within"),
      }));
      consoleError.mockRestore();
    });

    it("records each finished batch without holding back later batches", async () => {
      const slowChecks = holdSlowChecks();
      mocks.claimDueMonitors
        .mockResolvedValueOnce([buildMonitor({ id: "slow-site" })])
        .mockResolvedValueOnce([buildMonitor({ id: "fast-site" })]);
      const dispatcher = createMonitorDispatcher({ concurrency: 4 });

      await dispatcher.dispatch();
      await (await dispatcher.dispatch()).completion;

      expect(mocks.recordWorkerCycleMetric).toHaveBeenCalledOnce();
      expect(mocks.recordWorkerCycleMetric).toHaveBeenCalledWith(
        expect.objectContaining({ claimedMonitors: 1, completedMonitors: 1, successCount: 1 })
      );

      await slowChecks.releaseAll();
      await dispatcher.drain();
      expect(mocks.recordWorkerCycleMetric).toHaveBeenCalledTimes(2);
    });
  });
});

describe("schedule lag", () => {
  it("measures from the moment the monitor became due and never goes negative", () => {
    const startedAt = new Date("2026-05-08T07:00:30.000Z");

    expect(calculateScheduleLagMs({ nextCheckAt: new Date("2026-05-08T07:00:00.000Z"), pausedUntil: null }, startedAt)).toBe(30_000);
    expect(calculateScheduleLagMs({ nextCheckAt: new Date("2026-05-08T07:01:00.000Z"), pausedUntil: null }, startedAt)).toBe(0);
    expect(calculateScheduleLagMs({ nextCheckAt: null, pausedUntil: null }, startedAt)).toBeNull();
  });

  it("counts a paused monitor as due only once its pause ends", () => {
    // Renaming a monitor during a one-day pause moves nextCheckAt to the edit time.
    const editedAt = new Date("2026-05-07T07:00:00.000Z");
    const pauseEnds = new Date("2026-05-08T07:00:00.000Z");

    expect(calculateScheduleLagMs(
      { nextCheckAt: editedAt, pausedUntil: pauseEnds },
      new Date("2026-05-08T07:00:04.000Z")
    )).toBe(4_000);
  });

  it("stays within the metric column after a worker was stopped for weeks", () => {
    const startedAt = new Date("2026-05-08T07:00:00.000Z");
    const monthsAgo = new Date("2026-01-01T00:00:00.000Z");

    expect(calculateScheduleLagMs({ nextCheckAt: monthsAgo, pausedUntil: null }, startedAt)).toBe(2_147_483_647);
  });
});

describe("verification timeout escalation", () => {
  it("keeps normal checks at their configured timeout", () => {
    expect(calculateVerificationTimeout(5000, 0)).toBe(5000);
  });

  it("increases verification timeout and caps it", () => {
    expect(calculateVerificationTimeout(5000, 1)).toBe(7500);
    expect(calculateVerificationTimeout(5000, 2)).toBe(10000);
    expect(calculateVerificationTimeout(100000, 2)).toBe(200000);
  });

  it("gives even the longest monitor timeout twice its time during verification", () => {
    expect(calculateVerificationTimeout(60000, 1)).toBe(90000);
    expect(calculateVerificationTimeout(60000, 2)).toBe(120000);
    expect(calculateVerificationTimeout(120000, 1)).toBe(180000);
    expect(calculateVerificationTimeout(120000, 2)).toBe(240000);
    expect(calculateVerificationTimeout(120000, 10)).toBe(240000);
  });
});

function buildMonitor(overrides: Partial<Monitor> = {}): Monitor {
  const now = new Date("2026-05-08T06:59:00.000Z");

  return {
    id: "monitor-1",
    workspaceId: "workspace-1",
    userId: "user-1",
    name: "API",
    monitorType: "http",
    url: "https://api.example.com",
    companyId: null,
    company: null,
    status: "up",
    statusCode: 200,
    uptime: "100%",
    isActive: true,
    pausedUntil: null,
    publishOnStatusPage: false,
    isFavorite: false,
    isCritical: false,
    deletedAt: null,
    deletedWasActive: null,
    lastCheckedAt: now,
    nextCheckAt: now,
    leaseToken: "lease-1",
    leaseExpiresAt: null,
    lastSuccessAt: now,
    lastFailureAt: null,
    sslExpiresAt: null,
    lastErrorMessage: null,
    consecutiveFailures: 0,
    verificationMode: false,
    verificationFailureCount: 0,
    recoverySuccessCount: 0,
    latencyMs: 100,
    notificationPref: "none",
    notificationLanguage: "default",
    notifEmail: null,
    telegramBotToken: null,
    telegramChatId: null,
    heartbeatToken: null,
    heartbeatTokenHash: null,
    heartbeatLastReceivedAt: null,
    intervalValue: 5,
    intervalUnit: "dk",
    timeout: 5000,
    slowResponseThresholdMs: null,
    slowResponseAlertsEnabled: true,
    expectedStatusCodes: null,
    retries: 3,
    recoveryThreshold: 1,
    method: "GET",
    databaseSsl: true,
    databaseTlsVerify: true,
    databasePasswordEncrypted: null,
    keywordQuery: null,
    keywordInvert: false,
    jsonPath: null,
    jsonExpectedValue: null,
    jsonMatchMode: "equals",
    dnsExpectedValues: null,
    dnsMatchMode: "includes",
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
    telegramTemplate: null,
    emailSubject: null,
    emailHeadline: null,
    emailBody: null,
    slowResponseEmailSubject: null,
    slowResponseEmailHeadline: null,
    slowResponseEmailBody: null,
    slowResponseTelegramTemplate: null,
    recoveryEmailSubject: null,
    recoveryEmailHeadline: null,
    recoveryEmailBody: null,
    recoveryTelegramTemplate: null,
    prolongedDowntimeEmailSubject: null,
    prolongedDowntimeEmailHeadline: null,
    prolongedDowntimeEmailBody: null,
    prolongedDowntimeTelegramTemplate: null,
    sslExpiryEmailSubject: null,
    sslExpiryEmailHeadline: null,
    sslExpiryEmailBody: null,
    sslExpiryTelegramTemplate: null,
    sendOutageScreenshot: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

// Runs a cycle and then sends what it queued, as the notification dispatcher would.
async function runCycleAndSendAlerts() {
  const claimed = await runMonitoringCycle();
  await flushQueuedNotifications();
  return claimed;
}

async function flushQueuedNotifications() {
  for (const job of mocks.notificationJobs) {
    if (job.status !== "pending") continue;
    Object.assign(job, { status: "processing", claimToken: `claim-${job.id}`, attempts: job.attempts + 1 });
    await processNotificationJob(job);
  }
}

function getNotificationContext(kind: NotificationContext["kind"]) {
  const call = mocks.sendMonitorNotifications.mock.calls.find(
    ([context]) => (context as NotificationContext).kind === kind
  );

  if (!call) {
    throw new Error(`Expected ${kind} notification to be sent.`);
  }

  return call[0] as NotificationContext;
}
