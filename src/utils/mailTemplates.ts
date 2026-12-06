// utils/mailTemplates.ts
import mongoose from "mongoose";
import dayjs from "./dayjsSetup.js";
import { TZ } from "./dates.js";
import { sendMail } from "./sendMailsUtils.js";
import { sendCompanyEmail, type CompanyEmailInfo } from "./companyEmail.js";

// Matches sendCompanyEmail's own `company` param exactly — callers can pass
// whatever they already have in scope (a hydrated doc, or just an id) with
// no extra fetch of their own.
type CompanyRef = CompanyEmailInfo | string | mongoose.Types.ObjectId;

const BRAND = "#1E3A5F";
const ACCENT = "#3B82F6";

/** Shared shell — every email gets the same header, container and footer. */
function layout({ heading, body }: { heading: string; body: string }) {
  return `
  <div style="background:#F8FAFC;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #E2E8F0;border-radius:16px;overflow:hidden;">

      <div style="padding:20px 28px;border-bottom:1px solid #F1F5F9;">
        <span style="font-size:17px;font-weight:600;color:#0F172A;letter-spacing:-0.3px;">
          On<span style="color:${ACCENT};">Clockly</span>
        </span>
      </div>

      <div style="padding:28px;">
        <h1 style="margin:0 0 16px;font-size:20px;font-weight:700;color:#0F172A;">${heading}</h1>
        ${body}
      </div>

      <div style="padding:18px 28px;background:#F8FAFC;border-top:1px solid #F1F5F9;">
        <p style="margin:0;font-size:12px;color:#94A3B8;">
          You're receiving this because you're on a team using OnClockly.
        </p>
      </div>

    </div>
  </div>`;
}

function button(href: string, label: string) {
  return `<a href="${href}" style="display:inline-block;background:${BRAND};color:#ffffff;padding:12px 24px;border-radius:12px;text-decoration:none;font-size:14px;font-weight:700;margin:20px 0;">${label}</a>`;
}

function detailRow(label: string, value: string) {
  return `
  <tr>
    <td style="padding:8px 0;font-size:13px;color:#94A3B8;width:110px;">${label}</td>
    <td style="padding:8px 0;font-size:14px;color:#0F172A;font-weight:600;">${value}</td>
  </tr>`;
}

interface ShiftJob {
  _id: string;
  title: string;
  location: string;
  address?: string;
  date: Date | string;
  startTime: string;
  endTime: string;
  minutes: number;
}

export async function sendShiftAssigned({
  worker,
  job,
  company,
  autoAccepted,
}: {
  worker: { email: string; fullname: string };
  job: ShiftJob;
  company: CompanyEmailInfo;
  // True when the worker has autoAcceptAssignments set (see userModel.ts) —
  // the assignment was created already "accepted", so there's nothing to
  // respond to. Swaps the "accept or decline" copy/CTA for a plain heads-up.
  autoAccepted?: boolean;
}) {
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const hours = Math.floor(job.minutes / 60);
  const mins = job.minutes % 60;
  const duration = mins ? `${hours}h ${mins}m` : `${hours}h`;
  const link = `${process.env.CLIENT_URL}/worker/jobs/${job._id}`;
  const firstName = worker.fullname.split(" ")[0];

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, you've been scheduled for a new shift${autoAccepted ? "" : ". Open the app to accept or decline it"}.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime} (${duration})`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
    </table>

    ${button(link, autoAccepted ? "View shift" : "Accept or decline")}

    <p style="margin:0;font-size:13px;color:#94A3B8;">
      ${autoAccepted
        ? "This shift is already confirmed on your schedule — no action needed."
        : "Please respond as soon as you can so your manager knows whether the shift is covered."}
    </p>`;

  await sendCompanyEmail({
    company,
    to: worker.email,
    subject: `New shift: ${job.title} — ${dayjs(job.date).tz(TZ).format("ddd D MMM")}`,
    text:
      `Hi ${firstName},\n\n` +
      `You've been scheduled for a new shift.\n\n` +
      `Job: ${job.title}\n` +
      `Date: ${when}\n` +
      `Time: ${job.startTime} – ${job.endTime} (${duration})\n` +
      `Location: ${job.location}\n\n` +
      (autoAccepted ? `View it: ${link}` : `Accept or decline: ${link}`),
    html: layout({ heading: "You've got a new shift", body }),
  });
}

/** Recurring schedules assign many occurrences at once — one summary
 *  rather than an email per generated date. */
export async function sendRecurringShiftAssigned({
  worker,
  job,
  occurrenceCount,
  firstDate,
  lastDate,
  daysLabel,
  company,
}: {
  worker: { email: string; fullname: string };
  job: ShiftJob;
  occurrenceCount: number;
  firstDate: Date | string;
  lastDate: Date | string;
  daysLabel: string;
  company: CompanyEmailInfo;
}) {
  const link = `${process.env.CLIENT_URL}/worker/jobs`;
  const firstName = worker.fullname.split(" ")[0];
  const range = `${dayjs(firstDate).tz(TZ).format("D MMM")} – ${dayjs(lastDate).tz(TZ).format("D MMM")}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, you've been added to a recurring shift. That's
      <strong>${occurrenceCount} shifts</strong> in your schedule — open the app to review them.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Repeats", daysLabel)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
      ${detailRow("Between", range)}
      ${detailRow("Location", job.location)}
    </table>

    ${button(link, "View my shifts")}`;

  await sendCompanyEmail({
    company,
    to: worker.email,
    subject: `You've been added to ${job.title} (${occurrenceCount} shifts)`,
    text:
      `Hi ${firstName},\n\n` +
      `You've been added to a recurring shift — ${occurrenceCount} shifts in total.\n\n` +
      `Job: ${job.title}\n` +
      `Repeats: ${daysLabel}\n` +
      `Time: ${job.startTime} – ${job.endTime}\n` +
      `Between: ${range}\n` +
      `Location: ${job.location}\n\n` +
      `View your shifts: ${link}`,
    html: layout({ heading: "You've been added to a recurring shift", body }),
  });
}
/** "Several days" booking — one summary email for all the hand-picked
 *  dates, rather than one per day. */
export async function sendMultiDayShiftsAssigned({
  worker,
  job,
  days,
  daysLabel,
  company,
  autoAccepted,
}: {
  worker: { email: string; fullname: string };
  job: { title: string; location?: string };
  days: { date: Date; startTime: string; endTime: string }[];
  daysLabel: string;
  company: CompanyEmailInfo;
  autoAccepted?: boolean;
}) {
  const link = `${process.env.CLIENT_URL}/worker/jobs`;
  const firstName = worker.fullname.split(" ")[0];
  const sameTimes = days.every(d => d.startTime === days[0].startTime && d.endTime === days[0].endTime);
  const lines = days.map(d => `${dayjs(d.date).utc().format("ddd D MMM")} · ${d.startTime} – ${d.endTime}`);
  const ask = autoAccepted ? "They're already in your schedule." : "Open the app to accept or decline them.";

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, you've been booked for <strong>${days.length} shifts</strong>. ${ask}
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Days", daysLabel)}
      ${sameTimes ? detailRow("Time", `${days[0].startTime} – ${days[0].endTime}`) : detailRow("Times", lines.join("<br>"))}
      ${detailRow("Location", job.location ?? "")}
    </table>

    ${button(link, "View my shifts")}`;

  await sendCompanyEmail({
    company,
    to: worker.email,
    subject: `You've been booked for ${job.title} (${days.length} shifts)`,
    text:
      `Hi ${firstName},\n\n` +
      `You've been booked for ${days.length} shifts. ${ask}\n\n` +
      `Job: ${job.title}\n` +
      lines.map(l => `- ${l}`).join("\n") + "\n" +
      `Location: ${job.location ?? ""}\n\n` +
      `View your shifts: ${link}`,
    html: layout({ heading: `You've been booked for ${days.length} shifts`, body }),
  });
}

