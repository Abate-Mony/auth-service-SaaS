import mongoose, { InferSchemaType, Schema } from "mongoose";
import { BUSINESS_TYPES, COMPANY_SIZES } from "../utils/constant.js";
import { ICompany } from "../interface/model/company.js";
import { FileRefSchema } from "./shared/fileRefSchema.js";

export interface ICompanyModel extends mongoose.Document, ICompany { }

const CompanySchema = new Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    businessType: {
      type: String,
      enum: BUSINESS_TYPES,
      required: true,
    },
    size: {
      type: String,
      enum: COMPANY_SIZES,
      required: true,
    },
    website: {
      type: String,
      trim: true,
    },
    // Companies House / local equivalent — purely informational display on
    // the company profile, never validated against a real register. Added
    // alongside the rest of the editable profile fields (name/businessType/
    // size/website); absent on any company created before this existed.
    registrationNumber: {
      type: String,
      trim: true,
      default: "",
    },
    phone: {
      type: String,
      trim: true,
    },
    country: {
      type: String,
      trim: true,
    },
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    // Platform-admin-controlled account state, distinct from isActive (which
    // predates this and nothing ever enforced). "active" is the only state a
    // company can reach on its own; "suspended"/"disabled" are only ever set
    // via the platform API (src/controllers/platformController.ts) and
    // enforced on every tenant request by enforceCompanyStatus
    // (src/middleware/companyStatusMiddleware.ts).
    status: {
      type: String,
      enum: ["active", "suspended", "disabled"],
      default: "active",
      index: true,
    },
    logo: { type: FileRefSchema, default: null },
    plan: {
      type: String,
      enum: ["free", "starter", "professional", "enterprise"],
      default: "free",
      index: true,
    },
    // A per-company override, not the plan's own cap (that lives in
    // PLAN_LIMITS, keyed by `plan`) — most companies never set this, and
    // planLimits.ts's getEffectiveMaxWorkers() falls back to the plan's
    // default. Exists for negotiated Enterprise limits that don't match the
    // standard tier numbers.
    maxWorkers: {
      type: Number,
      default: null,
    },

    // ── Stripe billing ──────────────────────────────────────────────────
    // Populated once a company's admin completes their first Checkout
    // Session (see controllers/billingController.ts) — null for every
    // company still on Free that's never entered real billing. `plan`
    // above stays the single field every enforcement check (planLimits.ts)
    // reads; everything below exists only to drive the Billing Portal and
    // webhook sync, never consulted by assertCanAddWorker/
    // assertCanCreateJob/assertFeatureEnabled.
    stripeCustomerId: { type: String, default: null, index: true },
    stripeSubscriptionId: { type: String, default: null, index: true },
    // Mirrors the Stripe Subscription's own `status` verbatim (active,
    // past_due, canceled, incomplete, incomplete_expired, unpaid) —
    // deliberately not re-modeled as a narrower enum, so a Stripe-side
    // status this app hasn't explicitly handled yet still gets stored
    // rather than rejected. `plan` is what gates access; this is
    // informational/billing-UI only (e.g. showing a "payment failed" banner).
    subscriptionStatus: { type: String, default: null },
    // Current billing period end, straight off the Stripe subscription —
    // shown in the UI ("renews on ..." / "access until ...").
    currentPeriodEnd: { type: Date, default: null },
    // True between the Portal's "cancel" action and the subscription's
    // actual end — the company keeps paid-tier access (plan untouched)
    // until customer.subscription.deleted actually flips plan to "free".
    cancelAtPeriodEnd: { type: Boolean, default: false },

    // ── Free trial (non-Stripe) ──────────────────────────────────────────
    // Granted automatically at registration (see registerController.ts),
    // not something a company opts into or that ever touches Stripe — no
    // card is collected. `plan` is set straight to "professional" at
    // signup; utils/expireTrials.ts's daily cron reverts it to "free" once
    // trialEndsAt passes, but only if the company hasn't since started a
    // real paid Stripe subscription (checked there, not here).
    //
    // trialUsedAt is set once, permanently, at the same time as
    // trialEndsAt, and is never cleared — a marker of "this company has
    // already had its one free trial" independent of trialEndsAt's actual
    // date, kept distinct in case a later feature needs to grant/extend
    // trials through some other path than signup.
    //
    // Both null for any company created before this feature shipped —
    // deliberately not backfilled, so existing companies' plans don't
    // change out from under them the moment this deploys.
    trialEndsAt: { type: Date, default: null, index: true },
    trialUsedAt: { type: Date, default: null },

    // ── Platform-admin only (see platformSupportController.ts) ───────────
    // Internal labels for support/sales ("vip", "at_risk"…). Never shown to
    // the company itself.
    platformTags: { type: [String], default: [] },
    // Per-company feature flags (keys from utils/featureFlags.ts). Read by
    // the tenant app via the company profile to switch features on early.
    featureFlags: { type: [String], default: [] },
    // Scheduled deletion (GDPR / closed account). The company is disabled
    // when scheduled and purged by utils/purgeScheduledCompanies.ts once
    // this date passes — unless cancelled first, which restores
    // statusBeforeDeletion.
    deletionScheduledAt: { type: Date, default: null, index: true },
    statusBeforeDeletion: { type: String, default: null },

    // ── Time & attendance ──────────────────────────────────────────────
    clockInGraceMinutes: { type: Number, default: 30 },
    lateThresholdMinutes: { type: Number, default: 10 },
    autoClockOutEnabled: { type: Boolean, default: true },
    // How many hours past a shift's scheduled end an "in-progress"
    // assignment with no clock-out is force-closed by the cron.
    autoClockOutAfterHours: { type: Number, default: 2 },
    // How many minutes past scheduled end a worker's own clock-out can run
    // before the extra time needs a manager's approval.
    lateClockOutThresholdMinutes: { type: Number, default: 15 },
    payFromScheduledStart: { type: Boolean, default: false },

    // ── Location ────────────────────────────────────────────────────────
    geofenceMode: { type: String, enum: ["off", "warn", "enforce"], default: "warn" },
    defaultGeofenceRadiusMeters: { type: Number, default: 150 },

    // ── Breaks ──────────────────────────────────────────────────────────
    breaksArePaid: { type: Boolean, default: false },
    autoDeductBreakMinutes: { type: Number, default: 0 }, // 0 = off
    autoDeductAfterMinutes: { type: Number, default: 360 },

    // ── Pay ─────────────────────────────────────────────────────────────
    overtimeThresholdMinutes: { type: Number, default: 480 },
    overtimeMultiplier: { type: Number, default: 1.5 },
    // Optional company-wide override; 0 derives the total from active workers.
    weeklyHoursTarget: { type: Number, default: 0 },
    defaultWorkerWeeklyHours: { type: Number, min: 0, max: 168, default: 40 },
    currency: { type: String, enum: ["GBP", "USD", "EUR"], default: "GBP" },
    defaultPayRate: { type: Number, default: 0 },

    // ── Scheduling ──────────────────────────────────────────────────────
    timezone: { type: String, default: "Europe/London" },
    weekStartsOn: { type: String, enum: ["monday", "sunday"], default: "monday" },
    generateAheadDays: { type: Number, default: 30 },
    openShiftsEnabled: { type: Boolean, default: false },
    openShiftsRequireApproval: { type: Boolean, default: true },

    // ── Invoicing ───────────────────────────────────────────────────────
    // null = fall back to a hardcoded system default (a specific
    // InvoiceTemplate presetKey) rather than failing to render. Whatever
    // sets this must verify the target template is either isSystemPreset
    // or company-owned by this same company — never trust a bare id.
    defaultInvoiceTemplate: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InvoiceTemplate",
      default: null,
    },

    // Independent choice from defaultInvoiceTemplate even though both
    // point into the same InvoiceTemplate pool — a company may want a
    // different one of those same presets/custom templates for quotes.
    defaultQuoteTemplate: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InvoiceTemplate",
      default: null,
    },

    // Automatic "this invoice is overdue" nudges to the client — see
    // utils/sendPaymentReminders.ts. Defaults on (most companies want
    // this chased automatically) with an opt-out, same reasoning as
    // Quote.sendThankYouEmailOnAccept.
    paymentRemindersEnabled: {
      type: Boolean,
      default: true,
    },

    // Auto-drafts an invoice when a client's billing cadence
    // (Client.billingFrequency) closes a period — see
    // services/invoice/recurringInvoiceGenerator.ts. Defaults OFF and
    // opt-in per company: billingFrequency already existed purely as a UI
    // hint for the manual eligible-work picker, so flipping every
    // existing company straight to auto-generating real invoice documents
    // would be a surprising behaviour change, not a safe default.
    autoGenerateRecurringInvoices: {
      type: Boolean,
      default: false,
    },

    // ── Email & Sending ───────────────────────────────────────────────
    // Lets a company send INPRN transactional email ("New shift assigned",
    // "Quote from ...") from their own domain instead of INPRN's. See
    // utils/companyEmail.ts's resolveCompanySender — this object is never
    // trusted blind: custom sending only actually applies once
    // domainStatus is "verified" AND senderEmail's domain exactly matches
    // sendingDomain, checked server-side on every send, not just at
    // configuration time.
    emailSettings: {
      provider: {
        type: String,
        enum: ["onclockly", "custom"],
        default: "onclockly",
      },

      senderName: {
        type: String,
        trim: true,
        default: "",
      },

      senderEmail: {
        type: String,
        trim: true,
        lowercase: true,
        default: "",
      },

      replyToEmail: {
        type: String,
        trim: true,
        lowercase: true,
        default: "",
      },

      // The subdomain a company connects (e.g. "mail.northstar.co.uk"),
      // not the sender address itself — see the domain-vs-sender-email
      // split in companyEmailController.ts.
      sendingDomain: {
        type: String,
        trim: true,
        lowercase: true,
        default: "",
      },

      // Resend's own domain id — never returned to the frontend. Guarded at
      // the serialization boundary (companyEmailController.ts's
      // serializeEmailSettings allowlist) rather than with select:false
      // here: this is a nested plain-object path, not its own sub-schema,
      // and composing select:false on a dotted nested path alongside a
      // parent-level select string is exactly the kind of Mongoose
      // selection-string fragility worth avoiding for a field that isn't a
      // credential (just an opaque provider id) in the first place.
      resendDomainId: {
        type: String,
        default: "",
      },

      domainStatus: {
        type: String,
        enum: ["not_connected", "pending", "verified", "failed"],
        default: "not_connected",
      },

      verifiedAt: {
        type: Date,
        default: null,
      },

      lastVerificationCheckAt: {
        type: Date,
        default: null,
      },
    },

    // ── Public quote intake ────────────────────────────────────────────
    // Identifies this company on the public, unauthenticated quote-request
    // form (quotes.onclockly.com/<slug>) — see publicQuoteIntakeController.ts.
    // Deliberately a standalone opaque identifier, never the company's own
    // API key (utils/apiKeys.ts): that key can read client/site/schedule
    // data and create jobs, which must never sit in a marketing URL. Unset
    // until a company first requests a link; sparse so plenty of companies
    // can share "no slug yet" without violating uniqueness.
    publicQuoteSlug: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
      index: true,
    },

    // When a manager hid the dashboard's getting-started checklist. It also
    // stops showing on its own once every step is done.
    onboardingChecklistHiddenAt: { type: Date, default: null },
  },
  {
    timestamps: true,
  }
);

export type Company = InferSchemaType<typeof CompanySchema>;
export default mongoose.model("Company", CompanySchema);