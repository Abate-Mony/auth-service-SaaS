import mongoose from "mongoose";
import { BadRequestError, ConflictError, NotFoundError, UnauthorizedError } from "../errors/customErrors.js";
import { getReqUser, type MiddlewareFn, type IReqUser } from "../interfaces/expresstype.js";
import Job, { type Job as JobData } from "../models/jobModel.js";
import JobAssignment from "../models/JobAssignment.js";
import User from "../models/userModel.js";
import dayjs from "../utils/dayjsSetup.js";
import { scheduledStartOf, scheduledEndOf } from "../utils/dates.js";
import { logActivity } from "../utils/logActivity.js";
import { assertCanCreateJob } from "../utils/planLimits.js";

// A token can outlive a demotion or company transfer. Check current membership
// once per request, never populate a user for each deleted job.
async function adminIdentity({ user_id, company_id }: IReqUser) {
  const user = await User.findOne({
    _id: user_id, company: company_id, isActive: true, role: { $in: ["owner", "admin"] },
  }).select("fullname").lean();
  if (!user) throw new UnauthorizedError("Company owner or admin access required");
  return { user: user._id, name: user.fullname };
}

function jobScope(company: IReqUser["company_id"], id: unknown) {
  if (!mongoose.isObjectIdOrHexString(id)) throw new BadRequestError("Invalid job ID");
  return { _id: String(id), company: String(company), isTemplate: { $ne: true } };
}

export const getDeletedJobs: MiddlewareFn = async (req, res) => {
  const user = getReqUser(req);
  await adminIdentity(user);
  const filter = { company: String(user.company_id), isDeleted: true, isTemplate: { $ne: true } };
  const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit)) || 100));
  const currentPage = Number(req.query.page ?? 1);
  if (!Number.isSafeInteger(currentPage) || currentPage < 1 || !Number.isSafeInteger(currentPage * limit)) {
    throw new BadRequestError("Invalid page");
  }
  const [jobs, totalJobs] = await Promise.all([
    Job.find(filter).sort({ deletedAt: -1, _id: -1 }).skip((currentPage - 1) * limit).limit(limit).lean(),
    Job.countDocuments(filter),
  ]);
  res.json({ success: true, jobs, totalJobs, currentPage, totalPages: Math.ceil(totalJobs / limit) });
};

const unstarted = {
  status: { $nin: ["in-progress", "completed"] as const },
  checkedInAt: null, checkedOutAt: null,
};

export const deleteJob: MiddlewareFn = async (req, res) => {
  const user = getReqUser(req);
  const actor = await adminIdentity(user);
  const filter = { ...jobScope(user.company_id, req.params.id), isDeleted: false };
  const existing = await Job.findOne(filter).select("date").lean();
  if (!existing) throw new NotFoundError("Job not found");
  const active = { job: existing._id, isDeleted: false };
  const started = { ...active, $nor: [unstarted] };
  const message = "A worker has already clocked in. Cancel the job instead.";
  if (await JobAssignment.exists(started)) throw new BadRequestError(message);

  const deletedAt = new Date();
  const job = await Job.findOneAndUpdate(filter, {
    $set: { isDeleted: true, deletedAt, deletedBy: actor, recycleStartedAt: deletedAt },
  }, { returnDocument: "after", runValidators: true });
  if (!job) throw new NotFoundError("Job not found");

  // Standalone MongoDB deployments cannot use multi-document transactions.
  // Recheck after hiding assignments in case a worker clocked in concurrently.
  try {
    await JobAssignment.updateMany({ ...active, ...unstarted }, {
      $set: { isDeleted: true, jobDeletedAt: deletedAt },
    });
    if (await JobAssignment.exists(started)) throw new ConflictError(message);
    await Job.updateOne({ _id: job._id, deletedAt }, { $unset: { recycleStartedAt: 1 } });
  } catch (error) {
    await JobAssignment.updateMany({ job: job._id, jobDeletedAt: deletedAt }, {
      $set: { isDeleted: false }, $unset: { jobDeletedAt: 1 },
    });
    await Job.updateOne({ _id: job._id, deletedAt }, {
      $set: { isDeleted: false, deletedAt: null, deletedBy: null }, $unset: { recycleStartedAt: 1 },
    });
    throw error;
  }
  await logActivity({ job: job._id, jobDate: job.date, type: "job_deleted", actor: actor.user, metadata: { actor } });
  res.json({ success: true, message: "Job deleted successfully" });
};

async function checkSchedule(job: JobData, workers: mongoose.Types.ObjectId[]) {
  if (!workers.length || job.status !== "published") return;
  const start = scheduledStartOf(job);
  const end = scheduledEndOf(job);
  // Include shifts beginning the previous day that run past midnight.
  const candidates = await Job.find({
    company: job.company, isDeleted: false, status: "published", isTemplate: { $ne: true },
    date: { $gte: dayjs.utc(job.date).subtract(1, "day").toDate(), $lt: end },
  }).select("date startTime minutes").lean();
  const overlaps = candidates.filter(other => scheduledStartOf(other) < end && scheduledEndOf(other) > start);
  if (overlaps.length && await JobAssignment.exists({
    job: { $in: overlaps.map(other => other._id) }, worker: { $in: workers },
    isDeleted: false, status: { $in: ["pending", "accepted", "in-progress"] },
  })) throw new ConflictError("A worker is already scheduled for an overlapping shift.");
}

