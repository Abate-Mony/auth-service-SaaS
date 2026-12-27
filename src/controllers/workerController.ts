import { StatusCodes } from "http-status-codes";
import mongoose from "mongoose";
import { BadRequestError, NotFoundError, UnauthenticatedError } from "../errors/customErrors.js";
import { getReqUser, MiddlewareFn } from "../interfaces/expresstype.js";
import JobAssignment from "../models/JobAssignment.js";
import jobModel from "../models/jobModel.js";
import userModel from "../models/userModel.js";
import { hashPassword } from "../utils/passwordUtils.js";
import { logActivity, logActivityMany } from "../utils/logActivity.js";
import recurringJobModel from "../models/recurringJobModel.js";
import dayjs from "../utils/dayjsSetup.js";
import Company from "../models/company.js";
import { scheduledEndOf, scheduledStartOf, toUtcDay, TZ } from "../utils/dates.js";
import { checkGeofence } from "../utils/geo.js";
import { sendWorkerJobStatusEmail, sendMail } from "../utils/sendMailsUtils.js";
import { sendRecurringSeriesResponse, sendOpenShiftClaimNotice, sendClaimReviewResultEmail, sendOvertimeReviewed } from "../utils/mailTemplates.js";
import { sendPushToUser } from "../utils/webPush.js";
import { sendExpoPushToUser } from "../utils/expoPush.js";
import { Expo } from "expo-server-sdk";
import { shouldNotify } from "../services/notificationPreferenceService.js";
import { sanitizeUser } from "../utils/tokenUtils.js";
import { resolveMissedShiftOnManualAdjust } from "../utils/missedShiftResolution.js";
import { effectiveWeeklyHoursTarget, isWeeklyHoursTarget } from "../utils/weeklyHoursTarget.js";
import { buildRestrictionResponse } from "../middleware/restrictionMiddleware.js";
import { RestrictableAction } from "../models/userRestrictionModel.js";
import { maybeCompleteJob } from "../utils/maybeCompleteJob.js";
import { notifyUser } from "../utils/notifyUser.js";
import { assertCanAddWorker, assertFeatureEnabledForCompany } from "../utils/planLimits.js";
import { MANAGEMENT_ROLES, ADMIN_LEVEL_ROLES } from "../utils/roles.js";
import { notifyEligibleWorkersOfOpenShift } from "../utils/notifyOpenShiftWorkers.js";
import { uploadFileToCloudinary } from "../utils/cloudinaryUpload.js";
import { splitAssignmentPay } from "../utils/pay.js";
import { assignmentPay } from "../utils/workerPayRates.js";
import { optimizeRoute, RouteStop } from "../utils/routeOptimizer.js";
import { sweepAcceptPendingAssignments } from "../utils/autoAcceptSweep.js";
import { closeAssignmentAutomatically } from "../utils/closeAssignmentAutomatically.js";
import { computeWorkedMinutes } from "../utils/computeWorkedMinutes.js";

// Which restriction the worker-status route enforces depends on the status
// being requested, not the route itself — "declined" has no restrictable
// action, a worker can always turn down a shift.
const RESTRICTION_ACTION_FOR_STATUS: Partial<Record<string, RestrictableAction>> = {
    accepted: "accept_jobs",
    "in-progress": "clock_in",
    completed: "clock_out",
};

export const createWorker: MiddlewareFn = async (req, res) => {
    const { fullname, email, password, role } = req.body;
    const weeklyHoursTarget = role === "worker" ? req.body.weeklyHoursTarget ?? null : null;
    if (weeklyHoursTarget !== null && !isWeeklyHoursTarget(weeklyHoursTarget)) {
        throw new BadRequestError("Weekly hours target must be between 0 and 168 hours, or null to use the company default.");
    }
    const currentUser = req.user;
    const User = await userModel.findOne({ _id: req.user.user_id })
    if (!User) throw new BadRequestError("could not find user but this is impossible ")

    if (["admin", "owner"].includes(role)) {
        throw new BadRequestError("Invalid role. Only 'worker or manager' role can be created.");
    }


    const existingUser = await userModel.findOne({ email: email.toLowerCase() });
    if (existingUser) {
        throw new BadRequestError("Email already exists")
    }

    // The plan's worker cap is specifically about the workforce, not the
    // people managing it — creating a manager never counts against it.
    if (role === "worker") {
        await assertCanAddWorker(User.company);
    }

    const hashedPassword = await hashPassword(password);

    const worker = await userModel.create({
        fullname,
        email: email.toLowerCase(),
        password: hashedPassword,
        role: role,
        weeklyHoursTarget,
        ...(weeklyHoursTarget !== null && { weeklyHoursTargetUpdatedAt: new Date(), weeklyHoursTargetUpdatedBy: currentUser.user_id }),
        createdBy: currentUser.user_id,
        company: User?.company
    });

    res.status(StatusCodes.CREATED).json({
        message: "Worker created successfully.",
        worker: sanitizeUser(worker),
    });
};

// Only managers/administrators may change a worker's scheduling target.
export const setWorkerWeeklyHoursTarget: MiddlewareFn = async (req, res) => {
    const { id } = req.params;
    const { weeklyHoursTarget } = req.body ?? {};
    if (weeklyHoursTarget !== null && !isWeeklyHoursTarget(weeklyHoursTarget)) {
        throw new BadRequestError("Weekly hours target must be between 0 and 168 hours, or null to use the company default.");
    }
    if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) throw new NotFoundError("Worker not found.");
    const existing = await userModel
        .findOne({ _id: id, company: req.user.company_id, role: "worker" })
        .select("weeklyHoursTarget weeklyHoursTargetUpdatedAt weeklyHoursTargetUpdatedBy")
        .lean();
    if (!existing) throw new NotFoundError("Worker not found.");

    // Saving the same value again shouldn't rewrite who changed it last.
    const unchanged = (existing.weeklyHoursTarget ?? null) === weeklyHoursTarget;
    const worker = unchanged ? existing : await userModel.findOneAndUpdate(
        { _id: id, company: req.user.company_id, role: "worker" },
        { $set: { weeklyHoursTarget, weeklyHoursTargetUpdatedAt: new Date(), weeklyHoursTargetUpdatedBy: req.user.user_id } },
        { new: true, runValidators: true }
    ).select("weeklyHoursTarget weeklyHoursTargetUpdatedAt weeklyHoursTargetUpdatedBy").lean();
    if (!worker) throw new NotFoundError("Worker not found.");
    const company = await Company.findById(req.user.company_id).select("defaultWorkerWeeklyHours").lean();
    res.status(StatusCodes.OK).json({
        success: true,
        weeklyHoursTarget: worker.weeklyHoursTarget ?? null,
        effectiveWeeklyHoursTarget: effectiveWeeklyHoursTarget(worker.weeklyHoursTarget, company?.defaultWorkerWeeklyHours),
        weeklyHoursTargetUpdatedAt: worker.weeklyHoursTargetUpdatedAt ?? null,
    });
};

// Admin/manager/owner-only. This is the worker-scoped, "always everywhere"
// auto-accept override — distinct from the narrower per-job (Job.
// autoAccept) and per-schedule (RecurringJob.autoAccept) flags, which only
// affect that one job or that one schedule. Toggles whether every NEW
// assignment created for this worker from now on (one-off, manual
// re-assign, or any recurring schedule's defaultWorkers spawn) skips the
// pending step and is created already "accepted" — see jobController.ts
// (createJob/updateJob/duplicateJob) and generateOccurrences.ts for the
// branching this flag drives. Turning it ON also sweeps up whatever's currently pending for this
// worker on today-or-later jobs and accepts those too (e.g. tomorrow's shift
// that was already created before the toggle was flipped) — a manager
// turning this on for a full-time worker means "stop making me/them accept
// shifts", which should cover what's already sitting there, not just what's
// created afterwards. Past-dated pending assignments are left alone (no
// point "accepting" a shift that's already happened), and a claim still
// awaiting manager review (pendingApproval) is left for that review, same
// as the worker's own accept endpoint. Turning it OFF never un-accepts
// anything already accepted.
export const setWorkerAutoAccept: MiddlewareFn = async (req, res) => {
    const { id } = req.params;
    const { autoAcceptAssignments } = req.body;

    if (typeof autoAcceptAssignments !== "boolean") {
        throw new BadRequestError("autoAcceptAssignments must be true or false.");
    }

    const worker = await userModel.findOneAndUpdate(
        { _id: id, company: req.user.company_id, role: "worker" },
        { autoAcceptAssignments },
        { new: true }
    );
    if (!worker) throw new NotFoundError("Worker not found.");

    let acceptedExisting = 0;
    if (autoAcceptAssignments) {
        const today = toUtcDay(new Date());
        const upcomingJobIds = await jobModel
            .find({ company: req.user.company_id.toString(), date: { $gte: today }, isDeleted: false })
            .distinct("_id");

        acceptedExisting = await sweepAcceptPendingAssignments({ workerIds: [id], jobIds: upcomingJobIds });
    }

    res.status(StatusCodes.OK).json({
        message: "Updated.",
        worker: sanitizeUser(worker),
        acceptedExisting,
    });
};

export const getMyJobs: MiddlewareFn = async (req, res) => {
    const workerId = new mongoose.Types.ObjectId(req.user.user_id);
    const { search, status, page = "1", limit = "10", start, end } = req.query;

    const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit as string, 10) || 20);

    const assignmentMatch: Record<string, any> = { worker: workerId, isDeleted: false };
    if (status && status !== "all") {
        assignmentMatch.status = status;
    }

    // job.date is always normalised to UTC midnight (toUtcDay), so plain
    // $gte/$lte bounds are exact — no need for an exclusive end-of-day.
    let jobDateMatch: Record<string, Date> | undefined;
    if (start || end) {
        jobDateMatch = {};
        try {
            if (start) jobDateMatch.$gte = toUtcDay(start as string);
            if (end) jobDateMatch.$lte = toUtcDay(end as string);
        } catch {
            throw new BadRequestError("Invalid start or end date");
        }
    }

    const lookupJob: mongoose.PipelineStage.Lookup = {
        $lookup: {
            from: "jobs",
            let: { jobId: "$job" },
            pipeline: [
                {
                    $match: {
                        $expr: {
                            $eq: ["$_id", "$$jobId"]
                        },

                        isDeleted: false,

                        // Draft jobs are internal to managers/admins.
                        // Workers should not see them until published.
                        status: {
                            $ne: "draft"
                        }
                    }
                },
            ],
            as: "job",
        },
    };
    const unwindJob: mongoose.PipelineStage.Unwind = { $unwind: "$job" };
    const projectRow: mongoose.PipelineStage.Project = {
        $project: {
            job: 1,
            status: 1, // assignment status overrides job's own status, same as before
            workerJobDetails: {
                assignmentId: "$_id",
                acceptedAt: "$acceptedAt",
                declinedAt: "$declinedAt",
                checkedInAt: "$checkedInAt",
                checkedOutAt: "$checkedOutAt",
                completedAt: "$completedAt",
                hoursWorked: "$hoursWorked",
                pendingApproval: "$pendingApproval",
            },
        },
    };

    // The job join has to happen BEFORE the facet (not just inside the data
    // branch) because it also drops assignments whose job was soft-deleted.
    // If skip/limit ran first, a deleted job in the current page would leave
    // that page short instead of backfilling from the next one, and
    // totalCount would count assignments that can never appear in any page.
    // Sorting by job.date also has to happen after the join, since that
    // field lives on the job doc, not the assignment.
    const pipeline: mongoose.PipelineStage[] = [
        { $match: assignmentMatch },
        lookupJob,
        unwindJob,
        ...(search ? [{ $match: { "job.title": { $regex: search as string, $options: "i" } } }] : []),
        ...(jobDateMatch ? [{ $match: { "job.date": jobDateMatch } }] : []),
        // Date, then start time ("HH:mm", zero-padded, so it sorts correctly
        // as text) so same-day shifts come back in order; then the
        // assignment _id as a unique tiebreaker — without one, MongoDB's
        // order between equal keys isn't stable across requests, so
        // $skip/$limit pages could repeat or skip assignments.
        { $sort: { "job.date": 1, "job.startTime": 1, _id: 1 } },
        {
            $facet: {
                data: [
                    { $skip: (pageNum - 1) * limitNum },
                    { $limit: limitNum },
                    projectRow,
                ],
                totalCount: [{ $count: "count" }],
            },
        },
    ];

    const [result] = await JobAssignment.aggregate(pipeline);
    const total = result.totalCount[0]?.count ?? 0;

    const jobs = result.data.map((row: any) => ({
        ...row.job,
        status: row.status, // assignment status wins over job.status, same behavior as your original .map
        workerJobDetails: row.workerJobDetails,
    }));
    res.status(StatusCodes.OK).json({
        jobs,
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
    });
};

// Self-service total for the logged-in worker: sums hoursWorked across their
// completed assignments, optionally scoped to a date range via completedAt.
export const getMyTotalHours: MiddlewareFn = async (req, res) => {
    const workerId = new mongoose.Types.ObjectId(req.user.user_id);
    const { start, end } = req.query;

    const match: Record<string, any> = { worker: workerId, status: "completed" };

    if (start || end) {
        const completedAt: Record<string, Date> = {};
        if (start) {
            const startDate = new Date(start as string);
            if (isNaN(startDate.getTime())) throw new BadRequestError("Invalid start date");
            completedAt.$gte = startDate;
        }
        if (end) {
            const endDate = new Date(end as string);
            if (isNaN(endDate.getTime())) throw new BadRequestError("Invalid end date");
            completedAt.$lte = endDate;
        }
        match.completedAt = completedAt;
    }

    const [result] = await JobAssignment.aggregate([
        { $match: match },
        {
            $group: {
                _id: null,
                totalHours: { $sum: "$hoursWorked" },
                totalJobs: { $sum: 1 },
            },
        },
    ]);

    res.status(StatusCodes.OK).json({
        success: true,
        totalHours: result?.totalHours ?? 0,
        totalJobs: result?.totalJobs ?? 0,
    });
};

const ASSIGNMENT_STATUSES = ["pending", "accepted", "declined", "in-progress", "completed", "cancelled"] as const;

// Self-service dashboard summary for the logged-in worker. One aggregation,
// three facets: job counts by status (all-time), hours/pay stats from
// completed work (all-time), and earnings for the current calendar month.
// Add more facets here as new stats are needed.
export const getWorkerDashboardStats: MiddlewareFn = async (req, res) => {
    const workerId = new mongoose.Types.ObjectId(req.user.user_id);

    const monthStart = dayjs().startOf("month").toDate();
    const monthEnd = dayjs().endOf("month").toDate();

    const [[result], company, worker] = await Promise.all([
        JobAssignment.aggregate([
            {
                $match: {
                    worker: workerId,
                    isDeleted: false,
                },
            },

            {
                $facet: {
                    statusCounts: [
                        {
                            $group: {
                                _id: "$status",
                                count: { $sum: 1 },
                            },
                        },
                    ],

                    // Raw per-assignment fields only — totalEarnings isn't
                    // computed here. It used to be (payableMinutes/60 ×
                    // payRate, flat, no overtime premium at all), which
                    // silently disagreed with the admin payroll report's
                    // regular/overtime split once any approved overtime was
                    // involved. Computed below instead, via the same
                    // splitAssignmentPay() the payroll report uses.
                    monthlyAssignments: [
                        {
                            $match: {
                                status: "completed",
                                completedAt: {
                                    $gte: monthStart,
                                    $lte: monthEnd,
                                },
                            },
                        },

                        {
                            $project: {
                                _id: 0,
                                payableMinutes: {
                                    $ifNull: [
                                        "$approvedMinutes",
                                        { $ifNull: ["$actualMinutes", 0] },
                                    ],
                                },
                                overtimeMinutes: 1,
                                overtimeStatus: 1,
                                payRate: 1,
                                actualMinutes: 1,
                            },
                        },
                    ],
                },
            },
        ]),
        Company.findById(req.user.company_id).select("overtimeMultiplier defaultWorkerWeeklyHours").lean(),
        userModel.findOne({ _id: workerId, company: req.user.company_id }).select("weeklyHoursTarget").lean(),
    ]);

    const overtimeMultiplier = company?.overtimeMultiplier ?? 1.5;

    const jobStats = Object.fromEntries(
        ASSIGNMENT_STATUSES.map((status) => [
            status,
            0,
        ])
    ) as Record<
        typeof ASSIGNMENT_STATUSES[number],
        number
    >;

    for (const row of result.statusCounts) {
        jobStats[
            row._id as typeof ASSIGNMENT_STATUSES[number]
        ] = row.count;
    }

    const monthlyAssignments: {
        payableMinutes: number;
        overtimeMinutes?: number;
        overtimeStatus?: string;
        payRate?: number;
        actualMinutes?: number;
    }[] = result.monthlyAssignments ?? [];

    let totalMinutes = 0;
    let totalEarnings = 0;
    let payRateSum = 0;
    for (const a of monthlyAssignments) {
        totalMinutes += a.payableMinutes;
        totalEarnings += splitAssignmentPay(a, overtimeMultiplier).totalPay;
        payRateSum += a.payRate ?? 0;
    }
    const completedJobs = monthlyAssignments.length;
    const averagePayRate = completedJobs ? payRateSum / completedJobs : 0;

    const totalJobs = Object.values(jobStats).reduce(
        (total, count) => total + count,
        0
    );

    res.status(StatusCodes.OK).json({
        success: true,

        jobStats,
        weeklyHoursTarget: effectiveWeeklyHoursTarget(worker?.weeklyHoursTarget, company?.defaultWorkerWeeklyHours),

        monthly: {
            earnings: Number(totalEarnings.toFixed(2)),

            totalMinutes,

            hoursWorked: Number((totalMinutes / 60).toFixed(2)),

            completedJobs,

            averagePayRate: Number(averagePayRate.toFixed(2)),
        },

        totalJobs,
    });
};

