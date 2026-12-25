import { JobStatusNotificationType } from "./types.js";

export type productStatesType = "pending" | "recieve" | "sent";
export type UserroleTypes = "owner" | "admin" | "user" | "moderator" | "worker";
interface IUserTypes {
  [key: string | number]: UserroleTypes;
}
interface IProductStates {
  [key: string | number]: productStatesType;
}
export const USER_ROLES: IUserTypes = {
  owner: "owner",
  admin: "admin",
  user: "worker",
  moderator: "moderator",
  worker: "worker",
};
export const PRODUCT_STATES :IProductStates = {
  pending: "pending",
  recieve:"recieve",
  sent:"sent"
};
export const BUSINESS_TYPES = [
  "Cleaning Company", "Security Company", "Care Agency", "Construction",
  "Hospitality", "Warehouse", "Logistics", "Healthcare", "Retail",
  "Manufacturing", "Education", "Other",
] as const;

export const COMPANY_SIZES = [
  "1–10 workers", "11–25 workers", "26–50 workers",
  "51–100 workers", "100+",
] as const;
export const PLANS = ["free", "starter", "professional", "enterprise"] as const;
export type Plan = (typeof PLANS)[number];

// Features that are locked below a certain plan — checked via
// utils/planLimits.ts's assertFeatureEnabled, never inferred ad hoc at the
// call site, so a feature's tier can't drift between where it's gated and
// where it's advertised (pricing page, upgrade prompts).
export interface PlanFeatures {
  gpsVerification: boolean;
  recurringJobs: boolean;
  openShifts: boolean;
  advancedReports: boolean;
  aiJobAssistant: boolean;
  aiDashboardInsights: boolean;
  aiDataAssistant: boolean;
  externalApiAccess: boolean;
}

export interface PlanDefinition {
  // -1 means unlimited.
  maxWorkers: number;
  maxJobsPerMonth: number;
  features: PlanFeatures;
}

export const PLAN_LIMITS: Record<Plan, PlanDefinition> = {
  free: {
    maxWorkers: 3,
    maxJobsPerMonth: 10,
    features: { gpsVerification: false, recurringJobs: false, openShifts: false, advancedReports: false, aiJobAssistant: false, aiDashboardInsights: false, aiDataAssistant: false, externalApiAccess: false },
  },
  starter: {
    maxWorkers: 15,
    maxJobsPerMonth: 100,
    features: { gpsVerification: true, recurringJobs: false, openShifts: false, advancedReports: false, aiJobAssistant: false, aiDashboardInsights: false, aiDataAssistant: false, externalApiAccess: false },
  },
  professional: {
    maxWorkers: 50,
    maxJobsPerMonth: -1,
    features: { gpsVerification: true, recurringJobs: true, openShifts: true, advancedReports: true, aiJobAssistant: true, aiDashboardInsights: true, aiDataAssistant: true, externalApiAccess: true },
  },
  enterprise: {
    maxWorkers: -1,
    maxJobsPerMonth: -1,
    features: { gpsVerification: true, recurringJobs: true, openShifts: true, advancedReports: true, aiJobAssistant: true, aiDashboardInsights: true, aiDataAssistant: true, externalApiAccess: true },
  },
};

// Display label for each gated feature — the ONLY place this wording is
// written, so the pricing page and any "upgrade to unlock" prompt always
// describe a feature the same way.
export const PLAN_FEATURE_LABELS: Record<keyof PlanFeatures, string> = {
  gpsVerification: "GPS clock-in verification",
  recurringJobs: "Recurring job templates",
  openShifts: "Open shifts & approval workflows",
  advancedReports: "Advanced reports & analytics",
  aiJobAssistant: "AI job-creation assistant",
  aiDashboardInsights: "AI dashboard insights",
  aiDataAssistant: "AI data assistant",
  externalApiAccess: "External API access",
};