/** Manager-facing counterpart to sendRecurringShiftAssigned — a worker
 *  responding to a whole series at once (bulk accept/decline) gets the
 *  manager one summary too, not one email per shift. */
export async function sendRecurringSeriesResponse({
  manager,
  worker,
  job,
  recurringJobId,
  type,
  count,
  firstDate,
  lastDate,
  company,
}: {
  manager: { email: string };
  worker: { fullname: string };
  job: { title: string };
  recurringJobId: string;
  type: "accepted" | "declined";
  count: number;
  firstDate: Date | string;
  lastDate: Date | string;
  company: CompanyRef;
}) {
  const link = `${process.env.CLIENT_URL}/jobs/recurring/recurring-job-detail/${recurringJobId}`;
  const range = `${dayjs(firstDate).tz(TZ).format("D MMM")} – ${dayjs(lastDate).tz(TZ).format("D MMM")}`;
  const verb = type === "accepted" ? "accepted" : "declined";

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      ${worker.fullname} ${verb} <strong>${count} shift${count === 1 ? "" : "s"}</strong> in one go on the recurring schedule below.
      ${type === "declined" ? "You may need to cover these." : ""}
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Shifts", `${count} ${verb}`)}
      ${detailRow("Between", range)}
    </table>

    ${button(link, "View schedule")}`;

  await sendCompanyEmail({
    company,
    to: manager.email,
    subject: `${worker.fullname} ${verb} ${count} shift${count === 1 ? "" : "s"} — ${job.title}`,
    text:
      `${worker.fullname} ${verb} ${count} shift${count === 1 ? "" : "s"} in one go.\n\n` +
      `Job: ${job.title}\n` +
      `Between: ${range}\n\n` +
      `View schedule: ${link}`,
    html: layout({ heading: `${count} shift${count === 1 ? "" : "s"} ${verb}`, body }),
  });
}

export async function sendShiftReminder({
  worker,
  job,
  company,
}: {
  worker: { email: string; fullname: string };
  job: ShiftJob;
  company: CompanyRef;
}) {
  const firstName = worker.fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/worker/jobs/${job._id}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, your shift starts in about an hour.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
    </table>

    ${button(link, "View shift")}`;

  await sendCompanyEmail({
    company,
    to: worker.email,
    subject: `Starting soon: ${job.title} at ${job.startTime}`,
    text:
      `Hi ${firstName},\n\n` +
      `Your shift starts in about an hour.\n\n` +
      `Job: ${job.title}\n` +
      `Date: ${when}\n` +
      `Time: ${job.startTime} – ${job.endTime}\n` +
      `Location: ${job.location}\n\n` +
      `View shift: ${link}`,
    html: layout({ heading: "Your shift starts soon", body }),
  });
}

// Fires the evening before a shift (see sendDayBeforeShiftReminders.ts for
// the "evening, in the company's own timezone" trigger) — distinct from
// sendShiftReminder above, which fires the hour of the shift itself.
export async function sendDayBeforeShiftReminder({
  worker,
  job,
  company,
}: {
  worker: { email: string; fullname: string };
  job: ShiftJob;
  company: CompanyRef;
}) {
  const firstName = worker.fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/worker/jobs/${job._id}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, you're on the schedule tomorrow.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
    </table>

    ${button(link, "View shift")}`;

  await sendCompanyEmail({
    company,
    to: worker.email,
    subject: `Tomorrow: ${job.title} at ${job.startTime}`,
    text:
      `Hi ${firstName},\n\n` +
      `You're on the schedule tomorrow.\n\n` +
      `Job: ${job.title}\n` +
      `Date: ${when}\n` +
      `Time: ${job.startTime} – ${job.endTime}\n` +
      `Location: ${job.location}\n\n` +
      `View shift: ${link}`,
    html: layout({ heading: "You're on the schedule tomorrow", body }),
  });
}

// Manager-facing — a job that still has zero accepted workers, checked at
// two lead times (see sendUnfilledShiftDayBeforeAlerts.ts and
// sendUnfilledShiftUrgentAlerts.ts). No `worker` param, unlike every other
// shift email in this file: there's no worker to attribute this to, that's
// the whole problem.
export async function sendUnfilledShiftDayBeforeAlert({
  manager,
  job,
  company,
}: {
  manager: { email: string; fullname: string };
  job: ShiftJob;
  company: CompanyRef;
}) {
  const firstName = manager.fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/jobs/${job._id}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, this shift tomorrow has nobody confirmed yet.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
    </table>

    ${button(link, "View job & assign a worker")}`;

  await sendCompanyEmail({
    company,
    to: manager.email,
    subject: `No one confirmed yet: ${job.title}, tomorrow`,
    text:
      `Hi ${firstName},\n\n` +
      `This shift tomorrow has nobody confirmed yet.\n\n` +
      `Job: ${job.title}\n` +
      `Date: ${when}\n` +
      `Time: ${job.startTime} – ${job.endTime}\n` +
      `Location: ${job.location}\n\n` +
      `View job & assign a worker: ${link}`,
    html: layout({ heading: "Shift unfilled", body }),
  });
}

// The more urgent sibling of sendUnfilledShiftDayBeforeAlert — same
// condition (zero accepted workers), checked again an hour before start.
// Fires independently of whether the day-before alert fired; if the shift
// got filled since then, the caller never calls this at all.
export async function sendUnfilledShiftUrgentAlert({
  manager,
  job,
  company,
  minutesUntilStart,
}: {
  manager: { email: string; fullname: string };
  job: ShiftJob;
  company: CompanyRef;
  minutesUntilStart?: number;
}) {
  const firstName = manager.fullname.split(" ")[0];
  const startsIn =
    minutesUntilStart === undefined || minutesUntilStart >= 50
      ? "in about an hour"
      : `in ${Math.max(1, Math.round(minutesUntilStart))} minute${Math.round(minutesUntilStart) === 1 ? "" : "s"}`;
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/jobs/${job._id}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#DC2626;font-weight:600;">
      Hi ${firstName}, this shift starts ${startsIn} and still has nobody confirmed.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
    </table>

    ${button(link, "Fill this shift now")}`;

  await sendCompanyEmail({
    company,
    to: manager.email,
    subject: `Urgent — unfilled shift starting soon: ${job.title}`,
    text:
      `Hi ${firstName},\n\n` +
      `This shift starts ${startsIn} and still has nobody confirmed.\n\n` +
      `Job: ${job.title}\n` +
      `Date: ${when}\n` +
      `Time: ${job.startTime} – ${job.endTime}\n` +
      `Location: ${job.location}\n\n` +
      `Fill this shift now: ${link}`,
    html: layout({ heading: "Urgent: shift unfilled", body }),
  });
}

