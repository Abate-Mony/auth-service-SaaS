// Helpers for the manager Approvals page's Overtime tab. Pure, so tested.

export type OvertimeDecision = "pending" | "approved" | "adjusted" | "rejected";

/**
 * The database only stores pending / approved / rejected — an "adjust" is
 * saved as approved with a different number of paid minutes
 * (reviewAssignmentOvertime). The page shows it as its own outcome, so it
 * is derived here: approved, but paid for something other than what was
 * clocked.
 */
export function overtimeDecisionOf(a: {
  overtimeStatus?: string | null;
  actualMinutes?: number | null;
  approvedMinutes?: number | null;
}): OvertimeDecision | null {
  switch (a.overtimeStatus) {
    case "pending":
      return "pending";
    case "rejected":
      return "rejected";
    case "approved":
      return a.approvedMinutes != null && a.actualMinutes != null && a.approvedMinutes !== a.actualMinutes
        ? "adjusted"
        : "approved";
    default:
      return null;
  }
}

/**
 * MongoDB filter for one decision. "adjusted" and "approved" share a stored
 * status, so they're split by comparing the two minute fields.
 */
export function overtimeStatusFilter(decision: string | undefined): Record<string, unknown> {
  switch (decision) {
    case "pending":
      return { overtimeStatus: "pending" };
    case "rejected":
      return { overtimeStatus: "rejected" };
    case "approved":
      return { overtimeStatus: "approved", $expr: { $eq: ["$approvedMinutes", "$actualMinutes"] } };
    case "adjusted":
      return { overtimeStatus: "approved", $expr: { $ne: ["$approvedMinutes", "$actualMinutes"] } };
    default:
      return { overtimeStatus: { $in: ["pending", "approved", "rejected"] } };
  }
}

/** Per-worker totals for the dashboard banner: "Sam Carter (5) · Jordan Ellis (2)". */
export function groupPendingByWorker(
  items: { workerId: string; workerName: string; overtimeMinutes: number }[]
) {
  const map = new Map<string, { workerId: string; workerName: string; shifts: number; overtimeMinutes: number }>();
  for (const i of items) {
    const g = map.get(i.workerId) ?? { workerId: i.workerId, workerName: i.workerName, shifts: 0, overtimeMinutes: 0 };
    g.shifts++;
    g.overtimeMinutes += i.overtimeMinutes || 0;
    map.set(i.workerId, g);
  }
  return [...map.values()].sort((a, b) => b.shifts - a.shifts || b.overtimeMinutes - a.overtimeMinutes);
}
