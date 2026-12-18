import { describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  buildConfigurationScheduleUpdate,
  buildMonitorHistoryResetState,
  buildMonitorTargetResetState,
  buildRestoredMonitorState,
  calculateMonitorLeaseMs,
  filterDuplicateMonitorInputs,
  getMonitorImportIdentityKey,
  hasMonitorTargetConflict,
  pickBulkFields,
  listReservedMonitorTargets,
  normalizeHeartbeatTokenInput,
  queueMonitorRecheck,
  hasMonitorTargetChanged,
  resolveMonitorBatchSize,
  selectDueMonitorsForCycle,
  spreadInitialMonitorChecks,
  summarizeCompanyRecentChecks,
} from "@/lib/monitors/service";
import type { MonitorInput } from "@/lib/monitors/schemas";
import { buildMonitorIdentityKey } from "@/lib/monitors/targets";
import { buildHeartbeatMonitorTarget } from "@/lib/monitors/targets";
import { hashSecretValue } from "@/lib/security/encryption";

describe("monitor due selection", () => {
  it("keeps leases longer than the slowest monitor timeout", () => {
    expect(calculateMonitorLeaseMs([{ timeout: 120_000 }])).toBe(240_000);
  });

  it("keeps verification leases long enough for the final confirmation probe", () => {
    expect(calculateMonitorLeaseMs([{ timeout: 60_000, verificationMode: true }])).toBe(360_000);
  });

  it("keeps queued monitors leased across every concurrency wave", () => {
    const monitors = Array.from({ length: 9 }, () => ({ timeout: 120_000 }));

    expect(calculateMonitorLeaseMs(monitors, 2)).toBe(720_000);
  });

  it("prioritizes verification checks before normal due monitors within the batch", () => {
    const selected = selectDueMonitorsForCycle(
      [
        buildDueMonitor("normal-old", false, "2026-05-08T06:55:00.000Z"),
        buildDueMonitor("normal-newer", false, "2026-05-08T06:56:00.000Z"),
        buildDueMonitor("verification", true, "2026-05-08T06:59:00.000Z"),
      ],
      new Map([["workspace-1", 2]])
    );

    expect(selected.map((monitor) => monitor.id)).toEqual(["verification", "normal-old"]);
  });

  it("shares one workspace batch limit across monitors created by different members", () => {
    const selected = selectDueMonitorsForCycle(
      [
        buildDueMonitor("member-1-verification", true, "2026-05-08T06:59:00.000Z", "workspace-1", "member-1"),
        buildDueMonitor("member-1-normal", false, "2026-05-08T06:55:00.000Z", "workspace-1", "member-1"),
        buildDueMonitor("member-2-normal", false, "2026-05-08T06:55:00.000Z", "workspace-1", "member-2"),
      ],
      new Map([["workspace-1", 1]])
    );

    expect(selected.map((monitor) => monitor.id)).toEqual(["member-1-verification"]);
  });

  it("keeps batch limits independent between workspaces", () => {
    const selected = selectDueMonitorsForCycle(
      [
        buildDueMonitor("workspace-1-verification", true, "2026-05-08T06:59:00.000Z", "workspace-1"),
        buildDueMonitor("workspace-1-normal", false, "2026-05-08T06:55:00.000Z", "workspace-1"),
        buildDueMonitor("workspace-2-normal", false, "2026-05-08T06:55:00.000Z", "workspace-2"),
      ],
      new Map([
        ["workspace-1", 1],
        ["workspace-2", 1],
      ])
    );

    expect(selected.map((monitor) => monitor.id)).toEqual(["workspace-1-verification", "workspace-2-normal"]);
  });

  it("uses current workspace batch settings and only falls back to legacy values without a workspace row", () => {
    expect(resolveMonitorBatchSize({ monitoringBatchSize: 7 }, 99)).toBe(7);
    expect(resolveMonitorBatchSize({ monitoring_batch_size: 8 }, 99)).toBe(8);
    expect(resolveMonitorBatchSize({}, 99)).toBe(20);
    expect(resolveMonitorBatchSize(null, 9)).toBe(9);
  });
});

