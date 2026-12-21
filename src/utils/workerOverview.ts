// Calculations for the worker profile page (GET /users/:id/stats), kept
// free of database calls so they can be unit tested. The controller loads
// the worker's assignments (job populated) and passes them in.
import dayjs from "./dayjsSetup.js";
import { scheduledStartOf } from "./dates.js";

export interface OverviewJob {
  _id: unknown;
  title: string;
  location?: string;
  date: Date;
  startTime: string;
  endTime: string;
  status?: string;
  isDeleted?: boolean;
}

export interface OverviewAssignment {
  _id: unknown;
  status: string;
  job: OverviewJob | null;
  checkedInAt?: Date | null;
  checkedOutAt?: Date | null;
  breaks?: { startedAt?: Date | null; endedAt?: Date | null }[];
  approvedMinutes?: number | null;
  payRate?: number;
  cancellationType?: string | null;
  missedShiftDetectedAt?: Date | null;
  missedShiftReviewStatus?: string;
  overtimeStatus?: string;
  overtimeMinutes?: number;
  checkInFlagged?: boolean;
  checkInDistanceMeters?: number | null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Clocked time minus finished breaks, in minutes. 0 until clocked out. */
export function workedMinutesOf(a: OverviewAssignment): number {
  if (!a.checkedInAt || !a.checkedOutAt) return 0;
  const gross = Math.round((a.checkedOutAt.getTime() - a.checkedInAt.getTime()) / 60_000);
  const breakMins = (a.breaks ?? []).reduce((sum, b) => {
    if (!b.startedAt || !b.endedAt) return sum;
    return sum + Math.round((b.endedAt.getTime() - b.startedAt.getTime()) / 60_000);
  }, 0);
  return Math.max(0, gross - breakMins);
}

/** Paid minutes: what a manager approved, else what was clocked. */
const paidMinutesOf = (a: OverviewAssignment) => a.approvedMinutes ?? workedMinutesOf(a);

const startOf = (job: OverviewJob, tz: string) => scheduledStartOf(job, tz);
const endOf = (job: OverviewJob, tz: string) => {
  const day = dayjs.utc(job.date).format("YYYY-MM-DD");
  let end = dayjs.tz(`${day} ${job.endTime}`, tz);
  // Overnight shift (e.g. 22:00–06:00) ends the next day.
  if (job.endTime <= job.startTime) end = end.add(1, "day");
  return end.toDate();
};

const liveJob = (j: OverviewJob | null): j is OverviewJob => !!j && !j.isDeleted && j.status !== "cancelled";

const shiftSummary = (a: OverviewAssignment) => ({
  assignmentId: a._id,
  jobId: a.job!._id,
  title: a.job!.title,
  location: a.job!.location ?? "",
  date: a.job!.date,
  startTime: a.job!.startTime,
  endTime: a.job!.endTime,
  status: a.status,
});

export type ReliabilityLevel = "good" | "fair" | "poor";

export function buildWorkerOverview(
  assignments: OverviewAssignment[],
  opts: { now: Date; tz: string; graceMinutes: number }
) {
  const { tz } = opts;
  const now = dayjs(opts.now).tz(tz);
  const monthStart = now.startOf("month");
  const lastMonthStart = monthStart.subtract(1, "month");
  const graceMs = opts.graceMinutes * 60_000;
  const reliabilityFrom = now.subtract(30, "day");
  const flagsFrom = now.subtract(14, "day");

  // ── Working right now ───────────────────────────────────────────────
  const live = assignments.find(a => a.status === "in-progress" && a.checkedInAt && !a.checkedOutAt && a.job);
  const current = live
    ? {
        ...shiftSummary(live),
        checkedInAt: live.checkedInAt,
        checkInDistanceMeters: live.checkInDistanceMeters ?? null,
        checkInFlagged: !!live.checkInFlagged,
        onBreak: (live.breaks ?? []).some(b => b.startedAt && !b.endedAt),
      }
    : null;

  // ── Upcoming shifts ─────────────────────────────────────────────────
  const upcomingAll = assignments
    .filter(a => (a.status === "pending" || a.status === "accepted") && liveJob(a.job) && !a.checkedInAt)
    .filter(a => endOf(a.job!, tz).getTime() > opts.now.getTime())
    .sort((x, y) => startOf(x.job!, tz).getTime() - startOf(y.job!, tz).getTime());
  const upcoming = upcomingAll.slice(0, 3).map(shiftSummary);

  // ── This month vs last month ───────────────────────────────────────
  let hours = 0, lastHours = 0, pay = 0, lastPay = 0, shiftsDone = 0, shiftsHappened = 0;
  for (const a of assignments) {
    if (a.checkedInAt) {
      const at = dayjs(a.checkedInAt).tz(tz);
      const mins = workedMinutesOf(a);
      const money = (paidMinutesOf(a) / 60) * (a.payRate ?? 0);
      if (!at.isBefore(monthStart)) { hours += mins; pay += money; }
      else if (!at.isBefore(lastMonthStart)) { lastHours += mins; lastPay += money; }
    }
    if (!a.job) continue;
    const start = dayjs(startOf(a.job, tz)).tz(tz);
    if (start.isBefore(monthStart) || start.isAfter(now)) continue;
    // Shifts they were committed to that have now started: worked, still
    // going, or not turned up. Excludes declined, pending and cancelled-by-us.
    const missed = a.cancellationType === "no_show" || (!a.checkedInAt && !!a.missedShiftDetectedAt);
    if (["accepted", "in-progress", "completed"].includes(a.status) || missed) shiftsHappened++;
    if (a.status === "completed") shiftsDone++;
  }

  // ── Reliability, last 30 days ───────────────────────────────────────
  let onTime = 0, late = 0, missedCount = 0, outOfRange = 0;
  for (const a of assignments) {
    if (!a.job) continue;
    const start = startOf(a.job, tz);
    if (start < reliabilityFrom.toDate() || start > opts.now) continue;
    if (a.checkedInAt) {
      if (a.checkedInAt.getTime() <= start.getTime() + graceMs) onTime++;
      else late++;
      if (a.checkInFlagged) outOfRange++;
    } else if (a.cancellationType === "no_show" || a.missedShiftDetectedAt) {
      missedCount++;
    }
  }
  const counted = onTime + late + missedCount;
  const onTimeRate = counted ? Math.round((onTime / counted) * 100) : null;
  const level: ReliabilityLevel | null =
    onTimeRate === null ? null : onTimeRate >= 90 && missedCount === 0 ? "good" : onTimeRate >= 75 ? "fair" : "poor";

  // ── Usual pay rate (most common over their last 20 paid shifts) ─────
  const recentRates = assignments
    .filter(a => a.job && (a.payRate ?? 0) > 0)
    .sort((x, y) => new Date(y.job!.date).getTime() - new Date(x.job!.date).getTime())
    .slice(0, 20)
    .map(a => a.payRate as number);
  const rateCounts = new Map<number, number>();
  for (const r of recentRates) rateCounts.set(r, (rateCounts.get(r) ?? 0) + 1);
  const usualPayRate = [...rateCounts.entries()].sort((x, y) => y[1] - x[1] || y[0] - x[0])[0]?.[0] ?? null;

  // ── Where they usually work ─────────────────────────────────────────
  const siteCounts = new Map<string, number>();
  for (const a of assignments) {
    if (!a.job?.location || !(a.status === "completed" || a.status === "in-progress")) continue;
    const key = a.job.location.trim();
    if (key) siteCounts.set(key, (siteCounts.get(key) ?? 0) + 1);
  }
  const usualSites = [...siteCounts.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, 3)
    .map(([location, shifts]) => ({ location, shifts }));

  // ── Needs your attention ────────────────────────────────────────────
  const attention: Array<ReturnType<typeof shiftSummary> & { type: string; overtimeMinutes?: number; distanceMeters?: number | null }> = [];
  for (const a of assignments) {
    if (!liveJob(a.job)) continue;
    if (a.overtimeStatus === "pending") {
      attention.push({ ...shiftSummary(a), type: "overtime", overtimeMinutes: a.overtimeMinutes ?? 0 });
    }
    if (a.missedShiftReviewStatus === "pending") {
      attention.push({ ...shiftSummary(a), type: "missed_shift_review" });
    }
    if (a.checkInFlagged && a.checkedInAt && a.checkedInAt >= flagsFrom.toDate()) {
      attention.push({ ...shiftSummary(a), type: "out_of_range", distanceMeters: a.checkInDistanceMeters ?? null });
    }
  }
  attention.sort((x, y) => new Date(y.date).getTime() - new Date(x.date).getTime());

  return {
    current,
    nextShift: upcoming[0] ?? null,
    upcomingShifts: upcoming,
    upcomingCount: upcomingAll.length,
    month: {
      hours: round1(hours / 60),
      lastMonthHours: round1(lastHours / 60),
      pay: round2(pay),
      lastMonthPay: round2(lastPay),
      shiftsDone,
      shiftsHappened,
    },
    reliability: { onTimeRate, onTime, late, missed: missedCount, outOfRange, level },
    usualPayRate,
    payRateVaries: rateCounts.size > 1,
    usualSites,
    attention: attention.slice(0, 5),
  };
}
