// Profile page for owners, admins and managers (the worker page is about
// shifts and reliability; this one is about what they manage and do).
//
//   GET  /users/:id/team-profile          admin, manager (and owner)
//   POST /users/:id/sign-out-everywhere   admin (and owner)
import { StatusCodes } from "http-status-codes";
import mongoose from "mongoose";
import { BadRequestError, NotFoundError, UnauthorizedError } from "../errors/customErrors.js";
import { getReqUser, MiddlewareFn } from "../interfaces/expresstype.js";
import userModel from "../models/userModel.js";
import Job from "../models/jobModel.js";
import JobAssignment from "../models/JobAssignment.js";
import ActivityLog from "../models/ActivityLog.js";
import TimeOffRequest from "../models/TimeOffRequest.js";
import JobChangeRequest from "../models/JobChangeRequest.js";
import Company from "../models/company.js";
import dayjs from "../utils/dayjsSetup.js";
import { TZ } from "../utils/dates.js";
import { isAdminLevelRole, isManagementRole } from "../utils/roles.js";
import { shouldNotify } from "../services/notificationPreferenceService.js";

/** Activity types that count as a manager approving or deciding something. */
const APPROVAL_TYPES = [
  "assignment_claim_approved",
  "assignment_claim_declined",
  "assignment_overtime_reviewed",
  "assignment_missed_shift_reviewed",
  "assignment_manually_adjusted",
] as const;

/** Alerts a manager typically cares about, shown on their profile. */
const MANAGER_ALERTS = [
  { event: "worker_late", label: "Worker not clocked in" },
  { event: "job_declined", label: "Worker declined a shift" },
  { event: "geofence_warning", label: "Clocked in out of range" },
  { event: "time_off_requested", label: "Time off requested" },
  { event: "timesheet_submitted", label: "Timesheet submitted" },
] as const;