describe("manual monitor recheck", () => {
  it("queues only runnable monitors outside failure verification", async () => {
    const conditions: SQL[] = [];
    const where = vi.fn((condition: SQL) => {
      conditions.push(condition);
      return { returning: vi.fn().mockResolvedValue([{ id: "monitor-1" }]) };
    });
    const database = {
      update: vi.fn(() => ({ set: vi.fn(() => ({ where })) })),
    } as unknown as NonNullable<Parameters<typeof queueMonitorRecheck>[3]>;

    expect(await queueMonitorRecheck("user-1", "monitor-1", "workspace-1", database)).toBe(true);

    const query = new PgDialect().sqlToQuery(conditions[0]!);
    expect(query.sql).toContain('"monitors"."verification_mode" =');
    expect(query.params).toContain(false);
    expect(query.sql).toContain('"monitors"."is_active" =');
    expect(query.sql).toContain('"monitors"."workspace_id" =');
    expect(query.sql).toContain('"monitors"."lease_expires_at"');
    expect(query.sql).toContain('"monitors"."next_check_at"');
    expect(query.sql).not.toContain('"monitors"."next_check_at" is null');
  });
});

describe("monitor configuration scheduling", () => {
  it("makes an edited active monitor due immediately", () => {
    const now = new Date("2026-08-24T12:00:00.000Z");

    expect(buildConfigurationScheduleUpdate(true, true, now)).toEqual({ nextCheckAt: now });
  });

  it("does not schedule inactive monitors", () => {
    const now = new Date("2026-08-24T12:00:00.000Z");

    expect(buildConfigurationScheduleUpdate(true, false, now)).toEqual({});
    expect(buildConfigurationScheduleUpdate(false, false, now)).toEqual({});
  });

});

describe("monitor restore state", () => {
  it("does not revive stale outage and verification state after undo", () => {
    expect(buildRestoredMonitorState()).toEqual({
      status: "pending",
      statusCode: null,
      uptime: "--",
      lastCheckedAt: null,
      lastFailureAt: null,
      sslExpiresAt: null,
      lastErrorMessage: null,
      consecutiveFailures: 0,
      verificationMode: false,
      verificationFailureCount: 0,
      recoverySuccessCount: 0,
      latencyMs: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });
  });
});

describe("monitor history reset state", () => {
  it("clears runtime health without changing monitor configuration", () => {
    const now = new Date("2026-09-14T12:00:00.000Z");
    const state = buildMonitorHistoryResetState(now);

    expect(state).toMatchObject({
      status: "pending",
      statusCode: null,
      uptime: "--",
      heartbeatLastReceivedAt: null,
      lastCheckedAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastErrorMessage: null,
      consecutiveFailures: 0,
      verificationMode: false,
      verificationFailureCount: 0,
      latencyMs: null,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: now,
    });
    expect(state).not.toHaveProperty("name");
    expect(state).not.toHaveProperty("url");
    expect(state).not.toHaveProperty("isActive");
    expect(state).not.toHaveProperty("pausedUntil");
    expect(state).not.toHaveProperty("notificationPref");
  });
});

describe("monitor target changes", () => {
  it("distinguishes target identity changes from ordinary setting edits", () => {
    const existing = { monitorType: "http", url: "https://example.com/health" };

    expect(hasMonitorTargetChanged(existing, { ...existing })).toBe(false);
    expect(hasMonitorTargetChanged(existing, { ...existing, url: "https://example.com/status" })).toBe(true);
    expect(hasMonitorTargetChanged(existing, { monitorType: "ping", url: "ping://example.com" })).toBe(true);
  });

  it("clears stale target health while scheduling the replacement immediately", () => {
    const now = new Date("2026-08-25T10:00:00.000Z");

    expect(buildMonitorTargetResetState(true, now)).toMatchObject({
      status: "pending",
      statusCode: null,
      uptime: "--",
      lastCheckedAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      consecutiveFailures: 0,
      verificationMode: false,
      verificationFailureCount: 0,
      nextCheckAt: now,
    });
  });
});