export const getJob: MiddlewareFn = async (req, res) => {
    const { id } = req.params;

    const [job, jobAssignment] = await Promise.all([
        jobModel.findOne({ _id: id, isDeleted: false }),
        JobAssignment.findOne({ job: id, worker: req.user.user_id, isDeleted: false })
            .populate("missedShiftReviewedBy", "fullname")
            .populate("adjustedBy", "fullname"),
    ]);
    if (!job) {
        throw new BadRequestError("Job not found.");
    }
    if (!jobAssignment) {
        throw new NotFoundError("You are not assigned to this job.");
    }

    const job_ = {
        ...job.toObject(),
        status: jobAssignment.status,
        workerJobDetails: jobAssignment,
    };

    res.status(StatusCodes.OK).json({
        job: job_,
        success: true,
    });
};

// Worker-facing: check/uncheck one item on a job's checklist. The checklist
// lives on Job (shared across every worker assigned to it, not per-worker —
// see jobModel.ts's checklist field), so this is scoped by job id like
// getJob/updateWorkerJobStatus above, not by assignment id like
// updateAssignmentNote. Ownership is verified the same way those do:
// resolving the caller's own assignment for this job first, never trusting
// the job id alone.
export const toggleJobChecklistItem: MiddlewareFn = async (req, res) => {
    const { id, itemId } = req.params;
    const { done } = req.body ?? {};

    if (typeof done !== "boolean") {
        throw new BadRequestError("done must be a boolean.");
    }

    const assignment = await JobAssignment.findOne({
        worker: req.user.user_id,
        job: id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("You are not assigned to this job.");

    const job = await jobModel.findOneAndUpdate(
        { _id: id, "checklist._id": itemId },
        {
            $set: {
                "checklist.$.done": done,
                "checklist.$.completedBy": done ? new mongoose.Types.ObjectId(req.user.user_id) : null,
                "checklist.$.completedAt": done ? new Date() : null,
            },
        },
        { new: true }
    ).select("checklist");
    if (!job) throw new NotFoundError("Checklist item not found.");

    res.status(StatusCodes.OK).json({ success: true, checklist: job.checklist });
};

export const getActiveJob: MiddlewareFn = async (req, res) => {
    const assignment = await JobAssignment.findOne({
        status: "in-progress",
        worker: req.user.user_id,
        isDeleted: false
    })
        .populate({ path: "job", match: { isDeleted: false } })
        .lean();

    if (!assignment || !assignment.job) {
        res.status(StatusCodes.OK).json({ success: true, job: null });
        return;
    }

    res.status(StatusCodes.OK).json({
        success: true,
        job: {
            ...(assignment.job as any),
            status: assignment.status,
            workerJobDetails: assignment,
        },
    });
};

// The schema's placeholder for "no phone given" — never a real number.
const PLACEHOLDER_PHONE = "0000-0000-0000";
const realPhone = (phone?: string | null) => (phone && phone !== PLACEHOLDER_PHONE ? phone : null);

// Closest point of contact first: day-to-day managers, then admins, then
// the owner.
const CONTACT_ROLE_ORDER: Record<string, number> = { manager: 0, admin: 1, owner: 2 };

// GET /workers/me/contacts — who a worker can reach at their company: the
// company's own details plus its active managers/admins/owner. Workers
// can't list users in general (getAllUser rejects them); this exposes only
// the management team's work contact details, which is the whole point of
// the app's "Contact Manager" screen.
export const getMyContacts: MiddlewareFn = async (req, res) => {
    const companyId = req.user.company_id;

    const [company, managers] = await Promise.all([
        Company.findById(companyId).select("name phone website logo").lean(),
        userModel
            .find({ company: companyId, role: { $in: MANAGEMENT_ROLES }, isActive: true })
            .select("fullname email phone role profilePhoto")
            .lean(),
    ]);
    if (!company) throw new NotFoundError("Company not found.");

    res.status(StatusCodes.OK).json({
        success: true,
        company: {
            name: company.name,
            phone: realPhone(company.phone),
            website: company.website || null,
            logoUrl: (company.logo as any)?.url ?? null,
        },
        managers: managers
            .map(m => ({
                _id: m._id,
                fullname: m.fullname,
                role: m.role,
                email: m.email || null,
                phone: realPhone(m.phone),
                photoUrl: (m.profilePhoto as any)?.url ?? null,
            }))
            .sort((a, b) =>
                (CONTACT_ROLE_ORDER[a.role as string] ?? 9) - (CONTACT_ROLE_ORDER[b.role as string] ?? 9)
                || a.fullname.localeCompare(b.fullname)
            ),
    });
};

const TEAM_ROLE_ORDER: Record<string, number> = { owner: 0, admin: 1, manager: 2, worker: 3 };

// GET /workers/me/team — the company roster: every active teammate's name,
// role and photo. Deliberately lighter than getMyContacts above — no
// phone/email here, since those are a manager's own choice to share
// (getMyContacts), not something every coworker should see about every
// other coworker by default. This is a directory, not a contact book.
export const getMyTeam: MiddlewareFn = async (req, res) => {
    const teammates = await userModel
        .find({ company: req.user.company_id, isActive: true, _id: { $ne: req.user.user_id } })
        .select("fullname role profilePhoto")
        .lean();

    res.status(StatusCodes.OK).json({
        success: true,
        teammates: teammates
            .map(m => ({
                _id: m._id,
                fullname: m.fullname,
                role: m.role,
                photoUrl: (m.profilePhoto as any)?.url ?? null,
            }))
            .sort((a, b) =>
                (TEAM_ROLE_ORDER[a.role as string] ?? 9) - (TEAM_ROLE_ORDER[b.role as string] ?? 9)
                || a.fullname.localeCompare(b.fullname)
            ),
    });
};

// GET /workers/me/locations — every distinct site this worker has been
// assigned to, most recently worked first. Built from their own job
// history rather than a separate Sites list, so it only ever shows places
// they've actually been scheduled — not every site the company has.
export const getMyLocations: MiddlewareFn = async (req, res) => {
    const workerId = new mongoose.Types.ObjectId(req.user.user_id);

    const rows = await JobAssignment.aggregate([
        { $match: { worker: workerId, isDeleted: false } },
        {
            $lookup: {
                from: "jobs",
                let: { jobId: "$job" },
                pipeline: [
                    { $match: { $expr: { $eq: ["$_id", "$$jobId"] }, isDeleted: false } },
                    { $project: { location: 1, address: 1, coordinates: 1, date: 1 } },
                ],
                as: "job",
            },
        },
        { $unwind: "$job" },
        { $match: { "job.location": { $nin: [null, ""] } } },
        { $sort: { "job.date": -1 } },
        {
            $group: {
                _id: { location: "$job.location", address: "$job.address" },
                location: { $first: "$job.location" },
                address: { $first: "$job.address" },
                coordinates: { $first: "$job.coordinates" },
                lastWorkedAt: { $first: "$job.date" },
                visitCount: { $sum: 1 },
            },
        },
        { $sort: { lastWorkedAt: -1 } },
        { $limit: 100 },
    ]);

    res.status(StatusCodes.OK).json({
        success: true,
        locations: rows.map(r => ({
            location: r.location,
            address: r.address || null,
            coordinates: r.coordinates?.lat != null && r.coordinates?.lng != null ? r.coordinates : null,
            lastWorkedAt: r.lastWorkedAt,
            visitCount: r.visitCount,
        })),
    });
};

// GET /workers/me/earnings?period=week|month&offset=0 — the worker's pay for
// one calendar week (Mon–Sun) or month in the company's timezone, keyed by
// shift date. offset steps back (negative) or forward from the current
// period. "earned" is completed shifts at their payable minutes (the same
// approvedMinutes-first rule getWorkerDashboardStats uses); "upcoming" is
// accepted/in-progress shifts at their scheduled length — an estimate.
export const getMyEarnings: MiddlewareFn = async (req, res) => {
    const workerId = new mongoose.Types.ObjectId(req.user.user_id);
    const period = req.query.period === "month" ? "month" : "week";
    const offset = Math.min(12, Math.max(-104, parseInt(req.query.offset as string, 10) || 0));

    const company = await Company.findById(req.user.company_id).select("timezone overtimeMultiplier").lean();
    const tz = company?.timezone ?? TZ;
    const overtimeMultiplier = company?.overtimeMultiplier ?? 1.5;
    const now = dayjs().tz(tz);

    const start = period === "month"
        ? now.startOf("month").add(offset, "month")
        : now.startOf("isoWeek").add(offset, "week");
    const end = period === "month" ? start.endOf("month") : start.add(6, "day");
    const startDay = toUtcDay(start.format("YYYY-MM-DD"));
    const endDay = toUtcDay(end.format("YYYY-MM-DD"));
    const today = toUtcDay(now.format("YYYY-MM-DD"));

    const rows = await JobAssignment.aggregate([
        { $match: { worker: workerId, isDeleted: false, status: { $in: ["accepted", "in-progress", "completed"] } } },
        {
            $lookup: {
                from: "jobs",
                let: { jobId: "$job" },
                pipeline: [
                    {
                        $match: {
                            $expr: { $eq: ["$_id", "$$jobId"] },
                            isDeleted: false,
                            date: { $gte: startDay, $lte: endDay },
                        },
                    },
                    { $project: { title: 1, date: 1, startTime: 1, endTime: 1, minutes: 1, location: 1 } },
                ],
                as: "job",
            },
        },
        { $unwind: "$job" },
        { $sort: { "job.date": 1, "job.startTime": 1 } },
        {
            $project: {
                status: 1,
                payRate: 1,
                approvedMinutes: 1,
                actualMinutes: 1,
                overtimeStatus: 1,
                overtimeMinutes: 1,
                job: 1,
            },
        },
    ]);

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const earned = { amount: 0, minutes: 0, shifts: 0, regularAmount: 0, overtimeAmount: 0 };
    const upcoming = { amount: 0, minutes: 0, shifts: 0 };
    // Approved-overtime pay is already folded into earned.amount above (via
    // splitAssignmentPay) — this tracks pay still waiting on a manager's
    // review, kept separate so the UI can show it as a distinct "not yet
    // included" figure instead of silently absent or double-counted.
    let pendingOvertimeAmount = 0;

    const shifts = rows.flatMap(row => {
        const rate = row.payRate ?? 0;
        if (row.status === "completed") {
            const minutes = row.approvedMinutes ?? row.actualMinutes ?? 0;
            // Same regular/overtime split the payroll report and dashboard
            // stats use (utils/pay.ts) — a flat minutes × rate here used to
            // silently drop the overtime premium whenever this worker had
            // manager-approved overtime, under-reporting what they'd
            // actually be paid.
            const split = splitAssignmentPay(
                { payableMinutes: minutes, overtimeMinutes: row.overtimeMinutes, overtimeStatus: row.overtimeStatus, payRate: rate, actualMinutes: row.actualMinutes },
                overtimeMultiplier
            );
            earned.amount += split.totalPay;
            earned.regularAmount += split.regularPay;
            earned.overtimeAmount += split.overtimePay;
            earned.minutes += minutes;
            earned.shifts += 1;
            if (row.overtimeStatus === "pending" && row.overtimeMinutes) {
                pendingOvertimeAmount += (row.overtimeMinutes / 60) * rate * overtimeMultiplier;
            }
            return [{
                assignmentId: row._id,
                job: row.job,
                kind: "earned",
                minutes,
                payRate: rate,
                amount: round2(split.totalPay),
                // Extra time still waiting on a manager isn't in `minutes` yet.
                overtimePendingMinutes: row.overtimeStatus === "pending" ? row.overtimeMinutes ?? 0 : 0,
            }];
        }
        // An accepted shift whose day has passed without being worked was
        // missed, not upcoming.
        if (row.status === "accepted" && row.job.date < today) return [];
        const minutes = row.job.minutes ?? 0;
        const amount = (minutes / 60) * rate;
        upcoming.amount += amount;
        upcoming.minutes += minutes;
        upcoming.shifts += 1;
        return [{
            assignmentId: row._id,
            job: row.job,
            kind: "upcoming",
            minutes,
            payRate: rate,
            amount: round2(amount),
            overtimePendingMinutes: 0,
        }];
    });

    res.status(StatusCodes.OK).json({
        success: true,
        period: {
            type: period,
            offset,
            start: start.format("YYYY-MM-DD"),
            end: end.format("YYYY-MM-DD"),
        },
        earned: {
            ...earned,
            amount: round2(earned.amount),
            regularAmount: round2(earned.regularAmount),
            overtimeAmount: round2(earned.overtimeAmount),
        },
        upcoming: { ...upcoming, amount: round2(upcoming.amount) },
        pendingOvertimeAmount: round2(pendingOvertimeAmount),
        shifts,
    });
};

// GET /workers/me/route?date=YYYY-MM-DD&lat=&lng=
//
// Orders a worker's stops for one day into a short visiting route (see
// utils/routeOptimizer.ts — straight-line distance only, no paid routing
// API call). `lat`/`lng` are the worker's current position, if the app has
// it — falling back to anchoring on whichever job is scheduled earliest.
// Jobs with no saved coordinates (ad-hoc jobs that skipped location lookup)
// are left out of the route and reported separately rather than silently
// dropped or guessed at.
export const getMyRoute: MiddlewareFn = async (req, res) => {
    const workerId = new mongoose.Types.ObjectId(req.user.user_id);

    const company = await Company.findById(req.user.company_id).select("timezone").lean();
    const tz = company?.timezone ?? TZ;

    const dateParam = req.query.date as string | undefined;
    const day = dateParam ? toUtcDay(dateParam) : toUtcDay(dayjs().tz(tz).format("YYYY-MM-DD"));

    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const start = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined;

    const assignments = await JobAssignment.find({
        worker: workerId,
        isDeleted: false,
        status: { $in: ["accepted", "in-progress"] },
    })
        .populate<{ job: { _id: mongoose.Types.ObjectId; title: string; location: string; address?: string; startTime: string; endTime: string; date: Date; coordinates?: { lat?: number; lng?: number } } | null }>(
            "job",
            "title location address startTime endTime date coordinates"
        )
        .lean();

    const todaysJobs = assignments
        .filter(a => a.job && a.job.date.getTime() === day.getTime())
        .map(a => a.job!)
        .sort((a, b) => a.startTime.localeCompare(b.startTime));

    const withCoordinates = todaysJobs.filter(
        (j): j is typeof j & { coordinates: { lat: number; lng: number } } =>
            typeof j.coordinates?.lat === "number" && typeof j.coordinates?.lng === "number"
    );
    const skipped = todaysJobs
        .filter(j => !(typeof j.coordinates?.lat === "number" && typeof j.coordinates?.lng === "number"))
        .map(j => ({ jobId: j._id.toString(), title: j.title }));

    const stops: RouteStop[] = withCoordinates.map(j => ({
        id: j._id.toString(),
        lat: j.coordinates.lat,
        lng: j.coordinates.lng,
    }));

    const route = optimizeRoute(stops, start);
    const jobById = new Map(withCoordinates.map(j => [j._id.toString(), j]));

    res.status(StatusCodes.OK).json({
        success: true,
        date: dayjs(day).format("YYYY-MM-DD"),
        totalDistanceKm: route.totalDistanceKm,
        stops: route.stops.map(stop => {
            const job = jobById.get(stop.id)!;
            return {
                jobId: stop.id,
                order: stop.order,
                distanceFromPreviousKm: Math.round(stop.distanceFromPreviousKm * 10) / 10,
                title: job.title,
                location: job.location,
                address: job.address ?? "",
                startTime: job.startTime,
                endTime: job.endTime,
                coordinates: { lat: stop.lat, lng: stop.lng },
            };
        }),
        skipped,
    });
};

// Single source of truth for worker-driven status transitions.
// checkInJob below now just calls this instead of duplicating the logic.
export const updateWorkerJobStatus: MiddlewareFn = async (req, res) => {
    const worker = await userModel.findOne({
        _id: req.user.user_id
    })
    if (!worker) throw new UnauthenticatedError("user not login ")

    const { id } = req.params;
    // `release` only applies to status "cancelled" — see that case below. It
    // additionally opens the job back up to self-claim instead of leaving
    // the manager to reassign it manually.
    const { status, reason, release } = req.body;

    const allowedStatuses = ["accepted", "declined", "in-progress", "completed", "cancelled"];
    if (!allowedStatuses.includes(status)) {
        throw new BadRequestError("Invalid status");
    }

    const workerId = req.user.user_id;

    const assignment = await JobAssignment.findOne({
        worker: workerId,
        job: id, isDeleted: false
    });
    if (!assignment) {
        throw new NotFoundError("You are not assigned to this job.");
    }

    // The blocked action depends on the requested status, so this is checked
    // here rather than as route-level middleware. A worker already mid-shift
    // must always be able to clock out — losing their recorded hours and pay
    // to a restriction created after they started is never the right outcome.
    const restrictedAction = RESTRICTION_ACTION_FOR_STATUS[status as keyof typeof RESTRICTION_ACTION_FOR_STATUS];
    if (restrictedAction && req.restriction?.blocks(restrictedAction)) {
        const clockingOutMidShift = restrictedAction === "clock_out" && assignment.status === "in-progress";
        if (!clockingOutMidShift) {
            res.status(StatusCodes.FORBIDDEN).json(buildRestrictionResponse(req.restriction));
            return;
        }
    }

    const job = await jobModel.findOne({ _id: assignment.job, isDeleted: false }).lean();
    if (!job) throw new NotFoundError("Job not found.");

    // Loaded once and reused by whichever branch below needs it (only
    // "in-progress" and "completed" do) rather than querying per case.
    const company = await Company.findById(job.company)
        .select("clockInGraceMinutes geofenceMode defaultGeofenceRadiusMeters timezone lateClockOutThresholdMinutes")
        .lean();
    const tz = company?.timezone ?? TZ;

    const now = new Date();
    const scheduledStart = scheduledStartOf(job, tz);
    const scheduledEnd = scheduledEndOf(job, tz);

    // Offline support: the mobile app queues a clock-in/out locally when it
    // has no signal, then retries once reconnected — by then `now` (server
    // receive time) could be minutes to hours after the worker actually did
    // it. `occurredAt` lets the client report the real moment, honored only
    // for the two time-sensitive transitions below. Bounded on both ends so
    // a stale/garbage value can never silently corrupt a payroll timestamp:
    // too far in the future is ignored (falls back to server time), too far
    // in the past is rejected outright rather than guessed at.
    const MAX_OFFLINE_DRIFT_MS = 12 * 60 * 60_000; // 12 hours
    const MAX_CLOCK_SKEW_MS = 5 * 60_000; // allow for ordinary device clock drift

    let effectiveNow = now;
    let syncedOffline = false;
    if ((status === "in-progress" || status === "completed") && req.body?.occurredAt) {
        const occurredAt = new Date(req.body.occurredAt);
        if (!Number.isNaN(occurredAt.getTime())) {
            if (occurredAt.getTime() > now.getTime() + MAX_CLOCK_SKEW_MS) {
                // Nonsensical future timestamp — ignore it, use server time.
            } else if (occurredAt.getTime() < now.getTime() - MAX_OFFLINE_DRIFT_MS) {
                throw new BadRequestError(
                    "This clock event is too old to sync automatically. Ask your manager to record your hours manually."
                );
            } else {
                effectiveNow = occurredAt;
                syncedOffline = true;
            }
        }
    }
    const emailJobRequirement = {
        _id: job._id.toString(),
        date: job.date,
        endTime: job.endTime,
        startTime: job.startTime,
        title: job.title
    }

    // Fire-and-forget: the worker's accept/decline response shouldn't wait
    // on notifying the manager, and a failed send shouldn't fail the
    // status change. Each channel is gated by the manager's own
    // notification preferences (falls back to system defaults if they
    // haven't set any — see notificationPreferenceService.shouldNotify).
    async function notifyManagerOfStatusChange(
        // "cancelled" (a worker backing out of a shift they'd already
        // accepted) reuses the "job_declined" preference gate — same
        // actionable "you may need to cover this" outcome, not worth a
        // whole separate per-user notification-preference toggle for.
        event: "job_accepted" | "job_declined",
        emailType: "accept-job" | "reject-job" | "cancel-job" | "release-job",
        reason?: string
    ) {
        // Broadcasts to every admin/manager at the company — a declined or
        // cancelled shift needs covering, and whoever happens to be free to
        // deal with it shouldn't depend on who originally created the job.
        // (Could narrow this back to just job.createdBy later if that turns
        // out too noisy — not doing that here.)
        const recipients = await userModel
            .find({ company: assignment!.company, role: { $in: MANAGEMENT_ROLES }, isActive: true })
            .select("email");
        if (!recipients.length) return;

        const title = emailType === "accept-job" ? "Shift accepted"
            : emailType === "cancel-job" ? "Shift cancelled"
                : emailType === "release-job" ? "Shift released to open shifts"
                    : "Shift declined";
        const body = emailType === "accept-job"
            ? `${worker!.fullname} accepted ${job!.title} — ${job!.startTime} on ${dayjs(job!.date).tz(tz).format("D MMM")}`
            : emailType === "cancel-job"
                ? `${worker!.fullname} cancelled their accepted shift on ${job!.title}${reason ? `: ${reason}` : ""}`
                : emailType === "release-job"
                    ? `${worker!.fullname} released ${job!.title} back to open shifts${reason ? `: ${reason}` : ""}`
                    : `${worker!.fullname} declined ${job!.title}${reason ? `: ${reason}` : ""}`;

        await Promise.all(
            recipients.map(async recipient => {
                const recipientId = recipient._id.toString();
                const [canEmail, canPush] = await Promise.all([
                    shouldNotify(recipientId, event, "email"),
                    shouldNotify(recipientId, event, "push"),
                ]);

                await Promise.all([
                    canEmail
                        ? sendWorkerJobStatusEmail({
                            type: emailType,
                            adminEmail: recipient.email,
                            worker: { fullname: worker!.fullname },
                            job: emailJobRequirement,
                            reason,
                        })
                        : Promise.resolve(),
                    canPush
                        ? sendPushToUser(recipientId, {
                            title,
                            body,
                            tag: `assignment-status-${assignment!._id}`,
                            url: `/jobs/${job!._id}`,
                        })
                        : Promise.resolve(),
                    canPush
                        ? sendExpoPushToUser(recipientId, {
                            title,
                            body,
                            tag: `assignment-status-${assignment!._id}`,
                            url: `/jobs/${job!._id}`,
                        })
                        : Promise.resolve(),
                    notifyUser({
                        userId: recipientId,
                        companyId: assignment!.company,
                        event,
                        title,
                        body,
                        link: `/jobs/${job!._id}`,
                    }),
                ]);
            })
        );
    }

    // Fire-and-forget: flags an over-running shift for the manager to
    // approve/adjust/reject rather than silently paying (or silently
    // dropping) the extra time. Gated the same way as the accept/decline
    // notifications above.
    async function notifyManagerOfOvertime(overtimeMinutes: number) {
        const manager = await userModel.findOne({ _id: job!.createdBy! }).select("email");
        if (!manager) return;

        const managerId = manager._id.toString();
        const [canEmail, canPush] = await Promise.all([
            shouldNotify(managerId, "worker_checked_out", "email"),
            shouldNotify(managerId, "worker_checked_out", "push"),
        ]);

        const title = "Overtime needs review";
        const body = `${worker!.fullname} clocked out ${overtimeMinutes}m late on ${job!.title} — extra time needs approval`;

        await Promise.all([
            canEmail
                ? sendWorkerJobStatusEmail({
                    type: "overtime-review",
                    adminEmail: manager.email,
                    worker: { fullname: worker!.fullname },
                    job: emailJobRequirement,
                    overtimeMinutes,
                })
                : Promise.resolve(),
            canPush
                ? sendPushToUser(managerId, {
                    title,
                    body,
                    tag: `assignment-overtime-${assignment!._id}`,
                    url: `/jobs/${job!._id}`,
                })
                : Promise.resolve(),
            canPush
                ? sendExpoPushToUser(managerId, {
                    title,
                    body,
                    tag: `assignment-overtime-${assignment!._id}`,
                    url: `/jobs/${job!._id}`,
                })
                : Promise.resolve(),
            notifyUser({
                userId: managerId,
                companyId: assignment!.company,
                event: "worker_checked_out",
                title,
                body,
                link: `/jobs/${job!._id}`,
            }),
        ]);
    }

    // Set inside the "in-progress" case below when a stale previous
    // assignment got auto-resolved to let this clock-in through — declared
    // out here so the final response (after the switch) can read it.
    let previousAssignmentClosed = false;

    switch (status) {
        case "accepted": {
            if (assignment.status !== "pending") {
                throw new BadRequestError(`You cannot accept a job that is ${assignment.status}.`);
            }
            // A self-claimed open shift on a requiresApproval job is also
            // "pending", but that means "awaiting your manager's decision,"
            // not "awaiting your response" — this generic endpoint is for
            // the latter only. Without this check a worker could accept
            // (and then start) their own still-unapproved claim directly,
            // silently bypassing reviewOpenShiftClaim entirely.
            if (assignment.pendingApproval) {
                throw new BadRequestError(
                    "This shift still needs your manager's approval before you can accept it."
                );
            }

            assignment.status = "accepted";
            assignment.acceptedAt = now;

            notifyManagerOfStatusChange("job_accepted", "accept-job").catch(err =>
                console.error(`Failed to notify manager of accepted assignment ${assignment._id}:`, err)
            );

            await logActivity({
                job: assignment.job,
                jobDate: job.date,
                assignment: assignment._id,
                worker: assignment.worker,
                type: "assignment_accepted",
                actor: workerId,
                metadata: {
                    // How long they took to respond after being assigned
                    responseMinutes: Math.round(
                        (now.getTime() - new Date(assignment.createdAt).getTime()) / 60_000
                    ),
                },
            });
            break;
        }

        case "declined": {
            if (assignment.status !== "pending") {
                throw new BadRequestError(`You cannot decline a job that is ${assignment.status}.`);
            }
            // Same reasoning as "accepted" above — withdrawing a claim still
            // awaiting manager review isn't what this endpoint is for.
            if (assignment.pendingApproval) {
                throw new BadRequestError(
                    "This shift is awaiting your manager's decision — it can't be declined from here yet."
                );
            }

            assignment.status = "declined";
            assignment.declinedAt = now;
            assignment.cancellationReason = (reason ?? "").trim();
            // cancelledAt/By/Type double as general "who/when ended this
            // assignment early" audit fields, not just for status:"cancelled"
            // — a decline is the worker doing exactly that, just landing on
            // its own dedicated status instead.
            assignment.cancelledAt = now;
            assignment.cancelledBy = workerId as any;
            assignment.cancellationType = "worker";

            notifyManagerOfStatusChange("job_declined", "reject-job", assignment.cancellationReason).catch(err =>
                console.error(`Failed to notify manager of declined assignment ${assignment._id}:`, err)
            );

            await logActivity({
                job: assignment.job,
                jobDate: job.date,
                assignment: assignment._id,
                worker: assignment.worker,
                type: "assignment_declined",
                actor: workerId,
                metadata: {
                    reason: assignment.cancellationReason || null,
                    responseMinutes: Math.round(
                        (now.getTime() - new Date(assignment.createdAt).getTime()) / 60_000
                    ),
                    // How much notice the manager has to backfill
                    hoursNotice: Math.round((scheduledStart.getTime() - now.getTime()) / 3_600_000),
                },
            });
            break;
        }

        // A worker backing out after already accepting — distinct from
        // "declined", which only ever applies to a still-pending invite
        // they haven't responded to yet.
        case "cancelled": {
            if (assignment.status !== "accepted") {
                throw new BadRequestError(
                    "You can only cancel a shift you've accepted but haven't started yet."
                );
            }

            // "Release" is a cancel that also reopens the slot for another
            // worker to self-claim, instead of leaving the manager to
            // reassign it by hand — same plan gate as flipping openToClaims
            // anywhere else (job create/update).
            const isRelease = release === true;
            if (isRelease) {
                await assertFeatureEnabledForCompany(job.company, "openShifts");
            }

            assignment.status = "cancelled";
            assignment.cancellationReason = (reason ?? "").trim();
            assignment.cancelledAt = now;
            assignment.cancelledBy = workerId as any;
            assignment.cancellationType = "worker";
            // Any live giveaway offer goes with it. A pending take on it is
            // left as an ordinary claim on the slot this just freed.
            assignment.giveawayOfferedAt = null;

            if (isRelease && !job.openToClaims) {
                await jobModel.updateOne({ _id: job._id }, { openToClaims: true });
                // Fire-and-forget, same pattern as everywhere else a job
                // becomes claimable — this worker's own now-cancelled
                // assignment is excluded automatically (any status on this
                // job is excluded, not just live ones).
                notifyEligibleWorkersOfOpenShift(job).catch(err =>
                    console.error(`Failed to send open-shift notification(s) for released job ${job._id}:`, err)
                );
            }

            notifyManagerOfStatusChange(
                "job_declined",
                isRelease ? "release-job" : "cancel-job",
                assignment.cancellationReason
            ).catch(err =>
                console.error(`Failed to notify manager of cancelled assignment ${assignment._id}:`, err)
            );

            await logActivity({
                job: assignment.job,
                jobDate: job.date,
                assignment: assignment._id,
                worker: assignment.worker,
                type: "assignment_cancelled",
                actor: workerId,
                metadata: {
                    reason: assignment.cancellationReason || null,
                    // How much notice the manager has to backfill
                    hoursNotice: Math.round((scheduledStart.getTime() - now.getTime()) / 3_600_000),
                    released: isRelease,
                },
            });
            break;
        }

        case "in-progress": {
            if (assignment.status !== "accepted") {
                throw new BadRequestError("You must accept the job before starting it.");
            }
            if (assignment.checkedInAt) {
                throw new BadRequestError("You have already checked in.");
            }

            // A forgotten clock-out must not prevent the worker from starting
            // their next legitimate assignment. The worker attempting to
            // clock into this shift is itself the signal shift A is over —
            // but only once shift A's own SCHEDULED END has passed, not
            // whenever its auto-close buffer happens to expire (which could
            // still be hours away) — a shift still inside its own scheduled
            // window is a real overlap/double-booking, not a forgotten
            // clock-out, and stays blocked.
            const activeAssignment = await JobAssignment.findOne({ worker: workerId, status: "in-progress", checkedOutAt: null });
            if (activeAssignment && activeAssignment._id.toString() !== assignment._id.toString()) {
                const activeJob = await jobModel.findOne({ _id: activeAssignment.job }).lean();
                if (!activeJob) {
                    // Can't verify anything about the other shift — fail safe, don't guess.
                    throw new BadRequestError("You already have an active job — complete it before starting another.");
                }
                const activeCompany = await Company.findById(activeAssignment.company).select("timezone").lean();
                const activeScheduledEnd = scheduledEndOf(activeJob, activeCompany?.timezone ?? TZ);
                if (now < activeScheduledEnd) {
                    throw new BadRequestError("You already have an active job — complete it before starting another.");
                }

                // A worker who clocked into the other shift AFTER its own
                // scheduled end (e.g. a manual override) would otherwise
                // make this negative — floor it at checkedInAt so the
                // provisional close is always valid and never guesses a
                // clock-out before the clock-in it's measured from.
                const provisionalClockOutAt = new Date(Math.max(
                    activeScheduledEnd.getTime(),
                    new Date(activeAssignment.checkedInAt!).getTime()
                ));

                const closeResult = await closeAssignmentAutomatically(
                    activeAssignment._id, provisionalClockOutAt, { trigger: "back_to_back_clock_in", detectedAt: now }
                );
                if (!closeResult.closed) {
                    // Lease held by the cron right now, or a transient failure — don't guess, don't proceed on stale state.
                    throw new BadRequestError("Still finishing up your previous shift — try again in a few seconds.");
                }
                previousAssignmentClosed = true;
            }

            // ── time window ────────────────────────────────────────────────
            const graceMinutes = company?.clockInGraceMinutes ?? 30;
            const earliest = new Date(scheduledStart.getTime() - graceMinutes * 60_000);
            if (effectiveNow < earliest) {
                throw new BadRequestError(
                    `This shift starts at ${job.startTime} on ${dayjs(job.date).tz(tz).format("D MMM")}. You can clock in from ${dayjs(earliest).tz(tz).format("HH:mm")}.`
                );
            }
            if (effectiveNow > scheduledEnd) {
                throw new BadRequestError("This shift has already ended. Contact your manager.");
            }

            // ── geofence ─────────────────────────────────────────────────
            const location = req.body?.location ?? {};
            const rawLat = location?.lat;
            const rawLng = location?.lng;
            const rawAccuracy = location?.accuracy;

            const lat = typeof rawLat === "number" && Number.isFinite(rawLat) ? rawLat : undefined;
            const lng = typeof rawLng === "number" && Number.isFinite(rawLng) ? rawLng : undefined;
            const accuracy = typeof rawAccuracy === "number" && Number.isFinite(rawAccuracy) ? rawAccuracy : undefined;

            const workerCoords: { lat: number; lng: number; accuracy?: number } | null =
                lat != null && lng != null
                    ? {
                        lat,
                        lng,
                        ...(accuracy !== undefined ? { accuracy } : {}),
                    }
                    : null;

            const jobCoords: { lat: number; lng: number } | null =
                job.coordinates &&
                    typeof job.coordinates.lat === "number" &&
                    Number.isFinite(job.coordinates.lat) &&
                    typeof job.coordinates.lng === "number" &&
                    Number.isFinite(job.coordinates.lng)
                    ? {
                        lat: job.coordinates.lat,
                        lng: job.coordinates.lng,
                    }
                    : null;

            // const mode = company?.geofenceMode ?? "warn";
            const mode = job.geofenceMode ?? company?.geofenceMode ?? "warn";
            const geo = checkGeofence({
                jobCoords,
                workerCoords,
                radiusMeters: job.geofenceRadiusMeters ?? company?.defaultGeofenceRadiusMeters ?? 150,
            });

            if (mode === "enforce" && geo.flagged && !geo.inconclusive) {
                throw new BadRequestError(
                    `You appear to be ${geo.distanceMeters}m from ${job.location}. Move closer to the site, or ask your manager to clock you in.`
                );
            }

            if (workerCoords) {
                assignment.checkInLocation = workerCoords;
                assignment.checkInDistanceMeters = geo.distanceMeters ?? undefined;
                assignment.checkInFlagged = mode !== "off" && geo.flagged;
            }

            // A simultaneous delete can hide the assignment after the initial read.
            assignment.$where = { isDeleted: false };
            assignment.checkedInAt = effectiveNow;
            assignment.checkInSyncedOffline = syncedOffline;
            assignment.status = "in-progress";
            // Working it themselves — the offer comes down. (A pending take
            // on it can no longer be approved; see reviewOpenShiftClaim.)
            assignment.giveawayOfferedAt = null;

            const minutesLate = Math.round((effectiveNow.getTime() - scheduledStart.getTime()) / 60_000);

            await logActivity({
                job: assignment.job,
                jobDate: job.date,
                assignment: assignment._id,
                worker: assignment.worker,
                type: "assignment_checked_in",
                actor: workerId,
                metadata: {
                    minutesLate,
                    location: job.location,
                    distanceMeters: geo.distanceMeters,
                    flagged: assignment.checkInFlagged,
                    accuracy: workerCoords?.accuracy ?? null,
                    ...(syncedOffline ? { offlineSync: true, syncedAt: now.toISOString() } : {}),
                },
            });
            break;
        }
        case "completed": {
            if (assignment.status !== "in-progress") {
                throw new BadRequestError("You must start the job before completing it.");
            }
            if (!assignment.checkedInAt) {
                throw new BadRequestError("No check-in recorded for this shift.");
            }

            const openBreak = assignment.breaks?.find(b => !b.endedAt);
            if (openBreak) openBreak.endedAt = effectiveNow;

            // ── location ─────────────────────────────────────────────────
            const location = req.body?.location ?? {};
            const rawLat = location?.lat;
            const rawLng = location?.lng;
            const rawAccuracy = location?.accuracy;

            const lat = typeof rawLat === "number" && Number.isFinite(rawLat) ? rawLat : undefined;
            const lng = typeof rawLng === "number" && Number.isFinite(rawLng) ? rawLng : undefined;
            const accuracy =
                typeof rawAccuracy === "number" && Number.isFinite(rawAccuracy) ? rawAccuracy : undefined;

            const workerCoords: { lat: number; lng: number; accuracy?: number } | null =
                lat != null && lng != null
                    ? {
                        lat,
                        lng,
                        ...(accuracy !== undefined ? { accuracy } : {}),
                    }
                    : null;

            if (workerCoords) {
                assignment.checkOutLocation = workerCoords;
            }

            const jobCoords =
                job.coordinates &&
                    typeof job.coordinates.lat === "number" &&
                    Number.isFinite(job.coordinates.lat) &&
                    typeof job.coordinates.lng === "number" &&
                    Number.isFinite(job.coordinates.lng)
                    ? {
                        lat: job.coordinates.lat,
                        lng: job.coordinates.lng,
                    }
                    : null;

            const geo = checkGeofence({
                jobCoords,
                workerCoords,
                radiusMeters: job.geofenceRadiusMeters ?? company?.defaultGeofenceRadiusMeters ?? 150,
            });

            assignment.checkedOutAt = effectiveNow;
            assignment.completedAt = effectiveNow;
            assignment.checkOutSyncedOffline = syncedOffline;
            assignment.status = "completed";

            const grossMinutes = Math.round(
                (effectiveNow.getTime() - new Date(assignment.checkedInAt).getTime()) / 60_000
            );
            const breakMinutes = [...(assignment.breaks ?? [])].reduce(
                (sum, b) =>
                    b.endedAt
                        ? sum + Math.round(
                            (new Date(b.endedAt).getTime() - new Date(b.startedAt!).getTime()) / 60_000
                        )
                        : sum,
                0
            );
            const workedMinutes = Math.max(0, grossMinutes - breakMinutes);

            // ── overtime review ─────────────────────────────────────────
            // actualMinutes is the record of what really happened.
            // approvedMinutes is what payroll pays — capped at the scheduled
            // amount whenever the overrun is big enough to need a manager's
            // sign-off, so a forgotten clock-out (or a genuinely long shift)
            // never bills/pays automatically. Only a manager's own decision
            // (reviewAssignmentOvertime's approve/reject/adjust) raises it
            // back up. Every other consumer of approvedMinutes — client
            // billing eligibility, payroll/profitability reports — trusts
            // that this is already the safe figure; it must never just be
            // the raw worked time while overtimeStatus is still "pending".
            const rawReason = req.body?.clockOutReason;
            const allowedReasons = ["on_time", "job_took_longer", "manager_asked_to_stay", "other"];
            const clockOutReason = allowedReasons.includes(rawReason) ? rawReason : undefined;
            const clockOutNote = typeof req.body?.clockOutNote === "string" ? req.body.clockOutNote.trim() : "";

            const overtimeThreshold = company?.lateClockOutThresholdMinutes ?? 15;
            const overtimeMinutes = Math.max(0, workedMinutes - job.minutes);
            const requiresReview = overtimeMinutes > overtimeThreshold;

            assignment.actualMinutes = workedMinutes;
            assignment.overtimeMinutes = overtimeMinutes;
            assignment.approvedMinutes = requiresReview
                ? Math.max(0, workedMinutes - overtimeMinutes)
                : workedMinutes;
            assignment.overtimeStatus = requiresReview ? "pending" : "none";
            assignment.overtimeReminderSentAt = null;
            if (clockOutReason) assignment.clockOutReason = clockOutReason as any;
            if (clockOutNote) assignment.clockOutNote = clockOutNote;

            if (requiresReview) {
                notifyManagerOfOvertime(overtimeMinutes).catch(err =>
                    console.error(`Failed to notify manager of overtime for assignment ${assignment._id}:`, err)
                );
            }

            await logActivity({
                job: assignment.job,
                jobDate: job.date,
                assignment: assignment._id,
                worker: assignment.worker,
                type: "assignment_checked_out",
                actor: workerId,
                metadata: {
                    workedMinutes,
                    breakMinutes,
                    breakCount: (assignment.breaks ?? []).length,
                    scheduledMinutes: job.minutes,
                    // Positive = left early, negative = stayed late
                    minutesEarly: Math.round((scheduledEnd.getTime() - effectiveNow.getTime()) / 60_000),
                    distanceMeters: geo.distanceMeters,
                    flagged: geo.flagged,
                    accuracy: workerCoords?.accuracy ?? null,
                    overtimeMinutes,
                    overtimeStatus: assignment.overtimeStatus,
                    ...(syncedOffline ? { offlineSync: true, syncedAt: now.toISOString() } : {}),
                },
            });

            if (requiresReview) {
                await logActivity({
                    job: assignment.job,
                    jobDate: job.date,
                    assignment: assignment._id,
                    worker: assignment.worker,
                    type: "assignment_overtime_flagged",
                    actor: workerId,
                    metadata: { overtimeMinutes, clockOutReason, clockOutNote },
                });
            }
            break;
        }
    }

    await assignment.save();

    // Only a transition to one of the terminal statuses can possibly finish
    // off the whole job — no point checking on every accept/start.
    if (status === "completed" || status === "declined" || status === "cancelled") {
        await maybeCompleteJob(assignment.job).catch(err =>
            console.error(`Failed to check job completion for job ${assignment.job}:`, err)
        );
    }

    res.status(StatusCodes.OK).json({
        success: true,
        message: `Job ${status} successfully.`,
        assignment,
        ...(status === "in-progress" && previousAssignmentClosed ? { previousAssignmentClosed: true } : {}),
    });
};

// Worker-facing: every shift of theirs that ever had overtime flagged,
// across all three outcomes — still pending, approved, or rejected — so
// there's somewhere to actually see a review's result instead of just
// getting (or missing) the one-off notification for it. Optional `status`
// narrows to one outcome; omitted/"all" returns every one, newest first.
export const getMyOvertime: MiddlewareFn = async (req, res) => {
    const workerId = new mongoose.Types.ObjectId(req.user.user_id);
    const { status } = req.query;

    const match: Record<string, any> = {
        worker: workerId,
        isDeleted: false,
        overtimeStatus: { $ne: "none" },
    };
    if (status && status !== "all" && ["pending", "approved", "rejected"].includes(status as string)) {
        match.overtimeStatus = status;
    }

    const assignments = await JobAssignment.find(match)
        .sort({ overtimeReviewedAt: -1, checkedOutAt: -1 })
        .limit(200)
        .populate("job", "title date location")
        .lean();

    const items = assignments
        .filter(a => a.job)
        .map(a => ({
            assignmentId: a._id,
            job: a.job,
            actualMinutes: a.actualMinutes ?? 0,
            approvedMinutes: a.approvedMinutes ?? 0,
            overtimeMinutes: a.overtimeMinutes ?? 0,
            overtimeStatus: a.overtimeStatus,
            overtimeReviewedAt: a.overtimeReviewedAt ?? null,
            managerNotes: a.managerNotes || null,
            checkedOutAt: a.checkedOutAt ?? null,
            clockOutReason: a.clockOutReason ?? null,
        }));

    res.status(StatusCodes.OK).json({ success: true, items });
};

// Manager-facing: approve, reject, or manually adjust a shift's flagged
// overtime. Only assignments this manager's own company owns can be
// reviewed, and only ones actually awaiting review.
export const reviewAssignmentOvertime: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const { decision, approvedMinutes: overrideMinutes, managerNotes, checkedOutAt: rawCorrectedCheckedOutAt } = req.body;

    const allowedDecisions = ["approve", "reject", "adjust", "correct_finish_time"];
    if (!allowedDecisions.includes(decision)) {
        throw new BadRequestError("decision must be 'approve', 'reject', 'adjust', or 'correct_finish_time'.");
    }

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        company: req.user.company_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");

    if (assignment.overtimeStatus !== "pending") {
        throw new BadRequestError(
            `This assignment has no overtime awaiting review (status: ${assignment.overtimeStatus}).`
        );
    }

    // A manager correcting the recorded finish time is a separate action
    // from approving/rejecting/adjusting pay (see resolveAssignmentBreak
    // below for the break side of this) — neither a forced close's buffer
    // deadline nor a back-to-back discovery's provisional scheduled-end
    // (closeAssignmentAutomatically.ts) is ever verified fact, and today's
    // adjust/approve/reject only ever touched approvedMinutes, never
    // checkedOutAt itself, leaving the audit record wrong indefinitely even
    // after the pay figure was "fixed." Works for any pending assignment,
    // not just auto-closed ones — any recorded time could warrant correcting.
    if (decision === "correct_finish_time") {
        const correctedCheckedOutAt = new Date(rawCorrectedCheckedOutAt);
        if (Number.isNaN(correctedCheckedOutAt.getTime())) {
            throw new BadRequestError("checkedOutAt must be a valid date.");
        }
        if (!assignment.checkedInAt || correctedCheckedOutAt < assignment.checkedInAt) {
            throw new BadRequestError("checkedOutAt cannot be before the recorded check-in time.");
        }
        if (typeof managerNotes !== "string" || managerNotes.trim().length === 0) {
            throw new BadRequestError("A reason is required to correct the finish time.");
        }

        const job = await jobModel.findById(assignment.job).select("minutes").lean();
        if (!job) throw new NotFoundError("Job not found.");

        const previousCheckedOutAt = assignment.checkedOutAt;
        const { actualMinutes, overtimeMinutes } = computeWorkedMinutes(
            assignment.checkedInAt, correctedCheckedOutAt, assignment.breaks, job.minutes
        );

        assignment.checkedOutAt = correctedCheckedOutAt;
        assignment.completedAt = correctedCheckedOutAt;
        assignment.actualMinutes = actualMinutes;
        assignment.overtimeMinutes = overtimeMinutes;
        assignment.managerNotes = managerNotes.trim();
        await assignment.save();

        await logActivity({
            job: assignment.job,
            assignment: assignment._id,
            worker: assignment.worker,
            type: "assignment_clock_out_corrected",
            actor: req.user.user_id,
            metadata: { previousCheckedOutAt, correctedCheckedOutAt, reason: managerNotes.trim() },
        });

        res.status(StatusCodes.OK).json({ success: true, message: "Finish time corrected.", assignment });
        return;
    }

    // Approving, rejecting, or adjusting pay is blocked while an open break
    // is still unresolved — detecting it (closeAssignmentAutomatically.ts)
    // isn't enough on its own; see resolveAssignmentBreak below.
    if (assignment.breaks?.some(b => b.startedAt && !b.endedAt)) {
        throw new BadRequestError("Resolve the unfinished break before approving this timesheet.");
    }

    if (decision === "adjust") {
        if (typeof overrideMinutes !== "number" || !Number.isFinite(overrideMinutes) || overrideMinutes < 0) {
            throw new BadRequestError("approvedMinutes must be a non-negative number for 'adjust'.");
        }
        assignment.approvedMinutes = Math.round(overrideMinutes);
        assignment.overtimeStatus = "approved";
    } else if (decision === "approve") {
        assignment.approvedMinutes = assignment.actualMinutes ?? assignment.approvedMinutes;
        assignment.overtimeStatus = "approved";
    } else {
        assignment.approvedMinutes = Math.max(0, (assignment.actualMinutes ?? 0) - (assignment.overtimeMinutes ?? 0));
        assignment.overtimeStatus = "rejected";
    }

    if (typeof managerNotes === "string") {
        assignment.managerNotes = managerNotes.trim();
    }

    assignment.overtimeReviewedBy = new mongoose.Types.ObjectId(req.user.user_id);
    assignment.overtimeReviewedAt = new Date();

    await assignment.save();

    await logActivity({
        job: assignment.job,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_overtime_reviewed",
        actor: req.user.user_id,
        metadata: {
            decision,
            approvedMinutes: assignment.approvedMinutes,
            overtimeMinutes: assignment.overtimeMinutes,
        },
    });

    // Fire-and-forget, same as every other worker-facing notification in
    // this file — the whole point of this notification is fixing the gap
    // where a worker had no way to find out their overtime was reviewed at
    // all, so it fires unconditionally rather than gated by shouldNotify
    // (same precedent as the newly-assigned-shift emails in jobController.ts).
    (async () => {
        const [worker, job, notifyingCompany] = await Promise.all([
            userModel.findById(assignment.worker).select("fullname email").lean(),
            jobModel.findById(assignment.job).select("title date").lean(),
            Company.findById(req.user.company_id).select("name emailSettings").lean(),
        ]);
        if (!worker || !job) return;

        const verb = decision === "reject" ? "declined" : "approved";
        const title = `Overtime ${verb}`;
        const body = `${job.title} (${dayjs(job.date).tz(TZ).format("ddd D MMM")}) — your overtime was ${verb}.`;

        await Promise.all([
            notifyUser({
                userId: worker._id.toString(),
                companyId: req.user.company_id,
                event: "overtime_reviewed",
                title,
                body,
                link: "/worker/profile/overtime",
            }),
            sendPushToUser(worker._id.toString(), { title, body, tag: `overtime-reviewed-${assignment._id}`, url: "/worker/profile/overtime" }),
            sendExpoPushToUser(worker._id.toString(), { title, body, tag: `overtime-reviewed-${assignment._id}`, url: "/worker/profile/overtime" }),
            sendOvertimeReviewed({
                worker: { email: worker.email, fullname: worker.fullname },
                job: { title: job.title, date: job.date },
                decision,
                approvedMinutes: assignment.approvedMinutes ?? 0,
                managerNotes: assignment.managerNotes || undefined,
                company: notifyingCompany ?? { name: "OnClockly" },
            }),
        ]);
    })().catch(err => console.error(`Failed to send overtime-reviewed notification for assignment ${assignment._id}:`, err));

    // The job may already be Job.status "completed" from when every
    // assignment first went terminal — this assignment's overtimeStatus
    // was still "pending" at that point, which holds back the client's
    // completion notification until here. Safe to call unconditionally on
    // every decision (approve/reject/adjust alike): maybeCompleteJob no-ops
    // if another assignment on the same job is still pending review.
    await maybeCompleteJob(assignment.job).catch(err =>
        console.error(`Failed to check job completion after overtime review for job ${assignment.job}:`, err)
    );

    res.status(StatusCodes.OK).json({
        success: true,
        message: `Overtime ${decision}d.`,
        assignment,
    });
};

// Manager-facing: resolve the one open break on an assignment still
// awaiting review — either supply the real end time, or mark it as never
// having happened. A worker can only ever have one open break at a time
// (startWorkerBreak above already blocks starting a second while one is
// open), so there is never more than one to resolve. Detecting an open
// break at auto-close (closeAssignmentAutomatically.ts) isn't sufficient on
// its own — this is what lets a manager actually fix it, and
// reviewAssignmentOvertime's approve/reject/adjust above refuses to run
// until they do.
export const resolveAssignmentBreak: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const { endedAt: rawEndedAt, cancelled, managerNotes } = req.body ?? {};

    const hasEndedAt = rawEndedAt !== undefined && rawEndedAt !== null;
    const hasCancelled = cancelled === true;
    if (hasEndedAt === hasCancelled) {
        throw new BadRequestError("Provide exactly one of endedAt or cancelled.");
    }
    if (typeof managerNotes !== "string" || managerNotes.trim().length === 0) {
        throw new BadRequestError("A reason is required.");
    }

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        company: req.user.company_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");

    if (assignment.overtimeStatus !== "pending") {
        throw new BadRequestError(
            `This assignment has no review awaiting resolution (status: ${assignment.overtimeStatus}).`
        );
    }
    if (!assignment.checkedOutAt) {
        throw new BadRequestError("This assignment has no recorded finish time yet.");
    }

    const openBreak = assignment.breaks?.find(b => b.startedAt && !b.endedAt);
    if (!openBreak) {
        throw new BadRequestError("This assignment has no unfinished break.");
    }

    const previousBreak = { startedAt: openBreak.startedAt, endedAt: openBreak.endedAt ?? null };
    let correctedEndedAt: Date;
    if (hasCancelled) {
        // Never happened — zero-duration, not deleted, so the audit trail
        // still shows a break was started here and then voided.
        correctedEndedAt = new Date(openBreak.startedAt!);
    } else {
        correctedEndedAt = new Date(rawEndedAt);
        if (Number.isNaN(correctedEndedAt.getTime())) {
            throw new BadRequestError("endedAt must be a valid date.");
        }
        if (correctedEndedAt < openBreak.startedAt! || correctedEndedAt > assignment.checkedOutAt) {
            throw new BadRequestError("endedAt must fall between the break's start and the assignment's recorded finish.");
        }
    }
    openBreak.endedAt = correctedEndedAt;

    const job = await jobModel.findById(assignment.job).select("minutes").lean();
    if (!job) throw new NotFoundError("Job not found.");

    const { actualMinutes, overtimeMinutes } = computeWorkedMinutes(
        assignment.checkedInAt!, assignment.checkedOutAt, assignment.breaks, job.minutes
    );
    assignment.actualMinutes = actualMinutes;
    assignment.overtimeMinutes = overtimeMinutes;
    assignment.managerNotes = managerNotes.trim();
    await assignment.save();

    await logActivity({
        job: assignment.job,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_break_corrected",
        actor: req.user.user_id,
        metadata: {
            previousBreak,
            correctedBreak: { startedAt: previousBreak.startedAt, endedAt: correctedEndedAt },
            cancelled: hasCancelled,
            reason: managerNotes.trim(),
        },
    });

    res.status(StatusCodes.OK).json({ success: true, message: "Break resolved.", assignment });
};

