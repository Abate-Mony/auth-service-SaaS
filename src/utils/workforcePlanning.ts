// Scheduling analytics only: no payroll, legal or contract limit is enforced here.
import dayjs from "./dayjsSetup.js";
import { scheduledStartOf, toUtcDayKey } from "./dates.js";

export const SCHEDULED_STATUSES = ["pending", "accepted", "in-progress", "completed"] as const;
export type Shift = { date: Date | string; startTime: string; minutes: number };
export type Interval = { start: number; end: number };
export type ScheduledAssignment = Interval & { status: string; jobId: string };
export const roundHours = (minutes: number) => Math.round(minutes / 60 * 100) / 100;

export function shiftInterval(shift: Shift, timezone: string): Interval {
  const start = scheduledStartOf(shift, timezone).getTime();
  return { start, end: start + Math.max(0, shift.minutes) * 60_000 };
}
export const overlaps = (a: Interval, b: Interval) => a.start < b.end && b.start < a.end;
export const minutesWithin = (a: Interval, b: Interval) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start)) / 60_000;

// A calendar week is Monday through Sunday in the company's timezone, even
// across DST. Stored job dates are UTC day keys, not real local instants.
export function weekWindow(date: string, timezone: string) {
  const startDate = dayjs.utc(date).startOf("isoWeek").format("YYYY-MM-DD");
  const endDate = dayjs.utc(startDate).add(7, "day").format("YYYY-MM-DD");
  return {
    startDate, endDate,
    start: dayjs.tz(startDate + " 00:00", timezone).valueOf(),
    end: dayjs.tz(endDate + " 00:00", timezone).valueOf(),
  };
}
export type Week = ReturnType<typeof weekWindow>;

export function weekLoad(assignments: ScheduledAssignment[], week: Week, targetHours: number, proposal?: Interval) {
  let confirmedMinutes = 0, pendingMinutes = 0;
  for (const a of assignments) {
    if (a.status === "pending") pendingMinutes += minutesWithin(a, week);
    else if (SCHEDULED_STATUSES.includes(a.status as typeof SCHEDULED_STATUSES[number])) confirmedMinutes += minutesWithin(a, week);
  }
  const scheduledMinutes = confirmedMinutes + pendingMinutes;
  const addedMinutes = proposal ? minutesWithin(proposal, week) : 0;
  const projectedMinutes = scheduledMinutes + addedMinutes;
  return {
    weekStart: week.startDate,
    targetHours,
    confirmedHours: roundHours(confirmedMinutes),
    pendingHours: roundHours(pendingMinutes),
    scheduledHours: roundHours(scheduledMinutes),
    addedHours: roundHours(addedMinutes),
    projectedHours: roundHours(projectedMinutes),
    remainingHours: targetHours > 0 ? roundHours(targetHours * 60 - projectedMinutes) : null,
    overTarget: targetHours > 0 && projectedMinutes > targetHours * 60 + 0.00001,
  };
}
export type WeekLoad = ReturnType<typeof weekLoad>;
export type Candidate = {
  workerId: string;
  assigned: boolean;
  availability: string;
  conflict: boolean;
  familiarSite: boolean;
  weeks: WeekLoad[];
};

// Explicit availability and a known site help; available capacity comes
// before site familiarity. Unknown availability is advisory, never auto-filled.
// A zero target has no limit but isn't treated as infinite spare capacity.
export function rankCandidates<T extends Candidate>(candidates: T[]): T[] {
  const priority = (c: T) => c.assigned || c.conflict || c.availability === "unavailable" || c.availability === "partial" ? 3
    : c.weeks.some(w => w.overTarget) ? 2 : c.availability === "unset" ? 1 : 0;
  const utilisation = (c: T) => Math.max(...c.weeks.map(w => w.targetHours > 0 ? w.projectedHours / w.targetHours : 1), 0);
  return [...candidates].sort((a, b) => priority(a) - priority(b)
    || utilisation(a) - utilisation(b) || Number(b.familiarSite) - Number(a.familiarSite)
    || a.workerId.localeCompare(b.workerId));
}
export function autoAllocate<T extends Candidate>(candidates: T[], openSlots: number): T[] {
  return rankCandidates(candidates).filter(c => !c.assigned && !c.conflict
    && c.availability === "available" && !c.weeks.some(w => w.overTarget))
    .slice(0, Math.max(0, Math.floor(openSlots)));
}

export function proposalWeeks(shift: Shift, timezone: string): Week[] {
  const interval = shiftInterval(shift, timezone);
  const first = weekWindow(toUtcDayKey(shift.date), timezone);
  const lastDay = dayjs(Math.max(interval.start, interval.end - 1)).tz(timezone).format("YYYY-MM-DD");
  const last = weekWindow(lastDay, timezone);
  return first.startDate === last.startDate ? [first] : [first, last];
}