describe("monitor target restoration", () => {
  it("does not reserve soft-deleted targets against recreation", async () => {
    const where = vi.fn<(condition: SQL) => Promise<never[]>>().mockResolvedValue([]);
    const database = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({ where })),
      })),
    } as unknown as NonNullable<Parameters<typeof listReservedMonitorTargets>[1]>;

    await listReservedMonitorTargets("user-1", database, "workspace-1");

    const query = new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
    expect(query.sql).toContain('"monitors"."deleted_at" is null');
    expect(query.sql).not.toContain('"monitors"."deleted_at" >=');
  });

  it("prevents restoring a target that has since been recreated", () => {
    expect(hasMonitorTargetConflict(
      [{ monitorType: "http", url: "https://example.com/health" }],
      [{ monitorType: "http", url: "https://EXAMPLE.com/health" }]
    )).toBe(true);
  });

  it("prevents restoring duplicate deleted targets together", () => {
    expect(hasMonitorTargetConflict(
      [
        { monitorType: "ping", url: "ping://example.com" },
        { monitorType: "ping", url: "ping://example.com" },
      ],
      []
    )).toBe(true);
  });
});

describe("company recent check summary", () => {
  it("includes non-HTTP monitor latency while keeping status-code counts HTTP-only", () => {
    const summary = summarizeCompanyRecentChecks([
      { status: "up", statusCode: 200, latencyMs: 100 },
      { status: "up", statusCode: null, latencyMs: 300 },
      { status: "pending", statusCode: null, latencyMs: 900 },
    ]);

    expect(summary).toEqual({
      averageLatencyMs: 200,
      hasLatencySamples: true,
      statusCodes: [{ statusCode: 200, count: 1 }],
    });
  });
});

describe("heartbeat token input", () => {
  it("rejects invalid public heartbeat tokens before database lookup", () => {
    expect(normalizeHeartbeatTokenInput("short")).toBeNull();
    expect(normalizeHeartbeatTokenInput("x".repeat(256))).toBeNull();
  });

  it("trims and accepts valid public heartbeat tokens", () => {
    const token = "a".repeat(24);

    expect(normalizeHeartbeatTokenInput(` ${token} `)).toBe(token);
  });
});

describe("monitor import duplicate filtering", () => {
  it("keeps heartbeat imports with blank tokens because tokens are generated later", () => {
    const filtered = filterDuplicateMonitorInputs(
      [
        buildMonitorInput({ name: "Job A", monitorType: "heartbeat", heartbeatToken: "" }),
        buildMonitorInput({ name: "Job B", monitorType: "heartbeat", heartbeatToken: "" }),
      ],
      new Set()
    );

    expect(filtered.map((monitor) => monitor.name)).toEqual(["Job A", "Job B"]);
  });

  it("removes duplicate heartbeat imports when a token is explicitly provided", () => {
    const token = "heartbeat-token-123456";
    const filtered = filterDuplicateMonitorInputs(
      [
        buildMonitorInput({ name: "Job A", monitorType: "heartbeat", heartbeatToken: token }),
        buildMonitorInput({ name: "Job B", monitorType: "heartbeat", heartbeatToken: token }),
      ],
      new Set()
    );

    expect(filtered.map((monitor) => monitor.name)).toEqual(["Job A"]);
  });

  it("matches an explicit heartbeat token against its stored hashed target", () => {
    const token = "heartbeat-token-123456";
    const existingTargets = new Set([buildMonitorIdentityKey({
      monitorType: "heartbeat",
      url: buildHeartbeatMonitorTarget(hashSecretValue("heartbeat-token", token)),
    })]);
    expect(filterDuplicateMonitorInputs([
      buildMonitorInput({ name: "Existing job", monitorType: "heartbeat", heartbeatToken: token }),
    ], existingTargets)).toEqual([]);
    expect(getMonitorImportIdentityKey(buildMonitorInput({ monitorType: "heartbeat", heartbeatToken: token })))
      .toBe([...existingTargets][0]);
  });

  it("removes imports that duplicate existing monitor targets", () => {
    const existingTargets = new Set([
      buildMonitorIdentityKey({ monitorType: "http", url: "https://example.com/health" }),
    ]);
    const filtered = filterDuplicateMonitorInputs(
      [
        buildMonitorInput({ name: "Existing", url: "https://example.com/health" }),
        buildMonitorInput({ name: "New", url: "https://example.com/status" }),
      ],
      existingTargets
    );

    expect(filtered.map((monitor) => monitor.name)).toEqual(["New"]);
  });
});