// Manager-facing: record hours worked for a shift the worker never clocked
// (phone died, forgot to clock in/out) or correct one that clocked
// incorrectly. Sets checkedInAt/checkedOutAt (synthesized from the
// scheduled start when the worker never checked in at all, preserved as-is
// when they did) so this assignment reads identically to a normal
// completed shift everywhere else in the app — timesheets, invoicing,
// dashboard stats — none of those needed to change to support this.
export const manuallyAdjustAssignment: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const { hoursWorked, reason, workDate } = req.body ?? {};

    if (typeof hoursWorked !== "number" || !Number.isFinite(hoursWorked) || hoursWorked <= 0 || hoursWorked > 24) {
        throw new BadRequestError("hoursWorked must be a number between 0 and 24.");
    }
    if (typeof reason !== "string" || reason.trim().length === 0) {
        throw new BadRequestError("A reason is required.");
    }

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        company: req.user.company_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");
    if (["cancelled", "declined"].includes(assignment.status)) {
        throw new BadRequestError(`Cannot record hours for a ${assignment.status} assignment.`);
    }

    const job = await jobModel.findById(assignment.job).select("date startTime minutes");
    if (!job) throw new NotFoundError("Job not found.");

    const company = await Company.findById(req.user.company_id).select("timezone");
    const tz = company?.timezone ?? TZ;

    // Preserve a real checkedInAt if one exists (worker clocked in, then
    // their phone died before clocking out) — only synthesize one from the
    // job's schedule when there's truly no clock data at all.
    const checkedInAt = assignment.checkedInAt
        ?? scheduledStartOf({ date: workDate ?? job.date, startTime: job.startTime }, tz);
    const minutes = Math.round(hoursWorked * 60);
    const checkedOutAt = new Date(checkedInAt.getTime() + minutes * 60_000);

    const before = {
        status: assignment.status,
        approvedMinutes: assignment.approvedMinutes,
    };

    assignment.checkedInAt = checkedInAt;
    assignment.checkedOutAt = checkedOutAt;
    assignment.completedAt = checkedOutAt;
    assignment.status = "completed";
    assignment.actualMinutes = minutes;
    assignment.approvedMinutes = minutes;
    assignment.overtimeMinutes = Math.max(0, minutes - job.minutes);
    // No separate overtime review needed — a manager already chose this
    // exact number directly, that IS the review.
    assignment.overtimeStatus = "none";
    assignment.manuallyAdjusted = true;
    assignment.adjustedBy = new mongoose.Types.ObjectId(req.user.user_id);
    assignment.adjustedAt = new Date();
    assignment.adjustmentReason = reason.trim();

    // Recording hours on a missed shift is the review — close it so the
    // worker stops seeing "Request review" and it leaves the Approvals queue.
    const missedBefore = assignment.missedShiftReviewStatus ?? "none";
    const missedResolution = resolveMissedShiftOnManualAdjust(assignment, {
        actor: String(req.user.user_id),
        reason: assignment.adjustmentReason,
        startTime: dayjs(checkedInAt).tz(tz).format("HH:mm"),
        endTime: dayjs(checkedOutAt).tz(tz).format("HH:mm"),
    });
    if (missedResolution) {
        assignment.set({
            ...missedResolution,
            missedShiftReviewedBy: new mongoose.Types.ObjectId(missedResolution.missedShiftReviewedBy),
        });
    }

    await assignment.save();

    await logActivity({
        job: assignment.job,
        jobDate: job.date,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_manually_adjusted",
        actor: req.user.user_id,
        changes: [
            { field: "status", from: before.status, to: assignment.status },
            { field: "approvedMinutes", from: before.approvedMinutes, to: assignment.approvedMinutes },
            ...(missedResolution ? [{ field: "missedShiftReviewStatus", from: missedBefore, to: "approved" }] : []),
        ],
        metadata: { hoursWorked, reason: assignment.adjustmentReason },
    });

    await maybeCompleteJob(assignment.job).catch(err =>
        console.error(`Failed to auto-complete job after manual adjustment for assignment ${assignment._id}:`, err)
    );

    res.status(StatusCodes.OK).json({
        success: true,
        message: "Hours recorded.",
        assignment,
    });
};

