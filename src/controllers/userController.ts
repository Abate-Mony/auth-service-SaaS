// @ts-ignore
import { StatusCodes } from "http-status-codes";
import mongoose from "mongoose";
import { BadRequestError, NotFoundError, UnauthenticatedError, UnauthorizedError } from "../errors/customErrors.js";
import { getReqUser, MiddlewareFn } from "../interfaces/expresstype.js";
import JobAssignment from "../models/JobAssignment.js";
import userModel from "../models/userModel.js";
import Company from "../models/company.js";
import ActivityLog from "../models/ActivityLog.js";
import { scheduledStartOf, toUtcDay, TZ } from "../utils/dates.js";
import dayjs from "../utils/dayjsSetup.js";
import { sanitizeUser } from "../utils/tokenUtils.js";
import { uploadFileToCloudinary, deleteFileFromCloudinary } from "../utils/cloudinaryUpload.js";
import { isManagementRole } from "../utils/roles.js";
import TimeOffRequest from "../models/TimeOffRequest.js";
import { buildWorkerOverview } from "../utils/workerOverview.js";
import { effectiveWeeklyHoursTarget } from "../utils/weeklyHoursTarget.js";
export const currentUser: MiddlewareFn = async (req, res) => {
  // const { user_id } = getReqUser(req);
  const { user_id } = req.user
  const user = await userModel.findOne({ _id: user_id }).populate("company", "name plan maxWorkers logo timezone")

  if (!user) throw new UnauthenticatedError(`login again `);
  // companyTimezone: same field the mobile login response carries (see
  // mobileLogin) — included here so the app can pick up a changed company
  // timezone without the worker logging out and back in.
  let Iuser = sanitizeUser(user);
  Iuser = {
    ...Iuser,
    companyTimezone: (user.company as any)?.timezone ?? "Europe/London",
  };
  res.status(StatusCodes.OK).json({ user: Iuser });
};

const GENDER_OPTIONS = ["Male", "Female", "Other", "Prefer not to say"];

// Self-service profile edit — any authenticated user updating their own
// fullname/email/phone/gender. Not the same as admin/manager editing a
// worker's record elsewhere; this only ever touches req.user.user_id.
export const updateCurrentUser: MiddlewareFn = async (req, res) => {
  const { user_id } = req.user;
  const { fullname, email, phone, gender } = req.body;

  if (gender !== undefined && gender !== null && !GENDER_OPTIONS.includes(gender)) {
    throw new BadRequestError("Invalid gender value.");
  }

  const update: Record<string, unknown> = {};
  if (fullname !== undefined) update.fullname = fullname;
  if (email !== undefined) update.email = String(email).toLowerCase().trim();
  if (phone !== undefined) update.phone = phone;
  if (gender !== undefined) update.gender = gender;

  if (update.email) {
    const existing = await userModel.findOne({ email: update.email, _id: { $ne: user_id } }).select("_id");
    if (existing) throw new BadRequestError("That email is already in use.");
  }

  const user = await userModel.findByIdAndUpdate(user_id, update, { new: true, runValidators: true });
  if (!user) throw new UnauthenticatedError("login again");

  res.status(StatusCodes.OK).json({ user: sanitizeUser(user) });
};

// A personal account setting, not role-restricted — every role can set
// their own profile photo.
export const uploadMyPhoto: MiddlewareFn = async (req, res) => {
  const { user_id } = req.user;
  const file = (req as any).file;
  if (!file) throw new BadRequestError("Select a photo to upload.");

  const existing = await userModel.findById(user_id).select("profilePhoto");
  if (!existing) throw new UnauthenticatedError("login again");

  if (existing.profilePhoto?.publicId) {
    await deleteFileFromCloudinary(existing.profilePhoto.publicId, existing.profilePhoto.resourceType as "image" | "raw");
  }

  const uploaded = await uploadFileToCloudinary(file, `profile-photos/${user_id}`);

  const user = await userModel.findByIdAndUpdate(
    user_id,
    {
      profilePhoto: {
        url: uploaded.url,
        publicId: uploaded.publicId,
        resourceType: uploaded.resourceType,
        mimeType: file.mimetype,
        uploadedAt: new Date(),
      },
    },
    { new: true }
  );
  if (!user) throw new UnauthenticatedError("login again");

  res.status(StatusCodes.OK).json({ user: sanitizeUser(user) });
};

