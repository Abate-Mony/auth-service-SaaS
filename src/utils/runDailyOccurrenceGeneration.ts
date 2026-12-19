import recurringJobModel from "../models/recurringJobModel.js";
import { generateOccurrences } from "./generateOccurrences.js";
import { generatableScheduleFilter, skippedScheduleFilter } from "./recurringScheduleCompany.js";

export async function runDailyOccurrenceGeneration() {
  // Only schedules with a proper company. One without (missing, or saved as
  // text by an old version of the app) doesn't appear in the Recurring Jobs
  // list, so it would keep creating jobs that managers can't see or stop.
  // Read through the raw collection so Mongoose doesn't cast the filter.
  const skipped = await recurringJobModel.collection
    .find(skippedScheduleFilter, { projection: { _id: 1 } })
    .toArray();
  if (skipped.length) {
    console.warn(
      `runDailyOccurrenceGeneration: skipped ${skipped.length} active schedule(s) with no valid company ` +
        `(${skipped.map(s => s._id.toString()).join(", ")}). ` +
        `Run: node dist/scripts/backfillRecurringJobCompany.js --dry-run`
    );
  }

  const active = await recurringJobModel.find(generatableScheduleFilter);
  const rollingWindow = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // always keep 30 days ahead

  for (const recurring of active) {
    try {
      await generateOccurrences(recurring, rollingWindow);
    } catch (err) {
      console.error(`Failed to generate occurrences for RecurringJob ${recurring._id}:`, err);
      // continue to the next schedule rather than letting one bad one block the rest
    }
  }
}
