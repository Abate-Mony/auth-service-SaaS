import { StatusCodes } from "http-status-codes";
import mongoose from "mongoose";
import { BadRequestError, NotFoundError } from "../errors/customErrors.js";
import { getReqUser, MiddlewareFn } from "../interfaces/expresstype.js";
import Job from "../models/jobModel.js";
import JobAssignment from "../models/JobAssignment.js";
import recurringJobModel from "../models/recurringJobModel.js";
import { toUtcDay, TZ } from "../utils/dates.js";
import Company from "../models/company.js";
import { cancellableRecurringOccurrences, protectedRecurringAssignmentFilter } from "../utils/recurringCancellation.js";
import { notifyUser } from "../utils/notifyUser.js";
import { sendPushToUser } from "../utils/webPush.js";
import { sendExpoPushToUser } from "../utils/expoPush.js";
import { sendCompanyEmail } from "../utils/companyEmail.js";
import { shouldNotify } from "../services/notificationPreferenceService.js";
import { logActivity } from "../utils/logActivity.js";
import { generateOccurrences } from "../utils/generateOccurrences.js";
import { jobDurationMinutes } from "./jobController.js";
import dayjs from "../utils/dayjsSetup.js";

/**
 * GET /recurring-jobs
 * The schedules list. Each row carries its template's details plus a count of
 * how many occurrences exist and where generation has reached, since that's
 * what a manager needs to see at a glance.
 */
export const getRecurringJobs: MiddlewareFn = async (req, res) => {
  const { active, page = "1", limit = "20" } = req.query;

  const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
  const limitNum = Math.max(1, parseInt(limit as string, 10) || 20);

  // Cast explicitly: the aggregate() $match below sends this straight to
  // MongoDB with no Mongoose auto-casting, so a raw string here (as
  // req.user.company_id is, straight off the JWT) would silently match
  // nothing against the ObjectId-typed `company` field.
  const match: Record<string, any> = {
    company: new mongoose.Types.ObjectId(getReqUser(req).company_id.toString()),
  };
  if (active === "true") match.active = true;
  if (active === "false") match.active = false;

  const [schedules, total] = await Promise.all([
    recurringJobModel.aggregate([
      { $match: match },
      { $sort: { createdAt: -1 } },
      { $skip: (pageNum - 1) * limitNum },
      { $limit: limitNum },
      {
        $lookup: {
          from: "jobs",
          localField: "templateJob",
          foreignField: "_id",
          as: "templateJob",
        },
      },
      { $unwind: { path: "$templateJob", preserveNullAndEmptyArrays: true } },
      // Who the schedule is for and who usually does it, for the list cards.
      // Added as new top-level fields (clientInfo / siteInfo / workers) so
      // templateJob.client stays the plain id existing callers expect.
      {
        $lookup: {
          from: "clients",
          localField: "templateJob.client",
          foreignField: "_id",
          as: "clientInfo",
        },
      },
      {
        $lookup: {
          from: "sites",
          localField: "templateJob.site",
          foreignField: "_id",
          as: "siteInfo",
        },
      },
      {
        $lookup: {
          from: "users",
          localField: "defaultWorkers",
          foreignField: "_id",
          as: "workers",
        },
      },
      {
        // Keep only what the cards show — never whole user/client documents.
        $addFields: {
          clientInfo: {
            $let: {
              vars: { c: { $first: "$clientInfo" } },
              in: { $cond: [{ $ifNull: ["$$c", false] }, { _id: "$$c._id", name: "$$c.name" }, null] },
            },
          },
          // Fall back to the name saved on the job if the site was deleted.
          siteInfo: {
            $let: {
              vars: { s: { $first: "$siteInfo" } },
              in: {
                $cond: [
                  { $ifNull: ["$$s", false] },
                  { _id: "$$s._id", name: "$$s.name", city: "$$s.address.city", postcode: "$$s.address.postcode" },
                  { $cond: [{ $ifNull: ["$templateJob.siteSnapshot.name", false] }, { name: "$templateJob.siteSnapshot.name" }, null] },
                ],
              },
            },
          },
          workers: { $map: { input: "$workers", as: "w", in: { _id: "$$w._id", fullname: "$$w.fullname" } } },
        },
      },
      {
        $lookup: {
          from: "jobs",
          let: { scheduleId: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$recurringJob", "$$scheduleId"] } } },
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                upcoming: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $gte: ["$date", toUtcDay(new Date())] },
                          { $not: [{ $in: ["$status", ["cancelled", "completed"]] }] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                nextDate: { $min: { $cond: [{ $gte: ["$date", toUtcDay(new Date())] }, "$date", null] } },
              },
            },
          ],
          as: "counts",
        },
      },
      {
        $addFields: {
          occurrenceCount: { $ifNull: [{ $first: "$counts.total" }, 0] },
          upcomingCount: { $ifNull: [{ $first: "$counts.upcoming" }, 0] },
          nextOccurrence: { $first: "$counts.nextDate" },
        },
      },
      { $project: { counts: 0 } },
    ]),
    recurringJobModel.countDocuments(match),
  ]);

  res.status(StatusCodes.OK).json({
    success: true,
    schedules,
    page: pageNum,
    limit: limitNum,
    total,
    totalPages: Math.ceil(total / limitNum),
  });
};

