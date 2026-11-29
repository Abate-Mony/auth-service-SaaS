// The "current period" for the timesheet card and PDF, when the caller
// doesn't send exact dates. Weeks start on Monday in the company's time
// zone, and bi-weekly blocks sit on a fixed 14-day grid from Mon 1 Jan
// 2024 — the same rules the worker app's timesheet screen uses
// (DownloadTimesheet.tsx), so both show the same fortnight.

import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";

dayjs.extend(utc);
dayjs.extend(timezone);

export type TimesheetPeriod = "weekly" | "biweekly" | "monthly";

const BIWEEKLY_EPOCH_DAY = "2024-01-01"; // a Monday

export function timesheetPeriodRange(period: TimesheetPeriod, now: Date, tz: string): { start: Date; end: Date } {
  const local = dayjs(now).tz(tz);
  const dow = (local.day() + 6) % 7; // Mon = 0 … Sun = 6
  const day = local.format("YYYY-MM-DD");
  const at = (d: dayjs.Dayjs) => dayjs.tz(d.format("YYYY-MM-DD"), tz).toDate();

  if (period === "monthly") {
    const start = dayjs(day).startOf("month");
    return { start: at(start), end: at(start.add(1, "month")) };
  }

  const monday = dayjs(day).subtract(dow, "day");
  if (period === "weekly") return { start: at(monday), end: at(monday.add(7, "day")) };

  const weeks = Math.round(monday.diff(dayjs(BIWEEKLY_EPOCH_DAY), "day") / 7);
  const start = dayjs(BIWEEKLY_EPOCH_DAY).add(Math.floor(weeks / 2) * 14, "day");
  return { start: at(start), end: at(start.add(14, "day")) };
}
