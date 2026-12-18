import crypto from "node:crypto";
import { and, asc, count, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import postgres from "postgres";
import { db, type DatabaseExecutor } from "@/lib/db";
import { monitors, userSettings, workspaceMembers, workspaceSettings, type Monitor } from "@/lib/db/schema";
import { env, getDatabaseUrl } from "@/lib/env";
import { encryptLegacyClaimedSecrets } from "@/lib/monitors/heartbeat-secrets";
import { resolveDatabaseSessionSettings } from "@/lib/db/session-settings";
import { calculateVerificationLeaseBudgetMs } from "@/lib/monitors/verification";
import { getMonitorUptimeById, NO_MONITOR_UPTIME_DATA } from "@/lib/monitoring/uptime";
import { decryptValueOrLegacyPlaintext } from "@/lib/security/encryption";
import { DEFAULT_SETTINGS } from "@/lib/settings/types";

const MONITOR_LEASE_MS = Math.max(env.workerPollIntervalMs * 6, 180_000);
const MONITOR_LEASE_SAFETY_MS = 120_000;
const MAX_DUE_WORKSPACES_PER_CYCLE = 100;
const DUE_WORKSPACE_QUERY_CONCURRENCY = 10;
// Each check slot holds at most one history lock, for its whole persist phase (including diagnostics).
// A pool smaller than the slot count made the eleventh concurrently failing monitor wait for a lock
// connection; the cap keeps a very high WORKER_CONCURRENCY within PostgreSQL's default limit of 100
// connections. Notification slots take the lock briefly to record a sent alert and get their own share.
const MIN_MONITOR_HISTORY_LOCK_POOL_SIZE = 10;
const MAX_MONITOR_HISTORY_LOCK_POOL_SIZE = 50;
// Lock connections idle out after a burst of failures instead of staying open.
const MONITOR_HISTORY_LOCK_IDLE_TIMEOUT_SECONDS = 60;
const globalForMonitorHistoryLock = globalThis as unknown as {
  monitorHistoryLockSql?: ReturnType<typeof postgres>;
};
const monitorHistoryLockSql = globalForMonitorHistoryLock.monitorHistoryLockSql ?? postgres(getDatabaseUrl(), {
  max: resolveMonitorHistoryLockPoolSize(env.workerConcurrency) + env.notificationConcurrency,
  idle_timeout: MONITOR_HISTORY_LOCK_IDLE_TIMEOUT_SECONDS,
  prepare: false,
  // Only statement and lock waits time out; the lock transaction stays open on purpose while the
  // monitor's result is persisted, so no idle-in-transaction limit applies here.
  connection: resolveDatabaseSessionSettings(),
});

if (process.env.NODE_ENV !== "production") {
  globalForMonitorHistoryLock.monitorHistoryLockSql = monitorHistoryLockSql;
}

export function resolveMonitorHistoryLockPoolSize(workerConcurrency: number) {
  return Math.min(
    MAX_MONITOR_HISTORY_LOCK_POOL_SIZE,
    Math.max(MIN_MONITOR_HISTORY_LOCK_POOL_SIZE, workerConcurrency)
  );
}

export type ClaimedMonitor = Monitor & { allowPrivateTargets: boolean };

export type MonitorClaimCapacity = {
  // Free worker slots; at most this many monitors are claimed.
  limit?: number;
  // How many more verification probes may start; they are the checks that can run for minutes.
  verificationLimit?: number;
};

export async function claimDueMonitors(now: Date, capacity: MonitorClaimCapacity = {}): Promise<ClaimedMonitor[]> {
  const dueWorkspaces = await db
    .select({
      workspaceId: monitors.workspaceId,
      hasDueVerification: sql<boolean>`bool_or(${monitors.verificationMode})`,
    })
    .from(monitors)
    .where(buildDueMonitorPredicate(now))
    .groupBy(monitors.workspaceId)
    .orderBy(asc(sql`min(coalesce(${monitors.nextCheckAt}, ${monitors.createdAt}))`))
    .limit(MAX_DUE_WORKSPACES_PER_CYCLE);

  if (dueWorkspaces.length === 0) {
    return [];
  }

  const workspaceIds = dueWorkspaces.map((row) => row.workspaceId);
  const [settingsRows, legacySettingsRows] = await Promise.all([
    db
      .select({ workspaceId: workspaceSettings.workspaceId, values: workspaceSettings.valuesJson })
      .from(workspaceSettings)
      .where(inArray(workspaceSettings.workspaceId, workspaceIds)),
    db
      .select({
        workspaceId: workspaceMembers.workspaceId,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
        memberCreatedAt: workspaceMembers.createdAt,
        batchSize: userSettings.monitoringBatchSize,
      })
      .from(workspaceMembers)
      .leftJoin(userSettings, eq(userSettings.userId, workspaceMembers.userId))
      .where(inArray(workspaceMembers.workspaceId, workspaceIds))
      .orderBy(
        asc(workspaceMembers.workspaceId),
        asc(sql`case ${workspaceMembers.role}
          when 'admin' then 0
          when 'manager' then 1
          when 'operator' then 2
          else 3
        end`),
        asc(workspaceMembers.createdAt),
        asc(workspaceMembers.userId)
      ),
  ]);
  const settingsByWorkspace = new Map(settingsRows.map((row) => [row.workspaceId, row.values]));
  const legacyBatchSizeByWorkspace = new Map<string, number | null>();
  for (const row of legacySettingsRows) {
    if (!legacyBatchSizeByWorkspace.has(row.workspaceId)) {
      legacyBatchSizeByWorkspace.set(row.workspaceId, row.batchSize);
    }
  }
  const batchSizeByWorkspace = new Map(workspaceIds.map((workspaceId) => [
    workspaceId,
    resolveMonitorBatchSize(
      settingsByWorkspace.has(workspaceId) ? settingsByWorkspace.get(workspaceId)! : null,
      legacyBatchSizeByWorkspace.get(workspaceId)
    ),
  ]));
  const verificationLimit = capacity.verificationLimit ?? Number.POSITIVE_INFINITY;
  const selectedRows = selectClaimableMonitors(await mapWithConcurrency(
    dueWorkspaces,
    DUE_WORKSPACE_QUERY_CONCURRENCY,
    ({ workspaceId, hasDueVerification }) => selectWorkspaceDueMonitors(
      workspaceId,
      now,
      batchSizeByWorkspace.get(workspaceId) ?? DEFAULT_SETTINGS.monitoring.batchSize,
      hasDueVerification ? verificationLimit : 0
    )
  ), capacity);

  if (selectedRows.length === 0) {
    return [];
  }

  const leaseToken = crypto.randomUUID();
  const leaseDurationMs = calculateMonitorLeaseMs(selectedRows);
  const claimed = await db
    .update(monitors)
    .set({
      leaseToken,
      leaseExpiresAt: new Date(now.getTime() + leaseDurationMs),
      updatedAt: new Date(),
    })
    .where(
      and(
        // A row another session holds locked (a stuck transaction, a long edit) is skipped and claimed
        // on a later dispatch; waiting for it held back the claim of every other due monitor.
        inArray(
          monitors.id,
          db
            .select({ id: monitors.id })
            .from(monitors)
            .where(inArray(monitors.id, selectedRows.map((monitor) => monitor.id)))
            .for("update", { skipLocked: true })
        ),
        eq(monitors.isActive, true),
        isNull(monitors.deletedAt),
        buildMonitorRunnablePredicate(now),
        or(lte(monitors.nextCheckAt, now), isNull(monitors.nextCheckAt)),
        or(lte(monitors.leaseExpiresAt, now), isNull(monitors.leaseExpiresAt))
      )
    )
    .returning();

  const claimedUserIds = Array.from(new Set(claimed.map((monitor) => monitor.userId)));
  const membershipRows = await db
    .select({ userId: workspaceMembers.userId, workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(inArray(workspaceMembers.userId, claimedUserIds));

  await encryptLegacyClaimedSecrets(claimed);

  return claimed.map((monitor): ClaimedMonitor => ({
    ...monitor,
    heartbeatToken: decryptValueOrLegacyPlaintext(monitor.heartbeatToken),
    telegramBotToken: decryptValueOrLegacyPlaintext(monitor.telegramBotToken),
    allowPrivateTargets: env.monitorAllowPrivateTargets && hasPrivateTargetAccess(monitor, membershipRows),
  }));
}

// Verification probes come first, but only as many as may start: fetching them with the regular
// checks under one limit let a workspace with many failing monitors fill its whole window with
// probes that cannot start, so none of its regular checks were claimed.
async function selectWorkspaceDueMonitors(
  workspaceId: string,
  now: Date,
  batchSize: number,
  verificationLimit: number
) {
  const dueInWorkspace = and(eq(monitors.workspaceId, workspaceId), buildDueMonitorPredicate(now));
  const byPriority = [asc(monitors.nextCheckAt), asc(monitors.createdAt)] as const;
  const verificationRows = verificationLimit > 0
    ? await db
      .select()
      .from(monitors)
      .where(and(dueInWorkspace, eq(monitors.verificationMode, true)))
      .orderBy(...byPriority)
      .limit(Math.min(batchSize, verificationLimit))
    : [];
  const regularRows = verificationRows.length < batchSize
    ? await db
      .select()
      .from(monitors)
      .where(and(dueInWorkspace, eq(monitors.verificationMode, false)))
      .orderBy(...byPriority)
      .limit(batchSize - verificationRows.length)
    : [];

  return [...verificationRows, ...regularRows];
}

// Takes monitors round-robin across workspaces (each list already ordered by priority), so a
// workspace with many due monitors cannot fill every free slot while others wait.
export function selectClaimableMonitors<T extends { verificationMode: boolean }>(
  rowsByWorkspace: T[][],
  capacity: MonitorClaimCapacity = {}
) {
  const limit = capacity.limit ?? Number.POSITIVE_INFINITY;
  let verificationRemaining = capacity.verificationLimit ?? Number.POSITIVE_INFINITY;
  const queues = rowsByWorkspace.map((rows) => [...rows]);
  const selected: T[] = [];

  while (selected.length < limit && queues.some((queue) => queue.length > 0)) {
    for (const queue of queues) {
      if (selected.length >= limit) break;
      let row = queue.shift();
      // Verification probes beyond their share stay due for a later claim.
      while (row && row.verificationMode && verificationRemaining <= 0) {
        row = queue.shift();
      }
      if (!row) continue;
      if (row.verificationMode) verificationRemaining -= 1;
      selected.push(row);
    }
  }

  return selected;
}

export function resolveMonitorBatchSize(
  workspaceValues: Record<string, unknown> | null,
  legacyBatchSize: number | null | undefined
) {
  const configured = workspaceValues === null
    ? legacyBatchSize
    : workspaceValues.monitoringBatchSize ?? workspaceValues.monitoring_batch_size;
  const batchSize = typeof configured === "number" ? configured : Number(configured);

  return Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 500
    ? batchSize
    : DEFAULT_SETTINGS.monitoring.batchSize;
}

export function hasPrivateTargetAccess(
  monitor: Pick<Monitor, "userId" | "workspaceId">,
  memberships: Array<{ userId: string; workspaceId: string; role: string }>
) {
  return memberships.some((membership) =>
    membership.userId === monitor.userId
    && membership.workspaceId === monitor.workspaceId
    && membership.role === "admin"
  );
}

async function mapWithConcurrency<T, TResult>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<TResult>
) {
  const results = new Array<TResult>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await task(items[index]);
    }
  }));

  return results;
}

