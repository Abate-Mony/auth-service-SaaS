// Checks how a recurring schedule's `company` is stored.
//
// Why this matters: the Recurring Jobs list (getRecurringJobs) only shows
// schedules whose `company` is an ObjectId equal to the manager's company.
// The daily generator (runDailyOccurrenceGeneration) used to generate for
// every active schedule regardless. So a schedule whose company was missing,
// saved as text, or pointing at the wrong company kept creating jobs while
// being invisible to managers, who then had no way to stop it.
//
// Pure functions (no database) so they can be unit tested and shared by the
// diagnose script, the repair script and the generator.

export type CompanyStatus =
  | "ok" //        ObjectId, same company as the template job
  | "missing" //   field absent or null
  | "text" //      saved as a string instead of an ObjectId
  | "mismatch" //  ObjectId, but not the template job's company
  | "invalid"; //  something else (number, object, malformed string…)

const HEX_ID = /^[a-f0-9]{24}$/i;

/** True for a BSON ObjectId, whichever copy of the bson library made it. */
export const isObjectId = (value: unknown): boolean =>
  !!value && typeof value === "object" && (value as { _bsontype?: string })._bsontype === "ObjectId";

/** The 24-character id as a string, or null when the value is not a usable id. */
export function companyIdString(value: unknown): string | null {
  if (isObjectId(value)) return String(value).toLowerCase();
  if (typeof value === "string" && HEX_ID.test(value.trim())) return value.trim().toLowerCase();
  return null;
}

/**
 * Classifies a schedule's raw `company` value (read without Mongoose casting)
 * against its template job's company, and says what it should be set to.
 * `fixTo` is null when nothing needs changing or there is no safe answer.
 */
export function classifyScheduleCompany(
  scheduleCompany: unknown,
  templateCompany: unknown
): { status: CompanyStatus; fixTo: string | null } {
  const expected = companyIdString(templateCompany);

  let status: CompanyStatus;
  if (scheduleCompany === undefined || scheduleCompany === null || scheduleCompany === "") status = "missing";
  else if (isObjectId(scheduleCompany)) {
    status = expected && companyIdString(scheduleCompany) !== expected ? "mismatch" : "ok";
  } else if (typeof scheduleCompany === "string" && companyIdString(scheduleCompany)) status = "text";
  else status = "invalid";

  if (status === "ok") return { status, fixTo: null };
  // A "text" value can be converted even without a template job to check it against.
  const fixTo = expected ?? (status === "text" ? companyIdString(scheduleCompany) : null);
  return { status, fixTo };
}

/**
 * MongoDB filter for schedules the daily generator may run: active, with a
 * real ObjectId company. Anything else is invisible in the Recurring Jobs
 * list, so generating for it would create jobs nobody can see or stop.
 */
export const generatableScheduleFilter = { active: true, company: { $type: "objectId" } } as const;

/** The opposite: active schedules the generator now skips. Run the repair script for these. */
export const skippedScheduleFilter = { active: true, company: { $not: { $type: "objectId" } } } as const;
