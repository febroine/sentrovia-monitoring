import { and, asc, count, desc, eq, gt, gte, ilike, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { getCompanyById, removeMonitorsFromOtherCompanyScopes } from "@/lib/companies/service";
import { db, type DatabaseExecutor } from "@/lib/db";
import {
  deliveryEvents,
  monitorChecks,
  monitorDiagnostics,
  monitorEvents,
  monitorOutages,
  monitors,
  notificationJobs,
  outageEvents,
} from "@/lib/db/schema";
import { AuthError } from "@/lib/auth/errors";
import { recordAuditEventSafely } from "@/lib/audit/service";
import { MAX_MONITORS_PER_USER } from "@/lib/import-limits";
import { resolveOutage } from "@/lib/outages/service";
import { MIN_HEARTBEAT_TOKEN_LENGTH } from "@/lib/monitors/constants";
import { MAX_MONITOR_PAUSE_MS } from "@/lib/monitors/pause";
import type { MonitorInput } from "@/lib/monitors/schemas";
import type { MonitorSummary } from "@/lib/monitors/types";
import {
  buildCanonicalMonitorTarget,
  buildHeartbeatMonitorTarget,
  buildMonitorIdentityKey,
  parseDnsMonitorTarget,
  parsePingMonitorTarget,
  parsePortMonitorTarget,
  parsePostgresMonitorTarget,
} from "@/lib/monitors/targets";
import { intervalToMs } from "@/lib/monitors/utils";
import { getMonitorUptimeById, NO_MONITOR_UPTIME_DATA } from "@/lib/monitoring/uptime";
import {
  decryptValueOrLegacyPlaintext,
  encryptValue,
  hashSecretValue,
} from "@/lib/security/encryption";
import { canUserAccessPrivateTargets } from "@/lib/security/network-policy";
import { assertMonitorNetworkTarget } from "@/lib/security/public-network-target";
import { DEFAULT_SETTINGS } from "@/lib/settings/types";
import { assertHeartbeatTokenAvailable } from "@/lib/monitors/heartbeat-secrets";
import { acquireMonitorHistoryLocks, type ClaimedMonitor } from "@/lib/monitors/runtime-service";
import { requireWorkspaceIdForUser } from "@/lib/workspaces/ownership";
export {
  normalizeHeartbeatTokenInput,
  receiveHeartbeat,
} from "@/lib/monitors/heartbeat-service";
export {
  calculateMonitorLeaseMs,
  claimDueMonitors,
  countDueMonitors,
  isMonitorActive,
  isMonitorLeaseActive,
  recordMonitorResult,
  refreshMonitorUptime,
  releaseMonitorLease,
  resolveMonitorBatchSize,
  renewMonitorLease,
  withMonitorClaimHistoryLock,
  withMonitorHistoryLock,
} from "@/lib/monitors/runtime-service";
export type { ClaimedMonitor } from "@/lib/monitors/runtime-service";
export {
  appendMonitorCheck,
  appendMonitorDiagnostic,
  appendMonitorEvent,
  appendOutageEvent,
  countMonitorEvents,
  getRecentMonitorEventMessage,
  getWorkerState,
  hasRecentMonitorEvent,
  incrementWorkerCheckedCount,
  updateWorkerState,
} from "@/lib/monitors/runtime-store";
export {
  getMonitorCheckEvidence,
  getCompanyMonthlyUptimeReport,
  getCompanySlaReport,
  listRecentMonitorChecks,
  listRecentMonitorDiagnostics,
  listRecentOutageEvents,
  summarizeCompanyRecentChecks,
} from "@/lib/monitors/insights";

const WORKER_CONTROL_ADVISORY_LOCK_KEY = 51_772_903;
const MONITOR_TARGET_LOCK_PREFIX = "sentrovia:monitor-targets:";
const MAX_COLD_START_SPREAD_MS = 5 * 60_000;
const MONITOR_PUBLIC_TARGET_ERROR = "Monitor target is not allowed by the current network safety policy.";
export const SOFT_DELETE_UNDO_MS = 60_000;

export type MonitorListQuery = {
  page: number;
  pageSize: number;
  search?: string;
  companyId?: string;
  status?: "up" | "down" | "pending";
  sort: "createdAt" | "name" | "status" | "lastCheckedAt" | "latencyMs";
  direction: "asc" | "desc";
};

async function getLastDeliveryByMonitorId(
  monitorIds: string[],
  database: DatabaseExecutor,
  workspaceId?: string
) {
  if (monitorIds.length === 0) {
    return new Map<string, { status: string; channel: string; kind: string; createdAt: string }>();
  }

  const rows = await database
    .select({
      monitorId: deliveryEvents.monitorId,
      status: deliveryEvents.status,
      channel: deliveryEvents.channel,
      kind: deliveryEvents.kind,
      createdAt: deliveryEvents.createdAt,
    })
    .from(deliveryEvents)
    .where(and(
      inArray(deliveryEvents.monitorId, monitorIds),
      workspaceId ? eq(deliveryEvents.workspaceId, workspaceId) : undefined,
      sql<boolean>`${deliveryEvents.id} = (
        select latest.id from delivery_events latest
        where latest.monitor_id = ${deliveryEvents.monitorId}
        order by latest.created_at desc, latest.id desc
        limit 1
      )`
    ))
    .orderBy(deliveryEvents.monitorId);

  return new Map(rows.filter((row) => row.monitorId !== null).map((row) => [row.monitorId!, {
    status: row.status,
    channel: row.channel,
    kind: row.kind,
    createdAt: row.createdAt.toISOString(),
  }]));
}

export async function listMonitors(
  userId: string,
  database: DatabaseExecutor = db,
  workspaceId?: string
) {
  const monitorRows = await database
    .select()
    .from(monitors)
    .where(and(monitorOwnershipCondition(userId, workspaceId), isNull(monitors.deletedAt)))
    .orderBy(desc(monitors.createdAt));

  const uptimeByMonitorId = await getMonitorUptimeById(
    userId,
    monitorRows.map((monitor) => monitor.id),
    new Date(),
    database,
    workspaceId
  );

  return monitorRows.map((monitor) => ({
    ...monitor,
    uptime: uptimeByMonitorId.get(monitor.id) ?? NO_MONITOR_UPTIME_DATA,
  }));
}

export async function listMonitorsPage(
  userId: string,
  query: MonitorListQuery,
  database: DatabaseExecutor = db,
  workspaceId?: string
) {
  const now = new Date();
  const temporarilyPaused = gt(monitors.pausedUntil, now);
  const runnablePauseState = or(isNull(monitors.pausedUntil), lte(monitors.pausedUntil, now));
  const search = query.search?.trim();
  const searchPattern = search ? `%${search}%` : null;
  const baseWhere = and(
    monitorOwnershipCondition(userId, workspaceId),
    isNull(monitors.deletedAt),
    query.companyId ? eq(monitors.companyId, query.companyId) : undefined,
    searchPattern
      ? or(
          ilike(monitors.name, searchPattern),
          ilike(monitors.url, searchPattern),
          ilike(monitors.company, searchPattern),
          sql<boolean>`array_to_string(${monitors.tags}, ' ') ilike ${searchPattern}`
        )
      : undefined
  );
  const statusWhere = query.status
    ? and(eq(monitors.status, query.status), eq(monitors.isActive, true), runnablePauseState)
    : undefined;
  const where = and(baseWhere, statusWhere);
  const sortColumn = {
    createdAt: monitors.createdAt,
    name: monitors.name,
    status: monitors.status,
    lastCheckedAt: monitors.lastCheckedAt,
    latencyMs: monitors.latencyMs,
  }[query.sort];
  const order = query.direction === "asc" ? asc : desc;
  const [summaryRows, totalRows, monitorRows] = await Promise.all([
    database
      .select({
        total: count(),
        active: sql<number>`count(*) filter (where ${monitors.isActive} and ${runnablePauseState})`,
        paused: sql<number>`count(*) filter (where not ${monitors.isActive} or ${temporarilyPaused})`,
        online: sql<number>`count(*) filter (where ${monitors.isActive} and ${runnablePauseState} and ${monitors.status} = 'up')`,
        offline: sql<number>`count(*) filter (where ${monitors.isActive} and ${runnablePauseState} and ${monitors.status} = 'down')`,
        pending: sql<number>`count(*) filter (where ${monitors.isActive} and ${runnablePauseState} and ${monitors.status} = 'pending')`,
        nextPauseExpiryAt: sql<Date | null>`min(${monitors.pausedUntil}) filter (where ${temporarilyPaused})`,
      })
      .from(monitors)
      .where(baseWhere),
    database
      .select({ total: count() })
      .from(monitors)
      .where(where),
    database
      .select()
      .from(monitors)
      .where(where)
      // Keep monitors without a measurement at the end for latency and last-checked sorting.
      .orderBy(sql`${sortColumn} is null`, order(sortColumn), order(monitors.id))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize),
  ]);
  const nextPauseExpiryAt = summaryRows[0]?.nextPauseExpiryAt;
  const summary: MonitorSummary = {
    total: Number(summaryRows[0]?.total ?? 0),
    active: Number(summaryRows[0]?.active ?? 0),
    paused: Number(summaryRows[0]?.paused ?? 0),
    online: Number(summaryRows[0]?.online ?? 0),
    offline: Number(summaryRows[0]?.offline ?? 0),
    pending: Number(summaryRows[0]?.pending ?? 0),
    nextPauseExpiryAt: nextPauseExpiryAt ? new Date(nextPauseExpiryAt).toISOString() : null,
  };
  const totalItems = Number(totalRows[0]?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(totalItems / query.pageSize));
  const uptimeByMonitorId = await getMonitorUptimeById(
    userId,
    monitorRows.map((monitor) => monitor.id),
    new Date(),
    database,
    workspaceId
  );
  const lastDeliveryByMonitorId = await getLastDeliveryByMonitorId(
    monitorRows.map((monitor) => monitor.id),
    database,
    workspaceId
  );

  return {
    monitors: monitorRows.map((monitor) => ({
      ...monitor,
      uptime: uptimeByMonitorId.get(monitor.id) ?? NO_MONITOR_UPTIME_DATA,
      lastDelivery: lastDeliveryByMonitorId.get(monitor.id) ?? null,
    })),
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      totalItems,
      totalPages,
    },
    summary,
  };
}