export async function countDueMonitors(now: Date) {
  const [row] = await db
    .select({ total: count() })
    .from(monitors)
    .where(buildDueMonitorPredicate(now));

  return Number(row?.total ?? 0);
}

function buildDueMonitorPredicate(now: Date) {
  return and(
    eq(monitors.isActive, true),
    isNull(monitors.deletedAt),
    buildMonitorRunnablePredicate(now),
    or(lte(monitors.nextCheckAt, now), isNull(monitors.nextCheckAt)),
    or(lte(monitors.leaseExpiresAt, now), isNull(monitors.leaseExpiresAt))
  );
}

function buildMonitorRunnablePredicate(now: Date) {
  return or(isNull(monitors.pausedUntil), lte(monitors.pausedUntil, now));
}

export function calculateMonitorLeaseMs(
  rows: Array<{ timeout: number; verificationMode?: boolean }>,
  concurrencyLimit = env.workerConcurrency
) {
  const concurrency = Math.max(1, concurrencyLimit);
  const maximumCheckBudgetMs = rows.reduce(
    (maximum, row) => {
      const timeoutMs = Math.max(0, row.timeout);
      // Screenshots and deliveries run in the notification outbox, outside the check and its lease.
      const checkBudgetMs = row.verificationMode
        ? calculateVerificationLeaseBudgetMs(timeoutMs)
        : timeoutMs;
      return Math.max(maximum, checkBudgetMs);
    },
    0
  );
  const processingWaves = Math.max(1, Math.ceil(rows.length / concurrency));
  const batchProcessingBudgetMs = maximumCheckBudgetMs * processingWaves;

  return Math.max(MONITOR_LEASE_MS, batchProcessingBudgetMs + MONITOR_LEASE_SAFETY_MS);
}