// Manager-facing mirror of the worker's own "shift missed" push — see
// markMissedShifts.ts. Shares the "missed_shift_detected" event name with
// the worker-facing notification (same reasoning as shift_auto_closed:
// each recipient has their own preference row, so one event name covering
// both audiences is fine) rather than a new one, since it's the same
// underlying fact, just told to a different audience.
export async function sendMissedShiftManagerAlert({
  manager,
  worker,
  job,
  company,
}: {
  manager: { email: string; fullname: string };
  worker: { fullname: string };
  job: ShiftJob;
  company: CompanyRef;
}) {
  const firstName = manager.fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/jobs/${job._id}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, ${worker.fullname} never clocked in for this shift.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
    </table>

    ${button(link, "View job")}

    <p style="margin:0;font-size:13px;color:#94A3B8;">
      They have until the review window closes to request a review if they say they actually worked it.
    </p>`;

  await sendCompanyEmail({
    company,
    to: manager.email,
    subject: `Shift missed: ${job.title} — ${worker.fullname}`,
    text:
      `Hi ${firstName},\n\n` +
      `${worker.fullname} never clocked in for this shift.\n\n` +
      `Job: ${job.title}\n` +
      `Date: ${when}\n` +
      `Time: ${job.startTime} – ${job.endTime}\n` +
      `Location: ${job.location}\n\n` +
      `View job: ${link}`,
    html: layout({ heading: "Shift missed", body }),
  });
}

// "Nobody's clocked in yet" — see sendLateClockInAlerts.ts. Sent to every
// manager a short while after a shift starts, while there's still time to
// ring the worker or send cover (markMissedShifts covers the after-the-end case).
export async function sendLateClockInManagerAlert({
  manager,
  workerNames,
  minutesLate,
  job,
  company,
}: {
  manager: { email: string; fullname: string };
  workerNames: string[];
  minutesLate: number;
  job: ShiftJob;
  company: CompanyRef;
}) {
  const firstName = manager.fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/jobs/${job._id}`;
  const many = workerNames.length > 1;
  const who = workerNames.length ? workerNames.join(", ") : "A worker";
  const lead = `${who} ${many ? "haven't" : "hasn't"} clocked in yet — the shift started ${minutesLate} minutes ago.`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, ${lead}
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
    </table>

    ${button(link, "View job")}

    <p style="margin:0;font-size:13px;color:#94A3B8;">
      They may be running late or forgot to clock in. If nobody clocks in before the shift ends, it'll be marked as missed.
    </p>`;

  await sendCompanyEmail({
    company,
    to: manager.email,
    subject: `Not clocked in: ${job.title} — ${who}`,
    text:
      `Hi ${firstName},\n\n` +
      `${lead}\n\n` +
      `Job: ${job.title}\n` +
      `Date: ${when}\n` +
      `Time: ${job.startTime} – ${job.endTime}\n` +
      `Location: ${job.location}\n\n` +
      `View job: ${link}`,
    html: layout({ heading: "Not clocked in yet", body }),
  });
}

// Plain "this job starts in about an hour" FYI to the job's own creator —
// see sendJobStartingSoonCreatorAlerts.ts. Unlike sendUnfilledShiftUrgentAlert,
// this fires for every job regardless of staffing and goes only to
// createdBy, not a broadcast to every manager.
export async function sendJobStartingSoonAlert({
  manager,
  job,
  company,
}: {
  manager: { email: string; fullname: string };
  job: ShiftJob;
  company: CompanyRef;
}) {
  const firstName = manager.fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/jobs/${job._id}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, a job you created starts in about an hour.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
    </table>

    ${button(link, "View job")}`;

  await sendCompanyEmail({
    company,
    to: manager.email,
    subject: `Starting in an hour: ${job.title} at ${job.startTime}`,
    text:
      `Hi ${firstName},\n\n` +
      `A job you created starts in about an hour.\n\n` +
      `Job: ${job.title}\n` +
      `Date: ${when}\n` +
      `Time: ${job.startTime} – ${job.endTime}\n` +
      `Location: ${job.location}\n\n` +
      `View job: ${link}`,
    html: layout({ heading: "Job starting soon", body }),
  });
}

export async function sendInvitationEmail({
  email,
  fullname,
  companyName,
  inviterName,
  role,
  invitationToken,
  company,
}: {
  email: string;
  fullname?: string;
  companyName: string;
  inviterName: string;
  role: "worker" | "manager" | "admin";
  invitationToken: string;
  company: CompanyRef;
}) {
  const greeting = fullname ? fullname.split(" ")[0] : "there";
  const roleLabel = role === "admin" ? "Admin" : role === "manager" ? "Manager" : "Worker";
  const link = `${process.env.CLIENT_URL}/invite/accept?token=${encodeURIComponent(invitationToken)}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${greeting}, ${inviterName} invited you to join <strong>${companyName}</strong>
      as a ${roleLabel}.
    </p>

    ${button(link, "Accept invitation")}

    <p style="margin:0;font-size:13px;color:#94A3B8;">
      This invitation expires in 7 days. If you weren't expecting this, you can ignore this email.
    </p>`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: `You've been invited to join ${companyName}`,
    text:
      `Hi ${greeting},\n\n` +
      `${inviterName} invited you to join ${companyName} as a ${roleLabel}.\n\n` +
      `Accept invitation: ${link}\n\n` +
      `This invitation expires in 7 days. If you weren't expecting this, you can ignore this email.`,
    html: layout({ heading: `You're invited to join ${companyName}`, body }),
  });
}

const CLIENT_ROLE_LABELS: Record<string, string> = {
  owner: "Owner",
  manager: "Manager",
  booking: "Booking",
  billing: "Billing",
  viewer: "Viewer",
};

/** Sent to a business customer's contact when staff invites them to the
 *  client portal — the recipient represents the CLIENT business, not the
 *  tenant sending the email, so the copy is worded around that. */
export async function sendClientPortalInvitationEmail({
  email,
  fullname,
  companyName,
  clientName,
  inviterName,
  clientRole,
  invitationToken,
  company,
}: {
  email: string;
  fullname?: string;
  companyName: string;
  clientName: string;
  inviterName: string;
  clientRole: string;
  invitationToken: string;
  company: CompanyRef;
}) {
  const greeting = fullname ? fullname.split(" ")[0] : "there";
  const roleLabel = CLIENT_ROLE_LABELS[clientRole] ?? clientRole;
  const link = `${process.env.CLIENT_PORTAL_URL}/invite/${encodeURIComponent(invitationToken)}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${greeting}, ${inviterName} from ${companyName} invited you to access the
      <strong>${clientName}</strong> portal as ${roleLabel}.
    </p>

    ${button(link, "Create your account")}

    <p style="margin:0;font-size:13px;color:#94A3B8;">
      This invitation expires in 7 days. If you weren't expecting this, you can ignore this email.
    </p>`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: `You've been invited to the ${clientName} portal`,
    text:
      `Hi ${greeting},\n\n` +
      `${inviterName} from ${companyName} invited you to access the ${clientName} portal as ${roleLabel}.\n\n` +
      `Create your account: ${link}\n\n` +
      `This invitation expires in 7 days. If you weren't expecting this, you can ignore this email.`,
    html: layout({ heading: `You're invited to the ${clientName} portal`, body }),
  });
}

export async function sendVerificationEmail({
  email,
  fullname,
  verificationToken,
}: {
  email: string;
  fullname: string;
  verificationToken: string;
}) {
  const firstName = fullname.split(" ")[0];
  const link = `${process.env.CLIENT_URL}/auth/verify-email?token=${verificationToken}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, confirm your email address to finish setting up your OnClockly account.
    </p>

    ${button(link, "Verify email")}

    <p style="margin:0;font-size:13px;color:#94A3B8;">
      This link expires in 24 hours. If you didn't create this account, you can ignore this email.
    </p>`;

  await sendMail({
    to: email,
    subject: "Verify your email address",
    text:
      `Hi ${firstName},\n\n` +
      `Confirm your email address to finish setting up your OnClockly account.\n\n` +
      `Verify email: ${link}\n\n` +
      `This link expires in 24 hours. If you didn't create this account, you can ignore this email.`,
    html: layout({ heading: "Verify your email address", body }),
  });
}

/** Tells a company owner that OnClockly support opened read-only access to their account. */
export async function sendSupportAccessNotice({
  email,
  fullname,
  companyName,
  supportEmail,
  reason,
  minutes,
}: {
  email: string;
  fullname: string;
  companyName: string;
  supportEmail: string;
  reason: string;
  minutes: number;
}) {
  const firstName = fullname.split(" ")[0];
  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, a member of the OnClockly support team has opened <strong>read-only</strong> access to
      ${companyName}'s account for ${minutes} minutes to help with an issue. They can view jobs and invoices but can't change anything.
    </p>
    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Support agent", supportEmail)}
      ${detailRow("Reason", reason)}
    </table>
    <p style="margin:20px 0 0;font-size:13px;color:#94A3B8;">If you didn't expect this, reply to this email.</p>`;

  await sendMail({
    to: email,
    subject: `OnClockly support accessed ${companyName}`,
    text:
      `Hi ${firstName},\n\n` +
      `A member of the OnClockly support team (${supportEmail}) has opened read-only access to ${companyName}'s account for ${minutes} minutes.\n` +
      `Reason: ${reason}\n\nIf you didn't expect this, reply to this email.`,
    html: layout({ heading: "Support accessed your account", body }),
  });
}