// Sets or clears one worker's custom pay rate on an existing job, without
// resending the whole roster through updateJob — the Time Logs card's own
// per-row action. `payRate: null` reverts the worker to the job's default
// (mirrors "Use default" in the create-job wizard's WorkerPayRates).
//
// Gated the same way updateJob gates roster pay edits: only while the
// assignment hasn't started (pending/accepted) and the job itself isn't
// locked — pay on a shift in progress, done, cancelled, or already
// invoiced is payroll history, not something an edit should rewrite.
export const updateAssignmentPayRate: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const { payRate, reason } = req.body ?? {};

    if (payRate !== null && (typeof payRate !== "number" || !Number.isFinite(payRate) || payRate < 0)) {
        throw new BadRequestError("payRate must be a number of 0 or more, or null to use the job's default.");
    }

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        company: req.user.company_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");
    if (!["pending", "accepted"].includes(assignment.status)) {
        throw new BadRequestError(`Cannot change the pay rate for a ${assignment.status} assignment — pay on a shift in progress or done is payroll history.`);
    }

    const job = await jobModel.findById(assignment.job).select("date status billingStatus payRate");
    if (!job) throw new NotFoundError("Job not found.");

    const payEditable = job.status === "draft" || !(
        toUtcDay(job.date) < toUtcDay(new Date()) ||
        job.status === "completed" || job.status === "cancelled" || job.billingStatus === "invoiced"
    );
    if (!payEditable) {
        throw new BadRequestError("This job's pay rates can no longer be edited.");
    }

    const before = { payRate: assignment.payRate, payRateIsCustom: assignment.payRateIsCustom };
    const next = assignmentPay(job.payRate, payRate === null ? undefined : payRate);
    assignment.payRate = next.payRate;
    assignment.payRateIsCustom = next.payRateIsCustom;
    await assignment.save();

    await logActivity({
        job: assignment.job,
        jobDate: job.date,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_pay_rate_changed",
        actor: req.user.user_id,
        changes: [
            { field: "payRate", from: before.payRate, to: assignment.payRate },
            { field: "payRateIsCustom", from: !!before.payRateIsCustom, to: assignment.payRateIsCustom },
        ],
        metadata: typeof reason === "string" && reason.trim() ? { reason: reason.trim() } : undefined,
    });

    res.status(StatusCodes.OK).json({
        success: true,
        message: "Pay rate updated.",
        assignment,
    });
};