export async function isMonitorActive(monitorId: string) {
  const now = new Date();
  const [monitor] = await db
    .select({ isActive: monitors.isActive })
    .from(monitors)
    .where(and(
      eq(monitors.id, monitorId),
      eq(monitors.isActive, true),
      isNull(monitors.deletedAt),
      buildMonitorRunnablePredicate(now)
    ))
    .limit(1);

  return monitor?.isActive === true;
}

export async function isMonitorLeaseActive(monitorId: string, expectedLeaseToken: string | null) {
  if (!expectedLeaseToken) {
    return false;
  }

  const now = new Date();
  const [monitor] = await db
    .select({ id: monitors.id })
    .from(monitors)
    .where(and(
      eq(monitors.id, monitorId),
      eq(monitors.isActive, true),
      isNull(monitors.deletedAt),
      buildMonitorRunnablePredicate(now),
      eq(monitors.leaseToken, expectedLeaseToken),
      gt(monitors.leaseExpiresAt, now)
    ))
    .limit(1);

  return monitor?.id === monitorId;
}

export async function acquireMonitorHistoryLocks(database: DatabaseExecutor, monitorIds: string[]) {
  for (const monitorId of [...monitorIds].sort()) {
    await database.execute(sql`select pg_advisory_xact_lock(hashtextextended(${monitorHistoryLockKey(monitorId)}, 0))`);
  }
}

