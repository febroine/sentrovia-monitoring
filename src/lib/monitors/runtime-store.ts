import crypto from "node:crypto";
import { and, count, desc, eq, gte, lte, sql } from "drizzle-orm";
import { db, type DatabaseExecutor } from "@/lib/db";
import {
  monitorCheckEvidence,
  monitorChecks,
  monitorDiagnostics,
  monitorEvents,
  monitors,
  outageEvents,
  workerState,
} from "@/lib/db/schema";
import type { MonitorDiagnosticResult } from "@/lib/diagnostics/types";
import type { FailureEvidence } from "@/lib/monitors/failure-evidence";
import { WORKER_STATE_ID } from "@/lib/worker/constants";
import { AuthError } from "@/lib/auth/errors";

export async function resolveMonitorHistoryWorkspace(
  input: { monitorId: string; workspaceId?: string },
  database: DatabaseExecutor = db
) {
  const [monitor] = await database
    .select({ workspaceId: monitors.workspaceId })
    .from(monitors)
    .where(eq(monitors.id, input.monitorId))
    .limit(1);
  if (!monitor || (input.workspaceId !== undefined && input.workspaceId !== monitor.workspaceId)) {
    throw new AuthError("Monitor not found in this workspace.", 404);
  }
  return monitor.workspaceId;
}

export async function appendMonitorEvent(input: {
  monitorId: string;
  workspaceId?: string;
  userId: string;
  eventType: string;
  status?: string | null;
  statusCode?: number | null;
  latencyMs?: number | null;
  message?: string | null;
  rcaType?: string | null;
  rcaTitle?: string | null;
  rcaSummary?: string | null;
  createdAt?: Date;
}, database: DatabaseExecutor = db) {
  const workspaceId = await resolveMonitorHistoryWorkspace(input, database);
  await database.insert(monitorEvents).values({
    workspaceId,
    monitorId: input.monitorId,
    userId: input.userId,
    eventType: input.eventType,
    status: input.status ?? null,
    statusCode: input.statusCode ?? null,
    latencyMs: input.latencyMs ?? null,
    message: input.message ?? null,
    rcaType: input.rcaType ?? null,
    rcaTitle: input.rcaTitle ?? null,
    rcaSummary: input.rcaSummary ?? null,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  });
}

export async function hasRecentMonitorEvent(input: {
  monitorId: string;
  eventType: string;
  since: Date;
  before: Date;
}) {
  const [event] = await db
    .select({ id: monitorEvents.id })
    .from(monitorEvents)
    .where(
      and(
        eq(monitorEvents.monitorId, input.monitorId),
        eq(monitorEvents.eventType, input.eventType),
        gte(monitorEvents.createdAt, input.since),
        lte(monitorEvents.createdAt, input.before)
      )
    )
    .orderBy(desc(monitorEvents.createdAt))
    .limit(1);

  return Boolean(event);
}

export async function getRecentMonitorEventMessage(input: {
  monitorId: string;
  eventType: string;
  since: Date;
  before: Date;
}) {
  const [event] = await db
    .select({ message: monitorEvents.message })
    .from(monitorEvents)
    .where(
      and(
        eq(monitorEvents.monitorId, input.monitorId),
        eq(monitorEvents.eventType, input.eventType),
        gte(monitorEvents.createdAt, input.since),
        lte(monitorEvents.createdAt, input.before)
      )
    )
    .orderBy(desc(monitorEvents.createdAt))
    .limit(1);

  return event?.message ?? null;
}

export async function countMonitorEvents(input: {
  monitorId: string;
  eventType: string;
  since: Date;
  before: Date;
}) {
  const [row] = await db
    .select({ total: count() })
    .from(monitorEvents)
    .where(
      and(
        eq(monitorEvents.monitorId, input.monitorId),
        eq(monitorEvents.eventType, input.eventType),
        gte(monitorEvents.createdAt, input.since),
        lte(monitorEvents.createdAt, input.before)
      )
    );

  return row?.total ?? 0;
}

export async function appendMonitorCheck(input: {
  monitorId: string;
  workspaceId?: string;
  userId: string;
  status: "up" | "down" | "pending";
  statusCode?: number | null;
  latencyMs?: number | null;
  timings?: { dnsMs: number | null; connectMs: number | null; tlsMs: number | null; firstByteMs: number | null } | null;
  createdAt: Date;
  evidence?: FailureEvidence | null;
  // The first failing check after a healthy one starts a new failure; its details are always kept.
  startsFailure?: boolean;
}) {
  const workspaceId = await resolveMonitorHistoryWorkspace(input);
  const checkId = crypto.randomUUID();
  await db.insert(monitorChecks).values({
    id: checkId,
    workspaceId,
    monitorId: input.monitorId,
    userId: input.userId,
    status: input.status,
    statusCode: input.statusCode ?? null,
    latencyMs: input.latencyMs ?? null,
    dnsMs: toStoredMs(input.timings?.dnsMs),
    connectMs: toStoredMs(input.timings?.connectMs),
    tlsMs: toStoredMs(input.timings?.tlsMs),
    firstByteMs: toStoredMs(input.timings?.firstByteMs),
    createdAt: input.createdAt,
  });

  if (input.evidence && (input.startsFailure || await isNewFailureEvidence(input.monitorId, input.evidence, input.createdAt))) {
    await db.insert(monitorCheckEvidence).values({
      checkId,
      workspaceId,
      monitorId: input.monitorId,
      evidence: input.evidence,
      createdAt: input.createdAt,
    });
  }
}