export async function sendPasswordResetEmail({
  email,
  fullname,
  resetToken,
  isPortalAccount,
}: {
  email: string;
  fullname: string;
  resetToken: string;
  // A client-portal account's reset link must land on the portal app
  // (its own domain/branding/post-reset destination), never the staff
  // app — resetPassword itself is role-agnostic, so without this a
  // client would otherwise always be sent to the wrong app.
  isPortalAccount?: boolean;
}) {
  const firstName = fullname.split(" ")[0];
  const link = isPortalAccount
    ? `${process.env.CLIENT_PORTAL_URL}/reset-password/${resetToken}`
    : `${process.env.CLIENT_URL}/auth/reset-password?token=${resetToken}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, we got a request to reset your OnClockly password.
    </p>

    ${button(link, "Reset password")}

    <p style="margin:0;font-size:13px;color:#94A3B8;">
      This link expires in 30 minutes. If you didn't request this, you can ignore this email —
      your password won't change.
    </p>`;

  await sendMail({
    to: email,
    subject: "Reset your password",
    text:
      `Hi ${firstName},\n\n` +
      `We got a request to reset your OnClockly password.\n\n` +
      `Reset password: ${link}\n\n` +
      `This link expires in 30 minutes. If you didn't request this, you can ignore this email.`,
    html: layout({ heading: "Reset your password", body }),
  });
}

export const sendWorkerInvite = async ({
  email, fullname, companyName, inviteToken,
}: { email: string; fullname: string; companyName: string; inviteToken: string }) => {
  const link = `${process.env.CLIENT_URL}/auth/set-password?token=${inviteToken}`;

  await sendMail({
    to: email,
    subject: `You've been added to ${companyName} on OnClockly`,
    text: `Hi ${fullname}, ${companyName} has added you to OnClockly. Set your password: ${link}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; color: #0F172A;">
        <h2 style="color: #1E3A5F;">Welcome to OnClockly</h2>
        <p>Hi ${fullname},</p>
        <p><strong>${companyName}</strong> has added you to OnClockly, where you'll see your shifts, accept or decline jobs, and clock in and out.</p>
        <a href="${link}" style="display: inline-block; background: #1E3A5F; color: #fff; padding: 12px 24px; border-radius: 12px; text-decoration: none; font-weight: bold; margin: 20px 0;">Set your password</a>
        <p style="font-size: 13px; color: #64748B;">This link expires in 7 days.</p>
      </div>
    `,
  });
};

// ─────────────────────────────────────────────
// User restrictions
// ─────────────────────────────────────────────

const RESTRICTION_REASON_LABELS: Record<string, string> = {
  document_expired: "an expired document",
  disciplinary: "a disciplinary matter",
  no_show: "repeated no-shows",
  left_company: "leaving the company",
  other: "an account issue",
};

const RESTRICTION_REMEDY_LABELS: Record<string, string> = {
  upload_document: "Upload a replacement document to lift this automatically.",
  contact_manager: "Contact your manager to resolve this.",
  appeal: "You can submit an appeal from the app.",
  none: "",
};

/** Sent when a restriction is created — the reason and the way out, not just a lock. */
export async function sendRestrictionNotice({
  email,
  fullname,
  reason,
  message,
  remedy,
  canAppeal,
  company,
}: {
  email: string;
  fullname: string;
  reason: string;
  message: string;
  remedy: string;
  canAppeal: boolean;
  company: CompanyRef;
}) {
  const firstName = fullname.split(" ")[0];
  const remedyLine = RESTRICTION_REMEDY_LABELS[remedy] ?? "";
  const link = `${process.env.CLIENT_URL}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, your account has been restricted due to ${RESTRICTION_REASON_LABELS[reason] ?? "an account issue"}.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Reason", message)}
    </table>

    ${remedyLine ? `<p style="margin:20px 0 0;font-size:14px;line-height:1.6;color:#334155;">${remedyLine}</p>` : ""}
    ${canAppeal ? `<p style="margin:12px 0 0;font-size:13px;color:#94A3B8;">If you think this is a mistake, you can submit an appeal from the app.</p>` : ""}

    ${button(link, "Open OnClockly")}`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: "Your account has been restricted",
    text:
      `Hi ${firstName},\n\n` +
      `Your account has been restricted: ${message}\n\n` +
      (remedyLine ? `${remedyLine}\n` : "") +
      (canAppeal ? `If you think this is a mistake, you can submit an appeal from the app.\n` : "") +
      `\nOpen OnClockly: ${link}`,
    html: layout({ heading: "Your account has been restricted", body }),
  });
}

/** Sent when a restriction is lifted, whether by a manager or by an accepted appeal. */
export async function sendRestrictionLiftedEmail({
  email,
  fullname,
  liftReason,
  company,
}: {
  email: string;
  fullname: string;
  liftReason?: string;
  company: CompanyRef;
}) {
  const firstName = fullname.split(" ")[0];
  const link = `${process.env.CLIENT_URL}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, the restriction on your account has been lifted. You're all set.
    </p>
    ${liftReason ? `<table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">${detailRow("Note", liftReason)}</table>` : ""}
    ${button(link, "Open OnClockly")}`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: "Your account restriction has been lifted",
    text:
      `Hi ${firstName},\n\n` +
      `The restriction on your account has been lifted. You're all set.\n` +
      (liftReason ? `\nNote: ${liftReason}\n` : "") +
      `\nOpen OnClockly: ${link}`,
    html: layout({ heading: "You're back", body }),
  });
}

/** Notifies the manager who raised the restriction that the worker has appealed it. */
export async function sendAppealSubmittedEmail({
  managerEmail,
  workerFullname,
  appealMessage,
  company,
}: {
  managerEmail: string;
  workerFullname: string;
  appealMessage: string;
  company: CompanyRef;
}) {
  const link = `${process.env.CLIENT_URL}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      ${workerFullname} has submitted an appeal against their account restriction.
    </p>
    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Appeal", appealMessage)}
    </table>
    ${button(link, "Review appeal")}`;

  await sendCompanyEmail({
    company,
    to: managerEmail,
    subject: `${workerFullname} submitted an appeal`,
    text:
      `${workerFullname} has submitted an appeal against their account restriction.\n\n` +
      `Appeal: ${appealMessage}\n\n` +
      `Review appeal: ${link}`,
    html: layout({ heading: "New appeal submitted", body }),
  });
}

/** Sent either way on a decision — a rejection with no explanation is worse than no appeal process. */
export async function sendAppealResponseEmail({
  email,
  fullname,
  status,
  response,
  company,
}: {
  email: string;
  fullname: string;
  status: "accepted" | "rejected";
  response: string;
  company: CompanyRef;
}) {
  const firstName = fullname.split(" ")[0];
  const heading = status === "accepted" ? "Your appeal was accepted" : "Your appeal was reviewed";
  const link = `${process.env.CLIENT_URL}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, your appeal has been ${status}${status === "accepted" ? " — your restriction has been lifted." : "."}
    </p>
    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Response", response)}
    </table>
    ${button(link, "Open OnClockly")}`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: heading,
    text:
      `Hi ${firstName},\n\n` +
      `Your appeal has been ${status}${status === "accepted" ? " — your restriction has been lifted." : "."}\n\n` +
      `Response: ${response}\n\n` +
      `Open OnClockly: ${link}`,
    html: layout({ heading, body }),
  });
}

// ─────────────────────────────────────────────
// Invoices
// ─────────────────────────────────────────────