export async function createMonitor(userId: string, input: MonitorInput, workspaceId?: string) {
  return db.transaction(async (tx) => {
    const resolvedWorkspaceId = workspaceId ?? await requireWorkspaceIdForUser(userId, tx);
    await lockMonitorTargets(tx, resolvedWorkspaceId);
    await assertMonitorQuota(userId, 1, tx, resolvedWorkspaceId);
    const allowPrivateTargets = await canUserAccessPrivateTargets(userId, tx, resolvedWorkspaceId);
    const values = await buildMonitorValues(userId, input, null, allowPrivateTargets, tx, resolvedWorkspaceId);
    await assertMonitorTargetAvailable(
      userId,
      values.monitorType,
      values.url,
      null,
      tx,
      resolvedWorkspaceId
    );
    // Due right away, like monitors added in bulk; without a schedule the console reported a new
    // monitor as "Check schedule missing" until its first check.
    const [monitor] = await tx
      .insert(monitors)
      .values({ ...values, nextCheckAt: values.isActive ? new Date() : null })
      .returning();

    return monitor;
  });
}

export async function buildMonitorForTest(
  userId: string,
  input: MonitorInput,
  monitorId?: string | null,
  workspaceId?: string
): Promise<ClaimedMonitor> {
  const existingMonitor = monitorId ? await getMonitorById(userId, monitorId, db, workspaceId) : null;
  if (monitorId && !existingMonitor) {
    throw new AuthError("Monitor not found.", 404);
  }

  const allowPrivateTargets = await canUserAccessPrivateTargets(userId, undefined, workspaceId);
  const values = await buildMonitorValues(
    userId,
    input,
    existingMonitor,
    allowPrivateTargets,
    db,
    workspaceId
  );
  const now = new Date();

  return {
    ...(existingMonitor ?? {
      id: crypto.randomUUID(),
      status: "pending",
      statusCode: null,
      uptime: "--",
      pausedUntil: null,
      deletedAt: null,
      deletedWasActive: null,
      lastCheckedAt: null,
      nextCheckAt: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      sslExpiresAt: null,
      lastErrorMessage: null,
      consecutiveFailures: 0,
      verificationMode: false,
      verificationFailureCount: 0,
      recoverySuccessCount: 0,
      latencyMs: null,
      isFavorite: false,
      isCritical: false,
      createdAt: now,
      updatedAt: now,
    }),
    ...values,
    isFavorite: existingMonitor?.isFavorite ?? false,
    isCritical: existingMonitor?.isCritical ?? false,
    leaseToken: null,
    leaseExpiresAt: null,
    allowPrivateTargets,
    updatedAt: now,
  };
}

export async function updateMonitor(
  userId: string,
  monitorId: string,
  input: MonitorInput,
  workspaceId?: string
) {
  return db.transaction(async (tx) => {
    const resolvedWorkspaceId = workspaceId ?? await requireWorkspaceIdForUser(userId, tx);
    await lockMonitorTargets(tx, resolvedWorkspaceId);
    return updateMonitorInTransaction(userId, monitorId, input, tx, resolvedWorkspaceId);
  });
}

async function updateMonitorInTransaction(
  userId: string,
  monitorId: string,
  input: MonitorInput,
  tx: DatabaseExecutor,
  resolvedWorkspaceId: string
) {
  const existingMonitor = await getMonitorById(userId, monitorId, tx, resolvedWorkspaceId);
  if (!existingMonitor) {
    return null;
  }

  const allowPrivateTargets = await canUserAccessPrivateTargets(userId, tx, resolvedWorkspaceId);
  const values = await buildMonitorValues(
    userId,
    input,
    existingMonitor,
    allowPrivateTargets,
    tx,
    resolvedWorkspaceId
  );
  await assertMonitorTargetAvailable(
    userId,
    values.monitorType,
    values.url,
    monitorId,
    tx,
    resolvedWorkspaceId
  );
  const now = new Date();
  const targetChanged = hasMonitorTargetChanged(existingMonitor, values);
  const activeStateUpdate = buildActiveStateUpdate(existingMonitor.isActive, values.isActive, now);
  const scheduleUpdate = buildConfigurationScheduleUpdate(
    existingMonitor.isActive,
    values.isActive,
    now
  );
  const targetResetUpdate = targetChanged
    ? buildMonitorTargetResetState(values.isActive, now)
    : {};
  const [monitor] = await tx
    .update(monitors)
    .set({
      ...values,
      leaseToken: null,
      leaseExpiresAt: null,
      ...activeStateUpdate,
      ...scheduleUpdate,
      ...targetResetUpdate,
      ...(existingMonitor.isActive === values.isActive ? {} : { pausedUntil: null }),
      userId,
      updatedAt: now,
    })
    .where(and(
      eq(monitors.id, monitorId),
      eq(monitors.workspaceId, resolvedWorkspaceId),
      isNull(monitors.deletedAt)
    ))
    .returning();

  if (!monitor) {
    return null;
  }

  if (existingMonitor.companyId !== monitor.companyId) {
    await removeMonitorsFromOtherCompanyScopes(tx, resolvedWorkspaceId, [monitor.id], monitor.companyId);
  }
  await resolveOutageOnPause(existingMonitor, values.isActive, now, tx);
  if (targetChanged && existingMonitor.isActive && values.isActive) {
    await resolveOutage({
      monitorId: existingMonitor.id,
      userId: existingMonitor.userId,
      checkedAt: now,
      statusCode: existingMonitor.statusCode,
    }, tx);
  }
  return monitor;
}