export const getTeamMemberProfile: MiddlewareFn = async (req, res) => {
  const id = String(req.params.id);
  const me = getReqUser(req);
  if (!isManagementRole(me.role)) throw new UnauthorizedError("Not allowed");
  if (!mongoose.isValidObjectId(id)) throw new NotFoundError("Team member not found");

  const member = await userModel
    .findOne({ _id: id, company: me.company_id })
    .select("+sessions")
    .populate("createdBy", "fullname role")
    .lean();
  if (!member) throw new NotFoundError("Team member not found");

  const company = await Company.findById(me.company_id).select("timezone").lean();
  const tz = (company as any)?.timezone ?? TZ;
  const now = dayjs().tz(tz);
  const monthStart = now.startOf("month").toDate();
  const lastMonthStart = now.startOf("month").subtract(1, "month").toDate();
  const since30 = now.subtract(30, "day").toDate();
  const companyId = me.company_id;
  const memberId = new mongoose.Types.ObjectId(id);

  const [
    jobsCreated, jobsCreatedLastMonth,
    approvalsLog, timeOffReviewedMonth, changesReviewedMonth,
    timeOffReviewed30, changesReviewed30,
    pendingTimeOff, pendingChanges, pendingOvertime,
    activity, everHadShift, nextShift,
  ] = await Promise.all([
    Job.countDocuments({ company: String(companyId), createdBy: memberId, isTemplate: { $ne: true }, createdAt: { $gte: monthStart } }),
    Job.countDocuments({ company: String(companyId), createdBy: memberId, isTemplate: { $ne: true }, createdAt: { $gte: lastMonthStart, $lt: monthStart } }),
    ActivityLog.countDocuments({ actor: memberId, type: { $in: APPROVAL_TYPES }, createdAt: { $gte: monthStart } }),
    TimeOffRequest.countDocuments({ company: companyId, reviewedBy: memberId, reviewedAt: { $gte: monthStart } }),
    JobChangeRequest.countDocuments({ company: companyId, reviewedBy: memberId, reviewedAt: { $gte: monthStart } }),
    TimeOffRequest.find({ company: companyId, reviewedBy: memberId, reviewedAt: { $gte: since30 } }).select("createdAt reviewedAt").lean(),
    JobChangeRequest.find({ company: companyId, reviewedBy: memberId, reviewedAt: { $gte: since30 } }).select("createdAt reviewedAt").lean(),
    // "Waiting on a manager" is company-wide: requests aren't assigned to a
    // particular manager, so any of them can pick these up.
    TimeOffRequest.find({ company: companyId, status: "pending" })
      .sort({ createdAt: 1 }).limit(5).populate("worker", "fullname").select("worker startDate endDate createdAt").lean(),
    JobChangeRequest.find({ company: companyId, status: "pending", isDeleted: { $ne: true } })
      .sort({ createdAt: 1 }).limit(5).populate("job", "title").select("job createdAt").lean(),
    JobAssignment.find({ company: companyId, overtimeStatus: "pending", isDeleted: false })
      .sort({ checkedOutAt: 1 }).limit(5).populate("job", "title date").select("job fullname overtimeMinutes checkedOutAt").lean(),
    ActivityLog.find({ actor: memberId, isSystem: { $ne: true } })
      .sort({ createdAt: -1 }).limit(15)
      .populate("job", "title").populate("worker", "fullname")
      .select("type job worker createdAt metadata").lean(),
    JobAssignment.exists({ worker: memberId, isDeleted: false }),
    JobAssignment.findOne({ worker: memberId, isDeleted: false, status: { $in: ["pending", "accepted"] } })
      .populate({ path: "job", match: { date: { $gte: dayjs().utc().startOf("day").toDate() }, isDeleted: { $ne: true } }, select: "title date startTime" })
      .sort({ createdAt: -1 }).lean(),
  ]);

  // Average time from a request arriving to this person answering it.
  const reviewed = [...timeOffReviewed30, ...changesReviewed30]
    .filter(r => r.createdAt && r.reviewedAt)
    .map(r => (new Date(r.reviewedAt as Date).getTime() - new Date(r.createdAt as Date).getTime()) / 60_000);
  const avgResponseMinutes = reviewed.length ? Math.round(reviewed.reduce((a, b) => a + b, 0) / reviewed.length) : null;

  const waiting = [
    ...pendingTimeOff.map(r => ({
      type: "time_off" as const, id: r._id, createdAt: r.createdAt,
      title: `Time off — ${(r.worker as any)?.fullname ?? "a worker"}`,
      detail: `${dayjs(r.startDate).format("D MMM")}${dayjs(r.endDate).isSame(r.startDate, "day") ? "" : ` – ${dayjs(r.endDate).format("D MMM")}`}`,
    })),
    ...pendingChanges.map(r => ({
      type: "job_change" as const, id: r._id, createdAt: r.createdAt, jobId: (r.job as any)?._id,
      title: `Job change request — ${(r.job as any)?.title ?? "a job"}`, detail: "requested by the client",
    })),
    ...pendingOvertime.map(a => ({
      type: "overtime" as const, id: a._id, createdAt: a.checkedOutAt, jobId: (a.job as any)?._id,
      title: `Overtime — ${a.fullname}`, detail: `${(a.job as any)?.title ?? ""} · ${a.overtimeMinutes ?? 0} min over`,
    })),
  ].sort((x, y) => new Date(x.createdAt as Date).getTime() - new Date(y.createdAt as Date).getTime());

  const alerts = await Promise.all(
    MANAGER_ALERTS.map(async a => ({
      event: a.event,
      label: a.label,
      email: await shouldNotify(id, a.event as any, "email"),
      push: await shouldNotify(id, a.event as any, "push"),
      inApp: await shouldNotify(id, a.event as any, "inApp" as any),
    }))
  );

  const activeSessions = ((member as any).sessions ?? []).filter((s: any) => new Date(s.expiresAt) > new Date());
  const addedBy = member.createdBy as any;
  const upcomingJob = (nextShift as any)?.job;

  res.status(StatusCodes.OK).json({
    success: true,
    member: {
      _id: member._id,
      fullname: member.fullname,
      email: member.email,
      phone: member.phone ?? null,
      role: member.role,
      isActive: member.isActive,
      createdAt: member.createdAt,
      lastLogin: member.lastLogin ?? null,
      profilePhoto: member.profilePhoto ?? null,
      addedBy: addedBy?.fullname ? { fullname: addedBy.fullname, role: addedBy.role } : null,
    },
    stats: {
      jobsCreated,
      jobsCreatedLastMonth,
      approvals: approvalsLog + timeOffReviewedMonth + changesReviewedMonth,
      avgResponseMinutes,
      respondedCount: reviewed.length,
    },
    waiting: { total: pendingTimeOff.length + pendingChanges.length + pendingOvertime.length, items: waiting.slice(0, 6) },
    activity: activity.map(a => ({
      _id: a._id,
      type: a.type,
      createdAt: a.createdAt,
      job: a.job ? { _id: (a.job as any)._id, title: (a.job as any).title } : null,
      worker: a.worker ? { _id: (a.worker as any)._id, fullname: (a.worker as any).fullname } : null,
    })),
    alerts,
    sessions: {
      active: activeSessions.length,
      latestSignIn: activeSessions.reduce((m: Date | null, s: any) => (!m || s.createdAt > m ? s.createdAt : m), null),
    },
    shifts: {
      hasAny: !!everHadShift,
      next: upcomingJob ? { jobId: upcomingJob._id, title: upcomingJob.title, date: upcomingJob.date, startTime: upcomingJob.startTime } : null,
    },
  });
};

export const signOutEverywhere: MiddlewareFn = async (req, res) => {
  const id = String(req.params.id);
  const me = getReqUser(req);
  if (!isAdminLevelRole(me.role)) throw new UnauthorizedError("Only owners and admins can do this");
  if (!mongoose.isValidObjectId(id)) throw new NotFoundError("Team member not found");

  const member = await userModel.findOne({ _id: id, company: me.company_id }).select("role").lean();
  if (!member) throw new NotFoundError("Team member not found");
  // An admin can't kick out the owner; the owner can still sign themselves out.
  if (member.role === "owner" && me.role !== "owner") {
    throw new BadRequestError("Only the owner can sign the owner out");
  }

  await userModel.updateOne(
    { _id: id, company: me.company_id },
    { $set: { sessions: [] }, $unset: { refreshToken: "", refreshTokenExpiresAt: "" } }
  );
  // Refresh tokens are gone, so every device has to log in again once its
  // short-lived access token (ACCESS_TOKEN_EXPIRES_IN, 15 min by default) runs out.
  res.status(StatusCodes.OK).json({ success: true });
};
