// GET /jobs/past-for?client=<id>[&site=<id>]
//
// Powers the New Job form's "You've done a job here before" card: the kinds
// of job previously done for this client (at this site, when one is given),
// with the details worth reusing. Nothing is changed — the form asks the
// manager before filling anything in.
import { StatusCodes } from "http-status-codes";
import mongoose from "mongoose";
import { BadRequestError } from "../errors/customErrors.js";
import { MiddlewareFn, getReqUser } from "../interfaces/expresstype.js";
import Job from "../models/jobModel.js";
import JobAssignment from "../models/JobAssignment.js";
import { groupPastJobs } from "../utils/pastJobs.js";

/** How far back to look — old enough to catch a monthly job, recent enough to be relevant. */
const LOOKBACK_DAYS = 180;
/** Enough history to see which kinds repeat, without scanning a site's whole life. */
const MAX_JOBS = 200;

export const getPastJobsFor: MiddlewareFn = async (req, res) => {
  const me = getReqUser(req);
  const client = typeof req.query.client === "string" ? req.query.client : "";
  const site = typeof req.query.site === "string" ? req.query.site : "";
  if (!mongoose.isValidObjectId(client)) throw new BadRequestError("A valid client is required");
  if (site && !mongoose.isValidObjectId(site)) throw new BadRequestError("Invalid site");

  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const jobs = await Job.find({
    company: String(me.company_id),
    client,
    ...(site ? { site } : {}),
    isTemplate: { $ne: true },
    isDeleted: { $ne: true },
    status: { $in: ["published", "completed"] },
    date: { $gte: since },
  })
    .sort({ date: -1 })
    .limit(MAX_JOBS)
    .select(
      "title description priority date startTime endTime requiredWorkers payRate chargeType chargeRate chargeAmount " +
        "instructions autoAccept openToClaims requiresApproval"
    )
    .lean();

  const groups = groupPastJobs(jobs);

  // Who did each kind of job last time — offered with the details, never
  // assigned until the manager says "Use these details".
  const latestIds = groups.map(g => g.latest._id);
  const assignments = await JobAssignment.find({
    job: { $in: latestIds },
    isDeleted: false,
    status: { $in: ["pending", "accepted", "in-progress", "completed"] },
  })
    .populate<{ worker: { _id: unknown; fullname: string; email: string; phone?: string; isActive?: boolean; role?: string } | null }>(
      "worker",
      "fullname email phone isActive role"
    )
    .select("job worker")
    .lean();

  const workersByJob = new Map<string, { _id: string; fullname: string; email: string; phone: string }[]>();
  for (const a of assignments) {
    const w = a.worker;
    // Someone who has since left or been deactivated isn't offered again.
    if (!w || w.isActive === false || w.role !== "worker") continue;
    const key = String(a.job);
    const list = workersByJob.get(key) ?? [];
    if (!list.some(x => x._id === String(w._id))) {
      list.push({ _id: String(w._id), fullname: w.fullname, email: w.email, phone: w.phone ?? "" });
    }
    workersByJob.set(key, list);
  }

  res.status(StatusCodes.OK).json({
    success: true,
    pastJobs: groups.map(({ latest: j, count }) => ({
      jobId: j._id,
      count,
      lastDate: j.date,
      title: j.title,
      description: j.description ?? "",
      priority: j.priority,
      startTime: j.startTime,
      endTime: j.endTime,
      requiredWorkers: j.requiredWorkers ?? 1,
      payRate: j.payRate ?? 0,
      chargeType: j.chargeType ?? "hourly",
      chargeRate: j.chargeRate ?? 0,
      chargeAmount: j.chargeAmount ?? 0,
      instructions: j.instructions ?? "",
      autoAccept: !!j.autoAccept,
      openToClaims: !!j.openToClaims,
      requiresApproval: j.requiresApproval !== false,
      workers: workersByJob.get(String(j._id)) ?? [],
    })),
  });
};