export async function sendInvoiceEmail({
  to,
  company,
  clientContactName,
  invoiceNumber,
  total,
  currency,
  dueDate,
  pdfBuffer,
}: {
  to: string;
  company: CompanyEmailInfo;
  clientContactName?: string;
  invoiceNumber: string;
  total: number;
  currency: string;
  dueDate: Date | string;
  pdfBuffer: Buffer;
}) {
  const companyName = company.name ?? "OnClockly";
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : "£";
  const amount = `${symbol}${total.toFixed(2)}`;
  const due = dayjs(dueDate).tz(TZ).format("D MMMM YYYY");
  const greeting = clientContactName ? clientContactName.split(" ")[0] : "there";

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${greeting}, ${companyName} has sent you a new invoice. It's attached to this email as a PDF.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Invoice", invoiceNumber)}
      ${detailRow("Amount due", amount)}
      ${detailRow("Due date", due)}
    </table>

    <p style="margin:20px 0 0;font-size:13px;color:#94A3B8;">
      Please reach out to ${companyName} directly with any questions about this invoice.
    </p>`;

  await sendCompanyEmail({
    company,
    to,
    subject: `Invoice ${invoiceNumber} from ${companyName}`,
    text:
      `Hi ${greeting},\n\n` +
      `${companyName} has sent you a new invoice. It's attached to this email as a PDF.\n\n` +
      `Invoice: ${invoiceNumber}\n` +
      `Amount due: ${amount}\n` +
      `Due date: ${due}\n\n` +
      `Please reach out to ${companyName} directly with any questions about this invoice.`,
    html: layout({ heading: `Invoice ${invoiceNumber}`, body }),
    attachments: [{ filename: `${invoiceNumber}.pdf`, content: pdfBuffer }],
  });
}

/** Sent by the daily payment-reminder job — see
 *  utils/sendPaymentReminders.ts. A lighter-weight nudge than the original
 *  invoice email: no PDF re-attached, just the numbers and how overdue it
 *  is, since this can fire several times over an invoice's life
 *  (REMINDER_DAYS milestones). */
export async function sendPaymentReminderEmail({
  to,
  company,
  clientContactName,
  invoiceNumber,
  balanceDue,
  currency,
  dueDate,
  daysOverdue,
}: {
  to: string;
  company: CompanyEmailInfo | string;
  clientContactName?: string;
  invoiceNumber: string;
  balanceDue: number;
  currency: string;
  dueDate: Date | string;
  daysOverdue: number;
}) {
  const companyName = typeof company === "object" && company && "name" in company ? company.name ?? "OnClockly" : "OnClockly";
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : "£";
  const amount = `${symbol}${balanceDue.toFixed(2)}`;
  const due = dayjs(dueDate).tz(TZ).format("D MMMM YYYY");
  const greeting = clientContactName ? clientContactName.split(" ")[0] : "there";
  const overdueLabel = `${daysOverdue} day${daysOverdue === 1 ? "" : "s"} overdue`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${greeting}, this is a reminder that invoice ${invoiceNumber} from ${companyName} is now ${overdueLabel}.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Invoice", invoiceNumber)}
      ${detailRow("Balance due", amount)}
      ${detailRow("Due date", due)}
      ${detailRow("Status", overdueLabel)}
    </table>

    <p style="margin:20px 0 0;font-size:13px;color:#94A3B8;">
      If you've already paid this, please disregard this email — otherwise, get in touch with ${companyName} to settle it.
    </p>`;

  await sendCompanyEmail({
    company,
    to,
    subject: `Reminder: invoice ${invoiceNumber} is ${overdueLabel}`,
    text:
      `Hi ${greeting},\n\n` +
      `This is a reminder that invoice ${invoiceNumber} from ${companyName} is now ${overdueLabel}.\n\n` +
      `Invoice: ${invoiceNumber}\n` +
      `Balance due: ${amount}\n` +
      `Due date: ${due}\n\n` +
      `If you've already paid this, please disregard this email — otherwise, get in touch with ${companyName} to settle it.`,
    html: layout({ heading: `Invoice ${invoiceNumber} is ${overdueLabel}`, body }),
  });
}

/** Sent when staff marks an invoice as fully paid — a receipt the client
 *  can keep, same "lighter-weight, no re-attached PDF" shape as the
 *  overdue reminder above. */
export async function sendInvoicePaidEmail({
  to,
  company,
  clientContactName,
  invoiceNumber,
  total,
  currency,
  paidAt,
}: {
  to: string;
  company: CompanyRef;
  clientContactName?: string;
  invoiceNumber: string;
  total: number;
  currency: string;
  paidAt: Date | string;
}) {
  const companyName = typeof company === "object" && company && "name" in company ? company.name ?? "OnClockly" : "OnClockly";
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : "£";
  const amount = `${symbol}${total.toFixed(2)}`;
  const paidOn = dayjs(paidAt).tz(TZ).format("D MMMM YYYY");
  const greeting = clientContactName ? clientContactName.split(" ")[0] : "there";

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${greeting}, this confirms ${companyName} has received your payment for invoice ${invoiceNumber}. Thanks!
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Invoice", invoiceNumber)}
      ${detailRow("Amount paid", amount)}
      ${detailRow("Paid on", paidOn)}
    </table>

    <p style="margin:20px 0 0;font-size:13px;color:#94A3B8;">
      Keep this email as your receipt. Reach out to ${companyName} directly with any questions.
    </p>`;

  await sendCompanyEmail({
    company,
    to,
    subject: `Payment received — invoice ${invoiceNumber}`,
    text:
      `Hi ${greeting},\n\n` +
      `This confirms ${companyName} has received your payment for invoice ${invoiceNumber}. Thanks!\n\n` +
      `Invoice: ${invoiceNumber}\n` +
      `Amount paid: ${amount}\n` +
      `Paid on: ${paidOn}\n\n` +
      `Keep this email as your receipt.`,
    html: layout({ heading: `Payment received — invoice ${invoiceNumber}`, body }),
  });
}

// ─────────────────────────────────────────────
// Open shifts
// ─────────────────────────────────────────────

interface OpenShiftJob {
  _id: string;
  title: string;
  date: Date | string;
  startTime: string;
  endTime: string;
}

/** Sent to the manager who created the job when a worker claims an open shift. */
export async function sendOpenShiftClaimNotice({
  managerEmail,
  workerFullname,
  job,
  needsApproval,
  company,
}: {
  managerEmail: string;
  workerFullname: string;
  job: OpenShiftJob;
  needsApproval: boolean;
  company: CompanyRef;
}) {
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/jobs/${job._id}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      ${workerFullname} ${needsApproval ? "wants to pick up" : "picked up"} the open shift below${needsApproval ? " — it needs your approval before it's confirmed." : "."}
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
    </table>

    ${button(link, needsApproval ? "Review claim" : "View job")}`;

  await sendCompanyEmail({
    company,
    to: managerEmail,
    subject: needsApproval
      ? `${workerFullname} wants to claim an open shift`
      : `${workerFullname} claimed an open shift`,
    text:
      `${workerFullname} ${needsApproval ? "wants to pick up" : "picked up"} "${job.title}" on ${when}` +
      `${needsApproval ? " — it needs your approval before it's confirmed." : "."}\n\n` +
      `${needsApproval ? "Review claim" : "View job"}: ${link}`,
    html: layout({ heading: needsApproval ? "A claim needs your approval" : "An open shift was claimed", body }),
  });
}

