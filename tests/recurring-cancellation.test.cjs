const assert = require("node:assert/strict");
const test = require("node:test");

test("only future, unworked, uninvoiced occurrences are cancellable", async () => {
  const { cancellableRecurringOccurrences } = await import("../dist/utils/recurringCancellation.js");
  const job = (_id, overrides = {}) => ({ _id, date: "2027-01-01", startTime: "14:00", status: "published", ...overrides });
  const now = new Date("2027-01-01T12:00:00Z");
  const jobs = [
    job("future"), job("draft", { status: "draft" }), job("past", { startTime: "11:00" }),
    job("now", { startTime: "12:00" }), job("cancelled", { status: "cancelled" }),
    job("complete", { status: "completed" }), job("started", { status: "in-progress" }),
    job("worked"), job("invoiced", { billingStatus: "invoiced" }),
    job("malformed", { startTime: "bad" }),
  ];
  assert.deepEqual(cancellableRecurringOccurrences(jobs, new Set(["worked"]), now, "Europe/London").map(j => j._id), ["future", "draft"]);
});

test("same-day cancellation uses the company timezone rather than UTC clock time", async () => {
  const { cancellableRecurringOccurrences } = await import("../dist/utils/recurringCancellation.js");
  const jobs = [{ _id: "summer", date: "2027-07-01", startTime: "09:30", status: "published" }];
  assert.equal(cancellableRecurringOccurrences(jobs, new Set(), new Date("2027-07-01T08:45:00Z"), "Europe/London").length, 0);
  assert.equal(cancellableRecurringOccurrences(jobs, new Set(), new Date("2027-07-01T08:00:00Z"), "Europe/London").length, 1);
});

