// utils/sendLateClockInAlerts.ts
//
// "Nobody's clocked in yet" — fires once per assignment, a short grace
// period after the shift's scheduled START, while the shift is still
// running and there's time to do something about it (ring the worker,
// send cover, warn the client).
//
// The other two never-clocked-in checks bracket this one:
//   - sendUnfilledShiftUrgentAlerts.ts — an hour BEFORE start, when nobody
//     has even accepted the shift.
//   - markMissedShifts.ts — 30 minutes after the shift ENDS, when it's too
//     late and the assignment is flagged as missed.
//
// Goes to every active manager/admin/owner (same broadcast reasoning as
// the unfilled and missed-shift alerts: whoever's free should pick it up),
// on the existing "worker_late" event so each manager can mute it in
// notification settings. The worker also gets a push nudge, like the
// "shift starting soon" reminder, in case they're on site and just forgot.
import Job from "../models/jobModel.js";
import JobAssignment from "../models/JobAssignment.js";
import userModel from "../models/userModel.js";
import { scheduledStartOf, TZ } from "./dates.js";
import { describeLateWorkers, isLateClockInDue, LATE_CLOCK_IN_GRACE_MINUTES } from "./lateClockIn.js";
import { MANAGEMENT_ROLES } from "./roles.js";
import { sendPushToUser } from "./webPush.js";
import { sendExpoPushToUser } from "./expoPush.js";
import { sendLateClockInManagerAlert } from "./mailTemplates.js";
import { shouldNotify } from "../services/notificationPreferenceService.js";
import { notifyUser } from "./notifyUser.js";

let running = false;

export async function sendLateClockInAlerts() {
    if (running) return;
    running = true;

    try {
        const now = new Date();

        const candidates = await JobAssignment.find({
            status: "accepted",
            checkedInAt: null,
            lateClockInAlertSentAt: null,
            missedShiftDetectedAt: null,
            isDeleted: false,
        }).select("_id job worker company").lean();
        if (!candidates.length) return;

        const jobIds = [...new Set(candidates.map(a => a.job.toString()))];
        const jobs = await Job.find({
            _id: { $in: jobIds },
            isDeleted: false,
            isTemplate: false,
            status: "published",
            // Only today-ish jobs can be due; keeps the per-minute scan small.
            date: {
                $gte: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
                $lte: new Date(now.getTime() + 24 * 60 * 60 * 1000),
            },
        }).lean();
        const dueJobs = new Map(jobs.filter(job => isLateClockInDue(job, now)).map(job => [job._id.toString(), job]));
        if (!dueJobs.size) return;

        const lateByJob = new Map<string, typeof candidates>();
        for (const a of candidates) {
            const key = a.job.toString();
            if (!dueJobs.has(key)) continue;
            lateByJob.set(key, [...(lateByJob.get(key) ?? []), a]);
        }

        for (const [jobId, assignments] of lateByJob) {
            const job = dueJobs.get(jobId)!;
            try {
                // Claim first, so a second server instance (or an overlapping
                // tick) can't send the same alert twice. Only the assignments
                // this call actually flipped get alerted about.
                const ids = assignments.map(a => a._id);
                const claimed = await JobAssignment.updateMany(
                    { _id: { $in: ids }, lateClockInAlertSentAt: null, checkedInAt: null },
                    { $set: { lateClockInAlertSentAt: now } }
                );
                if (!claimed.modifiedCount) continue;
                const stillLate = await JobAssignment.find({ _id: { $in: ids }, lateClockInAlertSentAt: now, checkedInAt: null })
                    .select("worker company").lean();
                if (!stillLate.length) continue;

                const workers = await userModel.find({ _id: { $in: stillLate.map(a => a.worker) } }).select("fullname").lean();
                const names = workers.map(w => w.fullname).filter(Boolean);
                const minutesLate = Math.max(LATE_CLOCK_IN_GRACE_MINUTES, Math.round((now.getTime() - scheduledStartOf(job, TZ).getTime()) / 60_000));
                const companyId = stillLate[0].company;

                // Worker nudge — they may be on site and just forgot.
                await Promise.all(workers.map(w => {
                    const title = "Have you clocked in?";
                    const body = `${job.title} started at ${job.startTime}. Clock in when you arrive.`;
                    const url = `/worker/jobs/${job._id}`;
                    const tag = `late-clock-in-${job._id}-${w._id}`;
                    return Promise.all([
                        sendPushToUser(w._id.toString(), { title, body, tag, url }),
                        sendExpoPushToUser(w._id.toString(), { title, body, tag, url }),
                    ]).catch(err => console.error(`Late clock-in nudge failed for worker ${w._id}:`, err));
                }));

                const managers = await userModel
                    .find({ company: companyId, role: { $in: MANAGEMENT_ROLES }, isActive: true })
                    .select("fullname email");
                if (!managers.length) continue;

                const who = describeLateWorkers(names);
                const title = names.length > 1 ? "Workers haven't clocked in" : "Worker hasn't clocked in";
                const body = `${who} ${names.length > 1 ? "haven't" : "hasn't"} clocked in for ${job.title} (started ${job.startTime}).`;
                const link = `/jobs/${job._id}`;

                await Promise.all(managers.map(async manager => {
                    const managerId = manager._id.toString();
                    const [canEmail, canPush] = await Promise.all([
                        shouldNotify(managerId, "worker_late", "email"),
                        shouldNotify(managerId, "worker_late", "push"),
                    ]);
                    await Promise.all([
                        canEmail && manager.email
                            ? sendLateClockInManagerAlert({
                                manager: { email: manager.email, fullname: manager.fullname },
                                workerNames: names,
                                minutesLate,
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
                                company: job.company,
                            })
                            : Promise.resolve(),
                        canPush ? sendPushToUser(managerId, { title, body, tag: `late-clock-in-manager-${job._id}`, url: link }) : Promise.resolve(),
                        canPush ? sendExpoPushToUser(managerId, { title, body, tag: `late-clock-in-manager-${job._id}`, url: link }) : Promise.resolve(),
                        notifyUser({ userId: managerId, companyId, event: "worker_late", title, body, link }),
                    ]).catch(err => console.error(`Late clock-in alert failed for manager ${managerId}:`, err));
                }));
            } catch (err) {
                console.error(`Failed to send late clock-in alert for job ${jobId}:`, err);
            }
        }
    } finally {
        running = false;
    }
}