/** The preview and mutation both use the company-local eligibility rule. */
async function findCancellableOccurrences(scheduleId: string, companyId: string, timezone: string, now = new Date()) {
  const today = toUtcDay(dayjs(now).tz(timezone).format("YYYY-MM-DD"));
  const candidates = await Job.find({
    recurringJob: scheduleId, company: companyId, isDeleted: false, isTemplate: { $ne: true },
    date: { $gte: today }, status: { $in: ["published", "draft"] }, billingStatus: { $ne: "invoiced" },
  }).select("_id date startTime status billingStatus updatedAt").lean();
  if (!candidates.length) return [];
  const protectedIds = await JobAssignment.find({
    job: { $in: candidates.map(j => j._id) }, ...protectedRecurringAssignmentFilter,
  }).distinct("job");
  return cancellableRecurringOccurrences(candidates, new Set(protectedIds.map(String)), now, timezone);
}

/**
 * GET /recurring-jobs/:id
 * One schedule with its upcoming occurrences, so the detail page can show
 * exactly what's scheduled before a manager decides to change or cancel it.
 */
export const getRecurringJob: MiddlewareFn = async (req, res) => {
  const id = String(req.params.id);

  const schedule = await recurringJobModel
    .findOne({ _id: id, company: getReqUser(req).company_id })
    // Client name, not just its id, so the header can show who it's for
    .populate({ path: "templateJob", populate: { path: "client", select: "name" } })
    .populate("defaultWorkers", "fullname email profilePhoto autoAcceptAssignments")
    .populate("createdBy", "fullname")
    .lean();

  if (!schedule) throw new NotFoundError("Recurring schedule not found");

  const occurrences = await Job.find({
    recurringJob: id,
    company: String(getReqUser(req).company_id),
    isDeleted: false,
    isTemplate: { $ne: true },
  })
    .sort({ date: 1 })
    .select("title date startTime endTime status requiredWorkers")
    .lean();

  const companyId = String(getReqUser(req).company_id);
  const company = await Company.findById(companyId).select("timezone").lean();
  const timezone = company?.timezone ?? TZ;
  const today = toUtcDay(dayjs().tz(timezone).format("YYYY-MM-DD"));
  const cancellableUpcomingCount = (await findCancellableOccurrences(id, companyId, timezone)).length;
  const upcoming = occurrences.filter(o => o.date >= today);
  const past = occurrences.filter(o => o.date < today);

  res.status(StatusCodes.OK).json({
    success: true,
    schedule,
    occurrences: { upcoming, past, total: occurrences.length },
    cancellableUpcomingCount,
  });
};

/**
 * PATCH /recurring-jobs/:id
 * Edits the recurrence pattern. Only affects occurrences generated from now
 * on — already-created shifts are real, possibly-accepted work and are left
 * alone. Changing the pattern resets generatedUntil so the new rule takes
 * effect from today.
 */
