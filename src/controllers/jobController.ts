import { StatusCodes } from "http-status-codes";
import mongoose from "mongoose";
import { BadRequestError, NotFoundError } from "../errors/customErrors.js";
import { assignmentPay, parseCustomPayRates } from "../utils/workerPayRates.js";
import { describeDays, parseSchedule } from "../utils/multiDaySchedule.js";
import { randomUUID } from "node:crypto";
import { MiddlewareFn, getReqUser } from "../interfaces/expresstype.js";
import JobAssignment from "../models/JobAssignment.js";
import Job from "../models/jobModel.js";
import Company from "../models/company.js";
import Client from "../models/clientModel.js";
import Site from "../models/siteModel.js";
import recurringJobModel from "../models/recurringJobModel.js";
import Quote from "../models/quoteModel.js";
import BookingRequest from "../models/BookingRequest.js";
import JobChangeRequest from "../models/JobChangeRequest.js";
import userModel from "../models/userModel.js";
import { toUtcDay } from "../utils/dates.js";
import { attentionReasons, bookingPositions, describeRepeat, escapeRegExp, staffingFor, toCsv } from "../utils/jobListing.js";
import { generateOccurrences } from "../utils/generateOccurrences.js";
import { logActivity, logActivityMany } from "../utils/logActivity.js";
import { assertCanCreateJob, assertFeatureEnabledForCompany } from "../utils/planLimits.js";
import { sendShiftAssigned, sendRecurringShiftAssigned, sendMultiDayShiftsAssigned, sendShiftTimeChanged, sendShiftCancelled } from "../utils/mailTemplates.js";
import { sendPushToUser } from "../utils/webPush.js";
import { sendExpoPushToUser } from "../utils/expoPush.js";
import dayjs from "../utils/dayjsSetup.js";
import { TZ } from "../utils/dates.js";
import { uploadFileToCloudinary, deleteFileFromCloudinary } from "../utils/cloudinaryUpload.js";
import { formatAddress } from "../utils/formatAddress.js";
import { notifyEligibleWorkersOfOpenShift } from "../utils/notifyOpenShiftWorkers.js";
import { notifyUser } from "../utils/notifyUser.js";
import { notifyClientBooking } from "../utils/notifyClientBooking.js";
import { sweepAcceptPendingAssignments } from "../utils/autoAcceptSweep.js";

export const jobDurationMinutes = (startTime: string, endTime: string): number => {
    const [sh, sm] = startTime.split(":").map(Number);
    const [eh, em] = endTime.split(":").map(Number);

    if ([sh, sm, eh, em].some(n => Number.isNaN(n))) {
        throw new BadRequestError("Invalid start or end time — expected HH:mm");
    }

    let minutes = (eh * 60 + em) - (sh * 60 + sm);

    // Overnight shift: end at or before start means it rolls into the next day
    if (minutes <= 0) minutes += 24 * 60;

    return minutes;
};

// Resolves+validates a submitted client id against this company's live,
// active clients. Never trusts an id just because the frontend only ever
// shows valid ones — a stale tab, a replayed request, or a client that's
// since been archived/deleted/moved company are all real possibilities.
const resolveJobClient = async (
    clientId: unknown,
    companyId: string | mongoose.Types.ObjectId
): Promise<InstanceType<typeof Client> | null> => {
    if (clientId === undefined || clientId === null || clientId === "") return null;
    if (typeof clientId !== "string" || !mongoose.Types.ObjectId.isValid(clientId)) {
        throw new BadRequestError("Invalid client id.");
    }

    const client = await Client.findOne({
        _id: clientId,
        company: companyId,
        lifecycle: "client",
        isDeleted: false,
    });
    if (!client) throw new BadRequestError("Client not found.");
    if (client.status !== "active") {
        throw new BadRequestError("Client must be active before it can be assigned to a new job.");
    }

    return client;
};

// Sites are optional and belong to exactly one Client — resolving one
// requires both company AND client scoping, never id alone. A Site can
// never be attached to a job for a different client than the one it
// belongs to.
const resolveJobSite = async (
    siteId: unknown,
    companyId: string | mongoose.Types.ObjectId,
    clientDoc: InstanceType<typeof Client> | null
): Promise<InstanceType<typeof Site> | null> => {
    if (siteId === undefined || siteId === null || siteId === "") return null;
    if (typeof siteId !== "string" || !mongoose.Types.ObjectId.isValid(siteId)) {
        throw new BadRequestError("Invalid site id.");
    }
    if (!clientDoc) {
        throw new BadRequestError("Select a client before choosing one of its sites.");
    }

    const site = await Site.findOne({
        _id: siteId,
        company: companyId,
        client: clientDoc._id,
        isDeleted: false,
    });
    if (!site) throw new BadRequestError("Site not found.");
    if (site.status !== "active") {
        throw new BadRequestError("Site must be active before it can be assigned to a new job.");
    }

    return site;
};

// The Site fields Job has no field of its own for (location/address/
// coordinates/geofence ARE the snapshot — filled onto the job directly, see
// createJob/updateJob). This only carries what's left over, so a Site's
// name/contact/instructions changing later never rewrites a past job's
// scheduling facts.
const buildSiteSnapshot = (site: InstanceType<typeof Site>) => ({
    name: site.name,
    contact: {
        name: site.contact?.name ?? "",
        phone: site.contact?.phone ?? "",
        email: site.contact?.email ?? "",
    },
    accessInstructions: site.accessInstructions ?? "",
    parkingInstructions: site.parkingInstructions ?? "",
});

const moneyEqual = (a: number, b: number) => Math.round((a ?? 0) * 100) === Math.round((b ?? 0) * 100);

// Enforces the "accepted Quote is the commercial agreement" rule — a Job
// created from a Quote can't silently diverge from what the client agreed
// to. Only ever called with an already-resolved clientDoc/siteDoc, so the
// comparisons below are against the SAME records the Job is about to be
// created with, not a second independent lookup.
const resolveSourceQuote = async (
    sourceQuoteId: unknown,
    companyId: string | mongoose.Types.ObjectId,
    clientDoc: InstanceType<typeof Client> | null,
    siteDoc: InstanceType<typeof Site> | null,
    chargeType: "hourly" | "fixed",
    chargeRate: number,
    chargeAmount: number
): Promise<InstanceType<typeof Quote> | null> => {
    if (sourceQuoteId === undefined || sourceQuoteId === null || sourceQuoteId === "") return null;
    if (typeof sourceQuoteId !== "string" || !mongoose.Types.ObjectId.isValid(sourceQuoteId)) {
        throw new BadRequestError("Invalid quote id.");
    }

    // Never leaks whether a Quote exists for another tenant — same 404
    // either way, whether it's missing, deleted, or just not this company's.
    const quote = await Quote.findOne({ _id: sourceQuoteId, company: companyId, isDeleted: false });
    if (!quote) throw new NotFoundError("Quote unavailable.");

    if (quote.status !== "accepted") {
        throw new BadRequestError("Only accepted quotes can be converted into jobs.");
    }
    if (!clientDoc || String(clientDoc._id) !== String(quote.client)) {
        throw new BadRequestError("Job client must match the accepted quote.");
    }
    if (quote.site && (!siteDoc || String(siteDoc._id) !== String(quote.site))) {
        throw new BadRequestError("Job site must match the accepted quote.");
    }
    if (chargeType !== quote.chargeType) {
        throw new BadRequestError("Job billing type must match the accepted quote.");
    }
    if (quote.chargeType === "hourly" && !moneyEqual(chargeRate, quote.chargeRate ?? 0)) {
        throw new BadRequestError("Job charge rate must match the accepted quote.");
    }
    if (quote.chargeType === "fixed" && !moneyEqual(chargeAmount, quote.chargeAmount ?? 0)) {
        throw new BadRequestError("Job fixed amount must match the accepted quote.");
    }

    return quote;
};

// Plain-English recurrence description for the "added to a recurring shift"
// notification — e.g. "Every week on Mon, Wed" or "Every 2 days".
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const describeRecurrence = (
    frequency: string,
    intervalNum: number,
    daysOfWeek?: number[]
): string => {
    if (frequency === "daily") {
        return intervalNum === 1 ? "Every day" : `Every ${intervalNum} days`;
    }
    if (frequency === "weekly") {
        const days = [...(daysOfWeek ?? [])].sort().map(d => DAY_NAMES[d]).join(", ");
        return intervalNum === 1 ? `Every week on ${days}` : `Every ${intervalNum} weeks on ${days}`;
    }
    return intervalNum === 1 ? "Every month" : `Every ${intervalNum} months`;
};

// The approval step for a client-portal booking request — see
// BookingRequest.ts and CreateJob.tsx's ?bookingRequest=<id> prefill.
// Deliberately NOT a standalone "approve" endpoint: a request only ever
// becomes "approved" as a side effect of staff actually completing and
// submitting a real Job from it here, never by a single status-flip
// button, so a client's loose preferences can't become a live shift
// without a staff member reviewing/confirming the missing details
// (site, exact time, charge) first.
//
// Best-effort and never allowed to fail the job that was just
// successfully created — if the request was already declined/cancelled
// by someone else in the meantime, or the id is stale/invalid, this just
// logs and the Job creation still stands as the primary, already-
// -succeeded action.
async function maybeApproveBookingRequest(
    bookingRequestId: unknown,
    companyId: string | mongoose.Types.ObjectId,
    reviewerId: string | mongoose.Types.ObjectId,
    job: InstanceType<typeof Job>
): Promise<void> {
    if (!bookingRequestId || typeof bookingRequestId !== "string" || !job.client) return;
    try {
        const request = await BookingRequest.findOne({
            _id: bookingRequestId,
            company: companyId,
            client: job.client,
            status: "pending",
            isDeleted: false,
        });
        if (!request) return;

        request.status = "approved";
        request.reviewedBy = reviewerId as any;
        request.reviewedAt = new Date();
        request.convertedJob = job._id as any;
        await request.save();

        await notifyClientBooking({
            requesterId: request.requestedBy,
            companyId, clientId: job.client,
            event: "booking_request_approved",
            title: "Booking request approved",
            body: `Your request for ${request.service} has been approved.`,
            link: job.status === "published" && !job.isTemplate ? `/bookings/${job._id}` : "/bookings",
        });
    } catch (err) {
        console.error(`Failed to link booking request ${bookingRequestId} to job ${job._id}:`, err);
    }
}

// Same best-effort, fire-and-forget, only-if-still-pending shape as
// maybeApproveBookingRequest above — but this one runs from updateJob
// instead of createJob, since a reschedule request targets an EXISTING job
// rather than creating a new one. There is deliberately no standalone
// approve-reschedule endpoint: approval only ever happens as a side effect
// of staff actually completing and submitting the real Edit Job form (see
// EditJobPage.tsx's ?jobChangeRequest=<id> prefill), same safety property
// booking requests already established for new bookings.
async function maybeApproveJobChangeRequest(
    jobChangeRequestId: unknown,
    companyId: string | mongoose.Types.ObjectId,
    reviewerId: string | mongoose.Types.ObjectId,
    job: InstanceType<typeof Job>,
    scheduleChangeNotified = false
): Promise<void> {
    if (!jobChangeRequestId || typeof jobChangeRequestId !== "string" || !job.client) return;
    try {
        const request = await JobChangeRequest.findOne({
            _id: jobChangeRequestId,
            company: companyId,
            client: job.client,
            job: job._id,
            type: "reschedule",
            status: "pending",
            isDeleted: false,
        });
        if (!request) return;

        request.status = "approved";
        request.reviewedBy = reviewerId as any;
        request.reviewedAt = new Date();
        await request.save();

        if (!scheduleChangeNotified) await notifyClientBooking({
            requesterId: request.requestedBy,
            companyId, clientId: job.client,
            event: "reschedule_request_approved",
            title: "Reschedule approved",
            body: `Your reschedule request for "${job.title}" was approved.`,
            link: `/bookings/${job._id}`,
        });
    } catch (err) {
        console.error(`Failed to link job change request ${jobChangeRequestId} to job ${job._id}:`, err);
    }
}

