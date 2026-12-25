// Read-only data for the manager Approvals page: one inbox for everything
// waiting on a manager. Decisions still go through the existing endpoints
// (e.g. PATCH /workers/assignments/:id/overtime), so approving from this page
// keeps exactly the same rules, activity log and worker notifications.
//
//   GET /approvals/summary        counts per tab (+ overtime by worker)
//   GET /approvals/overtime       ?status=pending|approved|adjusted|rejected|all&month=YYYY-MM&worker=<id>
//   GET /approvals/missed-shifts  pending missed clock-in requests
//   GET /approvals/time-off       pending time-off requests
//   GET /approvals/job-changes    pending job change requests
import { StatusCodes } from "http-status-codes";
import mongoose from "mongoose";
import { BadRequestError } from "../errors/customErrors.js";
import { MiddlewareFn, getReqUser } from "../interfaces/expresstype.js";
import JobAssignment from "../models/JobAssignment.js";
import TimeOffRequest from "../models/TimeOffRequest.js";
import JobChangeRequest from "../models/JobChangeRequest.js";
import dayjs from "../utils/dayjsSetup.js";
import { pendingOvertimeAge } from "../utils/overtimeAge.js";
import { groupPendingByWorker, overtimeDecisionOf, overtimeStatusFilter } from "../utils/overtimeApprovals.js";

const companyOf = (req: Parameters<MiddlewareFn>[0]) => new mongoose.Types.ObjectId(String(getReqUser(req).company_id));

export const getApprovalsSummary: MiddlewareFn = async (req, res) => {
  const company = companyOf(req);
  const [pendingOvertime, missedShifts, timeOff, jobChanges] = await Promise.all([
    JobAssignment.find({ company, isDeleted: false, overtimeStatus: "pending" })
      .populate<{ worker: { _id: unknown; fullname: string } | null }>("worker", "fullname")
      .select("worker fullname overtimeMinutes checkedOutAt")
      .lean(),
    JobAssignment.countDocuments({ company, isDeleted: false, missedShiftReviewStatus: "pending" }),
    TimeOffRequest.countDocuments({ company, status: "pending" }),
    JobChangeRequest.countDocuments({ company, status: "pending", isDeleted: { $ne: true } }),
  ]);

  const byWorker = groupPendingByWorker(
    pendingOvertime.map(a => ({
      workerId: String(a.worker?._id ?? a.fullname),
      workerName: a.worker?.fullname ?? a.fullname,
      overtimeMinutes: a.overtimeMinutes ?? 0,
    }))
  );

  res.status(StatusCodes.OK).json({
    success: true,
    counts: { overtime: pendingOvertime.length, missedShifts, timeOff, jobChanges },
    total: pendingOvertime.length + missedShifts + timeOff + jobChanges,
    overtime: {
      totalMinutes: byWorker.reduce((s, w) => s + w.overtimeMinutes, 0),
      overdueCount: pendingOvertime.filter(a => pendingOvertimeAge(a.checkedOutAt).overdue).length,
      byWorker,
    },
  });
};

export const getOvertimeApprovals: MiddlewareFn = async (req, res) => {
  const company = companyOf(req);
  const status = typeof req.query.status === "string" ? req.query.status : "pending";
  if (!["pending", "approved", "adjusted", "rejected", "all"].includes(status)) {
    throw new BadRequestError("status must be pending, approved, adjusted, rejected or all");
  }
  const worker = typeof req.query.worker === "string" && mongoose.isValidObjectId(req.query.worker) ? req.query.worker : null;
  const month = typeof req.query.month === "string" && /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : null;

  const match: Record<string, unknown> = { company, isDeleted: false, ...overtimeStatusFilter(status) };
  if (worker) match.worker = new mongoose.Types.ObjectId(worker);
  // Pending items are shown whatever month they're from — they still need doing.
  if (month && status !== "pending") {
    const start = dayjs.utc(`${month}-01`).startOf("month").toDate();
    const end = dayjs.utc(`${month}-01`).endOf("month").toDate();
    match.checkedOutAt = { $gte: start, $lte: end };
  }

  const assignments = await JobAssignment.find(match)
    .sort(status === "pending" ? { checkedOutAt: 1 } : { overtimeReviewedAt: -1, checkedOutAt: -1 })
    .limit(300)
    .populate<{ job: { _id: unknown; title: string; date: Date; startTime: string; endTime: string; location?: string; isDeleted?: boolean } | null }>(
      "job", "title date startTime endTime location isDeleted"
    )
    .populate<{ worker: { _id: unknown; fullname: string; profilePhoto?: { url?: string } } | null }>("worker", "fullname profilePhoto")
    .populate<{ overtimeReviewedBy: { fullname: string } | null }>("overtimeReviewedBy", "fullname")
    .select("job worker fullname checkedInAt checkedOutAt breaks actualMinutes approvedMinutes overtimeMinutes overtimeStatus overtimeReviewedBy overtimeReviewedAt payRate managerNotes")
    .lean();

  const items = assignments
    .filter(a => a.job && !a.job.isDeleted)
    .map(a => ({
      assignmentId: a._id,
      worker: { _id: a.worker?._id ?? null, fullname: a.worker?.fullname ?? a.fullname, photoUrl: a.worker?.profilePhoto?.url ?? null },
      job: { _id: a.job!._id, title: a.job!.title, date: a.job!.date, startTime: a.job!.startTime, endTime: a.job!.endTime, location: a.job!.location ?? "" },
      checkedInAt: a.checkedInAt ?? null,
      checkedOutAt: a.checkedOutAt ?? null,
      actualMinutes: a.actualMinutes ?? 0,
      approvedMinutes: a.approvedMinutes ?? null,
      overtimeMinutes: a.overtimeMinutes ?? 0,
      payRate: a.payRate ?? 0,
      decision: overtimeDecisionOf(a),
      ageHours: a.overtimeStatus === "pending" ? pendingOvertimeAge(a.checkedOutAt).ageHours : null,
      overdue: a.overtimeStatus === "pending" && pendingOvertimeAge(a.checkedOutAt).overdue,
      // Approving is blocked while a break is still open (reviewAssignmentOvertime).
      hasOpenBreak: (a.breaks ?? []).some((b: any) => b.startedAt && !b.endedAt),
      reviewedBy: a.overtimeReviewedBy?.fullname ?? null,
      reviewedAt: a.overtimeReviewedAt ?? null,
      managerNotes: a.managerNotes || null,
    }));

  res.status(StatusCodes.OK).json({ success: true, items });
};

