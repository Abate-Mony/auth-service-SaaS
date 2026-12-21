// node --test tests/worker-overview.test.cjs
// The numbers on the worker profile page: live status, upcoming shifts,
// this month vs last, reliability, usual pay rate, usual sites, flags.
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

function load(file, seen = new Map()) {
    const full = path.join(root, "src/utils", file);
    if (seen.has(full)) return seen.get(full);
    const out = ts.transpileModule(fs.readFileSync(full, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const module = { exports: {} };
    seen.set(full, module.exports);
    vm.runInNewContext(out, { module, exports: module.exports, require: id => (id.startsWith("./") ? load(id.slice(2).replace(/\.js$/, ".ts"), seen) : withDefault(serverRequire(id))), console, Date, Math, Map });
    seen.set(full, module.exports);
    return module.exports;
}
const W = load("workerOverview.ts");
const plain = v => JSON.parse(JSON.stringify(v)); // vm objects → plain for deepEqual

// "Now" is Mon 21 Dec 2026, 11:00 London (UTC in winter).
const NOW = new Date("2026-12-21T11:00:00Z");
const opts = { now: NOW, tz: "Europe/London", graceMinutes: 15 };
const at = s => new Date(s);
let n = 0;
const job = (date, startTime, endTime, extra = {}) => ({ _id: `j${++n}`, title: `Job ${n}`, location: "Site A", date: at(`${date}T00:00:00.000Z`), startTime, endTime, ...extra });
const worked = (date, start, end, rate = 13, { job: jobExtra, ...extra } = {}) => ({
    _id: `a${++n}`, status: "completed", payRate: rate, job: job(date, start, end, jobExtra),
    checkedInAt: at(`${date}T${start}:00Z`), checkedOutAt: at(`${date}T${end}:00Z`), breaks: [], ...extra,
});

test("live status: the shift they're clocked into now, and whether on break", () => {
    const a = { _id: "live", status: "in-progress", payRate: 13, job: job("2026-12-21", "10:00", "13:00", { title: "Office Clean" }),
        checkedInAt: at("2026-12-21T10:02:00Z"), checkedOutAt: null, breaks: [{ startedAt: at("2026-12-21T10:50:00Z") }], checkInDistanceMeters: 40 };
    const o = W.buildWorkerOverview([a], opts);
    assert.equal(o.current.title, "Office Clean");
    assert.equal(o.current.onBreak, true);
    assert.equal(o.current.checkInDistanceMeters, 40);
    assert.equal(W.buildWorkerOverview([], opts).current, null);
});

test("upcoming shifts: soonest first, skips cancelled/deleted jobs and ones already over", () => {
    const list = [
        { _id: "u3", status: "pending", job: job("2026-12-28", "10:00", "12:00", { title: "Later" }) },
        { _id: "u1", status: "accepted", job: job("2026-12-22", "09:00", "14:00", { title: "Tomorrow" }) },
        { _id: "x1", status: "accepted", job: job("2026-12-23", "09:00", "10:00", { status: "cancelled" }) },
        { _id: "x2", status: "accepted", job: job("2026-12-24", "09:00", "10:00", { isDeleted: true }) },
        { _id: "x3", status: "accepted", job: job("2026-12-21", "08:00", "09:00") }, // ended this morning
        { _id: "u2", status: "accepted", job: job("2026-12-21", "10:30", "12:00", { title: "Today, still on" }) },
        { _id: "x4", status: "declined", job: job("2026-12-25", "09:00", "10:00") },
    ];
    const o = W.buildWorkerOverview(list, opts);
    assert.deepEqual(plain(o.upcomingShifts.map(s => s.title)), ["Today, still on", "Tomorrow", "Later"]);
    assert.equal(o.nextShift.title, "Today, still on");
    assert.equal(o.upcomingCount, 3);
});

test("this month vs last month: hours, pay (approved minutes win) and shifts done of those that happened", () => {
    const list = [
        worked("2026-12-01", "09:00", "11:00"), // 2h × £13
        worked("2026-12-10", "09:00", "12:00", 13, { approvedMinutes: 150 }), // clocked 3h, paid 2.5h
        worked("2026-11-20", "09:00", "13:00", 12), // last month: 4h × £12
        { _id: "ns", status: "cancelled", cancellationType: "no_show", job: job("2026-12-15", "09:00", "10:00") },
        { _id: "fut", status: "accepted", job: job("2026-12-29", "09:00", "10:00") }, // not happened yet
        { _id: "dec", status: "declined", job: job("2026-12-16", "09:00", "10:00") }, // never committed
    ];
    const o = W.buildWorkerOverview(list, opts);
    assert.deepEqual(plain(o.month), { hours: 5, lastMonthHours: 4, pay: 58.5, lastMonthPay: 48, shiftsDone: 2, shiftsHappened: 3 });
});

test("reliability over 30 days: on time within grace, late after it, missed counts against", () => {
    const list = [
        worked("2026-12-01", "09:00", "10:00"),
        { ...worked("2026-12-02", "09:00", "10:00"), checkedInAt: at("2026-12-02T09:15:00Z") }, // exactly at grace → on time
        { ...worked("2026-12-03", "09:00", "10:00"), checkedInAt: at("2026-12-03T09:16:00Z"), checkInFlagged: true }, // late + out of range
        { _id: "m", status: "accepted", missedShiftDetectedAt: at("2026-12-04T10:30:00Z"), job: job("2026-12-04", "09:00", "10:00") },
        worked("2026-11-10", "09:00", "10:00"), // older than 30 days — ignored
    ];
    const r = plain(W.buildWorkerOverview(list, opts).reliability);
    assert.deepEqual(r, { onTimeRate: 50, onTime: 2, late: 1, missed: 1, outOfRange: 1, level: "poor" });

    const good = W.buildWorkerOverview([worked("2026-12-01", "09:00", "10:00"), worked("2026-12-02", "09:00", "10:00")], opts).reliability;
    assert.equal(good.level, "good");
    assert.equal(W.buildWorkerOverview([], opts).reliability.level, null); // no data yet, not "poor"
});

test("usual pay rate is the most common recent rate, and flags when it varies", () => {
    const o = W.buildWorkerOverview([worked("2026-12-01", "09:00", "10:00", 13), worked("2026-12-02", "09:00", "10:00", 13), worked("2026-12-03", "09:00", "10:00", 15)], opts);
    assert.equal(o.usualPayRate, 13);
    assert.equal(o.payRateVaries, true);
    assert.equal(W.buildWorkerOverview([], opts).usualPayRate, null);
});

test("usual sites: top 3 by worked shifts", () => {
    const at2 = loc => worked("2026-12-01", "09:00", "10:00", 13, { job: { location: loc } });
    const o = W.buildWorkerOverview([at2("Corsham"), at2("Salisbury"), at2("Salisbury"), at2("Calne"), at2("Bath"), at2("Bath"), at2("Bath")], opts);
    assert.deepEqual(plain(o.usualSites), [{ location: "Bath", shifts: 3 }, { location: "Salisbury", shifts: 2 }, { location: "Corsham", shifts: 1 }]);
});

test("needs attention: pending overtime, missed-shift reviews and recent out-of-range clock-ins", () => {
    const list = [
        worked("2026-12-18", "10:00", "13:30", 13, { overtimeStatus: "pending", overtimeMinutes: 30 }),
        { _id: "r", status: "accepted", missedShiftReviewStatus: "pending", job: job("2026-12-17", "09:00", "10:00") },
        worked("2026-12-16", "10:00", "12:00", 13, { checkInFlagged: true, checkInDistanceMeters: 210 }),
        worked("2026-11-30", "10:00", "12:00", 13, { checkInFlagged: true }), // older than 14 days
        worked("2026-12-15", "10:00", "12:00", 13, { overtimeStatus: "approved", overtimeMinutes: 20 }), // already dealt with
    ];
    const a = W.buildWorkerOverview(list, opts).attention;
    assert.deepEqual(plain(a.map(x => x.type)), ["overtime", "missed_shift_review", "out_of_range"]);
    assert.equal(a[0].overtimeMinutes, 30);
    assert.equal(a[2].distanceMeters, 210);
});