export async function withMonitorClaimHistoryLock<T>(
  monitorId: string,
  expectedLeaseToken: string | null,
  operation: () => Promise<T>
): Promise<T | null> {
  if (!expectedLeaseToken) {
    return null;
  }

  const result = await monitorHistoryLockSql.begin(async (lockTransaction) => {
    await lockTransaction`select pg_advisory_xact_lock(hashtextextended(${monitorHistoryLockKey(monitorId)}, 0))`;
    const [monitor] = await lockTransaction<{ id: string }[]>`
      select id
      from monitors
      where id = ${monitorId}
        and is_active = true
        and deleted_at is null
        and (paused_until is null or paused_until <= now())
        and lease_token = ${expectedLeaseToken}
        and lease_expires_at > now()
    `;

    return monitor?.id === monitorId ? operation() : null;
  });

  return result as T | null;
}

// Serializes a notification job's bookkeeping with the monitor's checks and history resets, without
// needing the monitor's lease.
export async function withMonitorHistoryLock<T>(monitorId: string, operation: () => Promise<T>): Promise<T> {
  const result = await monitorHistoryLockSql.begin(async (lockTransaction) => {
    await lockTransaction`select pg_advisory_xact_lock(hashtextextended(${monitorHistoryLockKey(monitorId)}, 0))`;
    return operation();
  });

  return result as T;
}

function monitorHistoryLockKey(monitorId: string) {
  return `sentrovia:monitor-history:${monitorId}`;
}