// Shared by updateJob's own direct-cancel path and the staff "approve
// cancellation request" endpoint (jobChangeRequestController.ts). Takes a
// job whose status is ALREADY "cancelled" and saved — this only owns the
// JobAssignment cascade, activity log, and (the actual gap being closed)
// telling affected workers their shift is gone, which neither path did
// before. Terminal assignments (already completed/declined/cancelled) are
// left exactly as they are.
export async function applyJobCancellationSideEffects(
    updatedJob: InstanceType<typeof Job>,
    opts: { actorId: string | mongoose.Types.ObjectId; reason?: string; clientVisible?: boolean }
): Promise<void> {
    const cancelledAt = new Date();
    if (opts.clientVisible !== false && updatedJob.client && !updatedJob.isTemplate) {
        await notifyClientBooking({
            companyId: updatedJob.company, clientId: updatedJob.client,
            event: "booking_cancelled", title: "Booking cancelled",
            body: `Your booking for ${updatedJob.title} has been cancelled.`,
            link: `/bookings/${updatedJob._id}`,
        });
    }
    const liveAssignments = await JobAssignment.find({
        job: updatedJob._id,
        isDeleted: false,
        status: { $nin: ["completed", "declined", "cancelled"] },
    }).populate("worker", "fullname email");

    if (liveAssignments.length) {
        await JobAssignment.updateMany(
            { _id: { $in: liveAssignments.map(a => a._id) } },
            {
                $set: {
                    status: "cancelled",
                    cancelledAt,
                    cancelledBy: opts.actorId,
                    cancellationType: "job",
                },
            }
        );

        await logActivityMany(
            liveAssignments.map(a => ({
                job: updatedJob._id,
                jobDate: updatedJob.date,
                assignment: a._id,
                worker: (a.worker as any)?._id ?? a.worker,
                type: "assignment_cancelled",
                actor: opts.actorId,
                metadata: { reason: "job_cancelled" },
            }))
        );

        // NEW — tells affected workers their shift was cancelled, same
        // channel set as the shift-assigned/shift-time-changed notifications
        // elsewhere in this file. Neither updateJob's existing direct-cancel
        // path nor this new helper's other caller sent anything before.
        const notifyingCompany = await Company.findById(updatedJob.company).select("name emailSettings").lean();
        Promise.all(
            liveAssignments.map(a => {
                const worker = a.worker as any;
                if (!worker?.email) return Promise.resolve();
                return Promise.all([
                    notifyUser({
                        userId: worker._id.toString(),
                        companyId: updatedJob.company,
                        event: "shift_cancelled",
                        title: "Shift cancelled",
                        body: `${updatedJob.title} on ${dayjs(updatedJob.date).tz(TZ).format("ddd D MMM")} has been cancelled`,
                        link: `/worker/jobs/${updatedJob._id}`,
                    }),
                    sendPushToUser(worker._id.toString(), {
                        title: "Shift cancelled",
                        body: `${updatedJob.title} — ${dayjs(updatedJob.date).tz(TZ).format("ddd D MMM")}`,
                        tag: `shift-cancelled-${updatedJob._id}`,
                        url: `/worker/jobs/${updatedJob._id}`,
                    }),
                    sendExpoPushToUser(worker._id.toString(), {
                        title: "Shift cancelled",
                        body: `${updatedJob.title} — ${dayjs(updatedJob.date).tz(TZ).format("ddd D MMM")}`,
                        tag: `shift-cancelled-${updatedJob._id}`,
                        url: `/worker/jobs/${updatedJob._id}`,
                    }),
                    sendShiftCancelled({
                        worker: { email: worker.email, fullname: worker.fullname },
                        job: {
                            _id: updatedJob._id.toString(),
                            title: updatedJob.title,
                            location: updatedJob.location,
                            address: updatedJob.address,
                            date: updatedJob.date,
                            startTime: updatedJob.startTime,
                            endTime: updatedJob.endTime,
                            minutes: updatedJob.minutes,
                        },
                        reason: opts.reason,
                        company: notifyingCompany ?? { name: "OnClockly" },
                    }),
                ]);
            })
        ).catch(err => console.error(`Failed to send shift-cancelled notification(s) for job ${updatedJob._id}:`, err));
    }

    await logActivity({
        job: updatedJob._id,
        jobDate: updatedJob.date,
        type: "job_cancelled",
        actor: opts.actorId,
        ...(opts.reason ? { metadata: { reason: opts.reason } } : {}),
    });
}

