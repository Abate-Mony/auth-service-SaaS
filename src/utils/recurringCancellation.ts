import { scheduledStartOf } from "./dates.js";
import "./dayjsSetup.js";

/** A shift that somebody has started, worked, or already invoiced is protected
 *  even if its Job document still says "published". */
export const protectedRecurringAssignmentFilter = {
    $or: [
        { status: { $in: ["in-progress", "completed"] as const } },
        { checkedInAt: { $ne: null } },
        { checkedOutAt: { $ne: null } },
        { actualMinutes: { $gt: 0 } },
        { approvedMinutes: { $gt: 0 } },
        { billingStatus: "invoiced" as const },
    ],
};

type Candidate = {
    _id: unknown;
    date: Date | string;
    startTime: string;
    status: string;
    billingStatus?: string | null;
};

export function cancellableRecurringOccurrences<T extends Candidate>(
    jobs: T[], protectedJobIds: Set<string>, now: Date, timezone: string
): T[] {
    return jobs.filter(job => {
        if (!["draft", "published"].includes(job.status) ||
            job.billingStatus === "invoiced" || protectedJobIds.has(String(job._id))) return false;
        try {
            // The actual scheduled start, not simply midnight on the job date.
            return scheduledStartOf(job, timezone) > now;
        } catch {
            return false; // malformed historical dates/times must fail closed
        }
    });
}