const MISSED_SHIFT_REASONS = ["phone_died", "no_signal", "forgot_to_clock_in", "other"];
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesSinceMidnight = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
};

// Worker-facing: self-report hours for a shift markMissedShifts.ts already
// flagged as missed (never clocked in at all). Distinct from
// manuallyAdjustAssignment above — that's a MANAGER directly recording
// hours; this is the worker asking for review, which still needs a
// manager's approve/decline (reviewMissedShiftRequest below) before any
// time lands on the assignment. Resubmission after a decline is allowed,
// same deadline, matching the design's "Send a new request" / "Declined"
// screen.
export const requestMissedShiftReview: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const { startTime, endTime, reason, note } = req.body ?? {};

    if (!MISSED_SHIFT_REASONS.includes(reason)) {
        throw new BadRequestError(`reason must be one of: ${MISSED_SHIFT_REASONS.join(", ")}.`);
    }
    if (typeof startTime !== "string" || !TIME_PATTERN.test(startTime)) {
        throw new BadRequestError("startTime must be in HH:mm format.");
    }
    if (typeof endTime !== "string" || !TIME_PATTERN.test(endTime)) {
        throw new BadRequestError("endTime must be in HH:mm format.");
    }

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        worker: req.user.user_id,
        company: req.user.company_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");
    if (!assignment.missedShiftDetectedAt) {
        throw new BadRequestError("This shift hasn't been flagged as missed.");
    }
    if (!["none", "declined"].includes(assignment.missedShiftReviewStatus ?? "none")) {
        throw new BadRequestError(`This request is already ${assignment.missedShiftReviewStatus}.`);
    }
    const now = new Date();
    if (!assignment.missedShiftReviewDeadline || now > assignment.missedShiftReviewDeadline) {
        throw new BadRequestError("The review window for this shift has closed.");
    }

    const job = await jobModel.findById(assignment.job).select("title date startTime endTime createdBy company");
    if (!job) throw new NotFoundError("Job not found.");

    // Within the scheduled window only — matches the design's "must be
    // within 11:00–12:00" hint. A worker claiming hours outside the
    // scheduled shift needs manuallyAdjustAssignment from a manager, not
    // this self-service path.
    const schedStart = minutesSinceMidnight(job.startTime);
    const schedEnd = minutesSinceMidnight(job.endTime);
    const reqStart = minutesSinceMidnight(startTime);
    const reqEnd = minutesSinceMidnight(endTime);
    if (reqStart < schedStart || reqEnd > schedEnd || reqEnd <= reqStart) {
        throw new BadRequestError(`Requested hours must fall within the scheduled ${job.startTime}–${job.endTime} window.`);
    }

    assignment.missedShiftRequestedStartTime = startTime;
    assignment.missedShiftRequestedEndTime = endTime;
    assignment.missedShiftReason = reason;
    assignment.missedShiftNote = typeof note === "string" ? note.trim().slice(0, 1000) : "";
    assignment.missedShiftReviewStatus = "pending";
    assignment.missedShiftRequestedAt = now;
    // Clear any previous decline so the UI doesn't show stale review info
    // alongside the new pending request.
    assignment.missedShiftReviewedBy = undefined;
    assignment.missedShiftReviewedAt = undefined;
    assignment.missedShiftReviewNote = "";

    await assignment.save();

    await logActivity({
        job: assignment.job,
        jobDate: job.date,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_missed_shift_requested",
        actor: req.user.user_id,
        metadata: { startTime, endTime, reason },
    });

    const manager = await userModel.findById(job.createdBy).select("fullname");
    if (manager) {
        const canPush = await shouldNotify(manager._id.toString(), "missed_shift_review_requested", "push");
        const title = "Missed-shift review requested";
        const body = `A worker requested review for ${job.title} — they say they worked but couldn't clock in.`;
        const link = `/jobs/${job._id}`;
        await Promise.all([
            canPush
                ? sendPushToUser(manager._id.toString(), { title, body, tag: `missed-shift-request-${assignment._id}`, url: link })
                : Promise.resolve(),
            canPush
                ? sendExpoPushToUser(manager._id.toString(), { title, body, tag: `missed-shift-request-${assignment._id}`, url: link })
                : Promise.resolve(),
            notifyUser({ userId: manager._id.toString(), companyId: assignment.company, event: "missed_shift_review_requested", title, body, link }),
        ]);
    }

    res.status(StatusCodes.OK).json({ success: true, message: "Review requested.", assignment });
};