export const getMissedShiftApprovals: MiddlewareFn = async (req, res) => {
  const company = companyOf(req);
  const assignments = await JobAssignment.find({ company, isDeleted: false, missedShiftReviewStatus: "pending" })
    .sort({ missedShiftRequestedAt: 1 })
    .limit(100)
    .populate<{ job: { _id: unknown; title: string; date: Date; startTime: string; endTime: string } | null }>("job", "title date startTime endTime")
    .populate<{ worker: { _id: unknown; fullname: string } | null }>("worker", "fullname")
    .select("job worker fullname missedShiftRequestedStartTime missedShiftRequestedEndTime missedShiftReason missedShiftNote missedShiftRequestedAt")
    .lean();

  res.status(StatusCodes.OK).json({
    success: true,
    items: assignments.filter(a => a.job).map(a => ({
      assignmentId: a._id,
      worker: { _id: a.worker?._id ?? null, fullname: a.worker?.fullname ?? a.fullname },
      job: { _id: a.job!._id, title: a.job!.title, date: a.job!.date, startTime: a.job!.startTime, endTime: a.job!.endTime },
      requestedStartTime: a.missedShiftRequestedStartTime ?? null,
      requestedEndTime: a.missedShiftRequestedEndTime ?? null,
      reason: a.missedShiftReason ?? null,
      note: a.missedShiftNote || "",
      requestedAt: a.missedShiftRequestedAt ?? null,
    })),
  });
};

export const getTimeOffApprovals: MiddlewareFn = async (req, res) => {
  const company = companyOf(req);
  const requests = await TimeOffRequest.find({ company, status: "pending" })
    .sort({ createdAt: 1 })
    .limit(100)
    .populate<{ worker: { _id: unknown; fullname: string } | null }>("worker", "fullname")
    .select("worker startDate endDate type reason createdAt")
    .lean();
  res.status(StatusCodes.OK).json({
    success: true,
    items: requests.map(r => ({
      id: r._id,
      worker: { _id: r.worker?._id ?? null, fullname: r.worker?.fullname ?? "A worker" },
      startDate: r.startDate,
      endDate: r.endDate,
      type: r.type,
      reason: r.reason || "",
      requestedAt: r.createdAt,
    })),
  });
};

export const getJobChangeApprovals: MiddlewareFn = async (req, res) => {
  const company = companyOf(req);
  const requests = await JobChangeRequest.find({ company, status: "pending", isDeleted: { $ne: true } })
    .sort({ createdAt: 1 })
    .limit(100)
    .populate<{ job: { _id: unknown; title: string; date: Date } | null }>("job", "title date")
    .populate<{ requestedBy: { fullname: string } | null }>("requestedBy", "fullname")
    .select("job requestedBy type reason createdAt")
    .lean();
  res.status(StatusCodes.OK).json({
    success: true,
    items: requests.filter(r => r.job).map(r => ({
      id: r._id,
      job: { _id: r.job!._id, title: r.job!.title, date: r.job!.date },
      requestedBy: r.requestedBy?.fullname ?? "Client",
      type: r.type,
      reason: r.reason || "",
      requestedAt: r.createdAt,
    })),
  });
};