export async function applyMonitorConfigChanges(
  userId: string,
  additions: MonitorInput[],
  updates: Array<{ id: string; input: MonitorInput }>,
  workspaceId: string
) {
  return db.transaction(async (tx) => {
    await lockMonitorTargets(tx, workspaceId);
    const updated = [];
    for (const change of updates) {
      const monitor = await updateMonitorInTransaction(userId, change.id, change.input, tx, workspaceId);
      if (!monitor) {
        throw new AuthError("A monitor changed since the import preview. Preview the bundle again.", 409);
      }
      updated.push(monitor);
    }
    const added = additions.length > 0
      ? await createManyMonitors(userId, additions, tx, workspaceId)
      : [];
    return { added, updated };
  });
}

export async function withWorkerControlLock<T>(operation: () => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${WORKER_CONTROL_ADVISORY_LOCK_KEY})`);
    return operation();
  });
}

async function assertMonitorTargetAvailable(
  userId: string,
  monitorType: MonitorInput["monitorType"],
  url: string,
  excludedMonitorId: string | null,
  database: DatabaseExecutor = db,
  workspaceId?: string
) {
  const existing = await listReservedMonitorTargets(userId, database, workspaceId);
  const reservedTargets = existing.filter((monitor) => monitor.id !== excludedMonitorId);
  const conflict = hasMonitorTargetConflict([{ monitorType, url }], reservedTargets);

  if (conflict) {
    throw new AuthError("A monitor with this target already exists.", 409);
  }
}

async function lockMonitorTargets(executor: Pick<typeof db, "execute">, ownershipId: string) {
  await executor.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`${MONITOR_TARGET_LOCK_PREFIX}${ownershipId}`}))`
  );
}

export async function updateMonitorActiveState(
  userId: string,
  monitorId: string,
  isActive: boolean,
  workspaceId?: string
) {
  return db.transaction(async (tx) => {
    const existingMonitor = await getMonitorById(userId, monitorId, tx, workspaceId);
    if (!existingMonitor) {
      return null;
    }

    const now = new Date();
    const [monitor] = await tx
      .update(monitors)
      .set({
        isActive,
        pausedUntil: null,
        ...buildActiveStateUpdate(existingMonitor.isActive, isActive, now),
        updatedAt: now,
      })
      .where(and(
        eq(monitors.id, monitorId),
        monitorOwnershipCondition(userId, workspaceId),
        isNull(monitors.deletedAt)
      ))
      .returning();

    if (!monitor) {
      return null;
    }

    await resolveOutageOnPause(existingMonitor, isActive, now, tx);
    return monitor;
  });
}

export async function updateMonitorPause(
  userId: string,
  ids: string[],
  pausedUntil: Date | null,
  workspaceId?: string
) {
  const now = new Date();
  if (
    pausedUntil
    && (
      !Number.isFinite(pausedUntil.getTime())
      || pausedUntil <= now
      || pausedUntil.getTime() - now.getTime() > MAX_MONITOR_PAUSE_MS
    )
  ) {
    throw new AuthError("Pause end time must be valid, in the future, and no more than 365 days away.", 400);
  }

  return db.transaction(async (tx) => {
    const resolvedWorkspaceId = workspaceId ?? await requireWorkspaceIdForUser(userId, tx);
    const uniqueIds = Array.from(new Set(ids));
    if (uniqueIds.length === 0) {
      return [];
    }
    const pauseStateCondition = pausedUntil
      ? eq(monitors.isActive, true)
      : and(eq(monitors.isActive, true), gt(monitors.pausedUntil, now));
    const existingMonitors = await tx
      .select()
      .from(monitors)
      .where(and(
        eq(monitors.workspaceId, resolvedWorkspaceId),
        inArray(monitors.id, uniqueIds),
        isNull(monitors.deletedAt),
        pauseStateCondition
      ));

    if (existingMonitors.length === 0) {
      return [];
    }

    const updated = await tx
      .update(monitors)
      .set({
        pausedUntil,
        status: "pending",
        statusCode: null,
        nextCheckAt: pausedUntil ?? now,
        leaseToken: null,
        leaseExpiresAt: null,
        lastFailureAt: null,
        lastErrorMessage: null,
        consecutiveFailures: 0,
        verificationMode: false,
        verificationFailureCount: 0,
        recoverySuccessCount: 0,
        latencyMs: null,
        updatedAt: now,
      })
      .where(and(
        eq(monitors.workspaceId, resolvedWorkspaceId),
        inArray(monitors.id, existingMonitors.map((monitor) => monitor.id)),
        eq(monitors.isActive, true),
        isNull(monitors.deletedAt)
      ))
      .returning();

    if (pausedUntil) {
      for (const monitor of existingMonitors) {
        await resolveOutage({
          monitorId: monitor.id,
          userId: monitor.userId,
          workspaceId: resolvedWorkspaceId,
          checkedAt: now,
          statusCode: monitor.statusCode,
        }, tx);
      }
    }

    return updated;
  });
}

export async function updateMonitorFlags(
  userId: string,
  monitorId: string,
  input: { isFavorite?: boolean; isCritical?: boolean; publishOnStatusPage?: boolean },
  workspaceId?: string
) {
  if (
    input.isFavorite === undefined
    && input.isCritical === undefined
    && input.publishOnStatusPage === undefined
  ) {
    throw new AuthError("At least one monitor flag is required.", 400);
  }

  const [monitor] = await db
    .update(monitors)
    .set({
      ...(input.isFavorite === undefined ? {} : { isFavorite: input.isFavorite }),
      ...(input.isCritical === undefined ? {} : { isCritical: input.isCritical }),
      ...(input.publishOnStatusPage === undefined
        ? {}
        : { publishOnStatusPage: input.publishOnStatusPage }),
      updatedAt: new Date(),
    })
    .where(and(
      eq(monitors.id, monitorId),
      monitorOwnershipCondition(userId, workspaceId),
      isNull(monitors.deletedAt)
    ))
    .returning();

  return monitor ?? null;
}