// Worker-facing: pull back a pending request, e.g. to correct a mistake
// before a manager looks at it. Goes back to "none" so the worker can
// resubmit (still bound by the same original deadline).
export const withdrawMissedShiftRequest: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        worker: req.user.user_id,
        company: req.user.company_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");
    if (assignment.missedShiftReviewStatus !== "pending") {
        throw new BadRequestError("There's no pending request to withdraw.");
    }

    assignment.missedShiftReviewStatus = "none";
    await assignment.save();

    await logActivity({
        job: assignment.job,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_missed_shift_withdrawn",
        actor: req.user.user_id,
    });

    res.status(StatusCodes.OK).json({ success: true, message: "Request withdrawn.", assignment });
};

// Manager-facing: approve or decline a worker's missed-shift review
// request. Approving synthesizes checkedInAt/checkedOutAt exactly like
// manuallyAdjustAssignment above (so every existing timesheet/invoicing/
// dashboard read path keeps working unchanged) and needs no further
// overtime review — the manager choosing these exact times IS the review,
// same precedent as manuallyAdjustAssignment's own overtimeStatus: "none".
// Declining leaves the assignment otherwise untouched so the worker can
// resubmit until missedShiftReviewDeadline.
export const reviewMissedShiftRequest: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const { decision, approvedStartTime, approvedEndTime, reviewNote } = req.body ?? {};

    if (!["approve", "decline"].includes(decision)) {
        throw new BadRequestError("decision must be 'approve' or 'decline'.");
    }

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        company: req.user.company_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");
    if (assignment.missedShiftReviewStatus !== "pending") {
        throw new BadRequestError(`This assignment has no missed-shift request awaiting review (status: ${assignment.missedShiftReviewStatus}).`);
    }

    const job = await jobModel.findById(assignment.job).select("title date startTime endTime minutes");
    if (!job) throw new NotFoundError("Job not found.");

    const company = await Company.findById(req.user.company_id).select("timezone");
    const tz = company?.timezone ?? TZ;

    if (decision === "approve") {
        const startTime = typeof approvedStartTime === "string" && TIME_PATTERN.test(approvedStartTime)
            ? approvedStartTime
            : assignment.missedShiftRequestedStartTime;
        const endTime = typeof approvedEndTime === "string" && TIME_PATTERN.test(approvedEndTime)
            ? approvedEndTime
            : assignment.missedShiftRequestedEndTime;
        if (!startTime || !endTime) throw new BadRequestError("No start/end time to approve.");

        const checkedInAt = scheduledStartOf({ date: job.date, startTime }, tz);
        const checkedOutAt = scheduledStartOf({ date: job.date, startTime: endTime }, tz);
        const minutes = Math.round((checkedOutAt.getTime() - checkedInAt.getTime()) / 60_000);
        if (minutes <= 0) throw new BadRequestError("approvedEndTime must be after approvedStartTime.");

        assignment.checkedInAt = checkedInAt;
        assignment.checkedOutAt = checkedOutAt;
        assignment.completedAt = checkedOutAt;
        assignment.status = "completed";
        assignment.actualMinutes = minutes;
        assignment.approvedMinutes = minutes;
        assignment.overtimeMinutes = Math.max(0, minutes - job.minutes);
        assignment.overtimeStatus = "none";
        assignment.manuallyAdjusted = true;
        assignment.missedShiftApprovedStartTime = startTime;
        assignment.missedShiftApprovedEndTime = endTime;
    }

    assignment.missedShiftReviewStatus = decision === "approve" ? "approved" : "declined";
    assignment.missedShiftReviewedBy = new mongoose.Types.ObjectId(req.user.user_id);
    assignment.missedShiftReviewedAt = new Date();
    assignment.missedShiftReviewNote = typeof reviewNote === "string" ? reviewNote.trim().slice(0, 1000) : "";

    await assignment.save();

    await logActivity({
        job: assignment.job,
        jobDate: job.date,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_missed_shift_reviewed",
        actor: req.user.user_id,
        metadata: {
            decision,
            approvedMinutes: assignment.approvedMinutes,
            reviewNote: assignment.missedShiftReviewNote,
        },
    });

    if (decision === "approve") {
        await maybeCompleteJob(assignment.job).catch(err =>
            console.error(`Failed to check job completion after missed-shift approval for job ${assignment.job}:`, err)
        );
    }

    const worker = await userModel.findById(assignment.worker).select("fullname");
    if (worker) {
        const canPush = await shouldNotify(worker._id.toString(), "missed_shift_reviewed", "push");
        const title = decision === "approve" ? "Hours approved" : "Request declined";
        const body = decision === "approve"
            ? `${job.title} — ${assignment.approvedMinutes}m recorded on your timesheet.`
            : `${job.title} — your missed-shift request was declined.`;
        const link = `/worker/jobs/${job._id}`;
        await Promise.all([
            canPush
                ? sendPushToUser(worker._id.toString(), { title, body, tag: `missed-shift-reviewed-${assignment._id}`, url: link })
                : Promise.resolve(),
            canPush
                ? sendExpoPushToUser(worker._id.toString(), { title, body, tag: `missed-shift-reviewed-${assignment._id}`, url: link })
                : Promise.resolve(),
            notifyUser({ userId: worker._id.toString(), companyId: assignment.company, event: "missed_shift_reviewed", title, body, link }),
        ]);
    }

    res.status(StatusCodes.OK).json({ success: true, message: `Request ${decision}d.`, assignment });
};

// Manager-facing: record that a scheduled worker never showed up at all —
// distinct from manuallyAdjustAssignment above (worker did the work but
// clock data is missing/wrong) and from the worker's own "cancelled"/
// "declined" self-service paths (this is the manager confirming after the
// fact that nobody did the work). Reuses the existing cancelled-assignment
// fields rather than a new top-level status — see JobAssignment.ts's
// cancellationType comment.
export const markAssignmentNoShow: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const { reason } = req.body ?? {};

    if (typeof reason !== "string" || reason.trim().length === 0) {
        throw new BadRequestError("A reason is required.");
    }

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        company: req.user.company_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");

    if (assignment.checkedInAt) {
        throw new BadRequestError("This worker already clocked in — use \"Record hours worked\" instead.");
    }
    if (["completed", "cancelled", "declined"].includes(assignment.status)) {
        throw new BadRequestError(`Cannot mark a ${assignment.status} assignment as a no-show.`);
    }

    const before = { status: assignment.status };

    assignment.status = "cancelled";
    assignment.cancelledAt = new Date();
    assignment.cancelledBy = new mongoose.Types.ObjectId(req.user.user_id);
    assignment.cancellationType = "no_show";
    assignment.cancellationReason = reason.trim();

    await assignment.save();

    const job = await jobModel.findById(assignment.job).select("date");

    await logActivity({
        job: assignment.job,
        jobDate: job?.date,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_no_show",
        actor: req.user.user_id,
        changes: [{ field: "status", from: before.status, to: assignment.status }],
        metadata: { reason: assignment.cancellationReason },
    });

    await maybeCompleteJob(assignment.job).catch(err =>
        console.error(`Failed to check job completion after no-show for assignment ${assignment._id}:`, err)
    );

    res.status(StatusCodes.OK).json({
        success: true,
        message: "Marked as no-show.",
        assignment,
    });
};

export const startWorkerBreak: MiddlewareFn = async (req, res) => {
    const { id } = req.params;

    const assignment = await JobAssignment.findOne({
        worker: req.user.user_id,
        job: id,
    });

    if (!assignment) {
        throw new NotFoundError("You are not assigned to this job.");
    }
    if (assignment.status !== "in-progress") {
        throw new BadRequestError("You can only take a break while the job is in progress.");
    }
    const openBreak = assignment.breaks?.find(b => !b.endedAt);
    if (openBreak) {
        throw new BadRequestError("You are already on a break.");
    }

    assignment.breaks?.push({ startedAt: new Date() });
    await assignment.save();

    await logActivity({
        job: assignment.job,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_break_started",
        actor: req.user.user_id,
    });

    res.status(StatusCodes.OK).json({
        success: true,
        message: "Break started.",
        assignment,
    });
};

export const endWorkerBreak: MiddlewareFn = async (req, res) => {
    const { id } = req.params;

    const assignment = await JobAssignment.findOne({
        worker: req.user.user_id,
        job: id,
    });

    if (!assignment) {
        throw new NotFoundError("You are not assigned to this job.");
    }

    const openBreak = assignment.breaks?.find(b => !b.endedAt);
    if (!openBreak) {
        throw new BadRequestError("You are not currently on a break.");
    }
    openBreak.endedAt = new Date();
    await assignment.save();

    await logActivity({
        job: assignment.job,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_break_ended",
        actor: req.user.user_id,
    });

    res.status(StatusCodes.OK).json({
        success: true,
        message: "Break ended.",
        assignment,
    });
};

/**
 * GET /workers/recurring-groups
 * Everything a worker needs to respond to recurring shifts in bulk: their
 * upcoming (not-yet-happened) assignments across every recurring job they're
 * on, grouped by series with pending/accepted/declined counts. Past shifts
 * belong on the normal jobs list, not this "respond in bulk" view.
 */
export const getRecurringAssignmentGroups: MiddlewareFn = async (req, res) => {
    const workerId = new mongoose.Types.ObjectId(req.user.user_id);
    const today = toUtcDay(new Date());

    const rows = await JobAssignment.aggregate([
        { $match: { worker: workerId, isDeleted: false, status: { $ne: "cancelled" } } },
        {
            $lookup: {
                from: "jobs",
                let: { jobId: "$job" },
                pipeline: [
                    {
                        $match: {
                            $expr: { $eq: ["$_id", "$$jobId"] },
                            isDeleted: false,
                            recurringJob: { $ne: null },
                            date: { $gte: today },
                            status: { $ne: "cancelled" },
                        },
                    },
                ],
                as: "job",
            },
        },
        { $unwind: "$job" },
        { $sort: { "job.date": 1 } },
        {
            $group: {
                _id: "$job.recurringJob",
                pendingCount: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
                acceptedCount: { $sum: { $cond: [{ $eq: ["$status", "accepted"] }, 1, 0] } },
                declinedCount: { $sum: { $cond: [{ $eq: ["$status", "declined"] }, 1, 0] } },
                shifts: {
                    $push: {
                        jobId: "$job._id",
                        assignmentId: "$_id",
                        date: "$job.date",
                        startTime: "$job.startTime",
                        endTime: "$job.endTime",
                        location: "$job.location",
                        status: "$status",
                    },
                },
            },
        },
    ]);

    if (!rows.length) {
        res.status(StatusCodes.OK).json({ success: true, groups: [] });
        return;
    }

    // Populate via the Mongoose model rather than a raw $lookup on the
    // collection name — avoids having to get RecurringJob's pluralized
    // collection name exactly right.
    const schedules = await recurringJobModel
        .find({ _id: { $in: rows.map(r => r._id) } })
        .populate({
            path: "templateJob",
            select: "title location client startTime endTime",
            populate: { path: "client", select: "name" },
        })
        .lean();
    const scheduleById = new Map(schedules.map(s => [s._id.toString(), s]));

    const groups = rows
        .map(r => {
            const schedule = scheduleById.get(r._id.toString());
            // Schedule was deleted/inaccessible since the assignment was
            // created — skip rather than surface a broken group.
            if (!schedule) return null;
            const template = schedule.templateJob as any;
            const shifts = r.shifts as any[];
            return {
                recurringJobId: r._id,
                title: template?.title ?? "Recurring shift",
                location: template?.location,
                client: template?.client,
                frequency: schedule.frequency,
                interval: schedule.interval,
                daysOfWeek: schedule.daysOfWeek,
                startTime: template?.startTime,
                endTime: template?.endTime,
                pendingCount: r.pendingCount,
                acceptedCount: r.acceptedCount,
                declinedCount: r.declinedCount,
                upcomingCount: shifts.length,
                nextShift: shifts.find(s => s.status === "pending" || s.status === "accepted") ?? null,
                shifts,
            };
        })
        .filter(Boolean);

    res.status(StatusCodes.OK).json({ success: true, groups });
};

// Fire-and-forget: the manager who owns a recurring schedule gets one
// summary notification when a worker responds to a whole series at once —
// same "one email, not N" rule as sendRecurringShiftAssigned on the
// worker-facing side. Gated by the manager's own notification preferences,
// reusing the existing job_accepted/job_declined events rather than adding
// new ones just for the bulk case.
async function notifyManagerOfSeriesResponse({
    recurringJobId,
    workerId,
    type,
    count,
    jobDates,
}: {
    recurringJobId: string;
    workerId: string;
    type: "accepted" | "declined";
    count: number;
    jobDates: Date[];
}) {
    if (!count) return;

    const [schedule, worker] = await Promise.all([
        recurringJobModel
            .findById(recurringJobId)
            .populate<{ createdBy: { _id: mongoose.Types.ObjectId; email: string } }>("createdBy", "email")
            .populate<{ templateJob: { title: string } }>("templateJob", "title")
            .lean(),
        userModel.findById(workerId).select("fullname").lean(),
    ]);
    if (!schedule || !worker) return;

    const manager = schedule.createdBy;
    if (!manager?.email) return;

    const managerId = manager._id.toString();
    const event = type === "accepted" ? "job_accepted" : "job_declined";
    const [canEmail, canPush] = await Promise.all([
        shouldNotify(managerId, event, "email"),
        shouldNotify(managerId, event, "push"),
    ]);

    const sortedDates = [...jobDates].sort((a, b) => a.getTime() - b.getTime());
    const jobTitle = schedule.templateJob?.title ?? "Recurring shift";
    const notificationTitle = type === "accepted" ? "Shifts accepted" : "Shifts declined";
    const body = `${worker.fullname} ${type} ${count} shift${count === 1 ? "" : "s"} on ${jobTitle}`;
    const link = `/jobs/recurring/recurring-job-detail/${recurringJobId}`;

    await Promise.all([
        canEmail
            ? sendRecurringSeriesResponse({
                manager: { email: manager.email },
                worker: { fullname: worker.fullname },
                job: { title: jobTitle },
                recurringJobId,
                type,
                count,
                firstDate: sortedDates[0],
                lastDate: sortedDates[sortedDates.length - 1],
                company: schedule.company,
            })
            : Promise.resolve(),
        canPush
            ? sendPushToUser(managerId, {
                title: notificationTitle,
                body,
                tag: `recurring-series-${recurringJobId}-${type}`,
                url: link,
            })
            : Promise.resolve(),
        canPush
            ? sendExpoPushToUser(managerId, {
                title: notificationTitle,
                body,
                tag: `recurring-series-${recurringJobId}-${type}`,
                url: link,
            })
            : Promise.resolve(),
        notifyUser({
            userId: managerId,
            companyId: schedule.company,
            event,
            title: notificationTitle,
            body,
            link,
        }),
    ]);
}

/**
 * PATCH /workers/recurring-jobs/:id/accept-all
 * Accepts every currently-pending assignment in a recurring series at once.
 * Re-checks what's actually pending right now rather than trusting a count
 * the frontend already had cached — another tab, an expired shift, or a
 * manager cancelling one in the meantime are all real races.
 */