export const deleteMyPhoto: MiddlewareFn = async (req, res) => {
  const { user_id } = req.user;
  const existing = await userModel.findById(user_id).select("profilePhoto");
  if (!existing) throw new UnauthenticatedError("login again");

  if (existing.profilePhoto?.publicId) {
    await deleteFileFromCloudinary(existing.profilePhoto.publicId, existing.profilePhoto.resourceType as "image" | "raw");
  }

  const user = await userModel.findByIdAndUpdate(user_id, { profilePhoto: null }, { new: true });
  if (!user) throw new UnauthenticatedError("login again");

  res.status(StatusCodes.OK).json({ user: sanitizeUser(user) });
};

export const getAllUser: MiddlewareFn = async (
  req,
  res
): Promise<void> => {
  const { search, role } = req.query;
  const currentUser = req.user;
  const queryObject: any = {
    _id: { $ne: currentUser.user_id },
    // isActive: true,
    // Cast explicitly: aggregate()'s $match below sends this straight to
    // MongoDB with no Mongoose auto-casting, so a raw string here (as
    // req.user.company_id is, straight off the JWT) silently matches
    // nothing against the ObjectId-typed `company` field.
    company: new mongoose.Types.ObjectId(req.user.company_id.toString()),
  };
  if (currentUser.role === "admin" || currentUser.role === "owner") {
    // Admin/owner sees everyone but themselves, optionally narrowed to just
    // one role. Includes "owner" and "admin" too — multiple admins (and the
    // one owner) can now coexist in a company since admins became invitable.
    const visibleRoles = ["owner", "admin", "manager", "worker"];
    queryObject.role = visibleRoles.includes(role as string) ? role : { $in: visibleRoles };
  } else if (currentUser.role === "manager") {
    // Managers only see workers — not each other, not the admin — regardless
    // of what `role` was requested
    queryObject.role = "worker";
  } else {
    // Workers shouldn't be listing users at all
    throw new UnauthorizedError("Not allowed to view users");
  }
  // ?onShift=true — only workers clocked in right now (an open, in-progress
  // assignment), for the dashboard's "Workers Active" card. Same condition
  // the dashboard uses for that count and its "Working Now" list.
  const onShift = req.query.onShift === "true" || req.query.onShift === "1";
  if (onShift) {
    const openWorkerIds = await JobAssignment.distinct("worker", {
      company: queryObject.company,
      status: "in-progress",
      checkedInAt: { $ne: null },
      checkedOutAt: null,
      isDeleted: { $ne: true },
    });
    queryObject._id = { $ne: currentUser.user_id, $in: openWorkerIds };
  }
  // queryObject.createdBy = re
  if (search) {
    const userSearch = [
      {
        fullname: { $regex: search, $options: "i" },
      },
      {
        email: { $regex: search, $options: "i" },
      },
    ];

    queryObject.$or = [...userSearch];
  }
  const page = Number(req.query.page) || 1;
  const limit = Number(req.query.limit) || 20;
  const skip = (page - 1) * limit;
  // testing
  const totalUsers = await userModel.countDocuments(queryObject);
  // in getAllUser — one aggregation, no extra requests
  const weekStart = dayjs.utc().startOf("isoWeek").toDate();
  const users = await userModel.aggregate([
    { $match: queryObject },
    { $sort: { createdAt: -1 } },
    { $skip: skip },
    { $limit: limit },
    {
      $lookup: {
        from: "jobassignments",
        let: { workerId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$worker", "$$workerId"] } } },
          {
            $group: {
              _id: null,
              jobsCompleted: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
              minutesThisWeek: {
                $sum: {
                  $cond: [
                    { $and: [{ $gte: ["$checkedInAt", weekStart] }, "$checkedOutAt"] },
                    { $dateDiff: { startDate: "$checkedInAt", endDate: "$checkedOutAt", unit: "minute" } },
                    0,
                  ],
                },
              },
            },
          },
        ],
        as: "stats",
      },
    },
    // The shift they're clocked into right now, if any — job, clock-in
    // time, distance from the site, and whether they're on a break.
    {
      $lookup: {
        from: "jobassignments",
        let: { workerId: "$_id" },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ["$worker", "$$workerId"] },
              status: "in-progress",
              checkedInAt: { $ne: null },
              checkedOutAt: null,
              isDeleted: { $ne: true },
            },
          },
          { $sort: { checkedInAt: -1 } },
          { $limit: 1 },
          {
            $lookup: {
              from: "jobs",
              let: { jobId: "$job" },
              pipeline: [
                { $match: { $expr: { $eq: ["$_id", "$$jobId"] } } },
                { $project: { title: 1, location: 1, startTime: 1, endTime: 1 } },
              ],
              as: "job",
            },
          },
          {
            $project: {
              _id: 0,
              assignmentId: "$_id",
              job: { $first: "$job" },
              checkedInAt: 1,
              checkInDistanceMeters: 1,
              checkInFlagged: 1,
              onBreak: {
                $gt: [
                  { $size: { $filter: { input: { $ifNull: ["$breaks", []] }, as: "b", cond: { $and: [{ $ne: ["$$b.startedAt", null] }, { $eq: [{ $ifNull: ["$$b.endedAt", null] }, null] }] } } } },
                  0,
                ],
              },
            },
          },
        ],
        as: "currentShift",
      },
    },
    {
      $addFields: {
        currentShift: { $ifNull: [{ $first: "$currentShift" }, null] },
        jobsCompleted: { $ifNull: [{ $first: "$stats.jobsCompleted" }, 0] },
        hoursThisWeek: {
          $round: [{ $divide: [{ $ifNull: [{ $first: "$stats.minutesThisWeek" }, 0] }, 60] }, 1],
        },
      },
    },
    { $project: { password: 0, refreshToken: 0, sessions: 0, stats: 0 } },
  ]);
  const numberOfPage = Math.ceil(totalUsers / limit);

  res.status(200).json({ users, numberOfPage, limit, currentPage: page, nHits: totalUsers });
};
// Net of unpaid breaks — the same arithmetic as JobAssignment's
// `workedMinutes` virtual, just usable here without hydrating a full
// Mongoose document for every row.
const workedMinutesOf = (a: {
  checkedInAt?: Date | null;
  checkedOutAt?: Date | null;
  breaks?: { startedAt?: Date | null; endedAt?: Date | null }[];
}): number => {
  if (!a.checkedInAt || !a.checkedOutAt) return 0;
  const gross = Math.round((a.checkedOutAt.getTime() - a.checkedInAt.getTime()) / 60_000);
  const breakMins = (a.breaks ?? []).reduce(
    (sum, b) => (b.startedAt && b.endedAt ? sum + Math.round((b.endedAt.getTime() - b.startedAt.getTime()) / 60_000) : sum),
    0
  );
  return Math.max(0, gross - breakMins);
};