export const createJob: MiddlewareFn = async (req, res): Promise<void> => {
    const {
        title,
        description,
        client,
        site,
        location,
        address,
        coordinates,
        date,
        startTime,
        endTime,
        requiredWorkers,
        priority,
        supervisor,
        payRate,
        chargeRate,
        chargeType,
        chargeAmount,
        notes,
        instructions,
        isRecurring,
        frequency,
        interval = 1,
        daysOfWeek,
        monthlyMode,
        monthlyWeekNum,
        monthlyWeekDay,
        endDate,
        maxOccurrences,
        generateAheadDays,
          geofenceMode,
         geofenceRadiusMeters,
         clockInGraceMinutes,
         status,
         openToClaims,
         requiresApproval,
         autoAccept,
         sourceQuote,
         checklist,
         bookingRequestId,
    } = req.body;

    // Only these two are ever settable at creation — "completed"/"cancelled"
    // aren't valid starting states, so anything but an explicit "draft"
    // defaults to the normal "published" behaviour every existing caller
    // already relies on.
    const jobStatus: "draft" | "published" = status === "draft" ? "draft" : "published";

    // "Several days": hand-picked dates, one job per day (utils/multiDaySchedule.ts).
    // When sent, it replaces date/startTime/endTime.
    const scheduleDays = parseSchedule(req.body.schedule);
    if (scheduleDays && isRecurring) {
        throw new BadRequestError("Choose either several days or a repeat schedule, not both");
    }
    if (scheduleDays && bookingRequestId) {
        throw new BadRequestError("A booking request is for a single day — create it as a one-day job");
    }
    const firstDay = scheduleDays?.[0];
    const effStartTime: string = firstDay?.startTime ?? startTime;
    const effEndTime: string = firstDay?.endTime ?? endTime;
    if (!effStartTime || !effEndTime) throw new BadRequestError("start or end time required");
    if (!firstDay && !date) throw new BadRequestError("A job date is required");

    const jobDate = firstDay?.date ?? toUtcDay(date);
    if (jobDate < toUtcDay(new Date())) {
        throw new BadRequestError("Job date cannot be in the past");
    }

    const currentUserId = getReqUser(req).user_id;
    const companyId = getReqUser(req).company_id;

    // A draft was never actually scheduled work — it doesn't count against
    // the plan's monthly job cap until it's published (see planLimits.ts).
    if (jobStatus !== "draft") {
        await assertCanCreateJob(companyId, scheduleDays?.length ?? 1);
    }
    if (isRecurring) {
        await assertFeatureEnabledForCompany(companyId, "recurringJobs");
    }
    if (openToClaims === true) {
        await assertFeatureEnabledForCompany(companyId, "openShifts");
    }

    // ── Resolve and validate assigned workers ────────────────────────────────
    let workers: any[] = [];
    if (req.body.workers) {
        try {
            workers = typeof req.body.workers === "string" ? JSON.parse(req.body.workers) : req.body.workers;
        } catch {
            throw new BadRequestError("Invalid workers payload");
        }
    }
    const workerEmails = workers.map(w => w.email).filter(Boolean);
    const customPayRates = parseCustomPayRates(workers);

    // Never trust client-supplied `done`/`completedBy`/`completedAt` at
    // creation time — only the text survives, capped at a sane count/length
    // so this can't be used to stuff an arbitrarily large document.
    let checklistItems: { text: string }[] = [];
    if (checklist) {
        let parsed: any;
        try {
            parsed = typeof checklist === "string" ? JSON.parse(checklist) : checklist;
        } catch {
            throw new BadRequestError("Invalid checklist payload");
        }
        if (!Array.isArray(parsed)) throw new BadRequestError("Invalid checklist payload");
        checklistItems = parsed
            .filter((item: any) => typeof item?.text === "string" && item.text.trim().length > 0)
            .slice(0, 50)
            .map((item: any) => ({ text: item.text.trim().slice(0, 200) }));
    }

    const realWorkers = workerEmails.length
        ? await userModel.find({ email: { $in: workerEmails }, isActive: true })
        : [];

    const foundEmails = new Set(realWorkers.map(u => u.email));
    const missingEmails = workerEmails.filter(e => !foundEmails.has(e));
    if (missingEmails.length) {
        throw new BadRequestError(`No active account found for: ${missingEmails.join(", ")}`);
    }

    const workerIds = realWorkers.map(w => w._id);

    const clientDoc = await resolveJobClient(client, req.user.company_id);
    const siteDoc = await resolveJobSite(site, req.user.company_id, clientDoc);

    // Client defaults only fill in what the request omitted — 0 is a valid
    // explicit chargeRate and must never be treated as "not provided".
    const finalChargeRate = chargeRate !== undefined ? chargeRate : clientDoc?.defaultChargeRate ?? 0;
    const finalChargeType = chargeType !== undefined ? chargeType : clientDoc?.defaultChargeType ?? "hourly";

    // A Site-backed job fills location/address/coordinates/geofence from the
    // Site — only when the request didn't already say so explicitly (a
    // one-off job never has a site, but this keeps an explicit override
    // possible either way, same "0/false is a real value" discipline as
    // chargeRate above).
    const finalCoordinates = coordinates ?? (siteDoc?.coordinates?.lat != null ? siteDoc.coordinates : undefined);

    // The accepted Quote is the commercial agreement — this enforces that a
    // Job claiming to come from it can't silently charge the client
    // something different. Runs after client/site/charge resolution above
    // so it validates against the SAME records the Job is about to use.
    const finalChargeAmount = chargeAmount ?? 0;
    const quoteDoc = await resolveSourceQuote(
        sourceQuote,
        req.user.company_id,
        clientDoc,
        siteDoc,
        finalChargeType,
        finalChargeRate,
        finalChargeAmount
    );

    // Allowlisted — never spread req.body, or clients can set isTemplate/status/createdBy
    const baseJobFields = {
        title,
        description,
        company: req.user.company_id.toString(),
        client: clientDoc?._id ?? null,
        site: siteDoc?._id ?? null,
        sourceQuote: quoteDoc?._id ?? null,
        ...(siteDoc ? { siteSnapshot: buildSiteSnapshot(siteDoc) } : {}),
        location: location ?? siteDoc?.name,
        address: address ?? (siteDoc ? formatAddress(siteDoc.address) : undefined) ?? "",
        ...(finalCoordinates ? { coordinates: finalCoordinates } : {}),
        date: jobDate,
        startTime: effStartTime,
        endTime: effEndTime,
        minutes: jobDurationMinutes(effStartTime, effEndTime),
        requiredWorkers: requiredWorkers ?? 1,
        priority: priority ?? "medium",
        ...(supervisor ? { supervisor } : {}),
        payRate: payRate ?? 0,
        chargeType: finalChargeType,
        chargeRate: finalChargeRate,
        chargeAmount: finalChargeAmount,
        notes: notes ?? "",
        instructions: instructions ?? "",
        checklist: checklistItems,
        createdBy: currentUserId,
         geofenceMode: geofenceMode ?? siteDoc?.geofenceMode ?? undefined,
         geofenceRadiusMeters: geofenceRadiusMeters ?? siteDoc?.geofenceRadiusMeters ?? undefined,
         clockInGraceMinutes,
         ...(openToClaims !== undefined ? { openToClaims } : {}),
         ...(requiresApproval !== undefined ? { requiresApproval } : {}),
         ...(autoAccept !== undefined ? { autoAccept: !!autoAccept } : {}),
    };

    // ── Recurring job ──────────────────────────────────────────────────────
    if (isRecurring) {
        if (!["daily", "weekly", "monthly"].includes(frequency)) {
            throw new BadRequestError("Invalid frequency");
        }

        const intervalNum = Number(interval);
        if (!Number.isInteger(intervalNum) || intervalNum < 1) {
            throw new BadRequestError("interval must be a positive whole number");
        }

        let normalizedDaysOfWeek: number[] | undefined;
        if (frequency === "weekly") {
            if (!Array.isArray(daysOfWeek) || !daysOfWeek.length) {
                throw new BadRequestError("daysOfWeek is required for weekly recurrence");
            }
            normalizedDaysOfWeek = daysOfWeek.map(Number);
            if (normalizedDaysOfWeek.some(d => Number.isNaN(d) || d < 0 || d > 6)) {
                throw new BadRequestError("daysOfWeek values must be between 0 and 6");
            }
        }

        const normalizedEndDate = endDate ? toUtcDay(endDate) : undefined;
        if (normalizedEndDate && normalizedEndDate < jobDate) {
            throw new BadRequestError("endDate cannot be before the start date");
        }

        let templateJob;
        let recurringJob;
        let generatedJobs: any[] = [];

        try {
            // Template is never a real shift — draft + isTemplate keeps it out of
            // every calendar, list and dashboard query
            templateJob = await Job.create({
                ...baseJobFields,
                status: "draft",
                isTemplate: true,
            });

            recurringJob = await recurringJobModel.create({
                templateJob: templateJob._id,
                frequency,
                interval: intervalNum,
                daysOfWeek: normalizedDaysOfWeek,
                ...(frequency === "monthly" ? { monthlyMode, monthlyWeekNum, monthlyWeekDay } : {}),
                startDate: jobDate,
                endDate: normalizedEndDate,
                maxOccurrences,
                defaultWorkers: workerIds,
                workerPayRates: realWorkers
                    .filter(w => customPayRates.has(w.email))
                    .map(w => ({ worker: w._id, payRate: customPayRates.get(w.email)! })),
                createdBy: currentUserId,
                company: req.user.company_id,
            });

            let effectiveGenerateAheadDays = generateAheadDays;
            if (effectiveGenerateAheadDays === undefined) {
                const company = await Company.findById(req.user.company_id).select("generateAheadDays").lean();
                effectiveGenerateAheadDays = company?.generateAheadDays ?? 30;
            }
            const generatedUntil = new Date(Date.now() + effectiveGenerateAheadDays * 24 * 60 * 60 * 1000);
            // generateOccurrences assigns recurringJob.defaultWorkers (== workerIds,
            // set above) to every job it creates — no separate assignment step
            // needed here.
            generatedJobs = await generateOccurrences(recurringJob, generatedUntil);
        } catch (err: any) {
            if (generatedJobs.length) {
                await Job.deleteMany({ _id: { $in: generatedJobs.map(j => j._id) } });
            }
            if (recurringJob) {
                await recurringJobModel.deleteOne({ _id: recurringJob._id });
            }
            if (templateJob) {
                await Job.deleteOne({ _id: templateJob._id });
            }

            if (err?.code === 11000) {
                throw new BadRequestError("This recurring schedule already exists for those dates.");
            }
            throw err;
        }

        await logActivity({ job: templateJob._id, type: "job_created", actor: currentUserId });
        // Shared by the worker summary push below and the client
        // notification further down — neither depends on workers being
        // assigned, so it's computed once up here regardless of workerIds.
        const daysLabel = describeRecurrence(frequency, intervalNum, normalizedDaysOfWeek);
        if (workerIds.length && generatedJobs.length) {
            await Promise.all(
                generatedJobs.map(job =>
                    logActivity({
                        job: job._id,
                        type: "workers_assigned",
                        actor: currentUserId,
                        workers: workerIds,
                    })
                )
            );

            // One summary notification per worker, not one per occurrence —
            // a weekly schedule can generate dozens of jobs in one request,
            // and nobody wants that many pushes at once for a single action.
            const occurrenceDates = generatedJobs.map(j => j.date.getTime()).sort((a, b) => a - b);
            const firstDate = new Date(occurrenceDates[0]);
            const lastDate = new Date(occurrenceDates[occurrenceDates.length - 1]);
            const notifyingCompany = await Company.findById(req.user.company_id).select("name emailSettings").lean();

            Promise.all(
                realWorkers.map(w =>
                    Promise.all([
                        sendRecurringShiftAssigned({
                            worker: { email: w.email, fullname: w.fullname },
                            job: {
                                _id: templateJob._id.toString(),
                                title: templateJob.title,
                                location: templateJob.location,
                                address: templateJob.address,
                                date: jobDate,
                                startTime: templateJob.startTime,
                                endTime: templateJob.endTime,
                                minutes: templateJob.minutes,
                            },
                            occurrenceCount: generatedJobs.length,
                            firstDate,
                            lastDate,
                            daysLabel,
                            company: notifyingCompany ?? { name: "OnClockly" },
                        }),
                        sendPushToUser(w._id.toString(), {
                            title: "Added to a recurring shift",
                            body: `${templateJob.title} — ${daysLabel}, ${generatedJobs.length} shifts scheduled`,
                            tag: `recurring-assigned-${recurringJob._id}`,
                            url: "/worker/jobs",
                        }),
                        sendExpoPushToUser(w._id.toString(), {
                            title: "Added to a recurring shift",
                            body: `${templateJob.title} — ${daysLabel}, ${generatedJobs.length} shifts scheduled`,
                            tag: `recurring-assigned-${recurringJob._id}`,
                            url: "/worker/jobs",
                        }),
                        notifyUser({
                            userId: w._id.toString(),
                            companyId: req.user.company_id,
                            event: "job_assigned",
                            title: "Added to a recurring shift",
                            body: `${templateJob.title} — ${daysLabel}, ${generatedJobs.length} shifts scheduled`,
                            link: "/worker/jobs",
                        }),
                    ])
                )
            ).catch(err => console.error(`Failed to send recurring shift-assigned notification(s) for recurringJob ${recurringJob._id}:`, err));
        }

        await maybeApproveBookingRequest(bookingRequestId, req.user.company_id, currentUserId, templateJob);

        // Only for jobs staff scheduled directly — a booking-request-derived
        // series already got "booking_request_approved" above, and a second
        // notification for the same series would be redundant.
        if (!bookingRequestId && templateJob.client && generatedJobs.length) {
            await notifyClientBooking({
                companyId: req.user.company_id, clientId: templateJob.client,
                event: "job_scheduled",
                title: "New booking scheduled",
                body: `${templateJob.title} — ${daysLabel}, ${generatedJobs.length} shifts scheduled`,
                link: "/bookings",
            });
        }

        res.status(StatusCodes.CREATED).json({
            success: true,
            recurringJob,
            templateJob,
            generatedJobs,
            generatedCount: generatedJobs.length,
        });
        return;
    }

    // ── Several days: one job per picked date, linked by bookingGroup ───────
    if (scheduleDays) {
        const bookingGroup = randomUUID();
        let jobs: any[] = [];
        try {
            jobs = await Job.create(
                scheduleDays.map(d => ({
                    ...baseJobFields,
                    task: d.task ?? "",
                    date: d.date,
                    startTime: d.startTime,
                    endTime: d.endTime,
                    minutes: jobDurationMinutes(d.startTime, d.endTime),
                    status: jobStatus,
                    bookingGroup,
                }))
            );
            if (workerIds.length) {
                const assignmentNow = new Date();
                await JobAssignment.insertMany(
                    jobs.flatMap(job =>
                        workerIds.map((workerId, idx) => {
                            const autoAcceptForWorker = !!job.autoAccept || !!realWorkers[idx].autoAcceptAssignments;
                            return {
                                job: job._id,
                                worker: workerId,
                                createdBy: currentUserId,
                                ...assignmentPay(Number(baseJobFields.payRate), customPayRates.get(realWorkers[idx].email)),
                                company: req.user.company_id,
                                fullname: realWorkers[idx].fullname,
                                ...(autoAcceptForWorker ? { status: "accepted", acceptedAt: assignmentNow } : {}),
                            };
                        })
                    )
                );
            }
        } catch (err) {
            // All or nothing: never leave half a booking behind
            const ids = jobs.map(j => j._id);
            if (ids.length) {
                await JobAssignment.deleteMany({ job: { $in: ids } });
                await Job.deleteMany({ _id: { $in: ids } });
            }
            throw err;
        }

        await Promise.all(
            jobs.flatMap(job => [
                logActivity({
                    job: job._id,
                    type: "job_created",
                    actor: currentUserId,
                    metadata: {
                        bookingGroup,
                        bookingDays: jobs.length,
                        ...(quoteDoc ? { sourceQuote: quoteDoc._id.toString(), quoteNumber: quoteDoc.quoteNumber } : {}),
                    },
                }),
                ...(workerIds.length
                    ? [logActivity({ job: job._id, type: "workers_assigned", actor: currentUserId, workers: workerIds })]
                    : []),
            ])
        );

        const daysLabel = describeDays(
            jobs.map(j => j.date),
            (d, pattern) => dayjs(d).utc().format(pattern)
        );

        // One summary per worker for the whole booking, not one per day —
        // same reasoning as the recurring branch above. Drafts notify nobody.
        if (jobStatus !== "draft" && workerIds.length) {
            const notifyingCompany = await Company.findById(req.user.company_id).select("name emailSettings").lean();
            const first = jobs[0];
            const summary = `${first.title} — ${daysLabel}`;
            Promise.all(
                realWorkers.map(w =>
                    Promise.all([
                        sendMultiDayShiftsAssigned({
                            worker: { email: w.email, fullname: w.fullname },
                            job: { title: first.title, location: first.location },
                            days: jobs.map(j => ({ date: j.date, startTime: j.startTime, endTime: j.endTime })),
                            daysLabel,
                            company: notifyingCompany ?? { name: "OnClockly" },
                            autoAccepted: !!first.autoAccept || !!w.autoAcceptAssignments,
                        }),
                        sendPushToUser(w._id.toString(), {
                            title: `Booked for ${jobs.length} shifts`,
                            body: summary,
                            tag: `booking-assigned-${bookingGroup}`,
                            url: "/worker/jobs",
                        }),
                        sendExpoPushToUser(w._id.toString(), {
                            title: `Booked for ${jobs.length} shifts`,
                            body: summary,
                            tag: `booking-assigned-${bookingGroup}`,
                            url: "/worker/jobs",
                        }),
                        notifyUser({
                            userId: w._id.toString(),
                            companyId: req.user.company_id,
                            event: "job_assigned",
                            title: `Booked for ${jobs.length} shifts`,
                            body: summary,
                            link: "/worker/jobs",
                        }),
                    ])
                )
            ).catch(err => console.error(`Failed to send booking-assigned notification(s) for booking ${bookingGroup}:`, err));
        }

        // Open shifts: one heads-up (for the first day) rather than a push
        // per day — every day still shows in the open-shifts list.
        if (jobStatus !== "draft" && jobs[0].openToClaims) {
            notifyEligibleWorkersOfOpenShift(jobs[0]).catch(err =>
                console.error(`Failed to send open-shift notification(s) for booking ${bookingGroup}:`, err)
            );
        }

        if (jobs[0].client && jobStatus !== "draft") {
            await notifyClientBooking({
                companyId: req.user.company_id, clientId: jobs[0].client,
                event: "job_scheduled",
                title: "New booking scheduled",
                body: `${jobs[0].title} — ${daysLabel}`,
                link: "/bookings",
            });
        }

        res.status(StatusCodes.CREATED).json({
            success: true,
            // `job` = the first day, so callers that open "the job" after
            // creating still work; `jobs` has every day.
            job: jobs[0],
            jobs,
            bookingGroup,
            createdCount: jobs.length,
        });
        return;
    }

    // ── One-off job ──────────────────────────────────────────────────────────

    const job = await Job.create({
        ...baseJobFields,
        status: jobStatus,
    });

    await logActivity({
        job: job._id,
        type: "job_created",
        actor: currentUserId,
        ...(quoteDoc ? { metadata: { sourceQuote: quoteDoc._id.toString(), quoteNumber: quoteDoc.quoteNumber } } : {}),
    });

    if (workerIds.length) {
        const assignmentNow = new Date();
        await JobAssignment.insertMany(
            workerIds.map((workerId, idx) => {
                const autoAcceptForWorker = !!job.autoAccept || !!realWorkers[idx].autoAcceptAssignments;
                return {
                    job: job._id,
                    worker: workerId,
                    createdBy: currentUserId,
                    ...assignmentPay(Number(baseJobFields.payRate), customPayRates.get(realWorkers[idx].email)),
                    company: req.user.company_id,
                    fullname: realWorkers[idx].fullname || "testing her",
                    ...(autoAcceptForWorker ? { status: "accepted", acceptedAt: assignmentNow } : {}),
                };
            })
        );
        await logActivity({
            job: job._id,
            type: "workers_assigned",
            actor: currentUserId,
            workers: workerIds,
        });

        // A draft isn't real to the worker yet — they're assigned in the
        // database so the manager can see staffing while building the job,
        // but nothing goes out until the job is actually published. See the
        // matching draft→published branch in updateJob, which notifies
        // everyone assigned here once that happens.
        if (jobStatus !== "draft") {
            // Fire-and-forget: the client doesn't need to wait on outbound
            // mail/push, and a failed send shouldn't fail job creation.
            const notifyingCompany = await Company.findById(req.user.company_id).select("name emailSettings").lean();
            Promise.all(
                realWorkers.map(w =>
                    Promise.all([
                        sendShiftAssigned({
                            worker: { email: w.email, fullname: w.fullname },
                            job: {
                                _id: job._id.toString(),
                                title: job.title,
                                location: job.location,
                                address: job.address,
                                date: job.date,
                                startTime: job.startTime,
                                endTime: job.endTime,
                                minutes: job.minutes,
                            },
                            company: notifyingCompany ?? { name: "OnClockly" },
                            autoAccepted: !!job.autoAccept || !!w.autoAcceptAssignments,
                        }),
                        // Tagged per job (distinct from the shift-start-reminder
                        // tag namespace) so re-saving/updating doesn't stack duplicates.
                        sendPushToUser(w._id.toString(), {
                            title: "New shift assigned",
                            body: `${job.title} — ${dayjs(job.date).tz(TZ).format("ddd D MMM")}, ${job.startTime} at ${job.location}`,
                            tag: `shift-assigned-${job._id}`,
                            url: `/worker/jobs/${job._id}`,
                        }),
                        sendExpoPushToUser(w._id.toString(), {
                            title: "New shift assigned",
                            body: `${job.title} — ${dayjs(job.date).tz(TZ).format("ddd D MMM")}, ${job.startTime} at ${job.location}`,
                            tag: `shift-assigned-${job._id}`,
                            url: `/worker/jobs/${job._id}`,
                        }),
                        notifyUser({
                            userId: w._id.toString(),
                            companyId: req.user.company_id,
                            event: "job_assigned",
                            title: "New shift assigned",
                            body: `${job.title} — ${dayjs(job.date).tz(TZ).format("ddd D MMM")}, ${job.startTime} at ${job.location}`,
                            link: `/worker/jobs/${job._id}`,
                        }),
                    ])
                )
            ).catch(err => console.error(`Failed to send shift-assigned notification(s) for job ${job._id}:`, err));
        }
    }

    // A draft has nothing to claim yet — mirrors the same jobStatus !==
    // "draft" gate the assigned-worker emails above use.
    if (jobStatus !== "draft" && job.openToClaims) {
        notifyEligibleWorkersOfOpenShift(job).catch(err =>
            console.error(`Failed to send open-shift notification(s) for job ${job._id}:`, err)
        );
    }

    await maybeApproveBookingRequest(bookingRequestId, req.user.company_id, currentUserId, job);

    // Only for jobs staff scheduled directly — a booking-request-derived
    // job already got "booking_request_approved" above, and a draft/template
    // isn't real to the client yet (mirrors the worker-assignment gate above).
    if (!bookingRequestId && job.client && jobStatus !== "draft" && !job.isTemplate) {
        await notifyClientBooking({
            companyId: req.user.company_id, clientId: job.client,
            event: "job_scheduled",
            title: "New booking scheduled",
            body: `${job.title} — ${dayjs(job.date).tz(TZ).format("ddd D MMM")}, ${job.startTime} at ${job.location}`,
            link: `/bookings/${job._id}`,
        });
    }

    res.status(StatusCodes.CREATED).json({ success: true, job });
};
// ── Jobs list ────────────────────────────────────────────────────────────
// Every filter is an optional query param (all URL-driven on the Jobs page):
//   search, status, priority, client, site, worker, unassigned, unfilled,
//   attention, start, end, sourceQuote, sort, page, limit
// Shared by getAllJobs (paged JSON) and exportJobs (CSV of every match).

