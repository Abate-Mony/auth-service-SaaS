// A manager recording hours by hand on a missed shift has, in effect,
// reviewed it. Without this the worker's app kept offering "Request review"
// on a shift that was already completed and paid, and any request they had
// already sent stayed in the Approvals queue.

export interface MissedShiftState {
    missedShiftDetectedAt?: Date | null;
    missedShiftReviewStatus?: "none" | "pending" | "approved" | "declined" | null;
}

export interface MissedShiftResolution {
    missedShiftReviewStatus: "approved";
    missedShiftReviewedBy: string;
    missedShiftReviewedAt: Date;
    missedShiftReviewNote: string;
    missedShiftApprovedStartTime: string;
    missedShiftApprovedEndTime: string;
}

/**
 * The missed-shift fields to set when a manager records hours, or null when
 * the shift was never flagged as missed or is already approved.
 * `startTime` / `endTime` are the recorded times as HH:mm in company time.
 */
export function resolveMissedShiftOnManualAdjust(
    assignment: MissedShiftState,
    input: { actor: string; reason: string; startTime: string; endTime: string; now?: Date },
): MissedShiftResolution | null {
    if (!assignment.missedShiftDetectedAt) return null;
    if (assignment.missedShiftReviewStatus === "approved") return null;
    return {
        missedShiftReviewStatus: "approved",
        missedShiftReviewedBy: input.actor,
        missedShiftReviewedAt: input.now ?? new Date(),
        missedShiftReviewNote: input.reason.trim(),
        missedShiftApprovedStartTime: input.startTime,
        missedShiftApprovedEndTime: input.endTime,
    };
}