// Integer column: a missing or impossible value is stored as unknown.
function toStoredMs(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), 2_147_483_647) : null;
}

// A long outage fails the same way every minute; repeating identical details would grow the history
// by megabytes a day. The details are kept when the way it fails changes, and otherwise once in a while.
const REPEATED_EVIDENCE_INTERVAL_MS = 10 * 60_000;

async function isNewFailureEvidence(monitorId: string, evidence: FailureEvidence, createdAt: Date) {
  const [latest] = await db
    .select({ createdAt: monitorCheckEvidence.createdAt, evidence: monitorCheckEvidence.evidence })
    .from(monitorCheckEvidence)
    .where(eq(monitorCheckEvidence.monitorId, monitorId))
    .orderBy(desc(monitorCheckEvidence.createdAt))
    .limit(1);
  if (!latest) return true;

  const previous = latest.evidence as Partial<FailureEvidence> | null;
  return createdAt.getTime() - latest.createdAt.getTime() >= REPEATED_EVIDENCE_INTERVAL_MS
    || describeEvidenceOutcome(previous) !== describeEvidenceOutcome(evidence);
}

function describeEvidenceOutcome(evidence: Partial<FailureEvidence> | null) {
  const finalHop = evidence?.hops?.[evidence.hops.length - 1];
  // Error texts carry timings and round-robin DNS changes the address on every check; either would
  // make every check look new.
  return [evidence?.phase, finalHop?.statusCode].join("|");
}

export async function appendMonitorDiagnostic(input: {
  monitorId: string;
  workspaceId?: string;
  userId: string;
  diagnostic: MonitorDiagnosticResult;
}) {
  const workspaceId = await resolveMonitorHistoryWorkspace(input);
  await db.insert(monitorDiagnostics).values({
    workspaceId,
    monitorId: input.monitorId,
    userId: input.userId,
    status: input.diagnostic.status,
    failedPhase: input.diagnostic.failedPhase,
    failureCategory: input.diagnostic.failureCategory,
    summary: input.diagnostic.summary,
    dnsStatus: input.diagnostic.dnsStatus,
    resolvedIps: input.diagnostic.resolvedIps,
    tcpStatus: input.diagnostic.tcpStatus,
    tlsStatus: input.diagnostic.tlsStatus,
    httpStatus: input.diagnostic.httpStatus,
    httpStatusCode: input.diagnostic.httpStatusCode,
    responseTimeMs: input.diagnostic.responseTimeMs,
    timeoutMs: input.diagnostic.timeoutMs,
    errorMessage: input.diagnostic.errorMessage,
    createdAt: input.diagnostic.createdAt,
  });
}

export async function appendOutageEvent(input: {
  outageId?: string | null;
  monitorId: string;
  workspaceId?: string;
  userId: string;
  eventType: string;
  title: string;
  detail?: string | null;
  metadata?: Record<string, unknown> | null;
  createdAt?: Date;
}) {
  const workspaceId = await resolveMonitorHistoryWorkspace(input);
  await db.insert(outageEvents).values({
    workspaceId,
    outageId: input.outageId ?? null,
    monitorId: input.monitorId,
    userId: input.userId,
    eventType: input.eventType,
    title: input.title,
    detail: input.detail ?? null,
    metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
    createdAt: input.createdAt ?? new Date(),
  });
}

export async function getWorkerState() {
  const [state] = await db.select().from(workerState).where(eq(workerState.id, WORKER_STATE_ID));

  if (state) {
    return state;
  }

  const [created] = await db
    .insert(workerState)
    .values({ id: WORKER_STATE_ID, desiredState: "stopped", running: false })
    .onConflictDoNothing({ target: workerState.id })
    .returning();

  if (created) {
    return created;
  }

  const [existing] = await db.select().from(workerState).where(eq(workerState.id, WORKER_STATE_ID));
  if (!existing) {
    throw new Error("Worker state could not be initialized.");
  }

  return existing;
}

// The row exists after the first start, so the update runs first; the row is created only when the
// update finds nothing. Reading it before every write doubled the queries on this hot row.
export async function updateWorkerState(values: Partial<typeof workerState.$inferInsert>) {
  return updateExistingWorkerState(() => ({ ...values, updatedAt: new Date() }));
}

export async function incrementWorkerCheckedCount(amount = 1) {
  const increment = Math.max(0, amount);
  return updateExistingWorkerState(() => ({
    checkedCount: sql`${workerState.checkedCount} + ${increment}`,
    updatedAt: new Date(),
  }));
}

async function updateExistingWorkerState(
  buildValues: () => Parameters<ReturnType<typeof db.update<typeof workerState>>["set"]>[0]
) {
  const [state] = await db
    .update(workerState)
    .set(buildValues())
    .where(eq(workerState.id, WORKER_STATE_ID))
    .returning();
  if (state) return state;

  await getWorkerState();
  const [created] = await db
    .update(workerState)
    .set(buildValues())
    .where(eq(workerState.id, WORKER_STATE_ID))
    .returning();
  return created;
}
