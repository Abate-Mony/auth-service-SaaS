// Pure helpers for sendLateClockInAlerts.ts, kept apart so they can be
// tested without loading the models.
import { scheduledEndOf, scheduledStartOf, TZ } from "./dates.js";

export const LATE_CLOCK_IN_GRACE_MINUTES = 15;

/** Due once the grace period after start has passed, and only while the shift is still on. */
export function isLateClockInDue(
    job: { date: Date | string; startTime: string; minutes: number },
    now: Date,
    graceMinutes = LATE_CLOCK_IN_GRACE_MINUTES,
    timezone = TZ
): boolean {
    const start = scheduledStartOf(job, timezone).getTime();
    const end = scheduledEndOf(job, timezone).getTime();
    const t = now.getTime();
    return t >= start + graceMinutes * 60_000 && t < end;
}

/** "Rose Mary" · "Rose Mary and Jerry" · "Rose Mary, Jerry and 2 others" */
export function describeLateWorkers(names: string[]): string {
    if (names.length <= 1) return names[0] ?? "A worker";
    if (names.length === 2) return `${names[0]} and ${names[1]}`;
    const others = names.length - 2;
    return `${names[0]}, ${names[1]} and ${others} other${others === 1 ? "" : "s"}`;
}