// Marketing/pricing-page copy for a plan — deliberately NOT where the
// worker/job counts or feature list live (that's PLAN_LIMITS, the
// enforcement source of truth). GET /companies/plans composes the two
// together, so the numbers a manager sees on the pricing page can never
// drift from what's actually enforced — a real bug this app already hit
// once with a hand-maintained frontend copy of these same numbers.
export interface PlanCatalogEntry {
  name: string;
  tagline: string;
  monthlyPrice: number | null; // null = custom/contact sales
  annualPrice: number | null;
  annualMonthly: number | null;
  ctaLabel: string;
  highlighted: boolean;
  // Perks this app doesn't gate on (yet) — CSV export, support tier, etc.
  // Layered on top of the PLAN_LIMITS-derived bullets, never replacing them.
  extraFeatures: string[];
  // Stripe Price ids for this tier's two billing intervals — only ever set
  // for starter/professional (free has no checkout, enterprise is
  // contact-sales only). Populated from env below, never hardcoded, never
  // included in getPlanCatalog's public response (companyController.ts) —
  // server-internal, read only by billingController.ts's checkout-session
  // creation and its price->plan reverse lookup.
  stripePriceIdMonthly?: string;
  stripePriceIdAnnual?: string;
}

export const PLAN_CATALOG: Record<Plan, PlanCatalogEntry> = {
  free: {
    name: "Free",
    tagline: "For trying things out",
    monthlyPrice: 0,
    annualPrice: 0,
    annualMonthly: 0,
    ctaLabel: "Continue free",
    highlighted: false,
    extraFeatures: ["Clock-in / clock-out", "Basic timesheets", "Email support"],
  },
  starter: {
    name: "Starter",
    tagline: "For small teams",
    monthlyPrice: 29,
    annualPrice: 276,
    annualMonthly: 23,
    ctaLabel: "Upgrade to Starter",
    highlighted: false,
    extraFeatures: ["Basic timesheets", "CSV export", "Email support"],
  },
  professional: {
    name: "Professional",
    tagline: "For operational teams",
    monthlyPrice: 79,
    annualPrice: 756,
    annualMonthly: 63,
    ctaLabel: "Upgrade to Professional",
    highlighted: true,
    extraFeatures: ["Priority support"],
  },
  enterprise: {
    name: "Enterprise",
    tagline: "For large organisations",
    monthlyPrice: null,
    annualPrice: null,
    annualMonthly: null,
    ctaLabel: "Contact sales",
    highlighted: false,
    extraFeatures: ["Multi-site management", "Dedicated account manager", "Custom integrations", "SLA guarantee"],
  },
};

// Deliberately NOT populated here at module load — ES module imports are
// hoisted and resolve before server.ts's own dotenv.config() call ever
// runs, so reading process.env.STRIPE_* at this file's top level would
// always see undefined regardless of what's actually in .env. These two
// fields exist on the type for documentation, but billingController.ts
// (the only consumer — they're never included in getPlanCatalog's public
// response) reads process.env.STRIPE_PRICE_* directly inside its own
// functions instead, which only ever run after the server has fully
// started and dotenv has already loaded.
// lettinge
/**
 * Only events that require admin attention should generate email.
 *
 * Routine events such as:
 * - accepted
 * - normal check-in
 * - completed
 *
 * should normally remain in-app notifications.
 */