export const acceptRecurringSeries: MiddlewareFn = async (req, res) => {
    const { id: recurringJobId } = req.params;
    const workerId = getReqUser(req).user_id;

    const futureJobs = await jobModel.find({
        recurringJob: recurringJobId,
        date: { $gte: new Date() },
        isDeleted: false,
        status: { $ne: "cancelled" },
    }).select("_id date").lean();
    const futureJobIds = futureJobs.map(j => j._id);

    const pendingAssignments = await JobAssignment.find({
        job: { $in: futureJobIds },
        worker: workerId,
        status: "pending",
        isDeleted: false,
    }).select("_id job").lean();

    if (!pendingAssignments.length) {
        res.status(StatusCodes.OK).json({ success: true, accepted: 0 });
        return;
    }

    await JobAssignment.updateMany(
        { _id: { $in: pendingAssignments.map(a => a._id) } },
        { status: "accepted", acceptedAt: new Date() }
    );

    const jobDateById = new Map(futureJobs.map(j => [j._id.toString(), j.date]));
    await logActivityMany(
        pendingAssignments.map(a => ({
            job: a.job,
            jobDate: jobDateById.get(a.job.toString()),
            assignment: a._id,
            worker: workerId,
            type: "assignment_accepted" as const,
            actor: workerId,
        }))
    );

    notifyManagerOfSeriesResponse({
        recurringJobId: String(recurringJobId),
        workerId: String(workerId),
        type: "accepted",
        count: pendingAssignments.length,
        jobDates: pendingAssignments.map(a => jobDateById.get(a.job.toString())).filter((d): d is Date => !!d),
    }).catch(err => console.error(`Failed to notify manager of bulk accept for recurring job ${recurringJobId}:`, err));

    res.status(StatusCodes.OK).json({ success: true, accepted: pendingAssignments.length });
};

/**
 * PATCH /workers/recurring-jobs/:id/decline-all
 * Counterpart to accept-all. Also pulls the worker out of the schedule's
 * defaultWorkers so future auto-generated occurrences stop including them —
 * accepting doesn't do the reverse; re-adding a worker to a schedule is a
 * manager decision, not implied by them accepting what's already there.
 */
export const declineRecurringSeries: MiddlewareFn = async (req, res) => {
    const { id: recurringJobId } = req.params;
    const workerId = getReqUser(req).user_id;

    await recurringJobModel.updateOne(
        { _id: recurringJobId },
        { $pull: { defaultWorkers: workerId } }
    );

    const futureJobs = await jobModel.find({
        recurringJob: recurringJobId,
        date: { $gte: new Date() },
        isDeleted: false,
    }).select("_id date").lean();
    const futureJobIds = futureJobs.map(j => j._id);

    const pendingAssignments = await JobAssignment.find({
        job: { $in: futureJobIds },
        worker: workerId,
        status: "pending",
        isDeleted: false,
    }).select("_id job").lean();

    if (pendingAssignments.length) {
        await JobAssignment.updateMany(
            { _id: { $in: pendingAssignments.map(a => a._id) } },
            { status: "declined", declinedAt: new Date() }
        );

        const jobDateById = new Map(futureJobs.map(j => [j._id.toString(), j.date]));
        await logActivityMany(
            pendingAssignments.map(a => ({
                job: a.job,
                jobDate: jobDateById.get(a.job.toString()),
                assignment: a._id,
                worker: workerId,
                type: "assignment_declined" as const,
                actor: workerId,
            }))
        );

        notifyManagerOfSeriesResponse({
            recurringJobId: String(recurringJobId),
            workerId: String(workerId),
            type: "declined",
            count: pendingAssignments.length,
            jobDates: pendingAssignments.map(a => jobDateById.get(a.job.toString())).filter((d): d is Date => !!d),
        }).catch(err => console.error(`Failed to notify manager of bulk decline for recurring job ${recurringJobId}:`, err));
    }

    res.status(StatusCodes.OK).json({ success: true, declined: pendingAssignments.length });
};
// Body is PushSubscription.toJSON() from the frontend's service worker
// registration — endpoint identifies the device, keys are what web-push
// needs to encrypt notifications for it.
export const savePushSubscription: MiddlewareFn = async (req, res) => {
    const { endpoint, keys } = req.body;

    if (!endpoint || !keys?.p256dh || !keys?.auth) {
        throw new BadRequestError("Invalid push subscription payload.");
    }

    // A browser profile previously signed in as a different account (a
    // different company, even) may still have this exact endpoint sitting
    // in ITS pushSubscriptions — this only ever added, never stole it away,
    // so that stale account kept receiving this device's notifications
    // indefinitely after logging out. One subscription can only mean one
    // currently-logged-in account on this device, so claim it exclusively.
    await userModel.updateMany(
        { _id: { $ne: req.user.user_id }, "pushSubscriptions.endpoint": endpoint },
        { $pull: { pushSubscriptions: { endpoint } } }
    );

    // The $ne guard makes this idempotent — re-subscribing the same device
    // (endpoint) won't create duplicate entries.
    await userModel.updateOne(
        { _id: req.user.user_id, "pushSubscriptions.endpoint": { $ne: endpoint } },
        { $push: { pushSubscriptions: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } } } }
    );

    res.status(StatusCodes.OK).json({ success: true });
};

// Body is { token } — the Expo push token from the mobile app's
// getExpoPushTokenAsync(). Companion to savePushSubscription, for the React
// Native app instead of browser Web Push.
export const saveExpoPushToken: MiddlewareFn = async (req, res) => {
    const { token } = req.body;

    if (!token || !Expo.isExpoPushToken(token)) {
        throw new BadRequestError("Invalid Expo push token.");
    }

    // Same reasoning as savePushSubscription just above — a different
    // account that was previously logged into this same physical device
    // (a different company, even) may still have this exact token sitting
    // in ITS expoPushTokens, and kept silently receiving this device's
    // notifications after logging out, since this only ever added the
    // token and never stole it away. A token can only meaningfully belong
    // to whichever account is currently logged in on this device.
    await userModel.updateMany(
        { _id: { $ne: req.user.user_id }, expoPushTokens: token },
        { $pull: { expoPushTokens: token } }
    );

    // $addToSet makes this idempotent — re-registering the same device
    // won't create duplicate entries.
    await userModel.updateOne(
        { _id: req.user.user_id },
        { $addToSet: { expoPushTokens: token } }
    );

    res.status(StatusCodes.OK).json({ success: true });
};

// Thin wrapper so there's one route for check-in but no duplicated business logic
export const checkInJob: MiddlewareFn = async (req, res) => {
    req.body.status = "in-progress";
    return updateWorkerJobStatus(req, res, () => { });
};

// GET /workers/open-shifts — published, openToClaims jobs this worker hasn't
// already claimed and that still have an unfilled slot, plus shifts other
// workers have offered up (see offerShiftGiveaway). A giveaway entry carries
// a `giveaway` field; the app takes it via takeShiftGiveaway instead of
// claimOpenShift.
export const getOpenShifts: MiddlewareFn = async (req, res) => {
    const companyId = req.user.company_id.toString();
    const workerId = req.user.user_id.toString();
    const today = toUtcDay(new Date());

    const liveJobMatch = {
        company: companyId,
        isDeleted: false,
        isTemplate: false,
        status: "published" as const,
        date: { $gte: today },
    };

    const [openJobs, offers] = await Promise.all([
        jobModel.find({ ...liveJobMatch, openToClaims: true })
            .populate("client", "name")
            .sort({ date: 1, startTime: 1 })
            .lean(),
        JobAssignment.find({
            company: companyId,
            isDeleted: false,
            status: "accepted",
            checkedInAt: null,
            giveawayOfferedAt: { $ne: null },
            giveawayTakenBy: null,
            worker: { $ne: workerId },
        })
            .select("job fullname giveawayNote giveawayOfferedAt")
            .sort({ giveawayOfferedAt: 1 })
            .lean(),
    ]);

    // One entry per job — the earliest offer wins.
    const offerByJob = new Map<string, (typeof offers)[number]>();
    for (const offer of offers) {
        if (!offerByJob.has(offer.job.toString())) offerByJob.set(offer.job.toString(), offer);
    }
    const giveawayJobs = offerByJob.size
        ? await jobModel.find({ ...liveJobMatch, _id: { $in: [...offerByJob.keys()] } })
            .populate("client", "name")
            .lean()
        : [];

    if (!openJobs.length && !giveawayJobs.length) {
        res.status(StatusCodes.OK).json({ success: true, jobs: [] });
        return;
    }

    const jobIds = [...openJobs, ...giveawayJobs].map(job => job._id);
    const [fillCounts, myAssignments] = await Promise.all([
        // How many slots are actually filled — a declined/cancelled
        // assignment never counted as staffing, so it's excluded here.
        JobAssignment.aggregate([
            { $match: { job: { $in: jobIds }, isDeleted: false, status: { $nin: ["declined", "cancelled"] } } },
            { $group: { _id: "$job", count: { $sum: 1 } } },
        ]),
        // Whether THIS worker has touched this job at all, any status —
        // must match claimOpenShift's own "already claimed" check exactly
        // (job+worker is a hard unique constraint there regardless of
        // status), or a job the worker previously declined/cancelled keeps
        // showing here as claimable and then always fails when they try.
        JobAssignment.find({ job: { $in: jobIds }, worker: workerId, isDeleted: false }).select("job").lean(),
    ]);
    const filledByJob = new Map(fillCounts.map(a => [a._id.toString(), a.count]));
    const claimedJobIds = new Set(myAssignments.map(a => a.job.toString()));

    // A job stays "open" only while it still has an unfilled slot and this
    // worker isn't already on it — claimed-out or already-claimed shifts
    // simply don't show up, rather than showing up disabled.
    const slotJobs = openJobs.filter(job => {
        const filled = filledByJob.get(job._id.toString()) ?? 0;
        return !claimedJobIds.has(job._id.toString()) && filled < (job.requiredWorkers ?? 1);
    });

    // A job with a genuinely free slot is shown as a plain open shift —
    // claiming that slot doesn't need to take anyone's offer.
    const slotJobIds = new Set(slotJobs.map(job => job._id.toString()));
    const offeredJobs = giveawayJobs
        .filter(job => !claimedJobIds.has(job._id.toString()) && !slotJobIds.has(job._id.toString()))
        .map(job => {
            const offer = offerByJob.get(job._id.toString())!;
            return {
                ...job,
                giveaway: {
                    assignmentId: offer._id,
                    offeredBy: offer.fullname,
                    note: offer.giveawayNote,
                    offeredAt: offer.giveawayOfferedAt,
                },
            };
        });

    const jobs = [...slotJobs, ...offeredJobs].sort(
        (a, b) => a.date.getTime() - b.date.getTime() || a.startTime.localeCompare(b.startTime)
    );

    res.status(StatusCodes.OK).json({ success: true, jobs });
};

// POST /workers/open-shifts/:jobId/claim
export const claimOpenShift: MiddlewareFn = async (req, res) => {
    const jobId = req.params.jobId as string;
    if (!mongoose.Types.ObjectId.isValid(jobId)) {
        throw new BadRequestError("Invalid job id.");
    }

    const companyId = req.user.company_id.toString();
    const workerId = req.user.user_id;
    const today = toUtcDay(new Date());

    const job = await jobModel.findOne({
        _id: jobId,
        company: companyId,
        isDeleted: false,
        isTemplate: false,
        status: "published",
        openToClaims: true,
        date: { $gte: today },
    }).lean();
    if (!job) throw new NotFoundError("This shift is no longer available to claim.");

    const existing = await JobAssignment.findOne({ job: jobId, worker: workerId, isDeleted: false });
    if (existing) throw new BadRequestError("You've already claimed this shift.");

    // Check-then-insert, not a transaction — claiming is a human-paced,
    // low-frequency action here, not a high-contention queue, and the
    // {job, worker} unique index still blocks the one race that actually
    // matters (the same worker double-claiming from two tabs).
    const activeCount = await JobAssignment.countDocuments({
        job: jobId,
        isDeleted: false,
        status: { $nin: ["declined", "cancelled"] },
    });
    if (activeCount >= (job.requiredWorkers ?? 1)) {
        throw new BadRequestError("This shift has just been filled by someone else.");
    }

    const worker = await userModel.findById(workerId).select("fullname email");
    if (!worker) throw new UnauthenticatedError("Login again.");

    const needsApproval = job.requiresApproval !== false;
    const now = new Date();

    let assignment;
    try {
        assignment = await JobAssignment.create({
            fullname: worker.fullname,
            job: job._id,
            worker: workerId,
            createdBy: workerId,
            company: companyId,
            status: needsApproval ? "pending" : "accepted",
            pendingApproval: needsApproval,
            // Same as a manager-made assignment (see jobController) — earnings
            // and labour-cost reports read the rate off the assignment.
            payRate: job.payRate ?? 0,
            ...(needsApproval ? {} : { acceptedAt: now }),
        });
    } catch (err: any) {
        if (err?.code === 11000) throw new BadRequestError("You've already claimed this shift.");
        throw err;
    }

    const manager = await userModel.findById(job.createdBy).select("email");
    if (manager?.email) {
        sendOpenShiftClaimNotice({
            managerEmail: manager.email,
            workerFullname: worker.fullname,
            job: {
                _id: job._id.toString(),
                title: job.title,
                date: job.date,
                startTime: job.startTime,
                endTime: job.endTime,
            },
            needsApproval,
            company: job.company,
        }).catch(err => console.error("Failed to send open-shift claim notice:", err));
    }

    await logActivity({
        job: job._id,
        jobDate: job.date,
        assignment: assignment._id,
        worker: workerId,
        type: "assignment_claimed",
        actor: workerId,
        metadata: { needsApproval },
    });

    res.status(StatusCodes.CREATED).json({ success: true, assignment, needsApproval });
};

// PATCH /workers/assignments/:assignmentId/claim-review — admin/manager only.
// Approves or declines a self-claim on a job whose requiresApproval is true.
export const reviewOpenShiftClaim: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const { approve } = req.body;
    if (typeof approve !== "boolean") {
        throw new BadRequestError("approve must be true or false.");
    }

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        isDeleted: false,
        pendingApproval: true,
    });
    if (!assignment) throw new NotFoundError("No pending claim found for this assignment.");

    // Belt-and-braces: pendingApproval should only ever be true while status
    // is still "pending" (nothing else should be able to move it forward
    // without clearing the flag — see updateWorkerJobStatus's own guards).
    // If that invariant is ever violated by some other path, refuse rather
    // than silently overwrite a shift the worker may have already started.
    if (assignment.status !== "pending" || assignment.checkedInAt) {
        throw new BadRequestError(
            "This claim is no longer awaiting approval — it's already moved on. Refresh and check its current status."
        );
    }

    const job = await jobModel.findOne({ _id: assignment.job, isDeleted: false });
    if (!job || job.company.toString() !== req.user.company_id.toString()) {
        throw new NotFoundError("No pending claim found for this assignment.");
    }

    const now = new Date();

    // A claim on another worker's offered shift — approving it hands the
    // shift over, so the giver comes off it. If the giver has already
    // clocked in, the handover can't happen anymore.
    const giver = assignment.giveawayFrom
        ? await JobAssignment.findOne({ _id: assignment.giveawayFrom, isDeleted: false })
        : null;
    if (approve && giver && (giver.status === "in-progress" || giver.status === "completed")) {
        throw new BadRequestError(
            `${giver.fullname} has already started this shift, so it can't be handed over. Decline this claim instead.`
        );
    }

    if (approve) {
        assignment.status = "accepted";
        assignment.acceptedAt = now;
    } else {
        assignment.status = "declined";
        assignment.declinedAt = now;
        assignment.cancellationReason = "Claim declined by manager";
    }
    assignment.pendingApproval = false;
    await assignment.save();

    if (giver) {
        if (approve && giver.status === "accepted") {
            giver.status = "cancelled";
            giver.cancelledAt = now;
            giver.cancelledBy = giver.worker;
            giver.cancellationType = "worker";
            giver.cancellationReason = `Given away to ${assignment.fullname}`;
            giver.giveawayOfferedAt = null;
            await giver.save();

            await logActivity({
                job: job._id,
                jobDate: job.date,
                assignment: giver._id,
                worker: giver.worker,
                type: "assignment_cancelled",
                actor: req.user.user_id,
                metadata: { givenAwayTo: assignment.fullname },
            });
            notifyWorkerAboutShift(
                giver.worker.toString(),
                job.company,
                job._id.toString(),
                "Your shift was handed over",
                `Your manager approved ${assignment.fullname} taking ${job.title}. You're no longer on this shift.`
            ).catch(err => console.error("Failed to notify giver of approved giveaway:", err));
        } else if (!approve) {
            // Put the offer back up for someone else.
            await JobAssignment.updateOne(
                { _id: giver._id, giveawayTakenBy: assignment._id },
                { giveawayTakenBy: null }
            );
        }
    }

    await logActivity({
        job: job._id,
        jobDate: job.date,
        assignment: assignment._id,
        worker: assignment.worker,
        type: approve ? "assignment_claim_approved" : "assignment_claim_declined",
        actor: req.user.user_id,
    });

    const worker = await userModel.findById(assignment.worker).select("fullname email");
    if (worker?.email) {
        sendClaimReviewResultEmail({
            email: worker.email,
            fullname: worker.fullname,
            job: {
                _id: job._id.toString(),
                title: job.title,
                date: job.date,
                startTime: job.startTime,
                endTime: job.endTime,
            },
            approved: approve,
            company: job.company,
        }).catch(err => console.error("Failed to send claim-review result email:", err));
    }

    notifyWorkerAboutShift(
        assignment.worker.toString(),
        job.company,
        job._id.toString(),
        approve ? "Claim approved" : "Claim declined",
        approve
            ? `You're on ${job.title} — ${dayjs(job.date).tz(TZ).format("ddd D MMM")}, ${job.startTime}.`
            : `Your manager declined your claim for ${job.title} on ${dayjs(job.date).tz(TZ).format("ddd D MMM")}.`
    ).catch(err => console.error("Failed to notify worker of claim review:", err));

    res.status(StatusCodes.OK).json({ success: true, assignment });
};

