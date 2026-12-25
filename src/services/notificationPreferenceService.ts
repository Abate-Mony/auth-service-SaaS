// services/notificationPreferenceService.ts

import NotificationPreferenceModel from "../models/NotificationPreferenceModel.js";
import { NotificationChannel, NotificationEvent } from "../utils/types.js";


// Shared source of truth for an event's default channel preferences —
// used both for a user with no stored preference yet (see shouldNotify
// below) and to backfill any event missing from an existing preferences
// document (see getMyNotificationPreferences), since the schema's own
// per-field defaults only apply to documents created after that event was
// added, never to ones that already existed.
export const DEFAULT_EVENT_PREFERENCES: Record<
  NotificationEvent,
  Record<NotificationChannel, boolean>
> = {

    job_assigned: {
      email: true,
      push: true,
      inApp: true,
    },

    job_accepted: {
      email: false,
      push: true,
      inApp: true,
    },

    job_declined: {
      email: true,
      push: true,
      inApp: true,
    },

    worker_checked_in: {
      email: false,
      push: false,
      inApp: true,
    },

    worker_late: {
      email: true,
      push: true,
      inApp: true,
    },

    worker_checked_out: {
      email: false,
      push: false,
      inApp: true,
    },

    job_completed: {
      email: false,
      push: true,
      inApp: true,
    },

    geofence_warning: {
      email: true,
      push: true,
      inApp: true,
    },

    timesheet_submitted: {
      email: false,
      push: true,
      inApp: true,
    },

    timesheet_approved: {
      email: true,
      push: true,
      inApp: true,
    },

    timesheet_rejected: {
      email: true,
      push: true,
      inApp: true,
    },

    time_off_requested: {
      email: true,
      push: true,
      inApp: true,
    },

    time_off_reviewed: {
      email: true,
      push: true,
      inApp: true,
    },

    overtime_review_reminder: {
      email: false,
      push: true,
      inApp: true,
    },

    overtime_reviewed: {
      email: true,
      push: true,
      inApp: true,
    },

    shift_time_changed: {
      email: true,
      push: true,
      inApp: true,
    },

    shift_cancelled: {
      email: true,
      push: true,
      inApp: true,
    },

    quote_request_submitted: {
      email: true,
      push: true,
      inApp: true,
    },

    quote_request_unaddressed: {
      email: true,
      push: true,
      inApp: true,
    },

    booking_request_submitted: {
      email: true,
      push: true,
      inApp: true,
    },

    booking_request_declined: {
      email: true,
      push: true,
      inApp: true,
    },

    job_change_request_submitted: {
      email: true,
      push: true,
      inApp: true,
    },

    job_change_request_declined: {
      email: true,
      push: true,
      inApp: true,
    },

    booking_reviewed: {
      email: false,
      push: true,
      inApp: true,
    },

    missed_shift_detected: {
      email: false,
      push: true,
      inApp: true,
    },

    missed_shift_review_requested: {
      email: true,
      push: true,
      inApp: true,
    },

    missed_shift_reviewed: {
      email: true,
      push: true,
      inApp: true,
    },

    shift_auto_closed: {
      email: false,
      push: true,
      inApp: true,
    },

    shift_unfilled: {
      email: true,
      push: true,
      inApp: true,
    },

    shift_unfilled_urgent: {
      email: true,
      push: true,
      inApp: true,
    },

    job_starting_soon: {
      email: true,
      push: false,
      inApp: true,
    },
  };

function getDefaultPreference(
  event: NotificationEvent,
  channel: NotificationChannel
): boolean {
  return DEFAULT_EVENT_PREFERENCES[event][channel];
}
export async function shouldNotify(
  userId: string,
  event: NotificationEvent,
  channel: NotificationChannel
): Promise<boolean> {

  const preferences = await NotificationPreferenceModel
    .findOne({ user: userId })
    .lean();

  // No preference document yet.
  // Use system defaults.
  if (!preferences) {
    return getDefaultPreference(event, channel);
  }

  // Check master channel switch first
  if (
    channel === "email" &&
    !preferences.emailEnabled
  ) {
    return false;
  }

  if (
    channel === "push" &&
    !preferences.pushEnabled
  ) {
    return false;
  }

  if (
    channel === "inApp" &&
    !preferences.inAppEnabled
  ) {
    return false;
  }

  const eventPreferences =
    preferences.events?.[event];

  if (!eventPreferences) {
    return getDefaultPreference(event, channel);
  }

  return eventPreferences[channel] ?? false;
}