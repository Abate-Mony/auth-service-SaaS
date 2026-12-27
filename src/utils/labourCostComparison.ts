import { splitAssignmentPay } from "./pay.js";
type Assignment = {
  status: string; scheduledMinutes: number; workedMinutes: number; payableMinutes: number; payRate?: number | null;
  overtimeMinutes?: number | null; overtimeStatus?: string | null; actualMinutes?: number | null;
};
const money = (n: number) => Math.round(n * 100) / 100;
export function labourCostComparison(assignments: Assignment[], overtimeMultiplier: number) {
  let planned = 0, plannedCompleted = 0, payable = 0, scheduledMinutes = 0, completedScheduledMinutes = 0, workedMinutes = 0, pendingOvertimeCount = 0;
  for (const a of assignments) {
    if (!["pending", "accepted", "in-progress", "completed"].includes(a.status)) continue;
    const cost = a.scheduledMinutes / 60 * (a.payRate ?? 0);
    planned += cost;
    scheduledMinutes += a.scheduledMinutes;
    if (a.overtimeStatus === "pending") pendingOvertimeCount++;
    if (a.status !== "completed") continue;
    completedScheduledMinutes += a.scheduledMinutes;
    plannedCompleted += cost;
    workedMinutes += a.workedMinutes;
    payable += splitAssignmentPay(a, overtimeMultiplier).totalPay;
  }
  return {
    scheduledHours: scheduledMinutes / 60, completedScheduledHours: completedScheduledMinutes / 60, workedHours: workedMinutes / 60,
    plannedCost: money(planned), plannedCompletedCost: money(plannedCompleted), payableCost: money(payable),
    variance: money(payable - plannedCompleted), pendingOvertimeCount,
  };
}
