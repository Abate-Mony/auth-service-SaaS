import mongoose, { InferSchemaType, Schema } from "mongoose";
import { FileRefSchema } from "./shared/fileRefSchema.js";

const JobAssignmentSchema = new Schema(
  {

    fullname: { type: String, required: [true, "please fullname is require for queries"] },
    job: { type: Schema.Types.ObjectId, ref: "Job", required: true, index: true },
    worker: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },

    status: {
      type: String,
      enum: ["pending", "accepted", "declined", "in-progress", "completed", "cancelled"],
      default: "pending",
      index: true,
    },
    // adde new field to track the company associated with the job assignment
    // needs migration later to populate this field for existing job assignments
    cancelledAt: Date,

    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },


    cancellationType: {
      type: String,
      // "no_show": a manager/admin recording that a worker was scheduled
      // and never showed at all — distinct from "worker" (the worker
      // themselves backing out ahead of time) and "manager"/"job" (a
      // manager pulling them off the job or the job itself changing).
      // Reuses the existing cancelled-assignment plumbing (status,
      // cancelledAt/By, cancellationReason) rather than adding a new
      // top-level status value — see markAssignmentNoShow in
      // workerController.ts.
      enum: ["manager", "worker", "job", "no_show"],
    },
//new fiels end here 
    company: {
      type: Schema.Types.ObjectId,
      ref: "Company",
      required: true
    },
    acceptedAt: Date,
    declinedAt: Date,
    checkedInAt: Date,
    checkedOutAt: Date,
    completedAt: Date,

    checkInLocation: { lat: Number, lng: Number, accuracy: Number },
    checkOutLocation: { lat: Number, lng: Number, accuracy: Number },

    breaks: [{ startedAt: Date, endedAt: Date }],

    // Set when the shift is force-closed by the auto-clock-out cron instead
    // of the worker tapping "clock out" themselves.
    autoCompleted: { type: Boolean, default: false },

    // ── Auto-close lease ───────────────────────────────────────────────
    // A recoverable, self-expiring claim on this assignment while
    // closeAssignmentAutomatically is processing it — not a bare boolean,
    // which would leave the assignment permanently stuck if the process
    // died mid-close. autoCloseLeaseId is the actual ownership token: the
    // final close is a findOneAndUpdate conditioned on this exact value,
    // so a process that loses the lease mid-flight (another process
    // reclaimed after the lease timestamp went stale) can never commit a
    // stale close. See utils/closeAssignmentAutomatically.ts.
    autoCloseLeaseAt: { type: Date, default: null },
    autoCloseLeaseId: { type: String, default: null },

    // Set on a self-claimed open shift whose job has requiresApproval: true.
    // status stays "pending" (same enum value used for "worker hasn't
    // responded yet"), but here the pending party is the manager, not the
    // worker — this flag is what lets the two cases be told apart.
    pendingApproval: { type: Boolean, default: false },

    // ── Open giveaway ──────────────────────────────────────────────────
    // A worker offering their accepted shift to anyone else at the company
    // while staying on it until someone takes it — unlike "release", which
    // drops them off immediately. See offerShiftGiveaway / takeShiftGiveaway
    // in workerController.ts.
    // On the giver's assignment: set while the offer is live.
    giveawayOfferedAt: { type: Date, default: null },
    giveawayNote: { type: String, default: "", trim: true },
    // On the giver's assignment: the taker's still-pending claim (only when
    // the job requiresApproval) — blocks a second taker until it's reviewed.
    giveawayTakenBy: { type: Schema.Types.ObjectId, ref: "JobAssignment", default: null },
    // On the taker's assignment: the giver's assignment it replaces. Lets
    // reviewOpenShiftClaim finish the handover when it approves the claim.
    giveawayFrom: { type: Schema.Types.ObjectId, ref: "JobAssignment", default: null },

    // ── Overtime / late clock-out review ──────────────────────────────
    // actualMinutes: raw checkedIn→checkedOut time, minus breaks — what
    // really happened, for the record. Never capped by the job's scheduled
    // duration (job.minutes is the schedule, not a ceiling on reality).
    // approvedMinutes: what payroll should actually pay for. Set to
    // actualMinutes at clock-out, whether or not the shift ran long —
    // overtimeStatus "pending" only flags it for a manager's attention.
    // Only that manager's own decision (reviewAssignmentOvertime's "reject"
    // or "adjust") should ever move this below actualMinutes.
    actualMinutes: { type: Number, default: null },
    approvedMinutes: { type: Number, default: null },
    overtimeMinutes: { type: Number, default: 0 },
    overtimeStatus: {
      type: String,
      enum: ["none", "pending", "approved", "rejected"],
      default: "none",
      index: true,
    },
    clockOutReason: {
      type: String,
      enum: ["on_time", "job_took_longer", "manager_asked_to_stay", "forgot_to_clock_out", "auto_closed", "other"],
    },
    clockOutNote: { type: String, default: "", trim: true },
    overtimeReviewedBy: { type: Schema.Types.ObjectId, ref: "User" },
    overtimeReviewedAt: Date,
    // Claimed once by the hourly manager reminder; approvals never expire.
    overtimeReminderSentAt: { type: Date, default: null },

    // ── Missed shift review ─────────────────────────────────────────────
    // For the opposite case from the block above: a worker who never
    // clocked in at all (status stays "accepted" — nothing else moves it).
    // Set by markMissedShifts.ts once the job's scheduled end has passed
    // with no checkedInAt, same per-minute cron as autoCloseAbandonedShifts.
    // The worker then has missedShiftReviewDeadline (48h after scheduled
    // end, fixed, not company-configurable) to self-report hours via
    // requestMissedShiftReview; a manager approves (synthesizes
    // checkedInAt/checkedOutAt the same way manuallyAdjustAssignment does)
    // or declines (status stays "missed shift", resubmission allowed until
    // the deadline) via reviewMissedShiftRequest.
    // Set when managers were told this worker hadn't clocked in shortly after
    // the shift started — see sendLateClockInAlerts.ts. Once per assignment.
    lateClockInAlertSentAt: { type: Date, default: null },
    missedShiftDetectedAt: { type: Date, default: null },
    missedShiftReviewDeadline: { type: Date, default: null },
    missedShiftReviewStatus: {
      type: String,
      enum: ["none", "pending", "approved", "declined"],
      default: "none",
      index: true,
    },
    missedShiftRequestedStartTime: { type: String },
    missedShiftRequestedEndTime: { type: String },
    missedShiftReason: {
      type: String,
      enum: ["phone_died", "no_signal", "forgot_to_clock_in", "other"],
    },
    missedShiftNote: { type: String, default: "", trim: true },
    missedShiftRequestedAt: Date,
    missedShiftReviewedBy: { type: Schema.Types.ObjectId, ref: "User" },
    missedShiftReviewedAt: Date,
    missedShiftReviewNote: { type: String, default: "", trim: true },
    missedShiftApprovedStartTime: { type: String },
    missedShiftApprovedEndTime: { type: String },

    // ── Manual adjustment ──────────────────────────────────────────────
    // Set when a manager/admin records hours worked directly (worker's
    // phone died, forgot to clock in/out, etc. — see
    // manuallyAdjustAssignment in workerController.ts) instead of the
    // worker's own clock-in/out producing them. checkedInAt/checkedOutAt
    // are still populated in this case (synthesized from the manager's
    // input) so every existing read path that keys off those two fields —
    // timesheets, invoicing, dashboard stats — keeps working unchanged;
    // this flag exists purely so the UI can show "manually entered"
    // instead of implying the worker actually used the clock-in flow.
    manuallyAdjusted: { type: Boolean, default: false },
    adjustedBy: { type: Schema.Types.ObjectId, ref: "User" },
    adjustedAt: Date,
    adjustmentReason: { type: String, default: "", trim: true },

    cancellationReason: { type: String, default: "", trim: true },
    workerNotes: { type: String, default: "", trim: true },
    managerNotes: { type: String, default: "", trim: true },

    // Site photos the worker attaches when finishing a shift — proof of
    // work, site condition, etc. Uploaded one at a time via
    // POST /workers/assignments/:assignmentId/photos, so this only ever
    // grows via $push, never a bulk replace.
    completionPhotos: { type: [FileRefSchema], default: [] },

    payRate: { type: Number, default: 0, min: 0 },
    // true when this worker was given their own rate instead of the job's
    // default (see utils/workerPayRates.ts). Changing the job's default pay
    // rate only moves assignments where this is false.
    payRateIsCustom: { type: Boolean, default: false },

    // ── Billing state ─────────────────────────────────────────────────
    // Governs invoicing for HOURLY-priced jobs — each worker's completed,
    // approved-time shift is its own billable unit (confirmed billing
    // model: per worker-hour, not per shift-hour). Fixed-price jobs are
    // billed at the Job level instead (see Job.billingStatus).
    billingStatus: {
      type: String,
      enum: ["not_billable", "pending", "ready", "invoiced"],
      default: "not_billable",
      index: true,
    },
    invoice: {
      type: Schema.Types.ObjectId,
      ref: "Invoice",
      default: null,
    },

    isDeleted: { type: Boolean, default: false },
    // Only assignments hidden by this specific job deletion may be restored.
    jobDeletedAt: { type: Date, select: false },

    // Set once the "shift starts in about an hour" email goes out, so the
    // reminder cron never emails the same worker twice for the same shift.
    reminderSentAt: { type: Date, default: null },
    // Set once the day-before reminder goes out (fires once local time at
    // the company passes 6pm the day before the shift) — same one-shot
    // dedup purpose as reminderSentAt above, just a separate flag since the
    // two fire at genuinely different times for the same assignment.
    dayBeforeReminderSentAt: { type: Date, default: null },
    checkInDistanceMeters: Number,
    checkInFlagged: { type: Boolean, default: false, index: true },

    // Set when checkedInAt/checkedOutAt came from the mobile app's offline
    // queue (no signal at clock-in/out time, synced once reconnected) —
    // the timestamp is self-reported by the device rather than the moment
    // the server received the request. See updateWorkerJobStatus's
    // `occurredAt` handling. Purely informational for managers reviewing
    // timesheets; doesn't affect payroll calculation.
    checkInSyncedOffline: { type: Boolean, default: false },
    checkOutSyncedOffline: { type: Boolean, default: false },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

JobAssignmentSchema.index({ job: 1, worker: 1 }, { unique: true });
JobAssignmentSchema.index({ worker: 1, status: 1 });
JobAssignmentSchema.index({ worker: 1, createdAt: -1 });

JobAssignmentSchema.virtual("workedMinutes").get(function (this: any) {
  if (!this.checkedInAt || !this.checkedOutAt) return 0;
  const gross = Math.round((this.checkedOutAt - this.checkedInAt) / 60000);
  const breakMins = (this.breaks ?? []).reduce(
    (sum: number, b: any) => b.endedAt ? sum + Math.round((b.endedAt - b.startedAt) / 60000) : sum,
    0
  );
  return Math.max(0, gross - breakMins);
});
JobAssignmentSchema.index({ overtimeStatus: 1, overtimeReminderSentAt: 1, checkedOutAt: 1 });

export type JobAssignment = InferSchemaType<
  typeof JobAssignmentSchema
>;

export default mongoose.model(
  "JobAssignment",
  JobAssignmentSchema
);