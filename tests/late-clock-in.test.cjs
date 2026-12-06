// node --test tests/late-clock-in.test.cjs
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
    vm.runInNewContext(out, { module, exports: module.exports, require: id => (id.startsWith("./") ? load(id.slice(2).replace(/\.js$/, ".ts"), seen) : withDefault(serverRequire(id))), console, Date, Math });
    seen.set(full, module.exports);
    return module.exports;
}

// The app enables the UTC plugin at startup (dates.ts relies on it).
serverRequire("dayjs").extend(serverRequire("dayjs/plugin/utc.js"));
const L = load("lateClockIn.ts");
// 09:00–11:00 London on a winter day (UTC = London) and a summer day (BST = UTC+1)
const winter = { date: "2026-12-07T00:00:00.000Z", startTime: "09:00", minutes: 120 };
const summer = { date: "2026-07-07T00:00:00.000Z", startTime: "09:00", minutes: 120 };

test("late clock-in alert is due 15 minutes after start, until the shift ends", () => {
    assert.equal(L.isLateClockInDue(winter, new Date("2026-12-07T09:14:00Z")), false);
    assert.equal(L.isLateClockInDue(winter, new Date("2026-12-07T09:15:00Z")), true);
    assert.equal(L.isLateClockInDue(winter, new Date("2026-12-07T10:59:00Z")), true);
    assert.equal(L.isLateClockInDue(winter, new Date("2026-12-07T11:00:00Z")), false); // over — markMissedShifts takes it from here
    // Summer time: 09:00 London is 08:00 UTC
    assert.equal(L.isLateClockInDue(summer, new Date("2026-07-07T08:14:00Z")), false);
    assert.equal(L.isLateClockInDue(summer, new Date("2026-07-07T08:15:00Z")), true);
    assert.equal(L.LATE_CLOCK_IN_GRACE_MINUTES, 15);
});

test("late workers are named briefly", () => {
    assert.equal(L.describeLateWorkers([]), "A worker");
    assert.equal(L.describeLateWorkers(["Rose"]), "Rose");
    assert.equal(L.describeLateWorkers(["Rose", "Jerry"]), "Rose and Jerry");
    assert.equal(L.describeLateWorkers(["Rose", "Jerry", "Sam"]), "Rose, Jerry and 1 other");
    assert.equal(L.describeLateWorkers(["Rose", "Jerry", "Sam", "Ann"]), "Rose, Jerry and 2 others");
});
