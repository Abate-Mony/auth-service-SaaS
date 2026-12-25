export const OVERTIME_REMINDER_HOURS = 24;
export const OVERTIME_OVERDUE_HOURS = 72;
export function pendingOvertimeAge(checkedOutAt: Date | string | null | undefined, now = new Date()) {
  const time = checkedOutAt == null ? NaN : new Date(checkedOutAt).getTime();
  const hours = Number.isFinite(time) ? Math.max(0, (now.getTime() - time) / 3_600_000) : null;
  return { ageHours: hours == null ? null : Math.floor(hours), overdue: hours != null && hours >= OVERTIME_OVERDUE_HOURS,
    reminderDue: hours != null && hours >= OVERTIME_REMINDER_HOURS };
}