export const restoreJob: MiddlewareFn = async (req, res) => {
  const user = getReqUser(req);
  const actor = await adminIdentity(user);
  const filter = { ...jobScope(user.company_id, req.params.id), isDeleted: true };
  const job = await Job.findOne(filter);
  if (!job) throw new NotFoundError("Deleted job not found");
  if (job.status !== "draft" && job.createdAt >= dayjs().startOf("month").toDate()) {
    await assertCanCreateJob(user.company_id, 1);
  }

  // Older deletions have no marker. Never guess which workers were assigned.
  const batch = { job: job._id, isDeleted: true, jobDeletedAt: job.deletedAt };
  if (job.deletedAt) {
    const workers = await JobAssignment.distinct("worker", { ...batch, status: { $in: ["pending", "accepted"] } });
    await checkSchedule(job, workers);
  }
  // Keep the job hidden until assignments are ready. A short lease prevents
  // concurrent delete/restore operations and allows retry after a crash.
  const now = new Date();
  const claimed = await Job.updateOne({
    ...filter, deletedAt: job.deletedAt ?? null,
    $or: [{ recycleStartedAt: null }, { recycleStartedAt: { $lt: new Date(now.getTime() - 120_000) } }],
  }, { $set: { recycleStartedAt: now } });
  if (!claimed.matchedCount) throw new ConflictError("Job changed or is being restored. Please retry.");

  const claim = { ...filter, recycleStartedAt: now };
  let restoredAssignments = 0;
  let restored;
  try {
    if (job.deletedAt) {
      // Retain the hidden batch marker until the next deletion so a partial
      // write can be reversed without touching previously removed workers.
      const result = await JobAssignment.updateMany(batch, { $set: { isDeleted: false } });
      restoredAssignments = result.modifiedCount;
    }
    restored = await Job.findOneAndUpdate(claim, {
      $set: { isDeleted: false, deletedAt: null, deletedBy: null }, $unset: { recycleStartedAt: 1 },
    }, { returnDocument: "after" });
    if (!restored) throw new ConflictError("Job changed during restoration.");
  } catch (error) {
    if (await Job.exists(claim)) {
      if (job.deletedAt) await JobAssignment.updateMany({ ...batch, isDeleted: false }, { $set: { isDeleted: true } });
      await Job.updateOne(claim, { $unset: { recycleStartedAt: 1 } });
    }
    throw error;
  }
  await logActivity({
    job: job._id, jobDate: job.date, type: "job_restored", actor: actor.user,
    metadata: { actor, deletedBy: job.deletedBy, deletedAt: job.deletedAt, restoredAssignments },
  });
  res.json({ success: true, job: restored, restoredAssignments });
};

 
// Only permanently remove unworked, unbilled, standalone jobs. Retain audit
// history; recurring occurrences must retain their unique scheduling marker.
export const permanentlyDeleteJob: MiddlewareFn = async (req, res) => {
  const user = getReqUser(req);
  const actor = await adminIdentity(user);
  const filter = { ...jobScope(user.company_id, req.params.id), isDeleted: true };
  const job = await Job.findOne(filter);
  if (!job) throw new NotFoundError("Deleted job not found");
  if (job.recurringJob || job.sourceQuote || job.invoice || job.status === "completed" ||
      ["ready", "invoiced"].includes(job.billingStatus) || job.attachment || job.clientReviewedAt) {
    throw new ConflictError("This job has linked records or history and must be retained.");
  }
  const now = new Date();
  const claimed = await Job.updateOne({ ...filter, recycleStartedAt: null },
    { $set: { recycleStartedAt: now } });
  if (!claimed.matchedCount) throw new ConflictError("Job is being changed. Please retry.");
  const claim = { ...filter, recycleStartedAt: now };
  try {
    const protectedAssignment = await JobAssignment.exists({
      job: job._id,
      $or: [
        { isDeleted: { $ne: true } }, { $nor: [unstarted] },
        { invoice: { $ne: null } }, { billingStatus: { $in: ["ready", "invoiced"] } },
        { actualMinutes: { $gt: 0 } }, { approvedMinutes: { $gt: 0 } },
        { missedShiftReviewStatus: { $in: ["pending", "approved"] } },
        { "completionPhotos.0": { $exists: true } },
      ],
    });
    if (protectedAssignment) throw new ConflictError("Worker attendance, billing or review history must be retained.");
    // Standalone MongoDB: delete the job first under its claim, so a failed
    // cleanup cannot make a partially purged job restorable.
    const result = await Job.deleteOne(claim);
    if (!result.deletedCount) throw new ConflictError("Job changed during deletion.");
    await JobAssignment.deleteMany({ job: job._id, isDeleted: true, ...unstarted });
    await logActivity({ job: job._id, jobDate: job.date, type: "job_deleted", actor: actor.user,
      metadata: { actor, permanent: true } });
    res.json({ success: true, message: "Job permanently deleted" });
  } finally {
    await Job.updateOne(claim, { $unset: { recycleStartedAt: 1 } });
  }
};