/** Sent to the worker once a manager approves or declines their open-shift claim. */
export async function sendClaimReviewResultEmail({
  email,
  fullname,
  job,
  approved,
  company,
}: {
  email: string;
  fullname: string;
  job: OpenShiftJob;
  approved: boolean;
  company: CompanyRef;
}) {
  const firstName = fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/worker/jobs/${job._id}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, your manager has ${approved ? "approved" : "declined"} your claim on the shift below.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
    </table>

    ${approved
      ? `<p style="margin:16px 0 0;font-size:13px;color:#94A3B8;">It's yours — see it in the app.</p>`
      : `<p style="margin:16px 0 0;font-size:13px;color:#94A3B8;">It's gone back to the open shifts list for someone else to pick up.</p>`
    }

    ${button(link, "Open OnClockly")}`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: approved ? `Your claim on "${job.title}" was approved` : `Your claim on "${job.title}" was declined`,
    text:
      `Hi ${firstName},\n\n` +
      `Your manager has ${approved ? "approved" : "declined"} your claim on "${job.title}" (${when}).\n\n` +
      `Open OnClockly: ${link}`,
    html: layout({ heading: approved ? "Your claim was approved" : "Your claim was declined", body }),
  });
}

interface OpenShiftAvailableJob extends OpenShiftJob {
  location?: string;
  payRate?: number;
}

/** Sent to every eligible worker when a shift becomes available to
 *  self-claim — created that way, edited to open it up, or released back
 *  to the pool by another worker. */
export async function sendOpenShiftAvailable({
  email,
  fullname,
  job,
  company,
}: {
  email: string;
  fullname: string;
  job: OpenShiftAvailableJob;
  company: CompanyRef;
}) {
  const firstName = fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/worker/jobs/open-shifts`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, a new open shift is available to claim.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Time", `${job.startTime} – ${job.endTime}`)}
      ${job.location ? detailRow("Location", job.location) : ""}
      ${job.payRate ? detailRow("Pay rate", `£${job.payRate}/hr`) : ""}
    </table>

    ${button(link, "View open shifts")}

    <p style="margin:16px 0 0;font-size:13px;color:#94A3B8;">
      First come, first served — it may already be gone by the time you open the app.
    </p>`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: `Open shift available: ${job.title} — ${dayjs(job.date).tz(TZ).format("ddd D MMM")}`,
    text:
      `Hi ${firstName},\n\n` +
      `A new open shift is available to claim.\n\n` +
      `Job: ${job.title}\n` +
      `Date: ${when}\n` +
      `Time: ${job.startTime} – ${job.endTime}\n` +
      `${job.location ? `Location: ${job.location}\n` : ""}` +
      `\nView open shifts: ${link}`,
    html: layout({ heading: "A new open shift is available", body }),
  });
}

// ─────────────────────────────────────
// Quotes
// ─────────────────────────────────────

/** Sent to the client when a quote is issued — links to the public,
 *  no-login accept/decline page (token in the URL, never the raw quote
 *  data itself). */
export async function sendQuoteEmail({
  email,
  clientContactName,
  company,
  quoteNumber,
  title,
  total,
  currency,
  validUntil,
  responseToken,
  pdfBuffer,
}: {
  email: string;
  clientContactName?: string;
  company: CompanyEmailInfo;
  quoteNumber: string;
  title: string;
  total: number;
  currency: string;
  validUntil: Date | string;
  responseToken: string;
  pdfBuffer: Buffer;
}) {
  const companyName = company.name ?? "OnClockly";
  const greeting = clientContactName ? clientContactName.split(" ")[0] : "there";
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : "£";
  const when = dayjs(validUntil).tz(TZ).format("D MMMM YYYY");
  const link = `${process.env.CLIENT_URL}/q/${responseToken}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${greeting}, ${companyName} has sent you a quote for your review. It's attached to this email as a PDF.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Quote", quoteNumber)}
      ${detailRow("For", title)}
      ${detailRow("Total", `${symbol}${total.toFixed(2)}`)}
      ${detailRow("Valid until", when)}
    </table>

    ${button(link, "View & respond to quote")}

    <p style="margin:0;font-size:13px;color:#94A3B8;">
      This quote is valid until ${when}. No account or sign-up needed to accept or decline.
    </p>`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: `Quote from ${companyName}: ${title}`,
    text:
      `Hi ${greeting},\n\n` +
      `${companyName} has sent you a quote. It's attached to this email as a PDF.\n\n` +
      `Quote: ${quoteNumber}\n` +
      `For: ${title}\n` +
      `Total: ${symbol}${total.toFixed(2)}\n` +
      `Valid until: ${when}\n\n` +
      `View & respond: ${link}`,
    html: layout({ heading: "You've received a quote", body }),
    attachments: [{ filename: `${quoteNumber}.pdf`, content: pdfBuffer }],
  });
}

/** Sent to the quote's creator when the client accepts or declines. */
export async function sendQuoteResponseNotice({
  email,
  fullname,
  quoteNumber,
  title,
  clientName,
  accepted,
  declineReason,
  company,
}: {
  email: string;
  fullname: string;
  quoteNumber: string;
  title: string;
  clientName: string;
  accepted: boolean;
  declineReason?: string;
  company: CompanyEmailInfo;
}) {
  const firstName = fullname.split(" ")[0];
  const link = `${process.env.CLIENT_URL}/quotes`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, ${clientName} has <strong>${accepted ? "accepted" : "declined"}</strong> quote ${quoteNumber} (${title}).
    </p>

    ${!accepted && declineReason
      ? `<table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
          ${detailRow("Reason", declineReason)}
        </table>`
      : ""
    }

    ${button(link, "View quotes")}`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: accepted ? `${clientName} accepted your quote` : `${clientName} declined your quote`,
    text:
      `Hi ${firstName},\n\n` +
      `${clientName} has ${accepted ? "accepted" : "declined"} quote ${quoteNumber} (${title}).\n` +
      `${!accepted && declineReason ? `Reason: ${declineReason}\n` : ""}` +
      `\nView quotes: ${link}`,
    html: layout({ heading: accepted ? "Quote accepted" : "Quote declined", body }),
  });
}

/** Sent to the CLIENT after they accept a quote — gated by
 *  Quote.sendThankYouEmailOnAccept (a checkbox at creation/edit time), not
 *  sent unconditionally. customMessage is Quote.thankYouMessage, an
 *  optional extra paragraph set on the same form. */
export async function sendQuoteThankYouEmail({
  email,
  clientContactName,
  quoteNumber,
  title,
  company,
  customMessage,
}: {
  email: string;
  clientContactName?: string;
  quoteNumber: string;
  title: string;
  company: CompanyEmailInfo;
  customMessage?: string;
}) {
  const companyName = company.name ?? "OnClockly";
  const greeting = clientContactName ? clientContactName.split(" ")[0] : "there";

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${greeting}, thank you for accepting quote ${quoteNumber} (${title}). ${companyName} will be in touch shortly to confirm next steps.
    </p>

    ${customMessage
      ? `<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">${customMessage}</p>`
      : ""
    }

    <p style="margin:0;font-size:13px;color:#94A3B8;">
      If you have any questions in the meantime, just reply to this email.
    </p>`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: `Thank you — ${quoteNumber} confirmed`,
    text:
      `Hi ${greeting},\n\n` +
      `Thank you for accepting quote ${quoteNumber} (${title}). ${companyName} will be in touch shortly to confirm next steps.\n` +
      `${customMessage ? `\n${customMessage}\n` : ""}` +
      `\nIf you have any questions in the meantime, just reply to this email.`,
    html: layout({ heading: "Thank you for accepting", body }),
  });
}

/** Sent to a company's managers/admins when a worker submits a time-off request. */
export async function sendTimeOffRequested({
  managerEmail,
  workerFullname,
  startDate,
  endDate,
  type,
  reason,
  company,
}: {
  managerEmail: string;
  workerFullname: string;
  startDate: Date | string;
  endDate: Date | string;
  type: string;
  reason?: string;
  company: CompanyRef;
}) {
  const range = `${dayjs(startDate).tz(TZ).format("D MMM")} – ${dayjs(endDate).tz(TZ).format("D MMM YYYY")}`;
  const link = `${process.env.CLIENT_URL}/time-off`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      ${workerFullname} has requested time off — it needs your review.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Dates", range)}
      ${detailRow("Type", type)}
      ${reason ? detailRow("Reason", reason) : ""}
    </table>

    ${button(link, "Review request")}`;

  await sendCompanyEmail({
    company,
    to: managerEmail,
    subject: `${workerFullname} requested time off (${range})`,
    text:
      `${workerFullname} has requested time off: ${range} (${type}).` +
      `${reason ? `\nReason: ${reason}` : ""}\n\n` +
      `Review request: ${link}`,
    html: layout({ heading: "A time-off request needs your review", body }),
  });
}