export async function bulkUpdateMonitors(
  userId: string,
  ids: string[],
  input: MonitorInput,
  workspaceId?: string,
  fields?: string[]
) {
  return db.transaction(async (tx) => {
    const resolvedWorkspaceId = workspaceId ?? await requireWorkspaceIdForUser(userId, tx);
    const existingMonitors = await tx
      .select()
      .from(monitors)
      .where(and(
        eq(monitors.workspaceId, resolvedWorkspaceId),
        inArray(monitors.id, ids),
        isNull(monitors.deletedAt)
      ));
    const now = new Date();
    const groups = new Map<string, {
      ids: string[];
      values: Partial<ReturnType<typeof buildBulkEditableMonitorValues>>;
      active: boolean;
    }>();
    for (const existingMonitor of existingMonitors) {
      const monitorType = normalizeMonitorType(existingMonitor.monitorType);
      const key = `${monitorType}:${existingMonitor.isActive ? "active" : "inactive"}`;
      const group = groups.get(key);
      if (group) {
        group.ids.push(existingMonitor.id);
      } else {
        groups.set(key, {
          ids: [existingMonitor.id],
          values: pickBulkFields(buildBulkEditableMonitorValues(userId, resolvedWorkspaceId, monitorType, input), fields),
          active: existingMonitor.isActive,
        });
      }
    }

    const updated: Array<typeof monitors.$inferSelect> = [];
    for (const group of groups.values()) {
      const rows = await tx
        .update(monitors)
        .set({
          ...group.values,
          leaseToken: null,
          leaseExpiresAt: null,
          ...(group.active ? { nextCheckAt: now } : {}),
          updatedAt: now,
        })
        .where(and(
          inArray(monitors.id, group.ids),
          eq(monitors.workspaceId, resolvedWorkspaceId),
          isNull(monitors.deletedAt)
        ))
        .returning();
      updated.push(...rows);
    }

    return updated;
  });
}

export async function queueMonitorRecheck(
  userId: string,
  monitorId: string,
  workspaceId: string,
  database: DatabaseExecutor = db
) {
  const now = new Date();
  const [monitor] = await database
    .update(monitors)
    .set({ nextCheckAt: now, updatedAt: now })
    .where(and(
      eq(monitors.id, monitorId),
      monitorOwnershipCondition(userId, workspaceId),
      isNull(monitors.deletedAt),
      eq(monitors.isActive, true),
      eq(monitors.verificationMode, false),
      or(isNull(monitors.pausedUntil), lte(monitors.pausedUntil, now)),
      or(isNull(monitors.leaseExpiresAt), lte(monitors.leaseExpiresAt, now)),
      gt(monitors.nextCheckAt, now),
      sql`${monitors.monitorType} <> 'heartbeat'`
    ))
    .returning({ id: monitors.id });

  return monitor !== undefined;
}

export async function bulkMoveMonitorsToCompany(
  userId: string,
  ids: string[],
  companyId: string | null,
  workspaceId: string
) {
  return db.transaction(async (tx) => {
    const company = companyId ? await getCompanyById({ userId, workspaceId }, companyId, tx) : null;
    if (companyId && !company) {
      throw new AuthError("The selected company is unavailable.", 404);
    }

    const existing = await tx.select({ id: monitors.id }).from(monitors).where(and(
      eq(monitors.workspaceId, workspaceId),
      inArray(monitors.id, ids),
      isNull(monitors.deletedAt)
    ));
    if (existing.length !== ids.length) {
      throw new AuthError("One or more selected monitors are unavailable.", 404);
    }

    const updated = await tx.update(monitors).set({
      companyId: company?.id ?? null,
      company: company?.name ?? null,
      updatedAt: new Date(),
    }).where(and(
      eq(monitors.workspaceId, workspaceId),
      inArray(monitors.id, ids),
      isNull(monitors.deletedAt)
    )).returning();
    if (updated.length !== ids.length) {
      throw new AuthError("One or more selected monitors are unavailable.", 404);
    }
    await removeMonitorsFromOtherCompanyScopes(tx, workspaceId, ids, company?.id ?? null);
    return updated;
  });
}

export async function bulkUpdateMonitorPublication(
  ids: string[],
  publishOnStatusPage: boolean,
  workspaceId: string
) {
  return db.transaction(async (tx) => {
    const existing = await tx.select({ id: monitors.id }).from(monitors).where(and(
      eq(monitors.workspaceId, workspaceId),
      inArray(monitors.id, ids),
      isNull(monitors.deletedAt)
    ));
    if (existing.length !== ids.length) {
      throw new AuthError("One or more selected monitors are unavailable.", 404);
    }
    const updated = await tx.update(monitors).set({
      publishOnStatusPage,
      updatedAt: new Date(),
    }).where(and(
      eq(monitors.workspaceId, workspaceId),
      inArray(monitors.id, ids),
      isNull(monitors.deletedAt)
    )).returning();
    if (updated.length !== ids.length) {
      throw new AuthError("One or more selected monitors are unavailable.", 404);
    }
    return updated;
  });
}

// Keeps only the settings the user changed in bulk edit (plus ownership), so each monitor keeps its
// own values for everything else.
export function pickBulkFields<T extends { workspaceId: string; userId: string }>(values: T, fields?: string[]): Partial<T> & Pick<T, "workspaceId" | "userId"> {
  if (!fields) return values;
  const selected = new Set(fields);
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => key === "workspaceId" || key === "userId" || selected.has(key))
  ) as Partial<T> & Pick<T, "workspaceId" | "userId">;
}

function buildBulkEditableMonitorValues(
  userId: string,
  workspaceId: string,
  monitorType: MonitorInput["monitorType"],
  input: MonitorInput
) {
  const supportsHttpOptions = monitorType === "http" || monitorType === "keyword" || monitorType === "json";
  const usesSyntheticGet = monitorType === "port" || monitorType === "postgres" || monitorType === "ping" || monitorType === "dns" || monitorType === "heartbeat";

  return {
    workspaceId,
    userId,
    notificationPref: input.notificationPref,
    notificationLanguage: input.notificationLanguage,
    notifEmail: input.notifEmail,
    telegramBotToken: input.telegramBotToken ? encryptValue(input.telegramBotToken) : null,
    telegramChatId: input.telegramChatId,
    intervalValue: input.intervalValue,
    intervalUnit: input.intervalUnit,
    timeout: input.timeout,
    retries: input.retries,
    recoveryThreshold: input.recoveryThreshold,
    tags: input.tags,
    renotifyCount: input.renotifyCount,
    telegramTemplate: input.telegramTemplate,
    emailSubject: input.emailSubject,
    emailHeadline: input.emailHeadline,
    emailBody: input.emailBody,
    slowResponseEmailSubject: input.slowResponseEmailSubject,
    slowResponseEmailHeadline: input.slowResponseEmailHeadline,
    slowResponseEmailBody: input.slowResponseEmailBody,
    slowResponseTelegramTemplate: input.slowResponseTelegramTemplate,
    recoveryEmailSubject: input.recoveryEmailSubject,
    recoveryEmailHeadline: input.recoveryEmailHeadline,
    recoveryEmailBody: input.recoveryEmailBody,
    recoveryTelegramTemplate: input.recoveryTelegramTemplate,
    prolongedDowntimeEmailSubject: input.prolongedDowntimeEmailSubject,
    prolongedDowntimeEmailHeadline: input.prolongedDowntimeEmailHeadline,
    prolongedDowntimeEmailBody: input.prolongedDowntimeEmailBody,
    prolongedDowntimeTelegramTemplate: input.prolongedDowntimeTelegramTemplate,
    sslExpiryEmailSubject: input.sslExpiryEmailSubject,
    sslExpiryEmailHeadline: input.sslExpiryEmailHeadline,
    sslExpiryEmailBody: input.sslExpiryEmailBody,
    sslExpiryTelegramTemplate: input.sslExpiryTelegramTemplate,
    sendOutageScreenshot: shouldPersistOutageScreenshot(
      monitorType,
      input.notificationPref,
      input.sendOutageScreenshot
    ),
    slowResponseThresholdMs: shouldPersistSlowResponseThreshold(monitorType, input.slowResponseThresholdMs),
    slowResponseAlertsEnabled: shouldPersistSlowResponseAlerts(monitorType, input.slowResponseAlertsEnabled),
    expectedStatusCodes: shouldPersistExpectedStatusCodes(monitorType, input.expectedStatusCodes),
    method: usesSyntheticGet ? "GET" as const : input.method,
    databaseSsl: monitorType === "postgres" ? input.databaseSsl : true,
    databaseTlsVerify: monitorType === "postgres" ? input.databaseTlsVerify : true,
    maxRedirects: usesSyntheticGet ? 0 : input.maxRedirects,
    ipFamily: monitorType === "postgres" || monitorType === "heartbeat" ? "auto" as const : input.ipFamily,
    checkSslExpiry: supportsHttpOptions ? input.checkSslExpiry : false,
    ignoreSslErrors: supportsHttpOptions ? input.ignoreSslErrors : false,
    cacheBuster: supportsHttpOptions ? input.cacheBuster : false,
    saveErrorPages: supportsHttpOptions ? input.saveErrorPages : false,
    saveSuccessPages: supportsHttpOptions ? input.saveSuccessPages : false,
    responseMaxLength: usesSyntheticGet ? 0 : input.responseMaxLength,
  };
}