export const updateRecurringJob: MiddlewareFn = async (req, res) => {
  const { id } = req.params;
  const {
    frequency, interval, daysOfWeek, endDate, maxOccurrences, defaultWorkers, workerPayRates, startTime, endTime,
    payRate, chargeRate, chargeType, chargeAmount, geofenceMode, geofenceRadiusMeters, autoAccept, title,
  } = req.body;

  const schedule = await recurringJobModel.findOne({ _id: id, company: getReqUser(req).company_id });
  if (!schedule) throw new NotFoundError("Recurring schedule not found");

  if (payRate !== undefined && (typeof payRate !== "number" || payRate < 0)) {
    throw new BadRequestError("payRate must be a non-negative number");
  }
  if (chargeRate !== undefined && (typeof chargeRate !== "number" || chargeRate < 0)) {
    throw new BadRequestError("chargeRate must be a non-negative number");
  }
  if (chargeType !== undefined && !["hourly", "fixed"].includes(chargeType)) {
    throw new BadRequestError("chargeType must be 'hourly' or 'fixed'");
  }
  if (chargeAmount !== undefined && (typeof chargeAmount !== "number" || chargeAmount < 0)) {
    throw new BadRequestError("chargeAmount must be a non-negative number");
  }
  if (geofenceMode !== undefined && ![null, "off", "warn", "enforce"].includes(geofenceMode)) {
    throw new BadRequestError("geofenceMode must be 'off', 'warn', 'enforce', or null");
  }
  if (geofenceRadiusMeters !== undefined && (typeof geofenceRadiusMeters !== "number" || geofenceRadiusMeters < 0)) {
    throw new BadRequestError("geofenceRadiusMeters must be a non-negative number");
  }
  const nextTitle = typeof title === "string" ? title.trim() : undefined;
  if (title !== undefined && (typeof title !== "string" || !nextTitle)) {
    throw new BadRequestError("title must be a non-empty string");
  }
  if (nextTitle && nextTitle.length > 200) {
    throw new BadRequestError("title must be 200 characters or fewer");
  }
  if (workerPayRates !== undefined) {
    if (!Array.isArray(workerPayRates)) throw new BadRequestError("workerPayRates must be an array");
    for (const entry of workerPayRates) {
      if (!entry?.worker || typeof entry.payRate !== "number" || !Number.isFinite(entry.payRate) || entry.payRate < 0) {
        throw new BadRequestError("Each workerPayRates entry needs a worker id and a non-negative payRate");
      }
    }
  }

  // The shift's actual start/end time, pay/charge rate, and geofence settings
  // all live on the hidden template job, not on the schedule document —
  // generateOccurrences() copies them verbatim for every future occurrence it
  // creates. Updating it here (before the regeneration below) is what makes
  // "change X for future shifts" actually take effect. Same rule as
  // everywhere else: already-generated shifts (especially ones a worker has
  // already accepted) are never silently rewritten — only what gets
  // (re)generated after this save picks up the new values.
  const templateFieldsChanged =
    startTime !== undefined || endTime !== undefined || payRate !== undefined || chargeRate !== undefined ||
    chargeType !== undefined || chargeAmount !== undefined || geofenceMode !== undefined || geofenceRadiusMeters !== undefined ||
    autoAccept !== undefined || nextTitle !== undefined;

  if (templateFieldsChanged) {
    const templateJob = await Job.findById(schedule.templateJob);
    if (!templateJob) throw new NotFoundError("Template job not found for this schedule");

    const nextStartTime = startTime ?? templateJob.startTime;
    const nextEndTime = endTime ?? templateJob.endTime;

    templateJob.startTime = nextStartTime;
    templateJob.endTime = nextEndTime;
    templateJob.minutes = jobDurationMinutes(nextStartTime, nextEndTime);
    if (payRate !== undefined) templateJob.payRate = payRate;
    if (chargeRate !== undefined) templateJob.chargeRate = chargeRate;
    // Order matters: chargeType before chargeAmount, so the pre("validate")
    // hook (jobModel.ts) checking "fixed requires chargeAmount" / "hourly
    // zeroes chargeAmount" sees the final intended chargeType.
    if (chargeType !== undefined) templateJob.chargeType = chargeType;
    if (chargeAmount !== undefined) templateJob.chargeAmount = chargeAmount;
    if (geofenceMode !== undefined) templateJob.geofenceMode = geofenceMode;
    if (geofenceRadiusMeters !== undefined) templateJob.geofenceRadiusMeters = geofenceRadiusMeters;
    // Per-schedule auto-accept — scoped to just this schedule's own
    // occurrences, distinct from the worker-level User.autoAcceptAssignments
    // override. Same rule as every other templateJob field here: only
    // occurrences generated AFTER this save pick up the new value —
    // whatever's already created is left exactly as it was.
    if (autoAccept !== undefined) templateJob.autoAccept = !!autoAccept;
    if (nextTitle !== undefined) templateJob.title = nextTitle;
    await templateJob.save();
  }

  // Renaming (e.g. fixing a typo) is the one change that also applies to
  // shifts already generated — a name isn't a term someone agreed to the way
  // a time or rate is, and leaving the old spelling on upcoming shifts is the
  // whole problem being fixed. Upcoming shifts only (today onwards, not
  // completed or cancelled): past ones stay as they were on timesheets and
  // invoices already sent.
  let renamedShifts = 0;
  if (nextTitle !== undefined) {
    const renamed = await Job.updateMany(
      {
        recurringJob: id,
        date: { $gte: toUtcDay(new Date()) },
        status: { $nin: ["completed", "cancelled"] },
        isDeleted: false,
        title: { $ne: nextTitle },
      },
      { $set: { title: nextTitle } }
    );
    renamedShifts = renamed.modifiedCount;
  }

  if (frequency !== undefined) {
    if (!["daily", "weekly", "monthly"].includes(frequency)) {
      throw new BadRequestError("Invalid frequency");
    }
    schedule.frequency = frequency;
  }

  if (interval !== undefined) {
    const n = Number(interval);
    if (!Number.isInteger(n) || n < 1) {
      throw new BadRequestError("interval must be a positive whole number");
    }
    schedule.interval = n;
  }

  if (daysOfWeek !== undefined) {
    const days = (daysOfWeek as any[]).map(Number);
    if (!days.length || days.some(d => Number.isNaN(d) || d < 0 || d > 6)) {
      throw new BadRequestError("daysOfWeek values must be between 0 and 6");
    }
    schedule.daysOfWeek = days;
  }

  if (schedule.frequency === "weekly" && !schedule.daysOfWeek?.length) {
    throw new BadRequestError("daysOfWeek is required for weekly recurrence");
  }

  if (endDate !== undefined) {
    const normalized = endDate ? toUtcDay(endDate) : undefined;
    if (normalized && normalized < schedule.startDate) {
      throw new BadRequestError("endDate cannot be before the start date");
    }
    schedule.endDate = normalized;
  }

  if (maxOccurrences !== undefined) schedule.maxOccurrences = maxOccurrences;
  if (defaultWorkers !== undefined) schedule.defaultWorkers = defaultWorkers;

  // Per-worker overrides, same model as a one-off job's roster edit: a sent
  // workerPayRates is the full source of truth for who's on a custom rate
  // (anyone left out goes back to the template's default); otherwise keep
  // the existing overrides, just pruned of anyone no longer a default
  // worker on this schedule (a stale entry for a removed worker would
  // otherwise sit in storage forever, unused but misleading to read).
  // Only ever affects occurrences generated from here on — generateOccurrences
  // reads this fresh for the regeneration below, and already-generated
  // assignments (especially accepted ones) are never rewritten.
  if (defaultWorkers !== undefined || workerPayRates !== undefined) {
    const currentWorkerIds = new Set(schedule.defaultWorkers.map((w: any) => w.toString()));
    const source = workerPayRates !== undefined
      ? workerPayRates.map((r: any) => ({ worker: r.worker, payRate: Math.round(r.payRate * 100) / 100 }))
      : schedule.workerPayRates;
    schedule.workerPayRates = source.filter((r: any) => currentWorkerIds.has(r.worker.toString()));
  }

  // The pattern changed, so anything generated ahead of today is now built on
  // the old rule. Drop those and regenerate from the new one.
  const today = toUtcDay(new Date());
  const staleFuture = await Job.find({
    recurringJob: id,
    date: { $gt: today },
    status: { $nin: ["completed", "cancelled"] },
  }).distinct("_id");

  if (staleFuture.length) {
    await JobAssignment.deleteMany({
      job: { $in: staleFuture },
      status: "pending", // never remove work someone already accepted
    });
    await Job.deleteMany({
      $and: [
        { _id: { $in: staleFuture } },
        // Only jobs with no remaining assignments — if a worker accepted, the
        // shift stays and the manager deals with it explicitly
        { _id: { $nin: await JobAssignment.find({ job: { $in: staleFuture } }).distinct("job") } },
      ],
    });
  }

  schedule.generatedUntil = undefined;
  await schedule.save();

  const generatedUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const regenerated = await generateOccurrences(schedule, generatedUntil);

  await logActivity({
    job: schedule.templateJob,
    type: "job_updated",
    actor: getReqUser(req).user_id,
    metadata: { recurringSchedule: true, regenerated: regenerated.length, ...(nextTitle !== undefined ? { renamedTo: nextTitle } : {}) },
  });

  res.status(StatusCodes.OK).json({
    success: true,
    schedule,
    regenerated: regenerated.length,
    renamedShifts,
  });
};