/** Sent to the worker once a manager approves or rejects their time-off request. */
export async function sendTimeOffReviewed({
  email,
  fullname,
  startDate,
  endDate,
  approved,
  managerNotes,
  company,
}: {
  email: string;
  fullname: string;
  startDate: Date | string;
  endDate: Date | string;
  approved: boolean;
  managerNotes?: string;
  company: CompanyRef;
}) {
  const firstName = fullname.split(" ")[0];
  const range = `${dayjs(startDate).tz(TZ).format("D MMM")} – ${dayjs(endDate).tz(TZ).format("D MMM YYYY")}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, your time-off request for ${range} has been ${approved ? "approved" : "declined"}.
    </p>

    ${managerNotes
      ? `<table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
          ${detailRow("Note", managerNotes)}
        </table>`
      : ""
    }`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: approved ? `Your time off (${range}) was approved` : `Your time off (${range}) was declined`,
    text:
      `Hi ${firstName},\n\n` +
      `Your time-off request for ${range} has been ${approved ? "approved" : "declined"}.` +
      `${managerNotes ? `\n\nNote: ${managerNotes}` : ""}`,
    html: layout({ heading: approved ? "Time off approved" : "Time off declined", body }),
  });
}

/** Sent to a worker when a manager reviews their pending overtime
 *  (reviewAssignmentOvertime, workerController.ts) — approve/adjust/reject
 *  all land here as a single "it's been decided" notice, same one-event
 *  shape as sendTimeOffReviewed above. */
export async function sendOvertimeReviewed({
  worker,
  job,
  decision,
  approvedMinutes,
  managerNotes,
  company,
}: {
  worker: { email: string; fullname: string };
  job: { title: string; date: Date | string };
  decision: "approve" | "adjust" | "reject";
  approvedMinutes: number;
  managerNotes?: string;
  company: CompanyEmailInfo;
}) {
  const firstName = worker.fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("ddd D MMM");
  const hours = Math.floor(approvedMinutes / 60);
  const mins = approvedMinutes % 60;
  const payableDuration = mins ? `${hours}h ${mins}m` : `${hours}h`;
  const verb = decision === "reject" ? "declined" : "approved";

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, the overtime on your ${job.title} shift (${when}) has been ${verb}.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Shift", job.title)}
      ${detailRow("Date", when)}
      ${detailRow("Paid hours", payableDuration)}
    </table>

    ${managerNotes
      ? `<table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;margin-top:12px;">
          ${detailRow("Note", managerNotes)}
        </table>`
      : ""
    }`;

  await sendCompanyEmail({
    company,
    to: worker.email,
    subject: `Overtime ${verb}: ${job.title} — ${when}`,
    text:
      `Hi ${firstName},\n\n` +
      `The overtime on your ${job.title} shift (${when}) has been ${verb}.\n\n` +
      `Paid hours: ${payableDuration}` +
      `${managerNotes ? `\n\nNote: ${managerNotes}` : ""}`,
    html: layout({ heading: `Overtime ${verb}`, body }),
  });
}

/** Sent to a worker who already accepted (or is currently working) a shift
 *  whose date/time a manager then changed — their acceptance stays valid,
 *  this is purely so the new time doesn't blindside them. */
export async function sendShiftTimeChanged({
  worker,
  job,
  previousDate,
  previousStartTime,
  previousEndTime,
  company,
}: {
  worker: { email: string; fullname: string };
  job: ShiftJob;
  previousDate: Date | string;
  previousStartTime: string;
  previousEndTime: string;
  company: CompanyEmailInfo;
}) {
  const firstName = worker.fullname.split(" ")[0];
  const newWhen = dayjs(job.date).tz(TZ).format("dddd D MMMM");
  const oldWhen = dayjs(previousDate).tz(TZ).format("dddd D MMMM");
  const link = `${process.env.CLIENT_URL}/worker/jobs/${job._id}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, the time for a shift you're on has changed. You don't need to re-accept it — just note the new time below.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Was", `${oldWhen}, ${previousStartTime} – ${previousEndTime}`)}
      ${detailRow("Now", `${newWhen}, ${job.startTime} – ${job.endTime}`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
    </table>

    ${button(link, "View shift")}`;

  await sendCompanyEmail({
    company,
    to: worker.email,
    subject: `Shift time changed: ${job.title}`,
    text:
      `Hi ${firstName},\n\n` +
      `The time for a shift you're on has changed. You don't need to re-accept it — just note the new time.\n\n` +
      `Job: ${job.title}\n` +
      `Was: ${oldWhen}, ${previousStartTime} – ${previousEndTime}\n` +
      `Now: ${newWhen}, ${job.startTime} – ${job.endTime}\n` +
      `Location: ${job.location}\n\n` +
      `View shift: ${link}`,
    html: layout({ heading: "Your shift time changed", body }),
  });
}

/** Sent to a worker whose assignment was cancelled along with the job —
 *  closes a pre-existing gap where cancellation sent no notice at all. */
export async function sendShiftCancelled({
  worker,
  job,
  reason,
  company,
}: {
  worker: { email: string; fullname: string };
  job: ShiftJob;
  reason?: string;
  company: CompanyRef;
}) {
  const firstName = worker.fullname.split(" ")[0];
  const when = dayjs(job.date).tz(TZ).format("dddd D MMMM");

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, a shift you were on has been cancelled.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Job", job.title)}
      ${detailRow("Was", `${when}, ${job.startTime} – ${job.endTime}`)}
      ${detailRow("Location", job.address ? `${job.location}, ${job.address}` : job.location)}
      ${reason ? detailRow("Reason", reason) : ""}
    </table>`;

  await sendCompanyEmail({
    company,
    to: worker.email,
    subject: `Shift cancelled: ${job.title}`,
    text:
      `Hi ${firstName},\n\n` +
      `A shift you were on has been cancelled.\n\n` +
      `Job: ${job.title}\n` +
      `Was: ${when}, ${job.startTime} – ${job.endTime}\n` +
      `Location: ${job.location}` +
      `${reason ? `\nReason: ${reason}` : ""}`,
    html: layout({ heading: "Shift cancelled", body }),
  });
}

// Shared by sendQuoteRequestSubmittedEmail/sendQuoteRequestUnaddressedEmail
// below — same facts, just a different heading/urgency depending on
// whether this is the first notice or a nobody's-looked-at-this-yet nudge.
function quoteRequestEmailBody(opts: {
  personName: string;
  serviceLabel: string;
  estimateTotal: number | null;
  currency: string;
  link: string;
  intro: string;
}) {
  const symbol = opts.currency === "USD" ? "$" : opts.currency === "EUR" ? "€" : "£";
  return `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      ${opts.intro}
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Requested by", opts.personName)}
      ${detailRow("Service", opts.serviceLabel)}
      ${opts.estimateTotal != null ? detailRow("Estimated total", `${symbol}${opts.estimateTotal.toFixed(2)}`) : ""}
    </table>

    ${button(opts.link, "View request")}`;
}

/** Sent to a company's staff the moment a visitor submits the public quote-request wizard. */
export async function sendQuoteRequestSubmittedEmail({
  staffEmail,
  personName,
  serviceLabel,
  estimateTotal,
  currency,
  link,
  company,
}: {
  staffEmail: string;
  personName: string;
  serviceLabel: string;
  estimateTotal: number | null;
  currency: string;
  link: string;
  company: CompanyRef;
}) {
  const absoluteLink = `${process.env.CLIENT_URL}${link}`;
  const body = quoteRequestEmailBody({
    personName,
    serviceLabel,
    estimateTotal,
    currency,
    link: absoluteLink,
    intro: `${personName} requested a quote for ${serviceLabel}.`,
  });

  await sendCompanyEmail({
    company,
    to: staffEmail,
    subject: `New quote request — ${personName} (${serviceLabel})`,
    text:
      `${personName} requested a quote for ${serviceLabel}.` +
      `${estimateTotal != null ? `\nEstimated total: ${estimateTotal.toFixed(2)}` : ""}\n\n` +
      `View request: ${absoluteLink}`,
    html: layout({ heading: "New quote request", body }),
  });
}

/** Sent to a company's staff when a wizard-submitted quote has sat as an
 *  unsent draft for too long — see utils/sendStaleQuoteRequestReminders.ts. */
export async function sendQuoteRequestUnaddressedEmail({
  staffEmail,
  personName,
  serviceLabel,
  estimateTotal,
  currency,
  link,
  company,
}: {
  staffEmail: string;
  personName: string;
  serviceLabel: string;
  estimateTotal: number | null;
  currency: string;
  link: string;
  company: CompanyRef;
}) {
  const absoluteLink = `${process.env.CLIENT_URL}${link}`;
  const body = quoteRequestEmailBody({
    personName,
    serviceLabel,
    estimateTotal,
    currency,
    link: absoluteLink,
    intro: `${personName}'s quote request for ${serviceLabel} hasn't been sent yet — it's still waiting in your Quotes list.`,
  });

  await sendCompanyEmail({
    company,
    to: staffEmail,
    subject: `Reminder: quote request from ${personName} still unsent`,
    text:
      `${personName}'s quote request for ${serviceLabel} hasn't been sent yet — it's still waiting in your Quotes list.` +
      `${estimateTotal != null ? `\nEstimated total: ${estimateTotal.toFixed(2)}` : ""}\n\n` +
      `View request: ${absoluteLink}`,
    html: layout({ heading: "A quote request is still waiting", body }),
  });
}

/** Sent to a company's staff when a client-portal user submits a new
 *  booking request. */
export async function sendBookingRequestSubmittedEmail({
  staffEmail,
  requesterName,
  service,
  link,
  company,
}: {
  staffEmail: string;
  requesterName: string;
  service: string;
  link: string;
  company: CompanyRef;
}) {
  const absoluteLink = `${process.env.CLIENT_URL}${link}`;

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      ${requesterName} requested a new booking for ${service}.
    </p>

    ${button(absoluteLink, "Review request")}`;

  await sendCompanyEmail({
    company,
    to: staffEmail,
    subject: `New booking request — ${requesterName} (${service})`,
    text:
      `${requesterName} requested a new booking for ${service}.\n\n` +
      `Review request: ${absoluteLink}`,
    html: layout({ heading: "New booking request", body }),
  });
}

/** Sent to the client-portal user who submitted a booking request, once
 *  staff declines it. */
export async function sendBookingRequestDeclinedEmail({
  email,
  fullname,
  service,
  preferredDate,
  reviewNotes,
  company,
}: {
  email: string;
  fullname: string;
  service: string;
  preferredDate: Date | string;
  reviewNotes?: string;
  company: CompanyRef;
}) {
  const firstName = fullname.split(" ")[0];
  const when = dayjs(preferredDate).tz(TZ).format("D MMMM YYYY");

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, your booking request for ${service} on ${when} wasn't able to go ahead.
    </p>

    ${reviewNotes
      ? `<table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
          ${detailRow("Note", reviewNotes)}
        </table>`
      : ""
    }`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: `Your booking request for ${service} was declined`,
    text:
      `Hi ${firstName},\n\n` +
      `Your booking request for ${service} on ${when} wasn't able to go ahead.` +
      `${reviewNotes ? `\n\nNote: ${reviewNotes}` : ""}`,
    html: layout({ heading: "Booking request declined", body }),
  });
}