// Run the real handler against in-memory adapters. No live DB, email or push.
async function cancellationHarness() {
  const fs = require("node:fs"), path = require("node:path"), Module = require("node:module");
  const ts = require("typescript");
  const policy = await import("../dist/utils/recurringCancellation.js");
  const dates = await import("../dist/utils/dates.js");
  const dayjs = (await import("../dist/utils/dayjsSetup.js")).default;
  const future = dates.toUtcDay(new Date(Date.now() + 3 * 86400000));
  const base = { date: future, startTime: "09:00", status: "published", company: "company-a", recurringJob: "schedule-a", isDeleted: false, isTemplate: false, updatedAt: new Date("2026-01-01"), billingStatus: "not_billable" };
  const jobs = [
    { ...base, _id: "one" }, { ...base, _id: "two" }, { ...base, _id: "worked" },
    { ...base, _id: "completed", status: "completed" }, { ...base, _id: "billed", billingStatus: "invoiced" },
    { ...base, _id: "other-company", company: "company-b" },
    { ...base, _id: "past", date: dates.toUtcDay(new Date(Date.now() - 3 * 86400000)) },
  ];
  const worker = { _id: "worker-a", email: "worker@example.test" };
  const assignments = [
    { _id: "a", job: "one", worker, status: "accepted", isDeleted: false },
    { _id: "b", job: "two", worker, status: "accepted", isDeleted: false },
    { _id: "c", job: "two", worker: { _id: "worker-b", email: "pending@example.test" }, status: "pending", isDeleted: false },
    { _id: "d", job: "worked", worker, status: "in-progress", checkedInAt: new Date(), isDeleted: false },
    { _id: "e", job: "worked", worker, status: "accepted", isDeleted: false },
    { _id: "f", job: "one", worker, status: "declined", isDeleted: false },
  ];
  const schedule = { _id: "schedule-a", company: "company-a", active: true, templateJob: "template-a", async save() {} };
  const calls = { inbox: [], web: [], expo: [], email: [], activity: [] };
  const equal = (a, b) => a instanceof Date && b instanceof Date ? +a === +b : a == null && b == null ? true : a === b;
  const matchesValue = (value, condition) => {
    if (condition && typeof condition === "object" && !(condition instanceof Date)) {
      if ("$in" in condition) return condition.$in.some(v => equal(value, v));
      if ("$ne" in condition) return !equal(value, condition.$ne);
      if ("$gte" in condition) return value >= condition.$gte;
      if ("$gt" in condition) return value > condition.$gt;
      if ("$not" in condition) return !matchesValue(value, condition.$not);
    }
    return equal(value, condition);
  };
  const matches = (record, query) => Object.entries(query).every(([key, cond]) => key === "$or" ? cond.some(q => matches(record, q)) : matchesValue(record[key], cond));
  const query = rows => {
    const chain = { select: () => chain, populate: () => chain, sort: () => chain,
      lean: async () => rows.map(r => ({ ...r })), distinct: async key => [...new Set(rows.map(r => r[key]))] };
    return chain;
  };
  const Job = {
    find: filter => query(jobs.filter(j => matches(j, filter))),
    findById: () => ({ select: () => ({ lean: async () => ({ title: "Office cleaning" }) }) }),
    findOneAndUpdate(filter, update) {
      const j = jobs.find(j => matches(j, filter));
      if (j) Object.assign(j, update.$set, { updatedAt: new Date() });
      return { lean: async () => j ? { ...j } : null };
    },
    async updateOne(filter, update) {
      const j = jobs.find(j => matches(j, filter));
      if (j) Object.assign(j, update.$set);
    },
  };
  const Assignment = {
    find: filter => query(assignments.filter(a => matches(a, filter))),
    exists: async filter => assignments.some(a => matches(a, filter)),
    async updateMany(filter, update) { for (const a of assignments.filter(a => matches(a, filter))) Object.assign(a, update.$set); },
  };
  const filename = path.resolve(__dirname, "../src/controllers/recurringJobController.ts");
  const subject = new Module(filename, module);
  const mocks = {
    "http-status-codes": { StatusCodes: { OK: 200 } }, mongoose: {},
    "../errors/customErrors.js": { NotFoundError: Error },
    "../interfaces/expresstype.js": { getReqUser: req => req.user },
    "../models/jobModel.js": Job, "../models/JobAssignment.js": Assignment,
    "../models/recurringJobModel.js": { findOne: async filter => matches(schedule, filter) ? schedule : null },
    "../models/company.js": { findById: () => ({ select: () => ({ lean: async () => ({ timezone: "Europe/London" }) }) }) },
    "../utils/dates.js": dates, "../utils/dayjsSetup.js": dayjs, "../utils/recurringCancellation.js": policy,
    "../utils/logActivity.js": { logActivity: async data => calls.activity.push(data) },
    "../utils/notifyUser.js": { notifyUser: async data => calls.inbox.push(data) },
    "../utils/webPush.js": { sendPushToUser: async (...args) => calls.web.push(args) },
    "../utils/expoPush.js": { sendExpoPushToUser: async (...args) => calls.expo.push(args) },
    "../utils/companyEmail.js": { sendCompanyEmail: async data => calls.email.push(data) },
    "../services/notificationPreferenceService.js": { shouldNotify: async () => true },
  };
  subject.require = name => mocks[name] ?? {};
  subject._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
  return { jobs, assignments, schedule, calls, async cancel(cancelFutureJobs) {
    const res = { status() { return this; }, json(body) { this.body = body; } };
    await subject.exports.cancelRecurringJob({ params: { id: "schedule-a" }, user: { company_id: "company-a", user_id: "manager" }, body: { cancelFutureJobs } }, res);
    return res.body;
  } };
}

test("stop repeating alone leaves all jobs and workers unchanged", async () => {
  const h = await cancellationHarness();
  const res = await h.cancel(false);
  assert.equal(h.schedule.active, false);
  assert.equal(res.cancelledJobs, 0);
  assert.equal(h.jobs.find(j => j._id === "one").status, "published");
  assert.equal(h.calls.inbox.length, 0);
});

test("bulk cancellation preserves worked and invoiced jobs and sends one summary per accepted worker", async () => {
  const h = await cancellationHarness();
  const res = await h.cancel(true);
  assert.equal(h.schedule.active, false);
  assert.equal(res.cancelledJobs, 2);
  assert.deepEqual(h.jobs.filter(j => j.status === "cancelled").map(j => j._id), ["one", "two"]);
  assert.deepEqual(h.assignments.filter(a => a.status === "cancelled").map(a => a._id), ["a", "b", "c"]);
  assert.equal(h.assignments.find(a => a._id === "d").status, "in-progress");
  assert.deepEqual(res.notifiedWorkers, ["worker@example.test"]);
  assert.equal(h.calls.inbox.length, 1);
  assert.match(h.calls.inbox[0].body, /2 upcoming shifts/);
  assert.equal(h.calls.email.length, 1);
  assert.equal(h.calls.web.length, 1);
  assert.equal(h.calls.expo.length, 1);
  // Retried request doesn't send duplicate alerts or cancel further work.
  assert.equal((await h.cancel(true)).cancelledJobs, 0);
  assert.equal(h.calls.inbox.length, 1);
});
