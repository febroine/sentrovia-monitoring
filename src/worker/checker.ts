import type { Monitor } from "@/lib/db/schema";
import { intervalToMs } from "@/lib/monitors/utils";
import { checkDnsMonitor } from "@/worker/check-dns";
import { checkHeartbeatMonitor } from "@/worker/check-heartbeat";
import { checkHttpMonitor } from "@/worker/check-http";
import { checkPingMonitor } from "@/worker/check-ping";
import { checkPortMonitor } from "@/worker/check-port";
import { checkPostgresMonitor } from "@/worker/check-postgres";
import type { CheckResult } from "@/worker/types";

// A failed check is retried on the monitor's own interval, between these bounds: a fixed minute held a
// 30-second monitor's alert back, and a 1-second monitor would retry faster than a slow site can answer.
const MAX_VERIFICATION_INTERVAL_MS = 60_000;
const MIN_VERIFICATION_INTERVAL_MS = 10_000;
const HEARTBEAT_DEADLINE_OFFSET_MS = 1;

export async function checkMonitor(
  monitor: Monitor,
  options: { allowPrivateTargets?: boolean } = {}
): Promise<CheckResult> {
  const checkedAt = new Date();
  const allowPrivateTargets = options.allowPrivateTargets === true;

  try {
    if (monitor.monitorType === "port") {
      return await checkPortMonitor(monitor, allowPrivateTargets);
    }

    if (monitor.monitorType === "ping") {
      return await checkPingMonitor(monitor, allowPrivateTargets);
    }

    if (monitor.monitorType === "dns") {
      return await checkDnsMonitor(monitor, allowPrivateTargets);
    }

    if (monitor.monitorType === "postgres") {
      return await checkPostgresMonitor(monitor, allowPrivateTargets);
    }

    if (monitor.monitorType === "heartbeat") {
      return await checkHeartbeatMonitor(monitor);
    }

    if (monitor.monitorType === "http" || monitor.monitorType === "keyword" || monitor.monitorType === "json") {
      return await checkHttpMonitor(monitor, allowPrivateTargets);
    }

    return buildConfigurationFailure(checkedAt, `Unsupported monitor type: ${monitor.monitorType}.`);
  } catch (error) {
    return buildConfigurationFailure(
      checkedAt,
      error instanceof Error ? error.message : "Monitor configuration could not be checked."
    );
  }
}

export function calculateNextCheckAt(monitor: Monitor, checkedAt: Date, completedAt = checkedAt) {
  if (monitor.monitorType === "heartbeat" && monitor.heartbeatLastReceivedAt) {
    const heartbeatDeadline = monitor.heartbeatLastReceivedAt.getTime()
      + intervalToMs(monitor.intervalValue, monitor.intervalUnit)
      + Math.max(0, monitor.timeout)
      + HEARTBEAT_DEADLINE_OFFSET_MS;

    return new Date(Math.max(heartbeatDeadline, completedAt.getTime()));
  }

  return new Date(Math.max(
    checkedAt.getTime() + intervalToMs(monitor.intervalValue, monitor.intervalUnit),
    completedAt.getTime()
  ));
}

export function calculateVerificationIntervalMs(monitor: Pick<Monitor, "intervalValue" | "intervalUnit">) {
  const intervalMs = intervalToMs(monitor.intervalValue, monitor.intervalUnit);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return MAX_VERIFICATION_INTERVAL_MS;
  return Math.min(MAX_VERIFICATION_INTERVAL_MS, Math.max(MIN_VERIFICATION_INTERVAL_MS, intervalMs));
}

export function calculateVerificationCheckAt(
  monitor: Pick<Monitor, "intervalValue" | "intervalUnit">,
  checkedAt: Date,
  completedAt = checkedAt
) {
  return new Date(Math.max(checkedAt.getTime() + calculateVerificationIntervalMs(monitor), completedAt.getTime()));
}

export function calculateOutageRecheckAt(
  monitor: Monitor,
  checkedAt: Date,
  completedAt = checkedAt
) {
  const regularCheckAt = calculateNextCheckAt(monitor, checkedAt, completedAt);
  const verificationCheckAt = calculateVerificationCheckAt(monitor, checkedAt, completedAt);

  return regularCheckAt < verificationCheckAt ? regularCheckAt : verificationCheckAt;
}

function buildConfigurationFailure(checkedAt: Date, errorMessage: string): CheckResult {
  return {
    ok: false,
    status: "down",
    statusCode: null,
    latencyMs: Math.max(1, Date.now() - checkedAt.getTime()),
    errorMessage,
    failureReason: "configuration",
    checkedAt,
    sslExpiresAt: null,
  };
}