type ListParams = Record<string, string | undefined>;

const parseId = (value: unknown, label: string) => {
    if (typeof value !== "string" || !mongoose.Types.ObjectId.isValid(value)) {
        throw new BadRequestError(`Invalid ${label} id.`);
    }
    // A real ObjectId, not the string: these filters also feed $match in
    // aggregations (the status-tab counts), which don't cast like find() does.
    return new mongoose.Types.ObjectId(value);
};

/** Live assignment statuses grouped per job, for the given job ids. */
const assignmentStatusesByJob = async (jobIds: unknown[]) => {
    const rows = await JobAssignment.aggregate<{ _id: mongoose.Types.ObjectId; statuses: string[] }>([
        { $match: { job: { $in: jobIds }, isDeleted: false } },
        { $group: { _id: "$job", statuses: { $push: "$status" } } },
    ]);
    return new Map(rows.map(r => [r._id.toString(), r.statuses]));
};

/**
 * Job ids (from those matching `base`) that need a manager's attention,
 * and/or that still have open places. Only upcoming draft/published jobs
 * are considered — see attentionReasons().
 */
const upcomingProblemIds = async (base: Record<string, unknown>) => {
    const today = toUtcDay(new Date());
    const candidates = await Job.find({
        ...base,
        status: { $in: ["draft", "published"] },
        date: { ...(base.date as object | undefined), $gte: maxDate((base.date as any)?.$gte, today) },
    })
        .select("_id status date startTime endTime minutes requiredWorkers")
        .lean();
    const statuses = await assignmentStatusesByJob(candidates.map(j => j._id));
    const attention = new Set<string>();
    const unfilled = new Set<string>();
    for (const j of candidates) {
        const id = j._id.toString();
        const staffing = staffingFor(j.requiredWorkers, statuses.get(id) ?? []);
        if (staffing.open > 0) unfilled.add(id);
        if (attentionReasons(j as any, staffing, today).length) attention.add(id);
    }
    return { attention, unfilled };
};

const maxDate = (a: Date | undefined, b: Date) => (a && a > b ? a : b);

async function buildJobListQuery(companyId: string, params: ListParams) {
    const { search, status, priority, client, site, worker, unassigned, unfilled, attention, start, end, sourceQuote } = params;

    // Everything except the status tab, so the tabs can show their own counts.
    const base: Record<string, unknown> = {
        isDeleted: false,
        // A recurring schedule's hidden template (status: "draft",
        // isTemplate: true — see createJob) is never shown anywhere; it only
        // exists for generateOccurrences to copy from. Excluded even when
        // "Draft" or "All" is picked, or it looks like a real unstaffed job.
        isTemplate: { $ne: true },
        company: companyId,
    };
    const and: Record<string, unknown>[] = [];

    // job.date is always UTC midnight (toUtcDay), so plain bounds are exact.
    // Inclusive on both ends: "end" is a whole calendar day.
    if (start || end) {
        const dateFilter: Record<string, Date> = {};
        try {
            if (start) dateFilter.$gte = toUtcDay(start);
            if (end) dateFilter.$lte = toUtcDay(end);
        } catch {
            throw new BadRequestError("Invalid start or end date");
        }
        base.date = dateFilter;
    }
    if (client) base.client = parseId(client, "client");
    if (site) base.site = parseId(site, "site");
    // Powers "Jobs created from this quote" on the Quote detail page.
    if (sourceQuote) base.sourceQuote = parseId(sourceQuote, "quote");
    if (priority && priority !== "all") base.priority = priority;

    if (search && search.trim()) {
        // Title, location/address, site name, or the client's name — so
        // "acme" finds every Acme job even when "Acme" isn't in the title.
        const rx = { $regex: escapeRegExp(search.trim().slice(0, 100)), $options: "i" };
        const [clientIds, siteIds] = await Promise.all([
            Client.find({ company: companyId, name: rx }).distinct("_id"),
            Site.find({ company: companyId, name: rx }).distinct("_id"),
        ]);
        and.push({
            $or: [
                { title: rx }, { location: rx }, { address: rx }, { "siteSnapshot.name": rx },
                ...(clientIds.length ? [{ client: { $in: clientIds } }] : []),
                ...(siteIds.length ? [{ site: { $in: siteIds } }] : []),
            ],
        });
    }
    if (worker) {
        const workerJobIds = await JobAssignment.distinct("job", {
            worker: parseId(worker, "worker"),
            isDeleted: false,
            status: { $nin: ["declined", "cancelled"] },
        });
        and.push({ _id: { $in: workerJobIds } });
    }
    if (unassigned && unassigned !== "false") {
        // Nobody at all on the job (declined/cancelled don't count as on it).
        const assignedJobIds = await JobAssignment.distinct("job", {
            isDeleted: false,
            status: { $nin: ["declined", "cancelled"] },
        });
        and.push({ _id: { $nin: assignedJobIds } });
    }
    if (and.length) base.$and = and;

    const wantsUnfilled = !!unfilled && unfilled !== "false";
    const wantsAttention = !!attention && attention !== "false";
    if (wantsUnfilled || wantsAttention) {
        const problems = await upcomingProblemIds(base);
        const ids = [
            ...(wantsUnfilled ? [[...problems.unfilled]] : []),
            ...(wantsAttention ? [[...problems.attention]] : []),
        ];
        base.$and = [...and, ...ids.map(list => ({ _id: { $in: list.map(id => new mongoose.Types.ObjectId(id)) } }))];
    }

    const query: Record<string, unknown> = { ...base };
    if (status && status !== "all") query.status = status;
    return { base, query };
}

// Plain fields Mongo can sort natively. date_* sort by the shift date —
// more useful for a jobs list than createdAt (newest/oldest kept for
// back-compat). Ties broken by start time so a day's jobs read in order.
const NATIVE_SORTS: Record<string, Record<string, 1 | -1>> = {
    newest: { createdAt: -1 },
    oldest: { createdAt: 1 },
    a_z: { title: 1 },
    z_a: { title: -1 },
    date_desc: { date: -1, startTime: -1 },
    date_asc: { date: 1, startTime: 1 },
    title_asc: { title: 1 },
};
// priority/status have a meaningful order that isn't alphabetical, so they
// are ranked in memory. Fine at one company's scale.
const RANK_SORTS: Record<string, { field: "priority" | "status"; order: Record<string, number>; direction: 1 | -1 }> = {
    priority_desc: { field: "priority", order: { low: 0, medium: 1, high: 2, urgent: 3 }, direction: -1 },
    status_asc: { field: "status", order: { draft: 0, published: 1, completed: 2, cancelled: 3 }, direction: 1 },
};

async function findJobs(query: Record<string, unknown>, sort: string, skip: number, limit: number) {
    const rankSort = RANK_SORTS[sort];
    if (rankSort) {
        const all = await Job.find(query).populate("client", "name").populate("site", "name");
        all.sort((a: any, b: any) => {
            const ra = rankSort.order[a[rankSort.field]] ?? -1;
            const rb = rankSort.order[b[rankSort.field]] ?? -1;
            return (ra - rb) * rankSort.direction || a.date - b.date;
        });
        return { jobs: all.slice(skip, skip + limit), total: all.length };
    }
    const [jobs, total] = await Promise.all([
        Job.find(query)
            .populate("client", "name")
            .populate("site", "name")
            .sort(NATIVE_SORTS[sort] ?? NATIVE_SORTS.date_asc)
            .skip(skip)
            .limit(limit),
        Job.countDocuments(query),
    ]);
    return { jobs, total };
}

