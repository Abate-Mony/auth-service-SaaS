const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { test } = require("node:test");
const root = path.resolve(__dirname, "..");
const serverRequire = createRequire(path.join(root, "package.json"));
const ts = serverRequire("typescript");
const withDefault = m => (m && m.__esModule ? m : Object.assign({ default: m }, m));
function load(file, mocks = {}, seen = new Map()) {
  const full = path.resolve(root, "src", file);
  if (seen.has(full)) return seen.get(full);
  const output = ts.transpileModule(fs.readFileSync(full, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const module = { exports: {} };
  seen.set(full, module.exports);
  vm.runInNewContext(output, { module, exports: module.exports, require: id => {
    if (Object.hasOwn(mocks, id)) return withDefault(mocks[id]);
    if (id.startsWith(".")) return load(path.relative(path.join(root, "src"), path.resolve(path.dirname(full), id.replace(/\.js$/, ".ts"))), mocks, seen);
    return withDefault(serverRequire(id));
  }, console, Date, Math });
  return module.exports;
}
const P = load("utils/workforcePlanning.ts");
const { pendingOvertimeAge } = load("utils/overtimeAge.ts");
const { labourCostComparison } = load("utils/labourCostComparison.ts");
const interval = (date, time, minutes) => P.shiftInterval({date, startTime: time, minutes}, "Europe/London");
const assignment = (date,time,minutes,status,jobId="j") => ({...interval(date,time,minutes),status,jobId});
const week = P.weekWindow("2026-12-23","Europe/London");

test("workload is a Monday calendar week and distinguishes pending/confirmed", () => {
  assert.equal(week.startDate,"2026-12-21");
  assert.equal(week.endDate,"2026-12-28");
  const load = P.weekLoad([
    assignment("2026-12-21","08:00",120,"accepted"),
    assignment("2026-12-22","08:00",180,"pending"),
    assignment("2026-12-23","08:00",60,"completed"),
    assignment("2026-12-23","10:00",120,"cancelled"),
    assignment("2026-12-23","10:00",60,"declined")
  ],week,8,interval("2026-12-24","08:00",180));
  assert.equal(load.confirmedHours,3);
  assert.equal(load.pendingHours,3);
  assert.equal(load.projectedHours,9);
  assert.equal(load.remainingHours,-1);
  assert.equal(load.overTarget,true);
});

test("overnight shifts spanning Monday split across the two weeks exactly once", () => {
  const shift = {date:"2026-12-27",startTime:"22:00",minutes:240};
  const weeks = P.proposalWeeks(shift,"Europe/London");
  assert.equal(weeks.length,2);
  const i = P.shiftInterval(shift,"Europe/London");
  assert.equal(P.minutesWithin(i,weeks[0]),120);
  assert.equal(P.minutesWithin(i,weeks[1]),120);
});

test("DST calendar weeks preserve local Monday boundaries", () => {
  const spring = P.weekWindow("2026-03-25","Europe/London");
  assert.equal((spring.end-spring.start)/3600000,167);
  const autumn = P.weekWindow("2026-10-21","Europe/London");
  assert.equal((autumn.end-autumn.start)/3600000,169);
});

test("overlap detects actual intersections, not adjacent shifts", () => {
  const a = interval("2026-12-23","09:00",120);
  assert.equal(P.overlaps(a,interval("2026-12-23","10:59",60)),true);
  assert.equal(P.overlaps(a,interval("2026-12-23","11:00",60)),false);
});

test("a zero target has no capacity limit and never divides by zero", () => {
  const load = P.weekLoad([],week,0,interval("2026-12-23","09:00",120));
  assert.equal(load.remainingHours,null);
  assert.equal(load.overTarget,false);
});

const candidate = (workerId, extra={}) => ({workerId,assigned:false,availability:"available",conflict:false,familiarSite:false,
  weeks:[P.weekLoad([],week,20,interval("2026-12-23","09:00",120))],...extra});
test("automatic allocation filters conflicts, unavailable/unknown, assigned and over-target workers", () => {
  const candidates = [candidate("conflict",{conflict:true}),candidate("unset",{availability:"unset"}),candidate("assigned",{assigned:true}),
    candidate("over",{weeks:[P.weekLoad([],week,1,interval("2026-12-23","09:00",120))]}),candidate("partial",{availability:"partial"}),
    candidate("available"),candidate("site",{familiarSite:true})];
  assert.equal(P.autoAllocate(candidates,1).map(c=>c.workerId).join(","),"site");
  assert.equal(P.autoAllocate(candidates,10).map(c=>c.workerId).join(","),"site,available");
  assert.equal(P.autoAllocate(candidates,0).length,0);
});

test("auto allocation allows a shift that exactly reaches a target and rejects any week over target", () => {
  const exact = P.weekLoad([],week,2,interval("2026-12-23","09:00",120));
  const next = {...exact,overTarget:true};
  assert.equal(P.autoAllocate([candidate("fits",{weeks:[exact]}),candidate("over",{weeks:[exact,next]})],2).map(c=>c.workerId).join(","),"fits");
});

test("reminder and overdue thresholds are 24/72 hours with no expiration", () => {
  const now=new Date("2026-12-25T12:00:00Z");
  assert.equal(pendingOvertimeAge("2026-12-24T12:00:01Z",now).reminderDue,false);
  assert.equal(pendingOvertimeAge("2026-12-24T12:00:00Z",now).reminderDue,true);
  assert.equal(pendingOvertimeAge("2026-12-22T12:00:00Z",now).overdue,true);
  assert.equal(pendingOvertimeAge("2025-01-01T00:00:00Z",now).overdue,true);
  assert.equal(pendingOvertimeAge(null,now).ageHours,null);
  assert.equal(pendingOvertimeAge("2026-12-26T12:00:00Z",now).ageHours,0);
});

test("cost variance compares completed shifts only; approve premiums use existing payroll logic", () => {
  const result = labourCostComparison([
    {status:"completed",scheduledMinutes:120,workedMinutes:180,payableMinutes:180,actualMinutes:180,overtimeMinutes:60,overtimeStatus:"approved",payRate:10},
    {status:"pending",scheduledMinutes:240,workedMinutes:0,payableMinutes:0,payRate:10},
    {status:"cancelled",scheduledMinutes:120,workedMinutes:0,payableMinutes:0,payRate:20},
  ],1.5);
  assert.equal(result.plannedCost,60); assert.equal(result.plannedCompletedCost,20);
  assert.equal(result.payableCost,35); assert.equal(result.variance,15);
  assert.equal(result.workedHours,3);
});
test("pending overtime (including zero-minute reviews) remains provisional", () => {
  const result = labourCostComparison([
    {status:"completed",scheduledMinutes:60,workedMinutes:60,payableMinutes:60,overtimeMinutes:0,overtimeStatus:"pending",payRate:10},
    {status:"completed",scheduledMinutes:60,workedMinutes:90,payableMinutes:90,overtimeMinutes:30,actualMinutes:90,overtimeStatus:"pending",payRate:10}
  ],1.5);
  assert.equal(result.pendingOvertimeCount,2); assert.equal(result.payableCost,25); assert.equal(result.variance,5);
});

test("saved shift plan is tenant-scoped, counts roster once and recommends only open slots", async () => {
  const query = value => ({ select() { return this }, lean: async () => value });
  const company = "company-a";
  const users = [
    {_id:"assigned",fullname:"Assigned",email:"assigned@example.test",weeklyHoursTarget:20},
    {_id:"free",fullname:"Free",email:"free@example.test",weeklyHoursTarget:4},
    {_id:"busy",fullname:"Busy",email:"busy@example.test",weeklyHoursTarget:40},
  ];
  const proposed = {_id:"current",date:new Date("2099-12-21T00:00:00Z"),startTime:"09:00",endTime:"11:00",minutes:120,requiredWorkers:2,payRate:15};
  const jobs = [proposed,{_id:"other",date:proposed.date,startTime:"10:00",minutes:60}];
  const planService = load("services/workforcePlanning.service.ts", {
    "../models/company.js": {findById(id) { assert.equal(id,company); return query({timezone:"Europe/London",defaultWorkerWeeklyHours:40,currency:"GBP"}) }},
    "../models/userModel.js": {find(filter) {assert.equal(filter.company,company);assert.equal(filter.role,"worker");return query(users)}},
    "../models/jobModel.js": {find(filter) {assert.equal(filter.company,company);return query(jobs)}},
    "../models/JobAssignment.js": {find(filter) {assert.equal(filter.company,company);return query(typeof filter.job === "string" ? [{worker:"assigned"}] :
      [{job:"current",worker:"assigned",status:"accepted"},{job:"other",worker:"busy",status:"pending"}])}},
    "../utils/availability.js": {getAvailabilityForShift: async () => new Map(users.map(u=>[u._id,{status:"available",reason:null}]))}
  });
  const plan = await planService.getWorkforcePlanning(company,undefined,{...proposed,jobId:"current",allocatable:true});
  assert.equal(plan.openSlots,1);
  assert.equal(plan.suggestedWorkerIds.join(","),"free");
  assert.equal(plan.workers.find(w=>w.workerId==="assigned").weeks[0].projectedHours,2);
  assert.equal(plan.workers.find(w=>w.workerId==="busy").conflict,true);
  assert.equal(plan.estimatedShiftCost,30);
  const edit = await planService.getWorkforcePlanning(company,undefined,{...proposed,jobId:"current",replaceExisting:true,allocatable:false,minutes:180});
  assert.equal(edit.workers.find(w=>w.workerId==="assigned").weeks[0].projectedHours,3);
});

test("manager reminder atomically claims pending reviews, never sends to workers and skips repeated runs", async () => {
  let claimed = false;
  const sent = [];
  const query = value => ({select(){return this},sort(){return this},limit(){return this},lean:async()=>value});
  const a = {_id:"a",company:"c",job:"j"};
  const reminder = load("utils/sendOvertimeReviewReminders.ts",{
    "../models/JobAssignment.js": {
      find(filter) {assert.equal(filter.overtimeStatus,"pending");return query(claimed?[]:[a])},
      findOneAndUpdate(filter,update) {assert.equal(filter.overtimeStatus,"pending");assert.equal(filter.overtimeReminderSentAt,null);assert.ok(update.$set.overtimeReminderSentAt);if(claimed)return query(null);claimed=true;return query(a)}
    },
    "../models/jobModel.js": {find:()=>query([{_id:"j",company:"c"}])},
    "../models/userModel.js": {find(filter){assert.equal(filter.company,"c");assert.equal(filter.isActive,true);assert.equal(filter.role.$in.includes("worker"),false);return query([{_id:"manager",email:"manager@example.test"}])}},
    "./roles.js": {MANAGEMENT_ROLES:["owner","admin","manager"]},
    "../services/notificationPreferenceService.js": {shouldNotify:async()=>false},
    "./notifyUser.js": {notifyUser:async args=>sent.push(args)},
    "./webPush.js": {sendPushToUser:async()=>assert.fail("muted push sent")},
    "./expoPush.js": {sendExpoPushToUser:async()=>assert.fail("muted push sent")},
    "./companyEmail.js": {sendCompanyEmail:async()=>assert.fail("muted email sent")}
  });
  await reminder.sendOvertimeReviewReminders();
  await reminder.sendOvertimeReviewReminders();
  assert.equal(sent.length,1);
  assert.equal(sent[0].userId,"manager");
  assert.equal(sent[0].event,"overtime_review_reminder");
});