export const EMAIL_WORTHY_EVENTS = new Set<JobStatusNotificationType>([
  "reject-job",
  "cancel-job",
  "release-job",
  "late-start",
  "geofence-warning",
  "overtime-review",
  "missed-clock-out-review",
]);
  export const NOTIFICATION_EVENTS = [
      "job_assigned",
      "job_accepted",
      "job_declined",
  
      "worker_checked_in",
      "worker_late",
      "worker_checked_out",
  
      "job_completed",
  
      "geofence_warning",
  
      "timesheet_submitted",
      "timesheet_approved",
      "timesheet_rejected",

      "time_off_requested",
      "time_off_reviewed",

      // A manager approved, rejected, or adjusted a worker's pending
      // overtime on a completed shift (reviewAssignmentOvertime,
      // workerController.ts) — worker-facing. Without this, the worker had
      // no way to find out their overtime was reviewed at all.
      "overtime_reviewed",
      "overtime_review_reminder",

      "shift_time_changed",

      // A worker's assignment was cancelled along with the job itself —
      // either a direct staff cancellation or an approved client cancel
      // request (jobChangeRequestController.ts). Worker-facing.
      "shift_cancelled",

      // A visitor submitted the public quote-request wizard (see
      // publicQuoteIntakeController.ts) — a new lead, a lead resubmitting,
      // or an existing client requesting a further quote all fire this;
      // staff otherwise has no way to know a request came in except by
      // happening to open the Leads/Quotes page.
      "quote_request_submitted",

      // A wizard-submitted quote (see above) sat as an unsent draft for too
      // long — see utils/sendStaleQuoteRequestReminders.ts. Separate event
      // from quote_request_submitted so staff can mute the "heads up, a
      // request came in" ping without also muting the "you forgot to send
      // this" nudge.
      "quote_request_unaddressed",

      // A client-portal user submitted a new booking request
      // (src/controllers/portalBookingRequestController.ts) — staff-facing.
      "booking_request_submitted",

      // Staff declined a client's booking request
      // (src/controllers/bookingRequestController.ts) — client-facing.
      "booking_request_declined",

      // A client-portal user requested a reschedule or cancellation on an
      // existing booking (portalJobChangeRequestController.ts) — staff-facing.
      "job_change_request_submitted",

      // Staff declined a client's reschedule/cancel request
      // (jobChangeRequestController.ts) — client-facing.
      "job_change_request_declined",

      // A client-portal user rated a completed booking
      // (submitBookingReview, portalController.ts) — staff-facing, sent to
      // the job's creator. Only on the first submission, not every edit.
      "booking_reviewed",

      // Both worker- and manager-facing: markMissedShifts.ts flagged a shift
      // nobody clocked into at all — distinct from job_completed/overtime,
      // since there's no clock data here to review, just a missed window.
      // Same event name for both audiences (see shift_auto_closed above);
      // each call passes its own recipient id.
      "missed_shift_detected",

      // Staff-facing: a worker submitted (or resubmitted) a missed-shift
      // review request — see requestMissedShiftReview in workerController.ts.
      "missed_shift_review_requested",

      // Worker-facing: a manager approved or declined their missed-shift
      // review request — see reviewMissedShiftRequest in workerController.ts.
      "missed_shift_reviewed",

      // Both manager- and worker-facing: an assignment was force-closed
      // because the worker never clocked out (the auto-close cron, or a
      // back-to-back clock-in discovering it still open) — see
      // closeAssignmentAutomatically.ts. Distinct from worker_checked_out
      // and overtime_reviewed since the real issue is a missing clock-out,
      // not ordinary overtime; each call passes its own recipient id.
      "shift_auto_closed",

      // Staff-facing: a published shift still has zero accepted workers —
      // see sendUnfilledShiftDayBeforeAlerts.ts (evening before) and
      // sendUnfilledShiftUrgentAlerts.ts (an hour before start). Two
      // separate events, not one, so staff can mute the early heads-up
      // without also muting the one that actually matters.
      "shift_unfilled",
      "shift_unfilled_urgent",

      // Staff-facing: a plain "this job starts in about an hour" FYI to the
      // job's own creator — unlike shift_unfilled_urgent above, fires
      // regardless of staffing and goes only to createdBy, not every
      // manager. See sendJobStartingSoonCreatorAlerts.ts.
      "job_starting_soon",
  ] as const;
  export const NOTIFICATION_CHANNELS = [
      "email",
      "push",
      "inApp",
  ] as const;