// Which notifications ask the reader to do something, and which are just
// news. The web bell counts only unread "action" ones, so its badge means
// "things waiting on you" instead of creeping up to 9+ and being ignored.

export type NotificationCategory = "action" | "update";

export const ACTION_EVENTS: readonly string[] = [
    // Time & pay decisions
    "overtime_review_reminder",
    "timesheet_submitted",
    "shift_auto_closed",
    "missed_shift_detected",
    "missed_shift_review_requested",
    // Requests waiting on a manager
    "time_off_requested",
    "job_change_request_submitted",
    "booking_request_submitted",
    // Staffing gaps
    "job_declined",
    "shift_unfilled",
    "shift_unfilled_urgent",
    // New work coming in
    "quote_request_submitted",
    "quote_request_unaddressed",
];

const ACTION_SET = new Set(ACTION_EVENTS);

export function notificationCategory(type: string | null | undefined): NotificationCategory {
    return type && ACTION_SET.has(type) ? "action" : "update";
}

/** Mongo filter on `type` for a category; null means no filter. */
export function categoryTypeFilter(category: unknown): Record<string, unknown> | null {
    if (category === "action") return { type: { $in: [...ACTION_EVENTS] } };
    if (category === "update") return { type: { $nin: [...ACTION_EVENTS] } };
    return null;
}