export async function recordMonitorResult(
  monitorId: string,
  update: {
    status: string;
    statusCode: number | null;
    lastCheckedAt: Date;
    nextCheckAt: Date;
    lastSuccessAt?: Date | null;
    lastFailureAt?: Date | null;
    sslExpiresAt?: Date | null;
    lastErrorMessage?: string | null;
    consecutiveFailures: number;
    verificationMode: boolean;
    verificationFailureCount: number;
    recoverySuccessCount?: number;
    latencyMs?: number | null;
  },
  expectedLeaseToken?: string | null
) {
  const leaseCheckTime = new Date();
  const extendedLeaseTimestamp = new Date(Date.now() + MONITOR_LEASE_MS).toISOString();
  const [monitor] = await db
    .update(monitors)
    .set({
      ...update,
      ...(expectedLeaseToken
        ? {
            leaseExpiresAt: sql`greatest(
              coalesce(${monitors.leaseExpiresAt}, now()),
              (${extendedLeaseTimestamp})::timestamptz
            )`,
          }
        : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(monitors.id, monitorId),
        eq(monitors.isActive, true),
        isNull(monitors.deletedAt),
        buildMonitorRunnablePredicate(leaseCheckTime),
        expectedLeaseToken ? eq(monitors.leaseToken, expectedLeaseToken) : undefined,
        expectedLeaseToken ? gt(monitors.leaseExpiresAt, leaseCheckTime) : undefined
      )
    )
    .returning();

  return monitor;
}

export async function refreshMonitorUptime(
  userId: string,
  monitorId: string,
  expectedLeaseToken: string | null,
  now = new Date()
) {
  const leaseCheckTime = new Date();
  const uptimeByMonitorId = await getMonitorUptimeById(userId, [monitorId], now);
  const uptime = uptimeByMonitorId.get(monitorId) ?? NO_MONITOR_UPTIME_DATA;
  const [updated] = await db
    .update(monitors)
    .set({ uptime, updatedAt: new Date() })
    .where(and(
      eq(monitors.id, monitorId),
      eq(monitors.userId, userId),
      eq(monitors.isActive, true),
      isNull(monitors.deletedAt),
      buildMonitorRunnablePredicate(leaseCheckTime),
      expectedLeaseToken ? eq(monitors.leaseToken, expectedLeaseToken) : undefined,
      expectedLeaseToken ? gt(monitors.leaseExpiresAt, leaseCheckTime) : undefined
    ))
    .returning({ id: monitors.id });

  return updated?.id === monitorId;
}

export async function renewMonitorLease(
  monitorId: string,
  expectedLeaseToken: string | null,
  monitor: Pick<typeof monitors.$inferSelect, "timeout" | "verificationMode">,
  // Periodic renewals during a check only extend the lease; the monitor itself did not change.
  options: { heartbeat?: boolean } = {}
) {
  if (!expectedLeaseToken) {
    return false;
  }

  const leaseDurationMs = calculateMonitorLeaseMs([monitor]);
  const leaseCheckTime = new Date();
  const extendedLeaseTimestamp = new Date(Date.now() + leaseDurationMs).toISOString();
  const [updated] = await db
    .update(monitors)
    .set({
      leaseExpiresAt: sql`greatest(
        coalesce(${monitors.leaseExpiresAt}, now()),
        (${extendedLeaseTimestamp})::timestamptz
      )`,
      ...(options.heartbeat ? {} : { updatedAt: new Date() }),
    })
    .where(
      and(
        eq(monitors.id, monitorId),
        eq(monitors.isActive, true),
        isNull(monitors.deletedAt),
        buildMonitorRunnablePredicate(leaseCheckTime),
        eq(monitors.leaseToken, expectedLeaseToken),
        gt(monitors.leaseExpiresAt, leaseCheckTime)
      )
    )
    .returning({ id: monitors.id });

  return Boolean(updated);
}

export async function releaseMonitorLease(monitorId: string, expectedLeaseToken: string | null) {
  if (!expectedLeaseToken) {
    return false;
  }

  const [monitor] = await db
    .update(monitors)
    .set({
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(and(eq(monitors.id, monitorId), eq(monitors.leaseToken, expectedLeaseToken)))
    .returning({ id: monitors.id });

  return Boolean(monitor);
}
