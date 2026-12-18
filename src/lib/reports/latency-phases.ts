import type { ReportLatencyPhase, ReportLatencyPhases } from "@/lib/reports/types";

const PHASE_LABELS: Record<ReportLatencyPhase, string> = {
  dns: "DNS",
  connect: "Connect",
  tls: "TLS",
  firstByte: "Server response",
};
const PHASE_ORDER: ReportLatencyPhase[] = ["dns", "connect", "tls", "firstByte"];

export type LatencyPhaseRow = {
  phase: ReportLatencyPhase;
  label: string;
  averageMs: number;
  p95Ms: number | null;
};

// The steps an HTTP monitor's successful checks spent their time on, in request order, and the step
// that took longest on average: where to look first when a monitor is slow.
export function describeLatencyPhases(phases: ReportLatencyPhases | null | undefined) {
  if (!phases || phases.samples <= 0) return null;

  const rows: LatencyPhaseRow[] = PHASE_ORDER.flatMap((phase) => {
    const averageMs = phases.averageMs[phase];
    if (averageMs === null || !Number.isFinite(averageMs)) return [];
    const p95Ms = phases.p95Ms[phase];
    return [{ phase, label: PHASE_LABELS[phase], averageMs, p95Ms: p95Ms !== null && Number.isFinite(p95Ms) ? p95Ms : null }];
  });
  if (rows.length === 0) return null;

  const slowest = rows.reduce((longest, row) => (row.averageMs > longest.averageMs ? row : longest));
  return { rows, slowest, samples: phases.samples };
}
