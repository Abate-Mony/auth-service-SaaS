import JobAssignment from "../models/JobAssignment.js";
import Job from "../models/jobModel.js";
import User from "../models/userModel.js";
import { MANAGEMENT_ROLES } from "./roles.js";
import { shouldNotify } from "../services/notificationPreferenceService.js";
import { notifyUser } from "./notifyUser.js";
import { sendPushToUser } from "./webPush.js";
import { sendExpoPushToUser } from "./expoPush.js";
import { sendCompanyEmail } from "./companyEmail.js";
import { OVERTIME_REMINDER_HOURS } from "./overtimeAge.js";

// One digest per company per run, only to active management. Claim each
// pending item atomically before sending: multiple servers cannot repeat it.
// A delivery failure is logged rather than retrying an already-sent digest.
let running = false;
export async function sendOvertimeReviewReminders() {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    const match = { isDeleted: false, overtimeStatus: "pending" as const, overtimeReminderSentAt: null,
      checkedOutAt: { $ne: null, $lte: new Date(now.getTime() - OVERTIME_REMINDER_HOURS * 3_600_000) } };
    const candidates = await JobAssignment.find(match).sort({ checkedOutAt: 1 }).limit(500).select("company job").lean();
    const jobs = await Job.find({ _id: { $in: candidates.map(a => a.job) }, isDeleted: false }).select("company").lean();
    const jobCompany = new Map(jobs.map(j => [String(j._id), String(j.company)]));
    const grouped = new Map<string, typeof candidates>();
    for (const a of candidates) {
      const company = String(a.company);
      if (jobCompany.get(String(a.job)) !== company) continue;
      if (!grouped.has(company)) grouped.set(company, []);
      grouped.get(company)!.push(a);
    }
    for (const [company, items] of grouped) {
      const managers = await User.find({ company, role: { $in: MANAGEMENT_ROLES }, isActive: true }).select("email").lean();
      if (!managers.length) continue;
      let count = 0;
      for (const a of items) {
        const claimed = await JobAssignment.findOneAndUpdate({ ...match, _id: a._id, company }, { $set: { overtimeReminderSentAt: now } }).select("_id").lean();
        if (claimed) count++;
      }
      if (!count) continue;
      const title = "Overtime review reminder";
      const body = `${count} shift${count === 1 ? " has" : "s have"} been waiting for review for at least 24 hours. Review before preparing payroll.`;
      const link = "/approvals?tab=overtime";
      await Promise.allSettled(managers.map(async manager => {
        const userId = String(manager._id);
        const [email, push] = await Promise.all([
          shouldNotify(userId, "overtime_review_reminder", "email"),
          shouldNotify(userId, "overtime_review_reminder", "push"),
        ]);
        const settled = await Promise.allSettled([
          notifyUser({ userId, companyId: company, event: "overtime_review_reminder", title, body, link }),
          push ? sendPushToUser(userId, { title, body, url: link, tag: `overtime-review-${company}` }) : Promise.resolve(),
          push ? sendExpoPushToUser(userId, { title, body, url: link, tag: `overtime-review-${company}` }) : Promise.resolve(),
          email && manager.email ? sendCompanyEmail({ company, to: manager.email, subject: title, text: `${body}\nhttps://app.onclockly.com${link}`, html: `<p>${body}</p><p><a href="https://app.onclockly.com${link}">Review overtime</a></p>` }) : Promise.resolve(),
        ]);
        for (const result of settled) if (result.status === "rejected") console.error("Overtime reminder delivery failed", result.reason);
      }));
    }
  } finally { running = false; }
}