describe("monitor cold start spread", () => {
  it("spreads imported monitors across their first interval up to five minutes", () => {
    const scheduled = spreadInitialMonitorChecks(
      Array.from({ length: 5 }, (_, index) => ({
        name: `Monitor ${index + 1}`,
        intervalValue: 5,
        intervalUnit: "dk",
      })),
      new Date("2026-05-08T07:00:00.000Z")
    );

    expect(scheduled.map((monitor) => monitor.nextCheckAt.toISOString())).toEqual([
      "2026-05-08T07:00:00.000Z",
      "2026-05-08T07:01:00.000Z",
      "2026-05-08T07:02:00.000Z",
      "2026-05-08T07:03:00.000Z",
      "2026-05-08T07:04:00.000Z",
    ]);
  });

  it("uses the shortest interval as the spread window for faster monitors", () => {
    const scheduled = spreadInitialMonitorChecks(
      [
        { name: "Fast", intervalValue: 30, intervalUnit: "sn" },
        { name: "Normal", intervalValue: 5, intervalUnit: "dk" },
        { name: "Slow", intervalValue: 1, intervalUnit: "sa" },
      ],
      new Date("2026-05-08T07:00:00.000Z")
    );

    expect(scheduled.map((monitor) => monitor.nextCheckAt.toISOString())).toEqual([
      "2026-05-08T07:00:00.000Z",
      "2026-05-08T07:00:10.000Z",
      "2026-05-08T07:00:20.000Z",
    ]);
  });
});

function buildDueMonitor(
  id: string,
  verificationMode: boolean,
  nextCheckAt: string,
  workspaceId = "workspace-1",
  userId = "user-1"
) {
  return {
    id,
    workspaceId,
    userId,
    verificationMode,
    nextCheckAt: new Date(nextCheckAt),
    createdAt: new Date("2026-05-08T06:00:00.000Z"),
  };
}

function buildMonitorInput(overrides: Partial<MonitorInput> = {}): MonitorInput {
  return {
    name: "Monitor",
    monitorType: "http",
    url: "https://example.com/health",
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
    companyId: null,
    company: null,
    notificationPref: "none",
    notificationLanguage: "default",
    notifEmail: null,
    telegramBotToken: null,
    telegramChatId: null,
    intervalValue: 5,
    intervalUnit: "dk",
    timeout: 5000,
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
    isActive: true,
    publishOnStatusPage: false,
    ...overrides,
  };
}

describe("bulk monitor edits", () => {
  const values = { workspaceId: "w-1", userId: "u-1", intervalValue: 1, tags: ["prod"], notifEmail: "ops@example.com" };

  it("writes only the changed settings, keeping ownership", () => {
    expect(pickBulkFields(values, ["intervalValue"])).toEqual({ workspaceId: "w-1", userId: "u-1", intervalValue: 1 });
  });

  it("ignores names that are not editable settings", () => {
    expect(pickBulkFields(values, ["url", "name"])).toEqual({ workspaceId: "w-1", userId: "u-1" });
  });

  it("writes every editable setting when no field list is given", () => {
    expect(pickBulkFields(values)).toEqual(values);
  });
});