/** Adds workers, staffing, attention reasons and multi-day / repeat labels to each job. */
async function enrichJobs(jobs: InstanceType<typeof Job>[], companyId: string) {
    const ids = jobs.map(j => j._id);
    const assignments = await JobAssignment.find({ job: { $in: ids }, isDeleted: false })
        .populate("worker", "fullname email profilePhoto worker")
        .lean();

    // Flatten the populated worker onto the assignment — same shape getJob
    // returns: { fullname, email, ... } directly, no nested `worker`.
    const byJob = new Map<string, any[]>();
    for (const { worker, ...rest } of assignments) {
        const flat = {
            ...rest,
            email: (worker as any)?.email,
            profilePhoto: (worker as any)?.profilePhoto ?? null,
            worker: (worker as any)?._id,
        };
        const key = rest.job.toString();
        byJob.set(key, [...(byJob.get(key) ?? []), flat]);
    }

    const groups = [...new Set(jobs.map(j => j.bookingGroup).filter(Boolean))] as string[];
    const recurringIds = [...new Set(jobs.map(j => j.recurringJob?.toString()).filter(Boolean))];
    const [groupJobs, recurring] = await Promise.all([
        groups.length
            ? Job.find({ company: companyId, bookingGroup: { $in: groups }, isDeleted: false })
                .select("_id bookingGroup date").lean()
            : [],
        recurringIds.length
            ? recurringJobModel.find({ _id: { $in: recurringIds } }).select("frequency interval").lean()
            : [],
    ]);
    const positions = bookingPositions(groupJobs as any);
    const repeatById = new Map<string, string | null>((recurring as any[]).map(r => [r._id.toString(), describeRepeat(r.frequency, r.interval)]));
    const today = toUtcDay(new Date());

    return jobs.map(job => {
        const id = job._id.toString();
        const workers = byJob.get(id) ?? [];
        const staffing = staffingFor(job.requiredWorkers, workers.map(w => w.status));
        return {
            ...job.toObject(),
            workers,
            staffing,
            attention: attentionReasons(job as any, staffing, today),
            bookingPosition: positions.get(id) ?? null,
            repeat: job.recurringJob ? repeatById.get(job.recurringJob.toString()) ?? null : null,
        };
    });
}