// GET /workers/claims — every open shift this worker has self-claimed, with
// where each claim ended up. A self-claim is the only kind of assignment the
// worker creates for themselves (createdBy === worker) — manager-made ones
// always carry the manager's id — so that's what identifies them here.
export const getMyClaims: MiddlewareFn = async (req, res) => {
    const workerId = new mongoose.Types.ObjectId(req.user.user_id);

    const assignments = await JobAssignment.find({
        worker: workerId,
        createdBy: workerId,
        isDeleted: false,
    })
        .populate({
            path: "job",
            match: { isDeleted: false },
            populate: { path: "client", select: "name" },
        })
        .sort({ createdAt: -1 })
        .limit(100)
        .lean();

    const claims = assignments
        // populate's match leaves job null for a soft-deleted job
        .filter(a => a.job)
        .map(a => {
            // pendingApproval → manager hasn't decided; declined → manager
            // said no (the worker can't "decline" their own claim);
            // cancelled by the worker while still pending → withdrawn.
            const claimStatus = a.pendingApproval
                ? "pending"
                : a.status === "declined"
                    ? "declined"
                    : a.status === "cancelled"
                        ? (a.cancellationType === "worker" && !a.acceptedAt ? "withdrawn" : "cancelled")
                        : "approved";

            return {
                _id: a._id,
                job: a.job,
                status: a.status,
                claimStatus,
                isGiveaway: !!a.giveawayFrom,
                claimedAt: a.createdAt,
                acceptedAt: a.acceptedAt,
                declinedAt: a.declinedAt,
                cancelledAt: a.cancelledAt,
                cancellationReason: a.cancellationReason,
            };
        });

    res.status(StatusCodes.OK).json({ success: true, claims });
};

// PATCH /workers/assignments/:assignmentId/withdraw-claim — the worker
// pulling their own claim before a manager has reviewed it. Once reviewed,
// the normal accept/cancel/release flow in updateWorkerJobStatus applies.
export const withdrawOpenShiftClaim: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const workerId = req.user.user_id;

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        worker: workerId,
        isDeleted: false,
        pendingApproval: true,
        status: "pending",
    });
    if (!assignment) {
        throw new NotFoundError("This claim is no longer awaiting approval — refresh to see its current status.");
    }

    const now = new Date();
    assignment.status = "cancelled";
    assignment.pendingApproval = false;
    assignment.cancelledAt = now;
    assignment.cancelledBy = workerId as any;
    assignment.cancellationType = "worker";
    assignment.cancellationReason = "Claim withdrawn by worker";
    await assignment.save();

    // Withdrawing a take on someone's offered shift puts the offer back up.
    if (assignment.giveawayFrom) {
        await JobAssignment.updateOne(
            { _id: assignment.giveawayFrom, giveawayTakenBy: assignment._id },
            { giveawayTakenBy: null }
        );
    }

    // Logged as a plain cancellation (flagged in metadata) rather than a new
    // activity type, so existing dashboards render it without changes.
    await logActivity({
        job: assignment.job,
        assignment: assignment._id,
        worker: assignment.worker,
        type: "assignment_cancelled",
        actor: workerId,
        metadata: { claimWithdrawn: true },
    });

    res.status(StatusCodes.OK).json({ success: true, assignment });
};

// Push + in-app notice to a single worker about a change to one of their
// shifts (giveaway taken/handed over, claim approved/declined).
// Gated on "job_assigned" — the closest existing preference to "something
// changed about which shifts are mine".
async function notifyWorkerAboutShift(userId: string, companyId: unknown, jobId: string, title: string, body: string) {
    const canPush = await shouldNotify(userId, "job_assigned", "push");
    await Promise.all([
        canPush
            ? sendExpoPushToUser(userId, { title, body, tag: `shift-update-${jobId}`, url: `/worker/jobs/${jobId}` })
            : Promise.resolve(),
        notifyUser({ userId, companyId, event: "job_assigned", title, body, link: `/worker/jobs/${jobId}` }),
    ]);
}

// PATCH /workers/assignments/:assignmentId/giveaway — offer an accepted
// shift to anyone else at the company. The worker stays on it (and
// responsible for it) until someone actually takes it.
export const offerShiftGiveaway: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 300) : "";

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        worker: req.user.user_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");
    if (assignment.status !== "accepted" || assignment.checkedInAt) {
        throw new BadRequestError("You can only offer a shift you've accepted but haven't started yet.");
    }
    if (assignment.giveawayOfferedAt) {
        throw new BadRequestError("This shift is already on offer.");
    }

    const job = await jobModel.findOne({ _id: assignment.job, isDeleted: false }).lean();
    if (!job) throw new NotFoundError("Job not found.");
    if (job.date < toUtcDay(new Date())) {
        throw new BadRequestError("This shift has already passed.");
    }
    await assertFeatureEnabledForCompany(job.company, "openShifts");

    assignment.giveawayOfferedAt = new Date();
    assignment.giveawayNote = note;
    await assignment.save();

    notifyEligibleWorkersOfOpenShift(job).catch(err =>
        console.error(`Failed to send open-shift notification(s) for giveaway on job ${job._id}:`, err)
    );

    res.status(StatusCodes.OK).json({ success: true, assignment });
};

// DELETE /workers/assignments/:assignmentId/giveaway — take an offer back.
// Not allowed once someone's take is waiting on a manager — that's the
// manager's call now (declining their claim puts the offer back up).
export const cancelShiftGiveaway: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        worker: req.user.user_id,
        isDeleted: false,
        giveawayOfferedAt: { $ne: null },
    });
    if (!assignment) throw new NotFoundError("This shift isn't on offer.");
    if (assignment.giveawayTakenBy) {
        throw new BadRequestError(
            "Someone has already asked to take this shift — it's waiting on your manager's approval."
        );
    }

    assignment.giveawayOfferedAt = null;
    assignment.giveawayNote = "";
    await assignment.save();

    res.status(StatusCodes.OK).json({ success: true, assignment });
};

// POST /workers/giveaways/:assignmentId/take — pick up a shift another
// worker has offered. Same approval rule as claiming an open shift: on a
// requiresApproval job this only creates a pending claim, and the handover
// happens when reviewOpenShiftClaim approves it.
export const takeShiftGiveaway: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const companyId = req.user.company_id.toString();
    const workerId = req.user.user_id;

    const original = await JobAssignment.findOne({
        _id: assignmentId,
        company: companyId,
        isDeleted: false,
        status: "accepted",
        checkedInAt: null,
        giveawayOfferedAt: { $ne: null },
        giveawayTakenBy: null,
    });
    if (!original) throw new NotFoundError("This shift is no longer up for grabs.");
    if (original.worker.toString() === workerId.toString()) {
        throw new BadRequestError("You can't take your own shift.");
    }

    const job = await jobModel.findOne({
        _id: original.job,
        company: companyId,
        isDeleted: false,
        isTemplate: false,
        status: "published",
        date: { $gte: toUtcDay(new Date()) },
    }).lean();
    if (!job) throw new NotFoundError("This shift is no longer up for grabs.");

    const existing = await JobAssignment.findOne({ job: job._id, worker: workerId, isDeleted: false });
    if (existing) throw new BadRequestError("You're already on this shift, or have claimed it before.");

    const taker = await userModel.findById(workerId).select("fullname email");
    if (!taker) throw new UnauthenticatedError("Login again.");

    const needsApproval = job.requiresApproval !== false;
    const now = new Date();

    let assignment;
    try {
        assignment = await JobAssignment.create({
            fullname: taker.fullname,
            job: job._id,
            worker: workerId,
            createdBy: workerId,
            company: companyId,
            status: needsApproval ? "pending" : "accepted",
            pendingApproval: needsApproval,
            // Same as a manager-made assignment (see jobController) — earnings
            // and labour-cost reports read the rate off the assignment.
            payRate: job.payRate ?? 0,
            giveawayFrom: original._id,
            ...(needsApproval ? {} : { acceptedAt: now }),
        });
    } catch (err: any) {
        if (err?.code === 11000) throw new BadRequestError("You're already on this shift, or have claimed it before.");
        throw err;
    }

    // Conditional update so two workers taking the same offer at once can't
    // both win — whoever loses has their just-created assignment removed.
    // (Hard delete, not isDeleted: the {job, worker} unique index would
    // otherwise block them from ever claiming this job again.)
    const reserved = await JobAssignment.findOneAndUpdate(
        { _id: original._id, status: "accepted", checkedInAt: null, giveawayOfferedAt: { $ne: null }, giveawayTakenBy: null },
        needsApproval
            ? { giveawayTakenBy: assignment._id }
            : {
                status: "cancelled",
                cancelledAt: now,
                cancelledBy: original.worker,
                cancellationType: "worker",
                cancellationReason: `Given away to ${taker.fullname}`,
                giveawayOfferedAt: null,
                giveawayTakenBy: assignment._id,
            },
        { new: true }
    );
    if (!reserved) {
        await JobAssignment.deleteOne({ _id: assignment._id });
        throw new BadRequestError("Someone else has just taken this shift.");
    }

    const jobId = job._id.toString();
    const dateLabel = dayjs(job.date).tz(TZ).format("ddd D MMM");

    notifyWorkerAboutShift(
        original.worker.toString(),
        companyId,
        jobId,
        needsApproval ? "Someone wants your shift" : "Your shift was taken",
        needsApproval
            ? `${taker.fullname} asked to take ${job.title} (${dateLabel}) — it's still yours until your manager approves.`
            : `${taker.fullname} took ${job.title} (${dateLabel}). You're no longer on this shift.`
    ).catch(err => console.error("Failed to notify giver of taken giveaway:", err));

    const manager = await userModel.findById(job.createdBy).select("email");
    if (manager?.email) {
        sendOpenShiftClaimNotice({
            managerEmail: manager.email,
            workerFullname: taker.fullname,
            job: {
                _id: jobId,
                title: job.title,
                date: job.date,
                startTime: job.startTime,
                endTime: job.endTime,
            },
            needsApproval,
            company: job.company,
        }).catch(err => console.error("Failed to send giveaway claim notice:", err));
    }

    await logActivity({
        job: job._id,
        jobDate: job.date,
        assignment: assignment._id,
        worker: workerId,
        type: "assignment_claimed",
        actor: workerId,
        metadata: { needsApproval, giveawayFrom: original._id, giveawayFromWorker: original.fullname },
    });
    if (!needsApproval) {
        await logActivity({
            job: job._id,
            jobDate: job.date,
            assignment: original._id,
            worker: original.worker,
            type: "assignment_cancelled",
            actor: workerId,
            metadata: { givenAwayTo: taker.fullname },
        });
    }

    res.status(StatusCodes.CREATED).json({ success: true, assignment, needsApproval });
};

// PATCH /workers/assignments/:assignmentId/note — the worker's own note on
// their own assignment (e.g. from the "shift complete" summary screen).
// Not restricted to completed shifts — a worker jotting something down
// mid-shift is fine too, only ownership is enforced.
export const updateAssignmentNote: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const note = typeof req.body.note === "string" ? req.body.note.trim() : "";

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        worker: req.user.user_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");

    assignment.workerNotes = note;
    await assignment.save();

    res.status(StatusCodes.OK).json({ success: true, workerNotes: assignment.workerNotes });
};

// POST /workers/me/request-deletion — this app has no in-app account
// creation (a company admin provisions every worker account via the web
// dashboard), so there's nothing for a worker to self-service delete here
// either. This gives them a real, documented path anyway: stamps a
// timestamp on their own record (visible to admins on the worker profile)
// and emails the company's owner/admins so a human actually sees the
// request and can deactivate/remove the account from the admin side.
export const requestAccountDeletion: MiddlewareFn = async (req, res) => {
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";

    const worker = await userModel.findById(req.user.user_id).select("fullname email company deletionRequestedAt");
    if (!worker) throw new UnauthenticatedError("user not logged in");

    worker.deletionRequestedAt = new Date();
    await worker.save();

    const admins = await userModel
        .find({ company: worker.company, role: { $in: ADMIN_LEVEL_ROLES }, isActive: true })
        .select("email");

    if (admins.length) {
        const html = `
          <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;max-width:480px;margin:0 auto;color:#0F172A;">
            <h2 style="font-size:18px;margin:0 0 12px;">Account deletion requested</h2>
            <p style="font-size:14px;line-height:1.5;">
              <strong>${worker.fullname}</strong> (${worker.email}) has asked for their OnClockly account to be deleted.
            </p>
            ${reason ? `<p style="font-size:14px;line-height:1.5;"><strong>Reason given:</strong> ${reason}</p>` : ""}
            <p style="font-size:14px;line-height:1.5;">
              You can deactivate or remove this worker from your Team page.
            </p>
          </div>
        `;
        await Promise.all(
            admins.map(admin =>
                sendMail({
                    to: admin.email,
                    subject: `Account deletion requested — ${worker.fullname}`,
                    text: `${worker.fullname} (${worker.email}) has asked for their OnClockly account to be deleted.${reason ? ` Reason: ${reason}` : ""} You can deactivate or remove them from your Team page.`,
                    html,
                }).catch(err => console.error(`Failed to send deletion-request email to ${admin.email}:`, err))
            )
        );
    }

    res.status(StatusCodes.OK).json({
        success: true,
        message: "Your request has been sent to your company admin.",
    });
};

// POST /workers/assignments/:assignmentId/photos — one photo per request
// (matches the file input's UX: pick a photo, it uploads, pick another).
// Appends rather than replaces, same $push pattern as uploadMyDocument.
export const uploadAssignmentPhoto: MiddlewareFn = async (req, res) => {
    const { assignmentId } = req.params;
    const file = (req as any).file;
    if (!file) throw new BadRequestError("Select a photo to upload.");

    const assignment = await JobAssignment.findOne({
        _id: assignmentId,
        worker: req.user.user_id,
        isDeleted: false,
    });
    if (!assignment) throw new NotFoundError("Assignment not found.");

    const uploaded = await uploadFileToCloudinary(file, `completion-photos/${req.user.company_id}/${assignmentId}`);

    assignment.completionPhotos.push({
        url: uploaded.url,
        publicId: uploaded.publicId,
        resourceType: uploaded.resourceType,
        filename: file.originalname,
        mimeType: file.mimetype,
    } as any);
    await assignment.save();

    res.status(StatusCodes.CREATED).json({ success: true, completionPhotos: assignment.completionPhotos });
};