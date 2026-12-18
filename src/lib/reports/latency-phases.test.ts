import { describe, expect, it } from "vitest";
import { describeLatencyPhases } from "@/lib/reports/latency-phases";

describe("latency phase breakdown", () => {
  it("lists the recorded steps in request order and names the slowest", () => {
    const description = describeLatencyPhases({
      samples: 42,
      averageMs: { dns: 12, connect: 30, tls: null, firstByte: 410 },
      p95Ms: { dns: 40, connect: 55, tls: null, firstByte: 980 },
    });

    expect(description?.rows.map((row) => row.label)).toEqual(["DNS", "Connect", "Server response"]);
    expect(description?.slowest).toMatchObject({ phase: "firstByte", averageMs: 410, p95Ms: 980 });
    expect(description?.samples).toBe(42);
  });

  it("returns nothing for monitors without recorded steps", () => {
    expect(describeLatencyPhases(null)).toBeNull();
    expect(describeLatencyPhases(undefined)).toBeNull();
    expect(describeLatencyPhases({
      samples: 0,
      averageMs: { dns: null, connect: null, tls: null, firstByte: null },
      p95Ms: { dns: null, connect: null, tls: null, firstByte: null },
    })).toBeNull();
  });
});
