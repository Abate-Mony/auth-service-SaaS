import Company from "../models/company.js";
import Job from "../models/jobModel.js";
import JobAssignment from "../models/JobAssignment.js";
import User from "../models/userModel.js";
import dayjs from "../utils/dayjsSetup.js";
import { TZ, toUtcDay } from "../utils/dates.js";
import { getAvailabilityForShift, type AvailabilityResult } from "../utils/availability.js";
import { effectiveWeeklyHoursTarget } from "../utils/weeklyHoursTarget.js";
import { SCHEDULED_STATUSES, autoAllocate, overlaps, proposalWeeks, rankCandidates, shiftInterval, weekLoad, weekWindow, type ScheduledAssignment, type Shift } from "../utils/workforcePlanning.js";

export type Proposal = Shift & { endTime: string; jobId?: string; replaceExisting?: boolean; site?: string | null; requiredWorkers: number; payRate: number; allocatable: boolean };

export async function getWorkforcePlanning(companyId: string, date?: string, proposal?: Proposal) {
  const [company, workers] = await Promise.all([
    Company.findById(companyId).select("timezone defaultWorkerWeeklyHours currency").lean(),
    User.find({ company: companyId, role: "worker", isActive: true }).select("fullname email phone profilePhoto weeklyHoursTarget").lean(),
  ]);
  const timezone = company?.timezone ?? TZ;
  const weeks = proposal ? proposalWeeks(proposal, timezone)
    : [weekWindow(date ?? dayjs().tz(timezone).format("YYYY-MM-DD"), timezone)];
  // Include the preceding day to account for overnight shifts crossing Monday.
  const jobs = await Job.find({ company: companyId, isDeleted: false, isTemplate: false,
    status: { $in: ["published", "completed"] },
    date: { $gte: dayjs.utc(weeks[0].startDate).subtract(1, "day").toDate(), $lt: dayjs.utc(weeks[weeks.length - 1].endDate).toDate() },
  }).select("date startTime minutes site").lean();
  const jobById = new Map(jobs.map(j => [String(j._id), j]));
  const ids = workers.map(w => w._id);
  const live = { company: companyId, isDeleted: false, status: { $in: SCHEDULED_STATUSES } };
  const [assignments, roster, availability, familiar] = await Promise.all([
    JobAssignment.find({ ...live, job: { $in: jobs.map(j => j._id) }, worker: { $in: ids } }).select("job worker status").lean(),
    proposal?.jobId ? JobAssignment.find({ ...live, job: proposal.jobId }).select("worker").lean() : [],
    proposal ? getAvailabilityForShift({ ...proposal, date: toUtcDay(proposal.date) }, ids) : new Map<string, AvailabilityResult>(),
    proposal?.site ? Job.find({ company: companyId, site: proposal.site, isDeleted: false, isTemplate: false,
      status: { $in: ["published", "completed"] }, date: { $gte: dayjs.utc(proposal.date).subtract(90, "day").toDate(), $lt: dayjs.utc(proposal.date).toDate() }
    }).select("_id").lean() : [],
  ]);
  // Overnight availability also covers the following local calendar day.
  const interval = proposal ? shiftInterval(proposal, timezone) : undefined;
  if (proposal && interval) {
    const nextDate = dayjs(interval.end - 1).tz(timezone).format("YYYY-MM-DD");
    const startDate = dayjs(interval.start).tz(timezone).format("YYYY-MM-DD");
    if (nextDate !== startDate) {
      const endTime = dayjs(interval.end).tz(timezone).format("HH:mm");
      // Evaluate each half, including approved/pending time-off on day two.
      const [first, second] = await Promise.all([
        getAvailabilityForShift({ ...proposal, date: toUtcDay(proposal.date), endTime: "24:00" }, ids),
        getAvailabilityForShift({ date: toUtcDay(nextDate), startTime: "00:00", endTime: endTime === "00:00" ? "00:01" : endTime }, ids),
      ]);
      const severity = { available: 0, unset: 1, partial: 2, unavailable: 3 };
      ids.forEach(id => {
        const a = first.get(String(id)), b = second.get(String(id));
        if (a && b) availability.set(String(id), severity[a.status] >= severity[b.status] ? a : b);
      });
    }
  }
  const familiarIds = familiar.length ? await JobAssignment.distinct("worker", {
    company: companyId, isDeleted: false, status: "completed", job: { $in: familiar.map(j => j._id) }, worker: { $in: ids }
  }) : [];
  const familiarSet = new Set(familiarIds.map(String));
  const rosterSet = new Set(roster.map(a => String(a.worker)));
  const byWorker = new Map<string, ScheduledAssignment[]>();
  for (const a of assignments) {
    const job = jobById.get(String(a.job));
    if (!job) continue;
    const key = String(a.worker);
    const item = { ...shiftInterval(job, timezone), status: a.status, jobId: String(a.job) };
    if (!byWorker.has(key)) byWorker.set(key, []);
    byWorker.get(key)!.push(item);
  }

  const rows = workers.map(w => {
    const workerId = String(w._id);
    const scheduled = byWorker.get(workerId) ?? [];
    const assigned = rosterSet.has(workerId);
    const load = proposal?.jobId ? scheduled.filter(a => a.jobId !== proposal.jobId) : scheduled;
    const target = effectiveWeeklyHoursTarget(w.weeklyHoursTarget, company?.defaultWorkerWeeklyHours);
    const a = availability.get(workerId);
    // The existing assignment is counted exactly once, not added twice.
    const alreadyCounted = !proposal?.replaceExisting && assigned && scheduled.some(a => a.jobId === proposal?.jobId);
    const workloads = weeks.map(week => weekLoad(alreadyCounted ? scheduled : load, week, target, alreadyCounted ? undefined : interval));
    return {
      workerId, fullname: w.fullname, email: w.email, phone: w.phone, profilePhoto: w.profilePhoto ?? null,
      assigned, availability: a?.status ?? "unset", availabilityReason: a?.reason ?? null,
      conflict: !!interval && load.some(s => overlaps(interval, s)),
      familiarSite: familiarSet.has(workerId), weeks: workloads,
    };
  });
  const openSlots = proposal ? Math.max(0, proposal.requiredWorkers - rosterSet.size) : 0;
  const sorted = proposal ? rankCandidates(rows) : rows.sort((a,b) => a.fullname.localeCompare(b.fullname));
  const suggested = proposal?.allocatable && interval && interval.start > Date.now() ? autoAllocate(sorted, openSlots).map(w => w.workerId) : [];
  return {
    success: true, timezone, currency: company?.currency ?? "GBP", weekStart: weeks[0].startDate,
    weekEnd: weeks[0].endDate, workers: sorted, openSlots,
    suggestedWorkerIds: suggested, estimatedShiftCost: proposal ? Math.round(proposal.payRate * proposal.minutes / 60 * 100) / 100 : null,
  };
}