const round1 = (n: number): number => Math.round(n * 10) / 10;

export const getWorkerStats: MiddlewareFn = async (req, res) => {
  const { id } = req.params;
  const currentUser = getReqUser(req);

  if (!isManagementRole(currentUser.role)) {
    throw new UnauthorizedError("Not allowed to view worker stats");
  }

  const worker = await userModel.findOne({ _id: id, company: currentUser.company_id }).lean();
  if (!worker) throw new NotFoundError("Worker not found");

  const [company, targetChangedBy] = await Promise.all([
    Company.findById(currentUser.company_id)
      .select("clockInGraceMinutes timezone defaultWorkerWeeklyHours")
      .lean(),
    worker.weeklyHoursTargetUpdatedBy
      ? userModel.findById(worker.weeklyHoursTargetUpdatedBy).select("fullname").lean()
      : null,
  ]);
  const tz = company?.timezone ?? TZ;
  const graceMs = (company?.clockInGraceMinutes ?? 30) * 60_000;

  // Everything downstream (this week/month, the trend, on-time %, utilisation)
  // is easier and more correct computed here in JS with the worker's actual
  // shift times than reconstructed inside an aggregation pipeline — the
  // date+startTime → real-datetime math (scheduledStartOf) already exists
  // and is timezone-aware; duplicating it in Mongo expression syntax would
  // just be a second place for that logic to drift out of sync.
  const assignments = await JobAssignment.find({ worker: id, isDeleted: false })
    .populate<{
      job: {
        _id: mongoose.Types.ObjectId;
        title: string;
        location: string;
        priority: string;
        date: Date;
        startTime: string;
        endTime: string;
        minutes: number;
        status: string;
        isDeleted: boolean;
      } | null;
    }>("job", "title location priority date startTime endTime minutes status isDeleted")
    .sort({ createdAt: -1 })
    .limit(2000)
    .lean();

  const now = dayjs().tz(tz);
  const weekStart = now.startOf("isoWeek");
  const monthStart = now.startOf("month");
  // Oldest first, so index 0 is 7 weeks ago and the last entry is the
  // current (possibly partial) week — reads left-to-right on a trend chart.
  const weekBuckets = Array.from({ length: 8 }, (_, i) => {
    const start = weekStart.subtract(7 - i, "week");
    return { start, end: start.add(1, "week"), minutes: 0 };
  });

  let jobsCompleted = 0;
  let jobsAccepted = 0; // committed: accepted, in-progress, or completed
  let jobsDeclined = 0;
  let totalMinutes = 0;
  let minutesThisWeek = 0;
  let minutesThisMonth = 0;
  let onTimeCount = 0;
  let checkedInCount = 0;
  let scheduledMinutesWorked = 0; // the flip side of totalMinutes, for utilisation
  let noShows = 0;

  for (const a of assignments) {
    if (a.status === "completed") jobsCompleted++;
    if (a.status === "accepted" || a.status === "in-progress" || a.status === "completed") jobsAccepted++;
    if (a.status === "declined") jobsDeclined++;
    // A no-show is stored as status "cancelled" (see markAssignmentNoShow),
    // so it's already excluded from jobsAccepted above by the time this
    // runs — counted separately here rather than folded into jobsDeclined,
    // which means something different (they said no ahead of time).
    if (a.cancellationType === "no_show") noShows++;

    const minutes = workedMinutesOf(a);
    totalMinutes += minutes;

    if (a.checkedInAt) {
      const checkedInAt = dayjs(a.checkedInAt).tz(tz);
      if (!checkedInAt.isBefore(weekStart)) minutesThisWeek += minutes;
      if (!checkedInAt.isBefore(monthStart)) minutesThisMonth += minutes;

      const bucket = weekBuckets.find(b => checkedInAt.isSameOrAfter(b.start) && checkedInAt.isBefore(b.end));
      if (bucket) bucket.minutes += minutes;

      if (a.job) {
        checkedInCount++;
        const scheduledStart = scheduledStartOf(a.job, tz);
        if (a.checkedInAt.getTime() <= scheduledStart.getTime() + graceMs) onTimeCount++;
      }
    }

    if (a.job && (a.status === "completed" || a.status === "in-progress")) {
      scheduledMinutesWorked += a.job.minutes;
    }
  }

  // Upcoming and in-progress assignments for the "Assigned Jobs" list
  const assignedJobs = await JobAssignment.find({
    worker: id,
    isDeleted: false,
    status: { $in: ["pending", "accepted", "in-progress"] },
  })
    .populate({
      path: "job",
      match: { date: { $gte: toUtcDay(new Date()) }, isDeleted: false },
      select: "title date startTime endTime location status",
    })
    .sort({ createdAt: -1 })
    .limit(10)
    .lean();

  const respondedTo = jobsAccepted + jobsDeclined;
  const totalAssignments = assignments.length;

  // Reuses the same assignments already fetched for the stats above —
  // most-recently-created first, capped so the profile page isn't hydrating
  // years of history on every load.
  const jobHistory = assignments
    .filter(a => a.job)
    .slice(0, 50)
    .map(a => ({
      _id: a._id,
      jobId: a.job!._id,
      title: a.job!.title,
      location: a.job!.location,
      priority: a.job!.priority,
      date: a.job!.date,
      startTime: a.job!.startTime,
      endTime: a.job!.endTime,
      status: a.status,
      hours: round1(workedMinutesOf(a) / 60),
    }));

  // Designed for exactly this — see the {worker:1, createdAt:-1} index on
  // ActivityLog. `worker` is already company-verified above via the lookup
  // that resolved `worker`, so no separate company filter is needed here.
  const recentActivity = await ActivityLog.find({ worker: id })
    .sort({ createdAt: -1 })
    .limit(10)
    .populate("job", "title")
    .select("type job createdAt metadata")
    .lean();

  // Profile page header, facts row, stats and "needs your attention" —
  // see utils/workerOverview.ts.
  const overview = buildWorkerOverview(assignments as any, {
    now: new Date(),
    tz,
    graceMinutes: company?.clockInGraceMinutes ?? 30,
  });
  const timeOff = await TimeOffRequest.findOne({
    worker: id,
    company: currentUser.company_id,
    status: { $in: ["approved", "pending"] },
    endDate: { $gte: toUtcDay(new Date()) },
  })
    .sort({ startDate: 1 })
    .select("startDate endDate status type")
    .lean();

  res.status(StatusCodes.OK).json({
    success: true,
    overview: { ...overview, timeOff: timeOff ?? null },
    worker: {
      _id: worker._id,
      fullname: worker.fullname,
      email: worker.email,
      phone: worker.phone ?? null,
      role: worker.role,
      isActive: worker.isActive,
      createdAt: worker.createdAt,
      profilePhoto: worker.profilePhoto ?? null,
      deletionRequestedAt: worker.deletionRequestedAt ?? null,
      autoAcceptAssignments: !!worker.autoAcceptAssignments,
      weeklyHoursTarget: worker.weeklyHoursTarget ?? null,
      effectiveWeeklyHoursTarget: effectiveWeeklyHoursTarget(worker.weeklyHoursTarget, company?.defaultWorkerWeeklyHours),
      weeklyHoursTargetUpdatedAt: worker.weeklyHoursTargetUpdatedAt ?? null,
      weeklyHoursTargetUpdatedBy: targetChangedBy ? { _id: targetChangedBy._id, fullname: targetChangedBy.fullname } : null,
      defaultWorkerWeeklyHours: effectiveWeeklyHoursTarget(null, company?.defaultWorkerWeeklyHours),
    },
    stats: {
      hoursThisWeek: round1(minutesThisWeek / 60),
      hoursThisMonth: round1(minutesThisMonth / 60),
      totalHours: round1(totalMinutes / 60),
      jobsCompleted,
      totalAssignments,
      avgHoursPerJob: jobsCompleted ? round1(totalMinutes / jobsCompleted / 60) : 0,
      // Of the shifts they committed to (accepted/in-progress/completed),
      // how many did they actually see through to completion.
      completionRate: jobsAccepted ? Math.round((jobsCompleted / jobsAccepted) * 100) : null,
      noShows,
      // Of the shifts that reached a real outcome (worked, or confirmed
      // no-show) — not counting ones still pending/upcoming — what share
      // were no-shows. null rather than 0 until they've had at least one
      // resolved shift, same "no data yet" convention as the rates below.
      noShowRate: jobsCompleted + noShows ? Math.round((noShows / (jobsCompleted + noShows)) * 100) : null,
      // "Reliability" — how often they accept when asked.
      acceptanceRate: respondedTo ? Math.round((jobsAccepted / respondedTo) * 100) : null,
      onTimeArrivalRate: checkedInCount ? Math.round((onTimeCount / checkedInCount) * 100) : null,
      // Actual worked time against what those same shifts were scheduled
      // for — a number consistently under 100% usually means early
      // clock-outs or unpaid-break creep, not that they're underworked.
      hoursUtilisationRate: scheduledMinutesWorked
        ? Math.round((totalMinutes / scheduledMinutesWorked) * 100)
        : null,
    },
    hoursTrend: weekBuckets.map(b => ({
      weekStart: b.start.format("YYYY-MM-DD"),
      hours: round1(b.minutes / 60),
    })),
    assignedJobs: assignedJobs.filter(a => a.job),
    jobHistory,
    recentActivity,
  });
};
export const getStaticUser: MiddlewareFn = async (req, res) => {
  const user_id = req.params.userId;
  const user = await userModel.findOne({ _id: user_id, company: req.user.company_id });
  if (!user)
    throw new UnauthenticatedError(`
  couldnot found user with id ${user_id}
  `);
  let Iuser = sanitizeUser(user);
  Iuser = {
    ...Iuser,
    fullname: Iuser.name,
  };
  res.status(StatusCodes.OK).json({ user: Iuser });
};