export const getAllJobs: MiddlewareFn = async (req, res): Promise<void> => {
    const params = req.query as ListParams;
    const companyId = String(req.user.company_id);
    const sort = params.sort ?? "date_asc";
    const limit = Math.min(200, Math.max(1, Number(params.limit) || 100));
    const currentPage = Math.max(1, Number(params.page) || 1);

    const { base, query } = await buildJobListQuery(companyId, params);
    const [{ jobs, total }, counts, problems] = await Promise.all([
        findJobs(query, sort, (currentPage - 1) * limit, limit),
        Job.aggregate<{ _id: string; n: number }>([{ $match: base }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
        // Badge for the "Needs attention" chip: same filters, any status tab.
        upcomingProblemIds(base),
    ]);

    const statusCounts: Record<string, number> = { all: 0, draft: 0, published: 0, completed: 0, cancelled: 0 };
    for (const c of counts) {
        statusCounts[c._id] = c.n;
        statusCounts.all += c.n;
    }

    res.status(StatusCodes.OK).json({
        success: true,
        jobs: await enrichJobs(jobs, companyId),
        totalJobs: total,
        totalPages: Math.ceil(total / limit),
        currentPage,
        statusCounts,
        attentionCount: problems.attention.size,
    });
};

const EXPORT_LIMIT = 5000;

// GET /jobs/export — the same filters as the list, every match, as CSV.
export const exportJobs: MiddlewareFn = async (req, res): Promise<void> => {
    const params = req.query as ListParams;
    const companyId = String(req.user.company_id);
    const { query } = await buildJobListQuery(companyId, params);
    const { jobs, total } = await findJobs(query, params.sort ?? "date_asc", 0, EXPORT_LIMIT);
    const rows = await enrichJobs(jobs, companyId);

    const csv = toCsv([
        ["Date", "Start", "End", "Hours", "Title", "Client", "Site", "Location", "Status", "Priority",
            "Workers needed", "Confirmed", "Invited", "Workers", "Booking", "Repeats"],
        ...rows.map((j: any) => [
            dayjs.utc(j.date).format("YYYY-MM-DD"),
            j.startTime,
            j.endTime,
            Math.round(((j.minutes ?? 0) / 60) * 100) / 100,
            j.title,
            j.client?.name ?? "",
            j.site?.name ?? j.siteSnapshot?.name ?? "",
            j.location,
            j.status,
            j.priority,
            j.staffing.required,
            j.staffing.filled,
            j.staffing.pending,
            j.workers
                .filter((w: any) => w.status !== "declined" && w.status !== "cancelled")
                .map((w: any) => w.fullname ?? w.email)
                .join("; "),
            j.bookingPosition ? `Day ${j.bookingPosition.day} of ${j.bookingPosition.of}` : "",
            j.repeat ?? "",
        ]),
    ]);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="jobs-${dayjs().format("YYYY-MM-DD")}.csv"`);
    if (total > EXPORT_LIMIT) res.setHeader("X-Export-Truncated", String(total));
    res.status(StatusCodes.OK).send("﻿" + csv);
};
export const duplicateJob: MiddlewareFn = async (req, res) => {
    const { id } = req.params;
    const companyId = getReqUser(req).company_id;

    // Company-scoped so one tenant can't duplicate (and thereby read the
    // full contents of) another tenant's job by guessing an id.
    const job = await Job.findOne({ _id: id, isDeleted: false, company: companyId.toString() });

    if (!job) {
        throw new BadRequestError("Cannot find job with this id");
    }

    const jobData = job.toObject() as Record<string, any>;

    delete jobData._id;
    delete jobData.createdAt;
    delete jobData.updatedAt;
    delete jobData.__v;

    // "Copy to next week" sends { shiftDays: 7 }: same job, a week later,
    // same title. A plain duplicate keeps the date and says "(Copy)".
    const shiftDays = Number(req.body?.shiftDays ?? 0);
    if (!Number.isInteger(shiftDays) || shiftDays < 0 || shiftDays > 366) {
        throw new BadRequestError("shiftDays must be a whole number of days between 0 and 366.");
    }
    await assertCanCreateJob(companyId, 1);

    const duplicatedJob = await Job.create({
        ...jobData,

        title: shiftDays ? jobData.title : `${jobData.title} (Copy)`,
        // A day's task ("Clean room 3") belongs to that day, not the copy.
        task: "",
        date: shiftDays ? dayjs.utc(jobData.date).add(shiftDays, "day").toDate() : jobData.date,
        // A copy is its own booking — keeping the group would turn
        // "Day 1 of 3" into "Day 1 of 4" on the originals.
        bookingGroup: null,
        // Fresh job: none of the source's reminders/alerts/billing apply.
        invoice: null,
        billingStatus: jobData.billingStatus === "not_billable" ? "not_billable" : "pending",
        clientReminderSentAt: null,
        unfilledDayBeforeAlertSentAt: null,
        unfilledUrgentAlertSentAt: null,
        creatorStartingSoonAlertSentAt: null,
        clientCompletedNotifiedAt: null,
        clientRating: undefined,
        clientReviewComment: undefined,
        clientReviewedAt: undefined,
        checklist: (jobData.checklist ?? []).map((i: any) => ({ text: i.text, done: false, completedBy: null, completedAt: null })),

        // Usually safer to reset these
        status: "draft",
        // isPublished: false,

        // A duplicate stands alone — it isn't an occurrence of the source
        // job's recurring series. Keeping recurringJob would also collide
        // with the unique (recurringJob, date) index since the date matches.
        recurringJob: null,
        isTemplate: false,

        // Explicitly the requester's own company — never trust the spread
        // copy of the source job's own field for this, even though it's
        // already guaranteed to match now that the fetch above is scoped.
        company: companyId.toString(),

        // Current user becomes creator
        createdBy: req.user.user_id,
    });

    // Only people still on the source job — not those who declined or were removed.
    const jobAssignments = await JobAssignment.find({ job: job._id, isDeleted: false, status: { $nin: ["declined", "cancelled"] } });

    if (jobAssignments.length) {
        const autoAcceptWorkerIds = new Set(
            (await userModel.find({ _id: { $in: jobAssignments.map(ja => ja.worker) }, autoAcceptAssignments: true }).select("_id"))
                .map(u => u._id.toString())
        );
        const assignmentNow = new Date();
        await JobAssignment.insertMany(
            jobAssignments.map((ja) => ({
                // New assignment for a fresh draft job — none of the
                // source's accept/decline/check-in history applies here.
                job: duplicatedJob._id,
                worker: ja.worker,
                createdBy: req.user.user_id,
                payRate: ja.payRate,
                payRateIsCustom: !!ja.payRateIsCustom,
                company: companyId,
                fullname: ja.fullname,
                ...(duplicatedJob.autoAccept || autoAcceptWorkerIds.has(ja.worker.toString()) ? { status: "accepted", acceptedAt: assignmentNow } : {}),
            })),
            { ordered: false }
        );
    }

    res.status(StatusCodes.CREATED).json({
        success: true,
        msg: "Job duplicated successfully",
        job: duplicatedJob,
    });
};
export const getJob: MiddlewareFn = async (
    req,
    res
): Promise<void> => {
    const job = await Job.findOne({
        _id: req.params.id,
        isDeleted: false,
        isTemplate: { $ne: true },
        company: getReqUser(req).company_id.toString(),
    })
        .populate("client", "name status contacts phone billingEmail address defaultChargeType defaultChargeRate")
        .populate("sourceQuote", "quoteNumber")
    const assignments = await JobAssignment.find({
        job: req.params.id,
        isDeleted: false,
    }).populate("worker", "fullname email profilePhoto").lean();

    if (!job) throw new NotFoundError("job not found ")

    // Flatten the populated worker onto the assignment itself — the caller
    // wants { fullname, email, ... } directly, not nested under `worker`.
    // `fullname` is already denormalised on the assignment; only `email`
    // actually needs pulling out of the populated doc. `worker` itself (the
    // User id) still needs to survive under its own key though — it's what
    // the frontend's workerSchema requires and what JobDetailPage's
    // "view worker profile" links navigate with; destructuring it out to
    // read .email must not mean dropping it from the response.
    //
    // hoursWorked isn't a stored field (only the workedMinutes virtual,
    // which .lean() can't see) — computed here the same approvedMinutes-first
    // way every other controller in this app does it, so the frontend's
    // "trust hoursWorked once checked out" reads (JobDetailPage, the manual
    // invoice form's auto-populate) get a real number instead of always 0.
    const workers = assignments.map(({ worker, ...rest }: any) => {
        const grossMinutes =
            rest.checkedInAt && rest.checkedOutAt
                ? Math.round((new Date(rest.checkedOutAt).getTime() - new Date(rest.checkedInAt).getTime()) / 60_000)
                : 0;
        const breakMinutes = (rest.breaks ?? []).reduce((sum: number, b: any) => {
            if (!b.startedAt || !b.endedAt) return sum;
            return sum + Math.round((new Date(b.endedAt).getTime() - new Date(b.startedAt).getTime()) / 60_000);
        }, 0);
        const workedMinutes = Math.max(0, grossMinutes - breakMinutes);
        const payableMinutes = rest.approvedMinutes != null ? rest.approvedMinutes : workedMinutes;

        return {
            ...rest,
            worker: worker?._id,
            email: worker?.email,
            profilePhoto: worker?.profilePhoto ?? null,
            hoursWorked: Math.round((payableMinutes / 60) * 100) / 100,
        };
    });

    res.status(StatusCodes.OK).json({
        success: true,
        job: {
            ...job.toObject(),
            workers,
        },
    });
};
const UPDATE_JOB_ALLOWED_FIELDS = [
    "title", "description", "task", "location", "address", "coordinates",
    "requiredWorkers", "priority", "supervisor", "payRate", "chargeRate", "chargeType", "chargeAmount",
    "notes", "instructions", "status","geofenceMode","geofenceRadiusMeters",
    "openToClaims", "requiresApproval", "checklist", "autoAccept",
] as const;

// Same list plus client/site/date/startTime/endTime, which updateJob applies
// through their own special-cased branches below rather than the allowlist
// loop above. Used only to diff `job` (pre-update) against `updatedJob`
// (post) for the activity log — see the job_updated/job_published logging
// right after the status is resolved.
const JOB_ACTIVITY_DIFF_FIELDS = [
    ...UPDATE_JOB_ALLOWED_FIELDS, "date", "startTime", "endTime", "client", "site",
] as const;

// JobAssignment enforces a unique (job, worker) pair (see the index in
// JobAssignment.ts) — a worker can only ever have ONE assignment doc per
// job, including a terminal (cancelled/declined) or soft-deleted one.
// Re-selecting a previously-removed worker in updateJob must therefore
// REVIVE that same doc, never insert a second one (which would throw
// E11000). A revived assignment starts exactly like a brand new one — every
// bit of state left over from its previous run on this job is cleared here,
// matching each field's own schema default (or null where none is declared).
const ASSIGNMENT_REVIVE_RESET = {
    cancelledAt: null, cancelledBy: null, cancellationType: null, cancellationReason: "",
    acceptedAt: null, declinedAt: null, checkedInAt: null, checkedOutAt: null, completedAt: null,
    checkInLocation: null, checkOutLocation: null, breaks: [], autoCompleted: false,
    autoCloseLeaseAt: null, autoCloseLeaseId: null, pendingApproval: false,
    giveawayOfferedAt: null, giveawayNote: "", giveawayTakenBy: null, giveawayFrom: null,
    actualMinutes: null, approvedMinutes: null, overtimeMinutes: 0, overtimeStatus: "none",
    clockOutReason: null, clockOutNote: "", overtimeReviewedBy: null, overtimeReviewedAt: null,
    missedShiftDetectedAt: null, missedShiftReviewDeadline: null, missedShiftReviewStatus: "none",
    missedShiftRequestedStartTime: null, missedShiftRequestedEndTime: null, missedShiftReason: null,
    missedShiftNote: "", missedShiftRequestedAt: null, missedShiftReviewedBy: null, missedShiftReviewedAt: null,
    missedShiftReviewNote: "", missedShiftApprovedStartTime: null, missedShiftApprovedEndTime: null,
    manuallyAdjusted: false, adjustedBy: null, adjustedAt: null, adjustmentReason: "",
    workerNotes: "", managerNotes: "", completionPhotos: [],
    billingStatus: "not_billable", invoice: null, isDeleted: false,
    reminderSentAt: null, checkInDistanceMeters: null, checkInFlagged: false,
    checkInSyncedOffline: false, checkOutSyncedOffline: false,
} as const;

export const updateJob: MiddlewareFn = async (req, res) => {
    const currentUserId = getReqUser(req).user_id;
    const companyId = getReqUser(req).company_id;

    const job = await Job.findOne({ _id: req.params.id, isDeleted: false, company: companyId.toString() });
    if (!job) {
        throw new BadRequestError("Job not found.");
    }

    if (req.body.openToClaims === true && !job.openToClaims) {
        await assertFeatureEnabledForCompany(companyId, "openShifts");
    }

    // A draft was never live — nobody could have worked it — so it stays
    // fully editable no matter what date it's set to. Anything else locks
    // its date/time/pay/charge/staffing once the shift date has passed, or
    // once it's explicitly completed/cancelled: retroactively changing
    // those on a shift that already happened (or was called off) silently
    // corrupts payroll and invoicing records, or rewrites who's on record
    // for it. Everything else (title, notes, instructions, etc.) stays
    // editable either way. Mirrored client-side by isJobLocked() in
    // utils/jobLock.ts, which mutes the edit entry points.
    if (job.status !== "draft") {
        const isPastDate = toUtcDay(job.date) < toUtcDay(new Date());
        const isInvoiced = job.billingStatus === "invoiced";
        const isLocked = isPastDate || job.status === "completed" || job.status === "cancelled" || isInvoiced;

        if (isLocked) {
            const numDiffers = (raw: unknown, current: number) => raw !== undefined && Number(raw) !== current;
            const strDiffers = (raw: unknown, current: string) => raw !== undefined && String(raw) !== current;

            const attemptedChanges: string[] = [];
            if (req.body.date !== undefined && toUtcDay(req.body.date).getTime() !== job.date.getTime()) {
                attemptedChanges.push("date");
            }
            if (strDiffers(req.body.startTime, job.startTime)) attemptedChanges.push("start time");
            if (strDiffers(req.body.endTime, job.endTime)) attemptedChanges.push("end time");
            if (numDiffers(req.body.payRate, job.payRate)) attemptedChanges.push("pay rate");
            if (numDiffers(req.body.chargeRate, job.chargeRate)) attemptedChanges.push("charge rate");
            if (numDiffers(req.body.chargeAmount, job.chargeAmount)) attemptedChanges.push("charge amount");
            if (strDiffers(req.body.chargeType, job.chargeType)) attemptedChanges.push("charge type");

            // Deep-compares text/done only — completedBy/completedAt are set
            // by worker actions elsewhere, not this admin-facing payload.
            if (req.body.checklist !== undefined) {
                const normalizeChecklist = (list: unknown) =>
                    JSON.stringify(
                        (Array.isArray(list) ? list : []).map((i: any) => ({ text: i?.text ?? "", done: !!i?.done }))
                    );
                if (normalizeChecklist(req.body.checklist) !== normalizeChecklist(job.checklist)) {
                    attemptedChanges.push("checklist");
                }
            }

            // Compared by email set, not array identity — the frontend
            // resends the full current roster on every edit regardless of
            // what's actually changing, so only a real add/remove counts.
            if (req.body.workers !== undefined) {
                let incomingWorkers: any[] = [];
                try {
                    incomingWorkers = typeof req.body.workers === "string" ? JSON.parse(req.body.workers) : req.body.workers;
                } catch {
                    incomingWorkers = [];
                }
                const incomingEmails = new Set(
                    (Array.isArray(incomingWorkers) ? incomingWorkers : [])
                        .map((w: any) => w?.email ?? w?.worker?.email)
                        .filter(Boolean)
                );
                const currentAssignmentsForLock = await JobAssignment.find({ job: job._id, isDeleted: false }).populate("worker", "email");
                const currentEmails = new Set(
                    currentAssignmentsForLock.map((a: any) => a.worker?.email).filter(Boolean)
                );
                const sameRoster = incomingEmails.size === currentEmails.size
                    && [...incomingEmails].every(e => currentEmails.has(e));
                if (!sameRoster) {
                    attemptedChanges.push("assigned workers");
                }
            }

            // Same null/""-normalization as the real client/site resolution
            // further down — reassigning either after the fact rewrites who
            // was actually billed/worked for already-completed, possibly
            // already-invoiced time.
            if (req.body.client !== undefined) {
                const currentClientId = job.client ? job.client.toString() : null;
                const requestedClientId = req.body.client === null || req.body.client === "" ? null : req.body.client;
                if (requestedClientId !== currentClientId) attemptedChanges.push("client");
            }
            if (req.body.site !== undefined) {
                const currentSiteId = job.site ? job.site.toString() : null;
                const requestedSiteId = req.body.site === null || req.body.site === "" ? null : req.body.site;
                if (requestedSiteId !== currentSiteId) attemptedChanges.push("site");
            }

            if (attemptedChanges.length) {
                // "Already invoiced" only when that's actually why it's
                // locked — a past/completed/cancelled invoiced job keeps the
                // original framing, since both are true there anyway.
                const reason = isInvoiced && !isPastDate && job.status !== "completed" && job.status !== "cancelled"
                    ? "this job has already been invoiced"
                    : "this job has already happened";
                throw new BadRequestError(
                    `${reason[0].toUpperCase()}${reason.slice(1)}, so its ${attemptedChanges.join(", ")} can no longer be changed.`
                );
            }
        }
    }
    

    // Both are optional on the request — a caller editing only e.g. workers
    // or notes shouldn't have to resend the existing shift time. Only a
    // request that actually tries to change one of them needs both present.
    const startTime = req.body.startTime ?? job.startTime;
    const endTime = req.body.endTime ?? job.endTime;
    if (!startTime || !endTime) {
        throw new BadRequestError("Start time and end time are required.");
    }

    // Captured before anything is written — workers who already accepted
    // (or are currently on) this shift aren't blocked from a date/time edit
    // (see the lock check above, which only blocks past/completed/cancelled
    // jobs), but nothing has ever told them it changed. Compared against
    // the pre-update `job`, not `updateFields`, since a request that
    // doesn't touch date at all must never look like a change.
    const previousDate = job.date;
    const previousStartTime = job.startTime;
    const previousEndTime = job.endTime;
    const scheduleChanged =
        startTime !== previousStartTime ||
        endTime !== previousEndTime ||
        (req.body.date !== undefined && toUtcDay(req.body.date).getTime() !== job.date.getTime());


    // The value this request leaves autoAccept at, whether or not it's the
    // field being changed right now — read before updatedJob exists so a
    // request that assigns new workers AND flips autoAccept on in the same
    // call gives those new assignments the new value, not the stale one.
    const effectiveAutoAccept = req.body.autoAccept !== undefined ? !!req.body.autoAccept : !!job.autoAccept;

    // `workers` being entirely absent means "leave assignments alone" (e.g.
    // the caller is only editing the title) — an explicit [] is what clears
    // every assignment, never an omitted field.
    let usersToAssign: any[] = [];
  

        // Set only when the payload includes `workers`: worker id → custom rate.
        let customRateByWorkerId: Map<string, number> | null = null;

        if (req.body.workers !== undefined) {
            let workers: any[];
            try {
                workers = typeof req.body.workers === "string" ? JSON.parse(req.body.workers) : req.body.workers;
            } catch {
                throw new BadRequestError("Invalid workers payload");
            }
            if (!Array.isArray(workers)) {
                throw new BadRequestError("Invalid workers payload");
            }

            // Accept either shape: a flat { email } (what createJob expects) or a
            // populated assignment's nested { worker: { email } } — the frontend
            // sends whichever it currently has on hand for each worker row.
            const workerEmails = workers
                .map((w: any) => w?.email ?? w?.worker?.email)
                .filter(Boolean);

            // A non-empty workers array that resolves to zero emails means the
            // payload shape wasn't recognised — never treat that as "unassign
            // everyone", which is what silently happened before this guard.
            if (workers.length > 0 && workerEmails.length === 0) {
                throw new BadRequestError("Invalid workers payload — each worker must include an email.");
            }

            const selectedUsers = workerEmails.length
                ? await userModel.find({ email: { $in: workerEmails }, isActive: true })
                : [];

            const foundEmails = new Set(selectedUsers.map(u => u.email));
            const missingEmails = workerEmails.filter(e => !foundEmails.has(e));
            if (missingEmails.length) {
                throw new BadRequestError(`No active account found for: ${missingEmails.join(", ")}`);
            }

            const customPayRates = parseCustomPayRates(workers);
            customRateByWorkerId = new Map(
                selectedUsers
                    .filter(u => customPayRates.has(u.email))
                    .map(u => [u._id.toString(), customPayRates.get(u.email)!])
            );
            const newDefaultPay = Number(req.body.payRate ?? job.payRate ?? 0);

            // Fetch EVERY doc for this job, live or terminal — needed below
            // to tell "never assigned here before" (insert) apart from
            // "previously removed/declined/no-showed on this exact job"
            // (revive the existing doc instead; see ASSIGNMENT_REVIVE_RESET).
            const currentAssignments = await JobAssignment.find({ job: job._id });
            const selectedWorkerIds = selectedUsers.map(u => u._id.toString());
            const assignmentByWorkerId = new Map(currentAssignments.map(a => [a.worker.toString(), a]));

            const isLive = (a: InstanceType<typeof JobAssignment>) =>
                !a.isDeleted && a.status !== "cancelled" && a.status !== "declined";
            const liveAssignments = currentAssignments.filter(isLive);
            const liveWorkerIds = liveAssignments.map(a => a.worker.toString());

            const assignmentsToRemove = liveAssignments.filter(
                a => !selectedWorkerIds.includes(a.worker.toString())
            );
            // Selected workers not currently live on this job — some have no
            // doc at all yet (brand new), others have a terminal doc for
            // this exact (job, worker) pair that needs reviving.
            usersToAssign = selectedUsers.filter(
                u => !liveWorkerIds.includes(u._id.toString())
            );
            const usersToCreate = usersToAssign.filter(u => !assignmentByWorkerId.has(u._id.toString()));
            const assignmentsToRevive = usersToAssign
                .map(u => assignmentByWorkerId.get(u._id.toString()))
                .filter((a): a is InstanceType<typeof JobAssignment> => !!a);

            if (assignmentsToRemove.length) {
                const removedAt = new Date();
                await JobAssignment.updateMany(
                    { _id: { $in: assignmentsToRemove.map(a => a._id) } },
                    {
                        isDeleted: true,
                        cancelledAt: removedAt,
                        cancelledBy: currentUserId,
                        cancellationType: "manager",
                    }
                );

                await logActivityMany(
                    assignmentsToRemove.map(a => ({
                        job: job._id,
                        jobDate: job.date,
                        assignment: a._id,
                        worker: a.worker,
                        type: "worker_unassigned",
                        actor: currentUserId,
                    }))
                );
            }

            if (usersToCreate.length) {
                const assignmentNow = new Date();
                await JobAssignment.insertMany(
                    usersToCreate.map(user => ({
                        job: job._id,
                        worker: user._id,
                        createdBy: currentUserId,
                        company: companyId,
                        ...assignmentPay(newDefaultPay, customRateByWorkerId!.get(user._id.toString())),
                        fullname: user.fullname,
                        ...(effectiveAutoAccept || user.autoAcceptAssignments ? { status: "accepted", acceptedAt: assignmentNow } : {}),
                    }))
                );
            }

            if (assignmentsToRevive.length) {
                const assignmentNow = new Date();
                await Promise.all(assignmentsToRevive.map(assignment => {
                    const user = selectedUsers.find(u => u._id.toString() === assignment.worker.toString())!;
                    const accepted = effectiveAutoAccept || user.autoAcceptAssignments;
                    return JobAssignment.updateOne(
                        { _id: assignment._id },
                        {
                            $set: {
                                ...ASSIGNMENT_REVIVE_RESET,
                                fullname: user.fullname,
                                createdBy: currentUserId,
                                ...assignmentPay(newDefaultPay, customRateByWorkerId!.get(user._id.toString())),
                                status: accepted ? "accepted" : "pending",
                                ...(accepted ? { acceptedAt: assignmentNow } : {}),
                            },
                        }
                    );
                }));
            }
        }

    // ── Pay rates on workers already on the job ──────────────────────────────
    // New and revived assignments got their rate above. Workers who stay on
    // the job follow the edit too — but only while their shift hasn't
    // started (pending/accepted), and never on a locked job: pay on a shift
    // in progress or done is payroll history, not something an edit to the
    // job should rewrite.
    {
        const payEditable = job.status === "draft" || !(
            toUtcDay(job.date) < toUtcDay(new Date()) ||
            job.status === "completed" || job.status === "cancelled" || job.billingStatus === "invoiced"
        );
        const newDefaultPay = Number(req.body.payRate ?? job.payRate ?? 0);
        const notStarted = { job: job._id, isDeleted: false, status: { $in: ["pending", "accepted"] as ("pending" | "accepted")[] } };

        if (payEditable && customRateByWorkerId) {
            // Full roster sent: the payload is the source of truth for who
            // has a custom rate — anyone without one goes back to the default.
            const stayed = await JobAssignment.find(notStarted).select("worker payRate payRateIsCustom").lean();
            const ops = stayed
                .map(a => ({ a, next: assignmentPay(newDefaultPay, customRateByWorkerId!.get(a.worker.toString())) }))
                .filter(({ a, next }) => a.payRate !== next.payRate || !!a.payRateIsCustom !== next.payRateIsCustom)
                .map(({ a, next }) => ({ updateOne: { filter: { _id: a._id }, update: { $set: next } } }));
            if (ops.length) await JobAssignment.bulkWrite(ops);
        } else if (payEditable && req.body.payRate !== undefined && Number(req.body.payRate) !== job.payRate) {
            // Only the default changed: move everyone who's on the default.
            await JobAssignment.updateMany(
                { ...notStarted, payRateIsCustom: { $ne: true } },
                { $set: { payRate: newDefaultPay } }
            );
        }
    }

    // Allowlisted — never spread req.body, or clients can set company/
    // createdBy/isDeleted/isTemplate/recurringJob directly.
    const updateFields: Record<string, any> = {
        startTime,
        endTime,
        minutes: jobDurationMinutes(startTime, endTime),
    };
    for (const key of UPDATE_JOB_ALLOWED_FIELDS) {
        if (req.body[key] !== undefined) updateFields[key] = req.body[key];
    }
    if (updateFields.task !== undefined) {
        updateFields.task = typeof updateFields.task === "string" ? updateFields.task.trim() : "";
        if (updateFields.task.length > 500) throw new BadRequestError("The task is too long (max 500 characters).");
    }
    // Same cap as createJob — the admin UI resends the whole list (including
    // already-completed items, to preserve worker progress), so this only
    // needs a sanity limit, not the same "strip done/completedBy" treatment
    // createJob gives a brand-new job's checklist.
    if (Array.isArray(updateFields.checklist)) {
        updateFields.checklist = updateFields.checklist
            .filter((item: any) => typeof item?.text === "string" && item.text.trim().length > 0)
            .slice(0, 50)
            .map((item: any) => ({
                text: String(item.text).trim().slice(0, 200),
                done: Boolean(item.done),
                completedBy: item.completedBy ?? null,
                completedAt: item.completedAt ?? null,
            }));
    }
    if (req.body.date !== undefined) {
        updateFields.date = toUtcDay(req.body.date);
    }

    // Handled separately from the generic allowlist loop above — unlike
    // every other field, this one needs validation (tenant-scoped,
    // not-deleted, active) rather than a blind copy, and null is a
    // legitimate explicit value (removes the client) that the loop's
    // `!== undefined` check wouldn't distinguish from "not provided".
    // Client charge defaults are a creation-time convenience only — this
    // does NOT re-apply defaultChargeRate/defaultChargeType when the
    // client changes, so an existing custom rate is never silently overwritten.
    //
    // Only re-resolves the client when it's actually changing. The edit
    // form always resubmits the current client id (or "" if none) whether
    // or not the manager touched it, so re-validating unconditionally meant
    // a client going inactive after the fact silently blocked editing every
    // other field on any job that already referenced it.
    if (req.body.client !== undefined) {
        const currentClientId = job.client ? job.client.toString() : null;
        const requestedClientId = req.body.client === null || req.body.client === "" ? null : req.body.client;

        if (requestedClientId !== currentClientId) {
            if (requestedClientId === null) {
                updateFields.client = null;
            } else {
                const clientDoc = await resolveJobClient(requestedClientId, companyId);
                updateFields.client = clientDoc?._id ?? null;
            }
        }
    }

    // Same "only re-resolve when actually changing" discipline as client
    // above. Switching to a one-off location clears site/siteSnapshot and
    // leaves location/address/coordinates/geofence exactly as whatever this
    // same request submitted for them (the generic allowlist loop above
    // already picked those up) — never regenerated just because the edit
    // form resubmitted the job's other, unrelated fields.
    if (req.body.site !== undefined) {
        const currentSiteId = job.site ? job.site.toString() : null;
        const requestedSiteId = req.body.site === null || req.body.site === "" ? null : req.body.site;

        if (requestedSiteId !== currentSiteId) {
            if (requestedSiteId === null) {
                updateFields.site = null;
                updateFields.siteSnapshot = null;
            } else {
                // A client changing in this same request resolves the site
                // against the NEW client, not the job's old one.
                const clientIdForSite = updateFields.client !== undefined ? updateFields.client : job.client;
                const clientDocForSite = clientIdForSite
                    ? await resolveJobClient(clientIdForSite.toString(), companyId)
                    : null;
                const siteDoc = await resolveJobSite(requestedSiteId, companyId, clientDocForSite);

                updateFields.site = siteDoc!._id;
                updateFields.siteSnapshot = buildSiteSnapshot(siteDoc!);
                if (updateFields.location === undefined) updateFields.location = siteDoc!.name;
                if (updateFields.address === undefined) updateFields.address = formatAddress(siteDoc!.address) ?? "";
                if (updateFields.coordinates === undefined && siteDoc!.coordinates?.lat != null) {
                    updateFields.coordinates = siteDoc!.coordinates;
                }
                if (updateFields.geofenceMode === undefined) updateFields.geofenceMode = siteDoc!.geofenceMode ?? null;
                if (updateFields.geofenceRadiusMeters === undefined) {
                    updateFields.geofenceRadiusMeters = siteDoc!.geofenceRadiusMeters ?? undefined;
                }
            }
        }
    }

    // "Completed" means the work actually happened — the reminder cron,
    // missed-shift detection, and fixed-price invoicing eligibility all key
    // off Job.status === "completed" to mean exactly that. Allowing it on a
    // still-future date would silently break the first two (both filter to
    // status: "published" and would just skip this job on the real shift
    // day) and make the third lie about work that hasn't happened yet.
    // Cancelling is the right tool for "this job won't run as scheduled."
    const targetStatus = updateFields.status ?? job.status;
    const targetDate = updateFields.date ?? job.date;
    if (targetStatus === "completed" && job.status !== "completed" && toUtcDay(targetDate) > toUtcDay(new Date())) {
        throw new BadRequestError(
            "This job's shift hasn't happened yet, so it can't be marked completed. Fix the date if it's wrong, or cancel the job instead."
        );
    }

    let updatedJob;
    try {
        updatedJob = await Job.findByIdAndUpdate(job._id, updateFields, {
            new: true,
            runValidators: true,
        });
    } catch (err: any) {
        // The recurringJob+date unique index (jobModel.ts) rejecting this is a
        // real conflict, not a bug — another occurrence in the same series
        // already owns that date. Surfaced as a clear message instead of the
        // raw MongoServerError, which otherwise bubbles up as an opaque 500.
        if (err?.code === 11000 && err?.keyPattern?.recurringJob && err?.keyPattern?.date) {
            throw new BadRequestError(
                "This recurring schedule already has a shift on that date. Pick a different date, or edit that occurrence directly instead."
            );
        }
        throw err;
    }

    if (!updatedJob) {
        throw new BadRequestError("Job not found.");
    }

    // autoAccept just turned on for this job (wasn't before) — sweep up
    // whatever's currently pending on it too, same "cover what's already
    // sitting there" behaviour as the worker-level and schedule-level
    // toggles. Scoped to this one job, so nothing else that worker is on
    // is touched.
    if (updatedJob.autoAccept && !job.autoAccept) {
        await sweepAcceptPendingAssignments({ jobIds: [updatedJob._id] });
    }

    if (usersToAssign.length) {
        await logActivity({
            job: updatedJob._id,
            type: "workers_assigned",
            actor: currentUserId,
            workers: usersToAssign.map(u => u._id),
        });
    }

    // Draft jobs never notify — see the matching gate in createJob. Who gets
    // notified here depends on whether this request just published the job:
    //   - still draft: nobody, even if workers were added in this request.
    //   - draft -> published just now: EVERYONE currently assigned, not only
    //     usersToAssign — anyone assigned while it was still a draft was
    //     silently added and has never been told.
    //   - already published (no draft transition): only usersToAssign, same
    //     as before.
    const oldStatus = job.status;
    const newStatus = updateFields.status ?? oldStatus;

    // A cancelled job takes its still-live assignments down with it — nobody
    // is actually going to work a shift the job itself called off. Terminal
    // assignments (already completed/declined/cancelled) are left exactly as
    // they are; a worker who'd already finished or bowed out keeps that
    // record. Shared with the staff "approve cancellation request" endpoint
    // (jobChangeRequestController.ts) — see applyJobCancellationSideEffects.
    if (newStatus === "cancelled" && oldStatus !== "cancelled") {
        await applyJobCancellationSideEffects(updatedJob, { actorId: currentUserId, clientVisible: oldStatus === "published" });
    } else {
        // Every other edit through this endpoint — including the "Approve"/
        // publish status change on the Job Detail page — never wrote
        // anything to the activity log. job_updated/job_published are
        // already in ActivityLog's enum and JobDetailPage already renders
        // them (recordFormatUI), but nothing ever actually logged them.
        // Diffed against the pre-update `job`, via JSON.stringify so object
        // fields (coordinates, checklist) compare by content, not reference.
        const changes = JOB_ACTIVITY_DIFF_FIELDS
            .map(field => ({ field, from: (job as any)[field], to: (updatedJob as any)[field] }))
            .filter(c => JSON.stringify(c.from ?? null) !== JSON.stringify(c.to ?? null));

        if (changes.length) {
            await logActivity({
                job: updatedJob._id,
                jobDate: updatedJob.date,
                type: oldStatus === "draft" && newStatus === "published" ? "job_published" : "job_updated",
                actor: currentUserId,
                changes,
            });
        }
    }

    let workersToNotify: { _id: mongoose.Types.ObjectId; email: string; fullname: string; autoAcceptAssignments?: boolean }[] = [];
    if (newStatus === "draft") {
        workersToNotify = [];
    } else if (oldStatus === "draft") {
        const liveAssignments = await JobAssignment.find({ job: updatedJob._id, isDeleted: false })
            .populate("worker", "fullname email autoAcceptAssignments");
        workersToNotify = liveAssignments
            .map(a => a.worker as any)
            .filter(Boolean);
    } else {
        workersToNotify = usersToAssign;
    }

    if (workersToNotify.length) {
        // Fire-and-forget, same as createJob — uses the just-updated job so a
        // manager who changes the time/location and adds workers in the same
        // request notifies with the final details, not the stale pre-update ones.
        const notifyingCompany = await Company.findById(req.user.company_id).select("name emailSettings").lean();
        Promise.all(
            workersToNotify.map(u =>
                Promise.all([
                    sendShiftAssigned({
                        worker: { email: u.email, fullname: u.fullname },
                        job: {
                            _id: updatedJob._id.toString(),
                            title: updatedJob.title,
                            location: updatedJob.location,
                            address: updatedJob.address,
                            date: updatedJob.date,
                            startTime: updatedJob.startTime,
                            endTime: updatedJob.endTime,
                            minutes: updatedJob.minutes,
                        },
                        company: notifyingCompany ?? { name: "OnClockly" },
                        autoAccepted: !!updatedJob.autoAccept || !!u.autoAcceptAssignments,
                    }),
                    sendPushToUser(u._id.toString(), {
                        title: "New shift assigned",
                        body: `${updatedJob.title} — ${dayjs(updatedJob.date).tz(TZ).format("ddd D MMM")}, ${updatedJob.startTime} at ${updatedJob.location}`,
                        tag: `shift-assigned-${updatedJob._id}`,
                        url: `/worker/jobs/${updatedJob._id}`,
                    }),
                    sendExpoPushToUser(u._id.toString(), {
                        title: "New shift assigned",
                        body: `${updatedJob.title} — ${dayjs(updatedJob.date).tz(TZ).format("ddd D MMM")}, ${updatedJob.startTime} at ${updatedJob.location}`,
                        tag: `shift-assigned-${updatedJob._id}`,
                        url: `/worker/jobs/${updatedJob._id}`,
                    }),
                    notifyUser({
                        userId: u._id.toString(),
                        companyId: req.user.company_id,
                        event: "job_assigned",
                        title: "New shift assigned",
                        body: `${updatedJob.title} — ${dayjs(updatedJob.date).tz(TZ).format("ddd D MMM")}, ${updatedJob.startTime} at ${updatedJob.location}`,
                        link: `/worker/jobs/${updatedJob._id}`,
                    }),
                ])
            )
        ).catch(err => console.error(`Failed to send shift-assigned notification(s) for job ${updatedJob._id}:`, err));
    }

    // Workers who already accepted (or are currently working) this shift
    // keep that acceptance as-is — a date/time edit doesn't reset it — but
    // they've never been told the time changed under them until now.
    // Newly-created assignments from this same request default to
    // "pending", not accepted/in-progress, so there's no overlap with
    // workersToNotify above.
    if (newStatus !== "draft" && scheduleChanged) {
        const affectedAssignments = await JobAssignment.find({
            job: updatedJob._id,
            isDeleted: false,
            status: { $in: ["accepted", "in-progress"] },
        }).populate("worker", "fullname email");

        if (affectedAssignments.length) {
            const notifyingCompany = await Company.findById(req.user.company_id).select("name emailSettings").lean();

            Promise.all(
                affectedAssignments.map(a => {
                    const worker = a.worker as any;
                    if (!worker) return Promise.resolve();

                    return Promise.all([
                        notifyUser({
                            userId: worker._id.toString(),
                            companyId: companyId.toString(),
                            event: "shift_time_changed",
                            title: "Shift time changed",
                            body: `${updatedJob.title} is now ${updatedJob.startTime}–${updatedJob.endTime} on ${dayjs(updatedJob.date).tz(TZ).format("ddd D MMM")}`,
                            link: `/worker/jobs/${updatedJob._id}`,
                        }),
                        sendPushToUser(worker._id.toString(), {
                            title: "Shift time changed",
                            body: `${updatedJob.title} is now ${updatedJob.startTime}–${updatedJob.endTime} on ${dayjs(updatedJob.date).tz(TZ).format("ddd D MMM")}`,
                            tag: `shift-time-changed-${updatedJob._id}`,
                            url: `/worker/jobs/${updatedJob._id}`,
                        }),
                        sendExpoPushToUser(worker._id.toString(), {
                            title: "Shift time changed",
                            body: `${updatedJob.title} is now ${updatedJob.startTime}–${updatedJob.endTime} on ${dayjs(updatedJob.date).tz(TZ).format("ddd D MMM")}`,
                            tag: `shift-time-changed-${updatedJob._id}`,
                            url: `/worker/jobs/${updatedJob._id}`,
                        }),
                        sendShiftTimeChanged({
                            worker: { email: worker.email, fullname: worker.fullname },
                            job: {
                                _id: updatedJob._id.toString(),
                                title: updatedJob.title,
                                location: updatedJob.location,
                                address: updatedJob.address,
                                date: updatedJob.date,
                                startTime: updatedJob.startTime,
                                endTime: updatedJob.endTime,
                                minutes: updatedJob.minutes,
                            },
                            previousDate,
                            previousStartTime,
                            previousEndTime,
                            company: notifyingCompany ?? { name: "OnClockly" },
                        }),
                    ]);
                })
            ).catch(err => console.error(`Failed to send shift-time-changed notification(s) for job ${updatedJob._id}:`, err));
        }
    }

    // Same draft gate as createJob, plus: only when this request is what
    // actually opened it up (already-open jobs re-saved with unrelated
    // changes shouldn't re-notify everyone every time).
    if (newStatus !== "draft" && updatedJob.openToClaims && !job.openToClaims) {
        notifyEligibleWorkersOfOpenShift(updatedJob).catch(err =>
            console.error(`Failed to send open-shift notification(s) for job ${updatedJob._id}:`, err)
        );
    }

    // Not in UPDATE_JOB_ALLOWED_FIELDS — it isn't a Job field at all, same
    // treatment as client/site above. Best-effort, never fails this
    // already-successful edit; see maybeApproveJobChangeRequest's own
    // comment for why there's no separate approve-reschedule endpoint.
    const clientScheduleChanged = oldStatus === "published" && newStatus === "published" && scheduleChanged;
    if (clientScheduleChanged && updatedJob.client && !updatedJob.isTemplate) {
        await notifyClientBooking({
            companyId: updatedJob.company, clientId: updatedJob.client,
            event: "booking_time_changed", title: "Booking time updated",
            body: `${updatedJob.title} is now scheduled for ${dayjs(updatedJob.date).utc().format("D MMM YYYY")}, ${updatedJob.startTime}–${updatedJob.endTime}.`,
            link: `/bookings/${updatedJob._id}`,
        });
    }
    await maybeApproveJobChangeRequest(req.body.jobChangeRequestId, req.user.company_id, currentUserId, updatedJob, clientScheduleChanged);

    /**
     * Return updated job with assignments
     */
    const assignments = await JobAssignment.find({
        job: updatedJob._id,
    }).populate("worker", "fullname email profilePhoto");

    res.status(StatusCodes.OK).json({
        success: true,
        job: updatedJob,
        assignments,
    });
};
export const deleteJob: MiddlewareFn = async (req, res): Promise<void> => {
    const companyIdStr = getReqUser(req).company_id.toString();

    const existingJob = await Job.findOne({ _id: req.params.id, isDeleted: false, company: companyIdStr });
    if (!existingJob) {
        throw new BadRequestError(`Could not find job with id ${req.params.id}`);
    }

    // Deleting a job cascades isDeleted:true to every assignment below —
    // if a worker has already clocked in (or clocked out), that silently
    // wipes real time-log/billing data instead of just an unstarted
    // schedule. Block it outright; cancelling the job is the right move
    // once work has actually started.
    const hasStartedWork = await JobAssignment.exists({
        job: existingJob._id,
        isDeleted: false,
        status: { $in: ["in-progress", "completed"] },
    });
    if (hasStartedWork) {
        throw new BadRequestError("This job can't be deleted — a worker has already clocked in. Cancel the job instead.");
    }

    const job = await Job.findOneAndUpdate(
        // don't "delete" an already-deleted job; company-scoped so one
        // tenant can never soft-delete another's job by guessing an id.
        { _id: req.params.id, isDeleted: false, company: companyIdStr },
        { isDeleted: true },
        { new: true }
    );

    if (!job) {
        throw new BadRequestError(`Could not find job with id ${req.params.id}`);
    }

    await JobAssignment.updateMany({ job: job._id }, { isDeleted: true });
    // await logActivity("")
    res.status(StatusCodes.OK).json({
        success: true,
        message: "Job deleted successfully",
    });
};

// Optional file a manager attaches to a job — e.g. a photo of a door
// passcode or access instructions — visible to assigned workers alongside
// the job's own instructions. Uploaded via its own multipart endpoint
// rather than the JSON create/update payload, so the wizard's plain-JSON
// submission doesn't need to change shape.
export const uploadJobAttachment: MiddlewareFn = async (req, res) => {
    const companyId = getReqUser(req).company_id;
    const file = (req as any).file;
    if (!file) throw new BadRequestError("Select a file to upload.");

    const job = await Job.findOne({ _id: req.params.id, isDeleted: false, company: companyId.toString() });
    if (!job) throw new NotFoundError("Job not found.");

    // Replacing an existing attachment — clean up the old Cloudinary asset
    // rather than leaving it orphaned.
    if (job.attachment?.publicId) {
        await deleteFileFromCloudinary(job.attachment.publicId, job.attachment.resourceType as "image" | "raw");
    }

    const uploaded = await uploadFileToCloudinary(file, `job-attachments/${companyId}`);

    job.attachment = {
        url: uploaded.url,
        publicId: uploaded.publicId,
        resourceType: uploaded.resourceType,
        filename: file.originalname,
        mimeType: file.mimetype,
        uploadedAt: new Date(),
    } as any;
    await job.save();

    res.status(StatusCodes.OK).json({ attachment: job.attachment });
};

export const deleteJobAttachment: MiddlewareFn = async (req, res) => {
    const companyId = getReqUser(req).company_id;

    const job = await Job.findOne({ _id: req.params.id, isDeleted: false, company: companyId.toString() });
    if (!job) throw new NotFoundError("Job not found.");

    if (job.attachment?.publicId) {
        await deleteFileFromCloudinary(job.attachment.publicId, job.attachment.resourceType as "image" | "raw");
    }
    job.attachment = null;
    await job.save();

    res.status(StatusCodes.OK).json({ attachment: null });
};
