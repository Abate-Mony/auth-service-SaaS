import { StatusCodes } from "http-status-codes";
import { BadRequestError, NotFoundError } from "../errors/customErrors.js";
import { MiddlewareFn } from "../interfaces/expresstype.js";
import jobModel from "../models/jobModel.js";
import userModel from "../models/userModel.js";
import WorkerAvailability from "../models/WorkerAvailability.js";
import dayjs from "../utils/dayjsSetup.js";
import mongoose from "mongoose";
import { getWorkforcePlanning } from "../services/workforcePlanning.service.js";
import { getAvailabilityForShift, isValidTime } from "../utils/availability.js";

const DAY_STATUSES = ["available", "unavailable", "hours"] as const;

// GET /availability/me — the worker's weekly pattern. Always returns all
// seven days (defaulting to "available"), whether or not they've saved one.
export const getMyAvailability: MiddlewareFn = async (req, res) => {
    const doc = await WorkerAvailability.findOne({ worker: req.user.user_id }).lean();

    const days = [1, 2, 3, 4, 5, 6, 7].map(day => {
        const saved = doc?.days?.find(d => d.day === day);
        return {
            day,
            status: saved?.status ?? "available",
            start: saved?.start ?? null,
            end: saved?.end ?? null,
        };
    });

    res.status(StatusCodes.OK).json({
        success: true,
        availability: { days, note: doc?.note ?? "", isSet: !!doc, updatedAt: doc?.updatedAt ?? null },
    });
};

// PUT /availability/me — replace the whole weekly pattern.
// Body: { days: [{ day: 1-7, status, start?, end? }], note? }
export const updateMyAvailability: MiddlewareFn = async (req, res) => {
    const { days, note } = req.body ?? {};
    if (!Array.isArray(days)) throw new BadRequestError("days must be an array.");

    const seen = new Set<number>();
    const cleaned = days.map((d: any) => {
        const day = Number(d?.day);
        if (!Number.isInteger(day) || day < 1 || day > 7) throw new BadRequestError("Each day must be 1 (Mon) to 7 (Sun).");
        if (seen.has(day)) throw new BadRequestError("Each day can only appear once.");
        seen.add(day);

        if (!DAY_STATUSES.includes(d?.status)) {
            throw new BadRequestError("status must be available, unavailable or hours.");
        }
        if (d.status !== "hours") return { day, status: d.status, start: null, end: null };

        if (!isValidTime(d.start) || !isValidTime(d.end)) {
            throw new BadRequestError("Hours need a start and end time (HH:mm).");
        }
        if (d.start >= d.end) throw new BadRequestError("End time must be after start time.");
        return { day, status: d.status, start: d.start, end: d.end };
    });

    const availability = await WorkerAvailability.findOneAndUpdate(
        { worker: req.user.user_id },
        {
            worker: req.user.user_id,
            company: req.user.company_id,
            days: cleaned,
            note: typeof note === "string" ? note.trim().slice(0, 300) : "",
        },
        { upsert: true, new: true, runValidators: true }
    ).lean();

    res.status(StatusCodes.OK).json({ success: true, availability });
};

// Manager-only weekly workload for an ISO week (the backend resolves the company timezone).
const validDay = (day: unknown): day is string => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)
    && dayjs.utc(day).isValid() && dayjs.utc(day).format("YYYY-MM-DD") === day;

export const getWeeklyWorkload: MiddlewareFn = async (req, res) => {
    const day = req.query.week;
    if (day !== undefined && !validDay(day)) throw new BadRequestError("Invalid week date.");
    res.json(await getWorkforcePlanning(String(req.user.company_id), typeof day === "string" ? day : undefined));
};

// Existing saved shift: do not trust the client to specify duration, staffing
// or pay. The old availability map is retained for older web releases.
export const getJobAvailability: MiddlewareFn = async (req, res) => {
    const companyId = String(req.user.company_id);
    if (typeof req.params.jobId !== "string" || !mongoose.isValidObjectId(req.params.jobId)) throw new NotFoundError("Job not found.");
    const job = await jobModel.findOne({ _id: req.params.jobId, company: companyId, isDeleted: false, isTemplate: false })
        .select("date startTime endTime minutes requiredWorkers payRate site status billingStatus").lean();
    if (!job) throw new NotFoundError("Job not found.");
    const plan = await getWorkforcePlanning(companyId, undefined, {
        ...job, jobId: String(job._id), site: job.site ? String(job.site) : null,
        requiredWorkers: job.requiredWorkers ?? 1, payRate: job.payRate ?? 0,
        allocatable: ["published", "draft"].includes(job.status) && job.billingStatus !== "invoiced",
    });
    res.json({ ...plan, availability: Object.fromEntries(plan.workers.map(w => [w.workerId, { status: w.availability, reason: w.availabilityReason }])) });
};

// Unsaved one-off shifts: preview only, never create assignments.
export const previewWorkforce: MiddlewareFn = async (req, res) => {
    const { date, startTime, endTime, site, requiredWorkers, payRate, jobId } = req.body ?? {};
    if (!validDay(date) || !isValidTime(startTime) || !isValidTime(endTime) || startTime === endTime || startTime === "24:00") throw new BadRequestError("Enter a valid shift date and times.");
    if (site && (typeof site !== "string" || !mongoose.isValidObjectId(site))) throw new BadRequestError("Invalid site.");
    const mins = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
    const diff = mins(endTime) - mins(startTime);
    const minutes = diff > 0 ? diff : diff + 1440;
    const slots = Number(requiredWorkers ?? 1);
    const rate = Number(payRate ?? 0);
    if (!Number.isInteger(slots) || slots < 1 || slots > 500 || !Number.isFinite(rate) || rate < 0) throw new BadRequestError("Invalid staffing or pay rate.");
    if (jobId !== undefined) {
        if (typeof jobId !== "string" || !mongoose.isValidObjectId(jobId) || !await jobModel.exists({ _id: jobId, company: String(req.user.company_id), isDeleted: false, isTemplate: false })) throw new NotFoundError("Job not found.");
    }
    res.json(await getWorkforcePlanning(String(req.user.company_id), undefined, {
        date, startTime, endTime, minutes, requiredWorkers: slots, payRate: rate, site: site || null,
        jobId, replaceExisting: !!jobId, allocatable: !jobId,
    }));
};
