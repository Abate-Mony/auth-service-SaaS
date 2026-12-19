// READ-ONLY check of every recurring schedule. Changes nothing.
//
// For each schedule it prints: id, title, active, pattern, how `company` is
// stored, whether it can appear in the Recurring Jobs list, and how many jobs
// it has created (in the future, and in total). It then lists active
// schedules that look like duplicates of each other (same company, pattern
// and start time).
//
// Prints no worker or client names, emails or addresses — only schedule
// ids, job titles and dates — so the output is safe to paste for review.
//
// Run on the server (build first with `npm run build`):
//   node dist/scripts/diagnoseRecurringJobs.js
//   node dist/scripts/diagnoseRecurringJobs.js --all    (include stopped schedules)
import * as dotenv from "dotenv";
dotenv.config({ path: "./.env" });
import mongoose from "mongoose";
import { classifyScheduleCompany, companyIdString } from "../utils/recurringScheduleCompany.js";

const SHOW_ALL = process.argv.includes("--all");
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : "—");

function pattern(s: any): string {
  const every = s.interval > 1 ? `every ${s.interval} ` : "";
  if (s.frequency === "weekly") return `${every}weekly ${(s.daysOfWeek ?? []).map((d: number) => DAYS[d]).join(",")}`;
  if (s.frequency === "monthly") return `${every}monthly`;
  return `${every}${s.frequency}`;
}

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not set.");
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;

  // Raw collections, so we see exactly what is stored (no Mongoose casting).
  const schedules = await db
    .collection("recurringjobs")
    .find(SHOW_ALL ? {} : { active: true })
    .sort({ createdAt: 1 })
    .toArray();
  const templateIds = schedules.map(s => s.templateJob).filter(Boolean);
  const templates = new Map(
    (
      await db
        .collection("jobs")
        .find({ _id: { $in: templateIds } }, { projection: { title: 1, company: 1, startTime: 1, endTime: 1 } })
        .toArray()
    ).map(t => [t._id.toString(), t])
  );
  const companyIds = new Set<string>();
  const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");

  console.log(`Recurring schedules (${SHOW_ALL ? "all" : "active only"}): ${schedules.length}`);
  console.log(`Today (UTC): ${day(today)}\n`);

  const rows: any[] = [];
  for (const s of schedules) {
    const t = templates.get(s.templateJob?.toString() ?? "");
    const { status, fixTo } = classifyScheduleCompany(s.company, t?.company);
    const cid = companyIdString(s.company) ?? companyIdString(t?.company);
    if (cid) companyIds.add(cid);

    const jobs = db.collection("jobs");
    const [total, future, last] = await Promise.all([
      jobs.countDocuments({ recurringJob: s._id }),
      jobs.countDocuments({ recurringJob: s._id, date: { $gte: today }, isDeleted: { $ne: true } }),
      jobs.find({ recurringJob: s._id }, { projection: { date: 1 } }).sort({ date: -1 }).limit(1).next(),
    ]);

    const row = {
      id: s._id.toString(),
      title: t?.title ?? "(template job missing)",
      active: !!s.active,
      pattern: pattern(s),
      time: t ? `${t.startTime ?? "?"}-${t.endTime ?? "?"}` : "?",
      company: status === "ok" ? "ok" : `${status.toUpperCase()} (stored as ${s.company === undefined ? "nothing" : typeof s.company === "object" && s.company !== null ? (s.company._bsontype ?? "object") : typeof s.company})`,
      companyId: cid ?? "—",
      inRecurringTab: status === "ok" ? "yes" : "NO",
      repairWouldSet: fixTo ?? "—",
      startDate: day(s.startDate),
      endDate: day(s.endDate),
      generatedUntil: day(s.generatedUntil),
      jobsTotal: total,
      jobsFromToday: future,
      lastJob: day(last?.date),
      createdAt: day(s.createdAt),
    };
    rows.push(row);

    console.log(`— ${row.title}`);
    for (const [k, v] of Object.entries(row)) if (k !== "title") console.log(`    ${k.padEnd(15)} ${v}`);
    console.log("");
  }

  // Which companies those ids are (just the business name, to tell them apart).
  const companies = await db
    .collection("companies")
    .find({ _id: { $in: [...companyIds].map(id => new mongoose.Types.ObjectId(id)) } }, { projection: { name: 1 } })
    .toArray();
  console.log("Companies referenced:");
  for (const id of companyIds) {
    const c = companies.find(x => x._id.toString() === id);
    console.log(`    ${id}  ${c ? c.name : "(NO SUCH COMPANY)"}`);
  }

  // Active schedules that look like the same work set up twice.
  const groups = new Map<string, any[]>();
  for (const r of rows.filter(r => r.active)) {
    const key = [r.companyId, r.pattern, r.time].join("|");
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const dupes = [...groups.values()].filter(g => g.length > 1);
  console.log(`\nPossible duplicates (same company, pattern and time): ${dupes.length ? "" : "none"}`);
  for (const g of dupes) {
    console.log(`    ${g[0].pattern} ${g[0].time}:`);
    for (const r of g) console.log(`        ${r.id}  "${r.title}"  inRecurringTab=${r.inRecurringTab}  jobsFromToday=${r.jobsFromToday}`);
  }

  const hidden = rows.filter(r => r.active && r.inRecurringTab === "NO");
  console.log(`\nActive but hidden from the Recurring tab: ${hidden.length}`);
  for (const r of hidden) console.log(`    ${r.id}  "${r.title}"  company ${r.company}`);
  console.log("\nNothing was changed.");
}

main()
  .catch(err => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