/**
 * PATCH /recurring-jobs/:id/cancel
 * Stops the schedule generating new occurrences. Whether to also cancel the
 * shifts already scheduled is a separate decision — "we're not renewing next
 * month" and "nobody's working any of it" are different intents.
 *
 * Never touches completed or in-progress shifts: finished work stays on the
 * timesheet, and someone currently on site doesn't lose their shift.
 */
export const cancelRecurringJob: MiddlewareFn = async (req, res) => {
  const id = String(req.params.id);
  const cancelFutureJobs = req.body?.cancelFutureJobs === true;
  const companyId = String(getReqUser(req).company_id);
  const actor = getReqUser(req).user_id;
  const schedule = await recurringJobModel.findOne({ _id: id, company: companyId });
  if (!schedule) throw new NotFoundError("Recurring schedule not found");

  schedule.active = false;
  await schedule.save();

  let cancelledJobs = 0;
  const affected = new Map<string, { email: string; count: number }>();

  if (cancelFutureJobs) {
    const company = await Company.findById(companyId).select("timezone").lean();
    const timezone = company?.timezone ?? TZ;
    const futureJobs = await findCancellableOccurrences(id, companyId, timezone);

    // Job.status can remain "published" while a worker is on site.
    const cancelOccurrence = async (job: typeof futureJobs[number]) => {
      const protectedQuery = { job: job._id, ...protectedRecurringAssignmentFilter };
      if (!cancellableRecurringOccurrences([job], new Set(), new Date(), timezone).length ||
          await JobAssignment.exists(protectedQuery)) return;

      const cancelledAt = new Date();
      const changed = await Job.findOneAndUpdate({
        _id: job._id, company: companyId, recurringJob: id, isDeleted: false,
        date: job.date, startTime: job.startTime, status: job.status,
        updatedAt: job.updatedAt, billingStatus: { $ne: "invoiced" },
      }, { $set: { status: "cancelled" } }, { new: true }).lean();
      if (!changed) return;

      // Re-check after claiming the job as well, before touching assignments.
      if (await JobAssignment.exists(protectedQuery)) {
        await Job.updateOne({ _id: job._id, status: "cancelled", updatedAt: changed.updatedAt },
          { $set: { status: job.status } });
        return;
      }

      const accepted = await JobAssignment.find({
        job: job._id, isDeleted: false, status: "accepted", checkedInAt: null, checkedOutAt: null,
        billingStatus: { $ne: "invoiced" },
      }).populate("worker", "email").lean();

      await JobAssignment.updateMany({
        job: job._id, isDeleted: false, status: { $in: ["pending", "accepted"] },
        checkedInAt: null, checkedOutAt: null, billingStatus: { $ne: "invoiced" },
        actualMinutes: { $not: { $gt: 0 } }, approvedMinutes: { $not: { $gt: 0 } },
      }, {
        $set: {
          status: "cancelled", cancelledAt, cancelledBy: actor, cancellationType: "job",
          cancellationReason: "Recurring shift cancelled by manager",
        },
      });
      cancelledJobs++;
      if (accepted.length) {
        const cancelledIds = new Set((await JobAssignment.find({
          _id: { $in: accepted.map(a => a._id) }, status: "cancelled", cancelledAt, cancelledBy: actor,
        }).distinct("_id")).map(String));
        for (const a of accepted) {
          const worker = a.worker as any;
          if (!worker?._id || !cancelledIds.has(String(a._id))) continue;
          const key = String(worker._id);
          affected.set(key, { email: worker.email ?? "", count: (affected.get(key)?.count ?? 0) + 1 });
        }
      }
      await logActivity({
        job: job._id, jobDate: job.date, type: "job_cancelled", actor,
        metadata: { reason: "Recurring schedule cancelled" },
      });
    };

    // Bound DB concurrency even for long-running schedules.
    for (let i = 0; i < futureJobs.length; i += 10) {
      await Promise.all(futureJobs.slice(i, i + 10).map(cancelOccurrence));
    }

    // One summary per affected accepted worker, not an alert for every date.
    const template = affected.size ? await Job.findById(schedule.templateJob).select("title").lean() : null;
    const title = "Recurring shifts cancelled";
    const link = "/worker/jobs";
    await Promise.allSettled(Array.from(affected, async ([userId, { email, count }]) => {
      const body = `${count} upcoming ${count === 1 ? "shift" : "shifts"} you accepted${template?.title ? ` for ${template.title}` : ""} ${count === 1 ? "has" : "have"} been cancelled. Check your schedule.`;
      const payload = { title, body, tag: `recurring-cancelled-${id}`, url: link };
      // Best-effort and independent per channel; preferences are respected.
      await Promise.allSettled([
        notifyUser({ userId, companyId, event: "shift_cancelled", title, body, link }),
        (async () => { if (await shouldNotify(userId, "shift_cancelled", "push")) {
          await Promise.allSettled([sendPushToUser(userId, payload), sendExpoPushToUser(userId, payload)]);
        } })(),
        (async () => { if (email && await shouldNotify(userId, "shift_cancelled", "email")) {
          const escaped = body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          await sendCompanyEmail({ company: companyId, to: email, subject: title, text: body, html: `<p>${escaped}</p>` });
        } })(),
      ]);
    }));
  }

  res.status(StatusCodes.OK).json({
    success: true,
    message: cancelFutureJobs
      ? `Schedule stopped and ${cancelledJobs} upcoming shift${cancelledJobs === 1 ? "" : "s"} cancelled.`
      : "Schedule stopped. Shifts already scheduled are unchanged.",
    cancelledJobs,
    notifiedWorkers: [...affected.values()].map(w => w.email).filter(Boolean),
  });
};

/**
 * PATCH /recurring-jobs/:id/reactivate
 * Turns a stopped schedule back on. generatedUntil is reset to today first —
 * otherwise a schedule paused for a month would try to backfill dates in the
 * past, creating shifts nobody worked.
 */
export const reactivateRecurringJob: MiddlewareFn = async (req, res) => {
  const { id } = req.params;

  const schedule = await recurringJobModel.findOne({ _id: id, company: getReqUser(req).company_id });
  if (!schedule) throw new NotFoundError("Recurring schedule not found");

  if (schedule.active) {
    throw new BadRequestError("This schedule is already running.");
  }

  if (schedule.endDate && schedule.endDate < new Date()) {
    throw new BadRequestError(
      "This schedule's end date has passed. Set a new end date before reactivating."
    );
  }

  schedule.active = true;
  // Resume from today, not from wherever it left off
  schedule.generatedUntil = toUtcDay(new Date());
  await schedule.save();

  const generatedUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const generated = await generateOccurrences(schedule, generatedUntil);

  res.status(StatusCodes.OK).json({
    success: true,
    message: `Schedule restarted — ${generated.length} shift${generated.length === 1 ? "" : "s"} created.`,
    generated: generated.length,
  });
};