export async function updateMonitorTags(
  userId: string,
  ids: string[],
  action: "add" | "remove" | "replace",
  tags: string[],
  workspaceId?: string
) {
  const normalizedTags = Array.from(new Set(tags.map((tag) => tag.trim()).filter(Boolean)));
  return db.transaction(async (tx) => {
    const current = await tx
      .select()
      .from(monitors)
      .where(and(
        monitorOwnershipCondition(userId, workspaceId),
        inArray(monitors.id, ids),
        isNull(monitors.deletedAt)
      ));
    const updated: Array<typeof monitors.$inferSelect> = [];

    for (const monitor of current) {
      const nextTags = resolveTagPatch(monitor.tags, normalizedTags, action);
      const [item] = await tx
        .update(monitors)
        .set({
          tags: nextTags,
          updatedAt: new Date(),
        })
        .where(and(
          eq(monitors.id, monitor.id),
          monitorOwnershipCondition(userId, workspaceId),
          isNull(monitors.deletedAt)
        ))
        .returning();

      if (item) {
        updated.push(item);
      }
    }

    return updated;
  });
}

export async function deleteMonitors(userId: string, ids: string[], workspaceId?: string, database?: DatabaseExecutor) {
  const now = new Date();
  const execute = async (tx: DatabaseExecutor) => {
    const existing = await tx
      .select({ id: monitors.id, status: monitors.status, statusCode: monitors.statusCode })
      .from(monitors)
      .where(and(
        monitorOwnershipCondition(userId, workspaceId),
        inArray(monitors.id, ids),
        isNull(monitors.deletedAt)
      ));
    const deleted = await tx
      .update(monitors)
      .set({
        deletedAt: now,
        deletedWasActive: sql`${monitors.isActive}`,
        isActive: false,
        pausedUntil: null,
        nextCheckAt: null,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(and(
        monitorOwnershipCondition(userId, workspaceId),
        inArray(monitors.id, ids),
        isNull(monitors.deletedAt)
      ))
      .returning({ id: monitors.id, deletedAt: monitors.deletedAt });

    const deletedIds = new Set(deleted.map((monitor) => monitor.id));
    const outages = existing.filter((monitor) => deletedIds.has(monitor.id) && monitor.status === "down");
    for (const monitor of outages) {
      await resolveOutage({
        monitorId: monitor.id,
        userId,
        checkedAt: now,
        statusCode: monitor.statusCode,
      }, tx);
    }

    return deleted;
  };
  return database ? execute(database) : db.transaction(execute);
}

export async function resetMonitorHistory(userId: string, ids: string[], workspaceId?: string) {
  const now = new Date();
  const resetMonitors = await db.transaction(async (tx) => {
    const resolvedWorkspaceId = workspaceId ?? await requireWorkspaceIdForUser(userId, tx);
    const existing = await tx
      .select({ id: monitors.id })
      .from(monitors)
      .where(and(
        eq(monitors.workspaceId, resolvedWorkspaceId),
        inArray(monitors.id, ids),
        isNull(monitors.deletedAt)
      ));
    const resetIds = existing.map((monitor) => monitor.id);
    if (resetIds.length === 0) {
      return [];
    }

    await acquireMonitorHistoryLocks(tx, resetIds);

    // The monitor ownership check above is authoritative; child history can retain a legacy scope value.
    // Queued alerts belong to the history being reset; an outage alert must not arrive afterwards.
    await tx.delete(notificationJobs).where(inArray(notificationJobs.monitorId, resetIds));
    await tx.delete(deliveryEvents).where(inArray(deliveryEvents.monitorId, resetIds));
    await tx.delete(outageEvents).where(inArray(outageEvents.monitorId, resetIds));
    await tx.delete(monitorOutages).where(inArray(monitorOutages.monitorId, resetIds));
    await tx.delete(monitorDiagnostics).where(inArray(monitorDiagnostics.monitorId, resetIds));
    await tx.delete(monitorEvents).where(inArray(monitorEvents.monitorId, resetIds));
    await tx.delete(monitorChecks).where(inArray(monitorChecks.monitorId, resetIds));

    return tx
      .update(monitors)
      .set(buildMonitorHistoryResetState(now))
      .where(and(
        eq(monitors.workspaceId, resolvedWorkspaceId),
        inArray(monitors.id, resetIds),
        isNull(monitors.deletedAt)
      ))
      .returning();
  });

  await Promise.all(resetMonitors.map((monitor) => recordAuditEventSafely({
    workspaceId: monitor.workspaceId,
    userId,
    actorUserId: userId,
    actorLabel: userId,
    entityType: "monitor",
    entityId: monitor.id,
    entityLabel: monitor.name,
    action: "monitor.history.reset",
    summary: "Monitor operational history was reset while its configuration was preserved.",
  })));

  return resetMonitors;
}

export function buildMonitorHistoryResetState(now: Date) {
  return {
    ...buildRestoredMonitorState(),
    lastSuccessAt: null,
    heartbeatLastReceivedAt: null,
    nextCheckAt: sql`case when ${monitors.isActive} then (${now.toISOString()})::timestamptz else null end`,
    updatedAt: now,
  };
}

export async function restoreMonitors(
  userId: string,
  ids: string[],
  now = new Date(),
  workspaceId?: string
) {
  return db.transaction(async (tx) => {
    const resolvedWorkspaceId = workspaceId ?? await requireWorkspaceIdForUser(userId, tx);
    await lockMonitorTargets(tx, resolvedWorkspaceId);
    const undoCutoff = new Date(now.getTime() - SOFT_DELETE_UNDO_MS);
    const nextCheckTimestamp = now.toISOString();
    const restorable = await tx
      .select({ id: monitors.id, monitorType: monitors.monitorType, url: monitors.url })
      .from(monitors)
      .where(and(
        eq(monitors.workspaceId, resolvedWorkspaceId),
        inArray(monitors.id, ids),
        isNotNull(monitors.deletedAt),
        gte(monitors.deletedAt, undoCutoff)
      ));
    await assertMonitorQuota(userId, restorable.length, tx, resolvedWorkspaceId);

    const reservedTargets = await listReservedMonitorTargets(userId, tx, resolvedWorkspaceId);
    if (hasMonitorTargetConflict(restorable, reservedTargets)) {
      throw new AuthError("A monitor with this target already exists and prevents restoration.", 409);
    }

    return tx
      .update(monitors)
      .set({
        ...buildRestoredMonitorState(),
        deletedAt: null,
        isActive: sql`coalesce(${monitors.deletedWasActive}, false)`,
        deletedWasActive: null,
        nextCheckAt: sql`case when coalesce(${monitors.deletedWasActive}, false) then (${nextCheckTimestamp})::timestamptz else null end`,
        updatedAt: now,
      })
      .where(and(
        eq(monitors.workspaceId, resolvedWorkspaceId),
        inArray(monitors.id, ids),
        isNotNull(monitors.deletedAt),
        gte(monitors.deletedAt, undoCutoff)
      ))
      .returning();
  });
}

export function buildRestoredMonitorState() {
  return {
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
  };
}

export function hasMonitorTargetChanged(
  existingMonitor: { monitorType: string; url: string },
  nextMonitor: { monitorType: string; url: string }
) {
  return normalizeMonitorType(existingMonitor.monitorType) !== normalizeMonitorType(nextMonitor.monitorType)
    || existingMonitor.url !== nextMonitor.url;
}

export function buildMonitorTargetResetState(isActive: boolean, now: Date) {
  return {
    ...buildRestoredMonitorState(),
    lastSuccessAt: null,
    nextCheckAt: isActive ? now : null,
  };
}

export async function createManyMonitors(
  userId: string,
  inputs: MonitorInput[],
  database?: DatabaseExecutor,
  workspaceId?: string
) {
  if (database) {
    const resolvedWorkspaceId = workspaceId ?? await requireWorkspaceIdForUser(userId, database);
    await lockMonitorTargets(database, resolvedWorkspaceId);
    return persistManyMonitors(userId, inputs, database, resolvedWorkspaceId);
  }

  return db.transaction(async (tx) => {
    const resolvedWorkspaceId = workspaceId ?? await requireWorkspaceIdForUser(userId, tx);
    await lockMonitorTargets(tx, resolvedWorkspaceId);
    return persistManyMonitors(userId, inputs, tx, resolvedWorkspaceId);
  });
}

async function persistManyMonitors(
  userId: string,
  inputs: MonitorInput[],
  database: DatabaseExecutor,
  workspaceId: string
) {
  const existing = await listReservedMonitorTargets(userId, database, workspaceId);
  const allowPrivateTargets = await canUserAccessPrivateTargets(userId, database, workspaceId);

  const existingTargets = new Set(
    existing.map((item) =>
      buildMonitorIdentityKey({
        monitorType: normalizeMonitorType(item.monitorType),
        url: item.url,
      })
    )
  );
  const filtered = filterDuplicateMonitorInputs(inputs, existingTargets);
  await assertMonitorQuota(userId, filtered.length, database, workspaceId);
  const values = await Promise.all(filtered.map((input) =>
    buildMonitorValues(userId, input, null, allowPrivateTargets, database, workspaceId)
  ));
  const valuesWithInitialSchedule = spreadInitialMonitorChecks(values, new Date());

  if (valuesWithInitialSchedule.length === 0) {
    return [];
  }

  return database.insert(monitors).values(valuesWithInitialSchedule).returning();
}

async function assertMonitorQuota(
  userId: string,
  requested: number,
  database: DatabaseExecutor = db,
  workspaceId?: string
) {
  if (requested <= 0) {
    return;
  }

  const [row] = await database
    .select({ total: count() })
    .from(monitors)
    .where(and(monitorOwnershipCondition(userId, workspaceId), isNull(monitors.deletedAt)));
  const current = Number(row?.total ?? 0);

  if (current + requested > MAX_MONITORS_PER_USER) {
    throw new AuthError(
      `A workspace can contain at most ${MAX_MONITORS_PER_USER.toLocaleString("en-GB")} monitors.`,
      409
    );
  }
}

export async function listReservedMonitorTargets(
  userId: string,
  database: DatabaseExecutor = db,
  workspaceId?: string
) {
  return database
    .select({ id: monitors.id, monitorType: monitors.monitorType, url: monitors.url })
    .from(monitors)
    .where(
      and(
        monitorOwnershipCondition(userId, workspaceId),
        isNull(monitors.deletedAt)
      )
    );
}

export function hasMonitorTargetConflict(
  candidates: Array<{ monitorType: string | null; url: string }>,
  reservedTargets: Array<{ monitorType: string | null; url: string }>
) {
  const seenTargets = new Set(reservedTargets.map((monitor) => buildMonitorIdentityKey({
    monitorType: normalizeMonitorType(monitor.monitorType),
    url: monitor.url,
  })));

  return candidates.some((monitor) => {
    const targetKey = buildMonitorIdentityKey({
      monitorType: normalizeMonitorType(monitor.monitorType),
      url: monitor.url,
    });
    if (seenTargets.has(targetKey)) {
      return true;
    }
    seenTargets.add(targetKey);
    return false;
  });
}

export function filterDuplicateMonitorInputs(inputs: MonitorInput[], existingTargets: Set<string>) {
  const seenTargets = new Set(existingTargets);

  return inputs.filter((input) => {
    const key = getMonitorImportIdentityKey(input);
    if (!key) {
      return true;
    }

    if (seenTargets.has(key)) {
      return false;
    }

    seenTargets.add(key);
    return true;
  });
}

export function getMonitorImportIdentityKey(input: MonitorInput) {
  if (input.monitorType === "heartbeat" && input.heartbeatToken.trim().length === 0) {
    return null;
  }

  if (input.monitorType === "heartbeat") {
    return buildMonitorIdentityKey({
      monitorType: "heartbeat",
      url: buildHeartbeatMonitorTarget(hashSecretValue("heartbeat-token", input.heartbeatToken.trim())),
    });
  }

  return buildMonitorIdentityKey({
    monitorType: input.monitorType,
    url: buildCanonicalMonitorTarget(input),
  });
}

export function spreadInitialMonitorChecks<T extends { intervalValue: number; intervalUnit: string }>(
  values: T[],
  now = new Date()
) {
  if (values.length === 0) {
    return [];
  }

  const spreadWindowMs = resolveColdStartSpreadWindow(values);

  return values.map((value, index) => ({
    ...value,
    nextCheckAt: new Date(now.getTime() + Math.floor((spreadWindowMs * index) / values.length)),
  }));
}

function resolveColdStartSpreadWindow(values: Array<{ intervalValue: number; intervalUnit: string }>) {
  const shortestIntervalMs = Math.min(
    ...values.map((value) => intervalToMs(value.intervalValue, value.intervalUnit))
  );

  return Math.max(0, Math.min(shortestIntervalMs, MAX_COLD_START_SPREAD_MS));
}

function buildActiveStateUpdate(wasActive: boolean, isActive: boolean, now: Date) {
  if (wasActive && isActive) {
    return {};
  }

  return {
    status: "pending",
    statusCode: null,
    uptime: "--",
    nextCheckAt: isActive ? now : null,
    leaseToken: null,
    leaseExpiresAt: null,
    lastFailureAt: null,
    lastErrorMessage: null,
    consecutiveFailures: 0,
    verificationMode: false,
    verificationFailureCount: 0,
    recoverySuccessCount: 0,
    latencyMs: null,
  };
}

export function buildConfigurationScheduleUpdate(
  wasActive: boolean,
  isActive: boolean,
  now: Date
) {
  return wasActive && isActive ? { nextCheckAt: now } : {};
}

async function resolveOutageOnPause(
  monitor: typeof monitors.$inferSelect,
  nextActiveState: boolean,
  resolvedAt: Date,
  database: DatabaseExecutor = db
) {
  if (!monitor.isActive || nextActiveState) {
    return;
  }

  await resolveOutage({
    monitorId: monitor.id,
    userId: monitor.userId,
    checkedAt: resolvedAt,
    statusCode: monitor.statusCode,
  }, database);
}



async function buildMonitorValues(
  userId: string,
  input: MonitorInput,
  existingMonitor: typeof monitors.$inferSelect | null,
  allowPrivateTargets: boolean,
  database: DatabaseExecutor = db,
  workspaceId?: string
) {
  const resolvedWorkspaceId = existingMonitor?.workspaceId
    ?? workspaceId
    ?? await requireWorkspaceIdForUser(userId, database);
  const identity = await resolveMonitorIdentity(
    userId,
    input,
    existingMonitor,
    database,
    resolvedWorkspaceId
  );
  try {
    await assertMonitorNetworkTargetAllowed(identity.monitorType, identity.url, allowPrivateTargets);
  } catch (error) {
    await recordBlockedMonitorTarget(userId, input.name, identity.monitorType);
    throw error;
  }
  const databasePasswordEncrypted =
    identity.monitorType === "postgres"
      ? resolveDatabasePassword(input, existingMonitor)
      : null;

  return {
    ...buildCommonMonitorValues(resolvedWorkspaceId, userId, input, identity),
    ...buildTypeSpecificMonitorValues(input, existingMonitor, identity, databasePasswordEncrypted),
  };
}

async function resolveMonitorIdentity(
  userId: string,
  input: MonitorInput,
  existingMonitor: typeof monitors.$inferSelect | null,
  database: DatabaseExecutor,
  workspaceId: string
) {
  const companyRecord = input.companyId
    ? await getCompanyById({ userId, workspaceId }, input.companyId, database)
    : null;
  const monitorType = normalizeMonitorType(input.monitorType);
  const heartbeatToken = monitorType === "heartbeat" ? resolveHeartbeatToken(input, existingMonitor) : null;
  const heartbeatTokenHash = heartbeatToken ? hashSecretValue("heartbeat-token", heartbeatToken) : null;
  if (monitorType === "heartbeat" && heartbeatToken && heartbeatTokenHash) {
    await assertHeartbeatTokenAvailable(heartbeatToken, heartbeatTokenHash, existingMonitor?.id ?? null, database);
  }
  const url = monitorType === "heartbeat"
    ? buildHeartbeatMonitorTarget(heartbeatTokenHash ?? "")
    : buildCanonicalMonitorTarget({ ...input, heartbeatToken: heartbeatToken ?? input.heartbeatToken });
  return { companyRecord, heartbeatToken, heartbeatTokenHash, monitorType, url };
}

type MonitorIdentity = Awaited<ReturnType<typeof resolveMonitorIdentity>>;

function buildCommonMonitorValues(
  workspaceId: string,
  userId: string,
  input: MonitorInput,
  identity: MonitorIdentity
) {
  return {
    workspaceId,
    userId,
    name: input.name,
    monitorType: identity.monitorType,
    url: identity.url,
    companyId: identity.companyRecord?.id ?? null,
    company: identity.companyRecord?.name ?? input.company,
    notificationPref: input.notificationPref,
    notificationLanguage: input.notificationLanguage,
    notifEmail: input.notifEmail,
    telegramBotToken: input.telegramBotToken ? encryptValue(input.telegramBotToken) : null,
    telegramChatId: input.telegramChatId,
    intervalValue: input.intervalValue,
    intervalUnit: input.intervalUnit,
    timeout: input.timeout,
    retries: input.retries,
    recoveryThreshold: input.recoveryThreshold,
    tags: input.tags,
    renotifyCount: input.renotifyCount,
    telegramTemplate: input.telegramTemplate,
    emailSubject: input.emailSubject,
    emailHeadline: input.emailHeadline,
    emailBody: input.emailBody,
    slowResponseEmailSubject: input.slowResponseEmailSubject,
    slowResponseEmailHeadline: input.slowResponseEmailHeadline,
    slowResponseEmailBody: input.slowResponseEmailBody,
    slowResponseTelegramTemplate: input.slowResponseTelegramTemplate,
    recoveryEmailSubject: input.recoveryEmailSubject,
    recoveryEmailHeadline: input.recoveryEmailHeadline,
    recoveryEmailBody: input.recoveryEmailBody,
    recoveryTelegramTemplate: input.recoveryTelegramTemplate,
    prolongedDowntimeEmailSubject: input.prolongedDowntimeEmailSubject,
    prolongedDowntimeEmailHeadline: input.prolongedDowntimeEmailHeadline,
    prolongedDowntimeEmailBody: input.prolongedDowntimeEmailBody,
    prolongedDowntimeTelegramTemplate: input.prolongedDowntimeTelegramTemplate,
    sslExpiryEmailSubject: input.sslExpiryEmailSubject,
    sslExpiryEmailHeadline: input.sslExpiryEmailHeadline,
    sslExpiryEmailBody: input.sslExpiryEmailBody,
    sslExpiryTelegramTemplate: input.sslExpiryTelegramTemplate,
    sendOutageScreenshot: shouldPersistOutageScreenshot(
      identity.monitorType,
      input.notificationPref,
      input.sendOutageScreenshot
    ),
    isActive: input.isActive,
    publishOnStatusPage: input.publishOnStatusPage,
  };
}

function buildTypeSpecificMonitorValues(
  input: MonitorInput,
  existingMonitor: typeof monitors.$inferSelect | null,
  identity: MonitorIdentity,
  databasePasswordEncrypted: string | null
) {
  const { heartbeatToken, heartbeatTokenHash, monitorType } = identity;
  const supportsHttpOptions = monitorType === "http" || monitorType === "keyword" || monitorType === "json";
  const usesSyntheticGet = monitorType === "port" || monitorType === "postgres" || monitorType === "ping" || monitorType === "dns" || monitorType === "heartbeat";
  return {
    heartbeatToken: heartbeatToken ? encryptValue(heartbeatToken) : null,
    heartbeatTokenHash,
    heartbeatLastReceivedAt: monitorType === "heartbeat" ? existingMonitor?.heartbeatLastReceivedAt ?? null : null,
    slowResponseThresholdMs: shouldPersistSlowResponseThreshold(monitorType, input.slowResponseThresholdMs),
    slowResponseAlertsEnabled: shouldPersistSlowResponseAlerts(monitorType, input.slowResponseAlertsEnabled),
    expectedStatusCodes: shouldPersistExpectedStatusCodes(monitorType, input.expectedStatusCodes),
    method: usesSyntheticGet ? "GET" : input.method,
    databaseSsl: monitorType === "postgres" ? input.databaseSsl : true,
    databaseTlsVerify: monitorType === "postgres" ? input.databaseTlsVerify : true,
    databasePasswordEncrypted,
    keywordQuery: monitorType === "keyword" ? input.keywordQuery.trim() : null,
    keywordInvert: monitorType === "keyword" ? input.keywordInvert : false,
    jsonPath: monitorType === "json" ? input.jsonPath.trim() : null,
    jsonExpectedValue: monitorType === "json" ? input.jsonExpectedValue.trim() : null,
    jsonMatchMode: monitorType === "json" ? input.jsonMatchMode : "equals",
    dnsExpectedValues: monitorType === "dns" ? input.dnsExpectedValues.trim() || null : null,
    dnsMatchMode: monitorType === "dns" ? input.dnsMatchMode : "includes",
    maxRedirects: usesSyntheticGet ? 0 : input.maxRedirects,
    ipFamily: monitorType === "postgres" || monitorType === "dns" || monitorType === "heartbeat" ? "auto" : input.ipFamily,
    checkSslExpiry: supportsHttpOptions ? input.checkSslExpiry : false,
    ignoreSslErrors: supportsHttpOptions ? input.ignoreSslErrors : false,
    cacheBuster: supportsHttpOptions ? input.cacheBuster : false,
    saveErrorPages: supportsHttpOptions ? input.saveErrorPages : false,
    saveSuccessPages: supportsHttpOptions ? input.saveSuccessPages : false,
    responseMaxLength: usesSyntheticGet ? 0 : input.responseMaxLength,
  };
}

async function recordBlockedMonitorTarget(
  userId: string,
  monitorName: string,
  monitorType: MonitorInput["monitorType"]
) {
  await recordAuditEventSafely({
    userId,
    actorUserId: userId,
    actorLabel: userId,
    entityType: "monitor",
    entityLabel: monitorName,
    action: "monitor.target.blocked",
    summary: `${monitorType} monitor target was rejected by the network safety policy.`,
  });
}


async function getMonitorById(
  userId: string,
  monitorId: string,
  database: DatabaseExecutor = db,
  workspaceId?: string
) {
  const [monitor] = await database
    .select()
    .from(monitors)
    .where(and(
      eq(monitors.id, monitorId),
      monitorOwnershipCondition(userId, workspaceId),
      isNull(monitors.deletedAt)
    ));

  return monitor ?? null;
}

function monitorOwnershipCondition(userId: string, workspaceId?: string) {
  return workspaceId
    ? eq(monitors.workspaceId, workspaceId)
    : eq(monitors.userId, userId);
}

export function selectDueMonitorsForCycle<T extends {
  workspaceId: string;
  verificationMode: boolean;
  nextCheckAt: Date | null;
  createdAt: Date;
}>(dueRows: T[], batchSizeMap: Map<string, number>) {
  const counters = new Map<string, number>();

  return [...dueRows]
    .sort(compareDueMonitorPriority)
    .filter((monitor) => {
      const batchSize = Math.max(1, batchSizeMap.get(monitor.workspaceId) ?? DEFAULT_SETTINGS.monitoring.batchSize);
      const current = counters.get(monitor.workspaceId) ?? 0;

      if (current >= batchSize) {
        return false;
      }

      counters.set(monitor.workspaceId, current + 1);
      return true;
    });
}

function compareDueMonitorPriority(
  left: { verificationMode: boolean; nextCheckAt: Date | null; createdAt: Date },
  right: { verificationMode: boolean; nextCheckAt: Date | null; createdAt: Date }
) {
  if (left.verificationMode !== right.verificationMode) {
    return left.verificationMode ? -1 : 1;
  }

  const nextCheckDiff = compareNullableDates(left.nextCheckAt, right.nextCheckAt);
  if (nextCheckDiff !== 0) {
    return nextCheckDiff;
  }

  return left.createdAt.getTime() - right.createdAt.getTime();
}

function compareNullableDates(left: Date | null, right: Date | null) {
  if (!left && !right) {
    return 0;
  }

  if (!left) {
    return -1;
  }

  if (!right) {
    return 1;
  }

  return left.getTime() - right.getTime();
}

function normalizeMonitorType(value: string | null | undefined): MonitorInput["monitorType"] {
  if (value === "port" || value === "postgres" || value === "keyword" || value === "json" || value === "ping" || value === "dns" || value === "heartbeat") {
    return value;
  }

  return "http";
}

function shouldPersistOutageScreenshot(
  monitorType: MonitorInput["monitorType"],
  notificationPref: MonitorInput["notificationPref"],
  requested: boolean
) {
  const supportsScreenshot = monitorType === "http" || monitorType === "keyword" || monitorType === "json";
  const sendsScreenshotCapableAlert =
    notificationPref === "email" || notificationPref === "telegram" || notificationPref === "both";

  return requested && supportsScreenshot && sendsScreenshotCapableAlert;
}

function shouldPersistSlowResponseAlerts(
  monitorType: MonitorInput["monitorType"],
  requested: boolean
) {
  const supportsSlowResponseThreshold =
    monitorType === "http" || monitorType === "keyword" || monitorType === "json";

  return requested && supportsSlowResponseThreshold;
}

function shouldPersistSlowResponseThreshold(
  monitorType: MonitorInput["monitorType"],
  thresholdMs: number | null
) {
  if (monitorType !== "http" && monitorType !== "keyword" && monitorType !== "json") {
    return null;
  }

  return thresholdMs;
}

function shouldPersistExpectedStatusCodes(
  monitorType: MonitorInput["monitorType"],
  expectedStatusCodes: string
) {
  if (monitorType !== "http" && monitorType !== "keyword" && monitorType !== "json") {
    return null;
  }

  return expectedStatusCodes || null;
}

export async function assertMonitorNetworkTargetAllowed(
  monitorType: MonitorInput["monitorType"],
  url: string,
  allowPrivateTargets = false
) {
  if (monitorType === "heartbeat") {
    return;
  }

  if (monitorType === "dns") {
    // The looked-up name is never connected to; only a chosen DNS server is.
    const { server } = parseDnsMonitorTarget(url);
    if (server) {
      await assertMonitorNetworkTarget(server, { allowPrivateTargets, message: MONITOR_PUBLIC_TARGET_ERROR });
    }
    return;
  }

  await assertMonitorNetworkTarget(resolveMonitorTargetHostname(monitorType, url), {
    allowPrivateTargets,
    allowUnresolved: true,
    message: MONITOR_PUBLIC_TARGET_ERROR,
  });
}


function resolveMonitorTargetHostname(monitorType: MonitorInput["monitorType"], url: string) {
  if (monitorType === "port") {
    return parsePortMonitorTarget(url).host;
  }

  if (monitorType === "ping") {
    return parsePingMonitorTarget(url).host;
  }

  if (monitorType === "postgres") {
    return parsePostgresMonitorTarget(url).host;
  }

  return new URL(url.split("#")[0]).hostname;
}

function resolveDatabasePassword(
  input: MonitorInput,
  existingMonitor: typeof monitors.$inferSelect | null
) {
  if (input.databasePassword.trim().length > 0) {
    return encryptValue(input.databasePassword);
  }

  if (existingMonitor?.databasePasswordEncrypted) {
    const targetChanged = buildMonitorIdentityKey({
      monitorType: "postgres",
      url: buildCanonicalMonitorTarget(input),
    }) !== buildMonitorIdentityKey({ monitorType: "postgres", url: existingMonitor.url });
    const transportChanged = input.databaseSsl !== existingMonitor.databaseSsl
      || input.databaseTlsVerify !== existingMonitor.databaseTlsVerify;
    if (targetChanged || transportChanged) {
      throw new AuthError("Re-enter the database password after changing connection settings.", 400);
    }
  }

  return existingMonitor?.databasePasswordEncrypted ?? null;
}

function resolveHeartbeatToken(
  input: MonitorInput,
  existingMonitor: typeof monitors.$inferSelect | null
) {
  if (existingMonitor?.heartbeatToken) {
    return decryptValueOrLegacyPlaintext(existingMonitor.heartbeatToken) ?? "";
  }

  if (input.heartbeatToken.trim().length >= MIN_HEARTBEAT_TOKEN_LENGTH) {
    return input.heartbeatToken.trim();
  }

  return crypto.randomUUID();
}

function resolveTagPatch(current: string[], incoming: string[], action: "add" | "remove" | "replace") {
  if (action === "replace") {
    return incoming;
  }

  if (action === "remove") {
    return current.filter((tag) => !incoming.includes(tag));
  }

  return Array.from(new Set([...current, ...incoming]));
}
