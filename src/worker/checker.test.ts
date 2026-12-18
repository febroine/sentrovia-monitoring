import { describe, expect, it, vi } from "vitest";
import type { Monitor } from "@/lib/db/schema";

vi.mock("@/worker/check-heartbeat", () => ({ checkHeartbeatMonitor: vi.fn() }));
vi.mock("@/worker/check-http", () => ({ checkHttpMonitor: vi.fn() }));
vi.mock("@/worker/check-ping", () => ({ checkPingMonitor: vi.fn() }));
vi.mock("@/worker/check-port", () => ({ checkPortMonitor: vi.fn() }));
vi.mock("@/worker/check-postgres", () => ({ checkPostgresMonitor: vi.fn() }));

import {
  calculateNextCheckAt,
  calculateOutageRecheckAt,
  calculateVerificationCheckAt,
  checkMonitor,
} from "@/worker/checker";
import { checkHttpMonitor } from "@/worker/check-http";

describe("monitor checker dispatch", () => {
  it("does not silently treat an unknown monitor type as HTTP", async () => {
    const result = await checkMonitor({ monitorType: "unknown" } as Monitor);

    expect(result.ok).toBe(false);
    expect(result.failureReason).toBe("configuration");
    expect(result.errorMessage).toContain("Unsupported monitor type");
  });

  it("turns an unexpected checker rejection into a persisted configuration result", async () => {
    vi.mocked(checkHttpMonitor).mockRejectedValueOnce(new Error("Checker failed unexpectedly."));

    const result = await checkMonitor({ monitorType: "http" } as Monitor);

    expect(result.failureReason).toBe("configuration");
    expect(result.errorMessage).toBe("Checker failed unexpectedly.");
  });

  it("does not schedule the next check before a long check completes", () => {
    const monitor = { intervalValue: 10, intervalUnit: "sn" } as Monitor;
    const checkedAt = new Date("2026-05-08T07:00:00.000Z");
    const completedAt = new Date("2026-05-08T07:00:15.000Z");

    expect(calculateNextCheckAt(monitor, checkedAt, completedAt)).toEqual(completedAt);
  });

  it("schedules heartbeat checks at the interval and grace deadline", () => {
    const monitor = {
      monitorType: "heartbeat",
      heartbeatLastReceivedAt: new Date("2026-05-08T07:00:00.000Z"),
      intervalValue: 5,
      intervalUnit: "dk",
      timeout: 60_000,
    } as Monitor;
    const checkedAt = new Date("2026-05-08T07:05:00.000Z");

    expect(calculateNextCheckAt(monitor, checkedAt)).toEqual(
      new Date("2026-05-08T07:06:00.001Z")
    );
  });

  it("rechecks a confirmed outage within one minute when the normal interval is longer", () => {
    const monitor = { intervalValue: 15, intervalUnit: "dk" } as Monitor;
    const checkedAt = new Date("2026-09-01T11:06:00.000Z");

    expect(calculateOutageRecheckAt(monitor, checkedAt)).toEqual(
      new Date("2026-09-01T11:07:00.000Z")
    );
  });

  it("retries a failed check on the monitor's own interval, between 10 and 60 seconds", () => {
    const checkedAt = new Date("2026-09-01T11:06:00.000Z");
    const at = (intervalValue: number, intervalUnit: string) =>
      calculateVerificationCheckAt({ intervalValue, intervalUnit } as Monitor, checkedAt).getTime() - checkedAt.getTime();

    expect(at(30, "sn")).toBe(30_000);
    expect(at(2, "sn")).toBe(10_000);
    expect(at(1, "dk")).toBe(60_000);
    expect(at(15, "dk")).toBe(60_000);
    expect(at(1, "sa")).toBe(60_000);
  });

  it("does not retry a failed check before the previous probe finished", () => {
    const monitor = { intervalValue: 30, intervalUnit: "sn" } as Monitor;
    const checkedAt = new Date("2026-09-01T11:06:00.000Z");
    const completedAt = new Date("2026-09-01T11:06:45.000Z");

    expect(calculateVerificationCheckAt(monitor, checkedAt, completedAt)).toEqual(completedAt);
  });

  it("does not slow confirmed outage checks that already run more frequently", () => {
    const monitor = { intervalValue: 30, intervalUnit: "sn" } as Monitor;
    const checkedAt = new Date("2026-09-01T11:06:00.000Z");

    expect(calculateOutageRecheckAt(monitor, checkedAt)).toEqual(
      new Date("2026-09-01T11:06:30.000Z")
    );
  });
});
