// node --test tests/overtime-approvals.test.cjs
// Approvals page: how overtime decisions are labelled and filtered, and the
// dashboard banner's per-worker grouping.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");
const serverRequire = createRequire(path.join(root, "package.json"));
const ts = serverRequire("typescript");
const out = ts.transpileModule(fs.readFileSync(path.join(root, "src/utils/overtimeApprovals.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = { exports: {} };
vm.runInNewContext(out, { module: mod, exports: mod.exports, Map });
const O = mod.exports;
const plain = v => JSON.parse(JSON.stringify(v));

test("an adjust is stored as approved but shown as adjusted", () => {
    assert.equal(O.overtimeDecisionOf({ overtimeStatus: "pending" }), "pending");
    assert.equal(O.overtimeDecisionOf({ overtimeStatus: "approved", actualMinutes: 225, approvedMinutes: 225 }), "approved");
    assert.equal(O.overtimeDecisionOf({ overtimeStatus: "approved", actualMinutes: 225, approvedMinutes: 195 }), "adjusted");
    assert.equal(O.overtimeDecisionOf({ overtimeStatus: "rejected", actualMinutes: 225, approvedMinutes: 180 }), "rejected");
    assert.equal(O.overtimeDecisionOf({ overtimeStatus: "none" }), null);
});

test("filters split approved from adjusted by comparing paid and clocked minutes", () => {
    assert.deepEqual(plain(O.overtimeStatusFilter("approved")), { overtimeStatus: "approved", $expr: { $eq: ["$approvedMinutes", "$actualMinutes"] } });
    assert.deepEqual(plain(O.overtimeStatusFilter("adjusted")), { overtimeStatus: "approved", $expr: { $ne: ["$approvedMinutes", "$actualMinutes"] } });
    assert.deepEqual(plain(O.overtimeStatusFilter("pending")), { overtimeStatus: "pending" });
    assert.deepEqual(plain(O.overtimeStatusFilter("all")), { overtimeStatus: { $in: ["pending", "approved", "rejected"] } });
});

test("banner groups pending shifts per worker, most shifts first", () => {
    const g = O.groupPendingByWorker([
        { workerId: "a", workerName: "Sam", overtimeMinutes: 45 },
        { workerId: "b", workerName: "Jo", overtimeMinutes: 40 },
        { workerId: "a", workerName: "Sam", overtimeMinutes: 30 },
        { workerId: "b", workerName: "Jo", overtimeMinutes: 35 },
        { workerId: "a", workerName: "Sam", overtimeMinutes: 25 },
    ]);
    assert.deepEqual(plain(g), [
        { workerId: "a", workerName: "Sam", shifts: 3, overtimeMinutes: 100 },
        { workerId: "b", workerName: "Jo", shifts: 2, overtimeMinutes: 75 },
    ]);
});