/** Sent to staff when a client-portal user requests a reschedule or
 *  cancellation on an existing booking. */
export async function sendJobChangeRequestSubmittedEmail({
  staffEmail,
  requesterName,
  jobTitle,
  type,
  link,
  company,
}: {
  staffEmail: string;
  requesterName: string;
  jobTitle: string;
  type: "reschedule" | "cancel";
  link: string;
  company: CompanyRef;
}) {
  const absoluteLink = `${process.env.CLIENT_URL}${link}`;
  const verb = type === "reschedule" ? "reschedule" : "cancel";

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      ${requesterName} requested to ${verb} "${jobTitle}".
    </p>

    ${button(absoluteLink, "Review request")}`;

  await sendCompanyEmail({
    company,
    to: staffEmail,
    subject: `${type === "reschedule" ? "Reschedule" : "Cancellation"} request — ${requesterName} (${jobTitle})`,
    text:
      `${requesterName} requested to ${verb} "${jobTitle}".\n\n` +
      `Review request: ${absoluteLink}`,
    html: layout({ heading: `New ${verb} request`, body }),
  });
}

/** Sent to the client-portal user who submitted a reschedule/cancel
 *  request, once staff declines it. */
export async function sendJobChangeRequestDeclinedEmail({
  email,
  fullname,
  type,
  originalDate,
  reviewNotes,
  company,
}: {
  email: string;
  fullname: string;
  type: "reschedule" | "cancel";
  originalDate: Date | string;
  reviewNotes?: string;
  company: CompanyRef;
}) {
  const firstName = fullname.split(" ")[0];
  const when = dayjs(originalDate).tz(TZ).format("D MMMM YYYY");
  const verb = type === "reschedule" ? "reschedule" : "cancellation";

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${firstName}, your ${verb} request for the booking on ${when} wasn't able to go ahead.
    </p>

    ${reviewNotes
      ? `<table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
          ${detailRow("Note", reviewNotes)}
        </table>`
      : ""
    }`;

  await sendCompanyEmail({
    company,
    to: email,
    subject: `Your ${verb} request wasn't able to go ahead`,
    text:
      `Hi ${firstName},\n\n` +
      `Your ${verb} request for the booking on ${when} wasn't able to go ahead.` +
      `${reviewNotes ? `\n\nNote: ${reviewNotes}` : ""}`,
    html: layout({ heading: `${verb[0].toUpperCase()}${verb.slice(1)} request declined`, body }),
  });
}

/** Sent once a job auto-completes (every assigned worker has clocked out)
 *  — a non-urgent confirmation for the client's records, see
 *  maybeCompleteJob.ts. */
export async function sendBookingCompletedEmail({
  to,
  company,
  clientContactName,
  jobTitle,
  date,
}: {
  to: string;
  company: CompanyRef;
  clientContactName?: string;
  jobTitle: string;
  date: Date | string;
}) {
  const companyName = typeof company === "object" && company && "name" in company ? company.name ?? "OnClockly" : "OnClockly";
  const greeting = clientContactName ? clientContactName.split(" ")[0] : "there";
  const when = dayjs(date).tz(TZ).format("D MMMM YYYY");

  const body = `
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#475569;">
      Hi ${greeting}, ${companyName} has completed your booking.
    </p>

    <table style="width:100%;border-collapse:collapse;background:#F8FAFC;border-radius:12px;padding:4px 16px;">
      ${detailRow("Booking", jobTitle)}
      ${detailRow("Date", when)}
    </table>

    <p style="margin:20px 0 0;font-size:13px;color:#94A3B8;">
      Reach out to ${companyName} directly with any questions about this visit.
    </p>`;

  await sendCompanyEmail({
    company,
    to,
    subject: `"${jobTitle}" has been completed`,
    text:
      `Hi ${greeting},\n\n` +
      `${companyName} has completed your booking.\n\n` +
      `Booking: ${jobTitle}\n` +
      `Date: ${when}`,
    html: layout({ heading: "Booking completed", body }),
  });
}