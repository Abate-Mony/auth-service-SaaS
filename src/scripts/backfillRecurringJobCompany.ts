// Data repair: give every recurring schedule a proper `company`.
//
// A schedule only appears in the Recurring Jobs list when its `company` is an
// ObjectId equal to the manager's company. Older schedules can break that in
// three ways, and each one hides the schedule while (before the generator
// fix) it kept creating jobs:
//   missing   — no company at all (written before the field existed)
//   text      — company saved as a string instead of an ObjectId
//   mismatch  — an ObjectId, but not the company of its own template job
//
// The right company comes from the schedule's template job: every job a
// schedule creates is a copy of it, so its company is the authoritative answer.
//
// Shows what it would change by default. Nothing is written without --apply.
// Run on the server (build first with `npm run build`):
//   node dist/scripts/backfillRecurringJobCompany.js            (dry run)
//   node dist/scripts/backfillRecurringJobCompany.js --apply    (make the changes)
// Safe to re-run: schedules that are already correct are left alone.
import * as dotenv from "dotenv";
dotenv.config({ path: "./.env" });
import mongoose from "mongoose";
import { classifyScheduleCompany } from "../utils/recurringScheduleCompany.js";

const APPLY = process.argv.includes("--apply");

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not set.");
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;

  console.log(APPLY ? "LIVE RUN — this will modify the database.\n" : "DRY RUN — no database changes will be made. Add --apply to make them.\n");

  // Raw collection so we see exactly what is stored (no Mongoose casting).
  const schedules = await db.collection("recurringjobs").find({}).toArray();
  const counts = { ok: 0, fixed: 0, needsReview: 0 };

  for (const s of schedules) {
    const template = s.templateJob
      ? await db.collection("jobs").findOne({ _id: s.templateJob }, { projection: { title: 1, company: 1 } })
      : null;
    const { status, fixTo } = classifyScheduleCompany(s.company, template?.company);
    const label = `${s._id.toString()} ("${template?.title ?? "template job missing"}", ${s.active ? "active" : "stopped"})`;

    if (status === "ok") {
      counts.ok++;
      continue;
    }
    if (!fixTo) {
      console.warn(`NEEDS REVIEW  ${label}: company is ${status} and the template job has no usable company.`);
      counts.needsReview++;
      continue;
    }

    console.log(`${APPLY ? "SET" : "WOULD SET"}  ${label}: company ${status} (${JSON.stringify(s.company ?? null)}) -> ${fixTo}`);
    counts.fixed++;
    if (APPLY) {
      await db
        .collection("recurringjobs")
        .updateOne({ _id: s._id }, { $set: { company: new mongoose.Types.ObjectId(fixTo) } });
    }
  }

  console.log(`\nAlready correct: ${counts.ok}`);
  console.log(`${APPLY ? "Fixed" : "Would fix"}: ${counts.fixed}`);
  console.log(`Needs review: ${counts.needsReview}`);
  if (!APPLY && counts.fixed) console.log("\nNothing was changed. Re-run with --apply to make these changes.");
}

main()
  .catch(err => {
    console.error("Backfill failed:", err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
