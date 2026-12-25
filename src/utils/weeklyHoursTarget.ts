/** Weekly scheduling targets are not contractual/payroll limits. Null or a
 * missing worker override inherits the company default; zero means no target. */
export const DEFAULT_WORKER_WEEKLY_HOURS = 40;

export function isWeeklyHoursTarget(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 168;
}

export function effectiveWeeklyHoursTarget(
  workerTarget: number | null | undefined,
  companyDefault: number | null | undefined
): number {
  return isWeeklyHoursTarget(workerTarget)
    ? workerTarget
    : isWeeklyHoursTarget(companyDefault)
      ? companyDefault
      : DEFAULT_WORKER_WEEKLY_HOURS;
}

/** Preserve an explicitly configured organisation-wide target. Otherwise
 * derive the company target from the effective targets of active workers. */
export function companyWeeklyHoursTarget(
  workers: { weeklyHoursTarget?: number | null }[],
  companyDefault?: number | null,
  companyOverride?: number | null
): number {
  if (typeof companyOverride === "number" && Number.isFinite(companyOverride) && companyOverride > 0) {
    return companyOverride;
  }
  return Math.round(workers.reduce(
    (sum, worker) => sum + effectiveWeeklyHoursTarget(worker.weeklyHoursTarget, companyDefault),
    0
  ) * 100) / 100;
}
