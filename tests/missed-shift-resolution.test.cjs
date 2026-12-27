// node --test tests/missed-shift-resolution.test.cjs
// Recording hours by hand on a missed shift closes the missed-shift review.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");
const ts = createRequire(path.join(root, "package.json"))("typescript");
const out = ts.transpileModule(fs.readFileSync(path.join(root, "src/utils/missedShiftResolution.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = { exports: {} };
vm.runInNewContext(out, { module: mod, exports: mod.exports, Date });
const { resolveMissedShiftOnManualAdjust: resolve } = mod.exports;

const input = { actor: "mgr1", reason: "  Phone died, confirmed with client ", startTime: "11:00", endTime: "12:30", now: new Date("2026-12-27T15:00:00Z") };

test("a missed shift with no request is marked approved with the recorded times", () => {
    const r = resolve({ missedShiftDetectedAt: new Date(), missedShiftReviewStatus: "none" }, input);
    assert.equal(r.missedShiftReviewStatus, "approved");
    assert.equal(r.missedShiftReviewedBy, "mgr1");
    assert.equal(r.missedShiftApprovedStartTime, "11:00");
    assert.equal(r.missedShiftApprovedEndTime, "12:30");
    assert.equal(r.missedShiftReviewNote, "Phone died, confirmed with client");
    assert.equal(r.missedShiftReviewedAt.toISOString(), "2026-12-27T15:00:00.000Z");
});

test("a pending or declined request is closed too", () => {
    assert.equal(resolve({ missedShiftDetectedAt: new Date(), missedShiftReviewStatus: "pending" }, input).missedShiftReviewStatus, "approved");
    assert.equal(resolve({ missedShiftDetectedAt: new Date(), missedShiftReviewStatus: "declined" }, input).missedShiftReviewStatus, "approved");
});

test("shifts never flagged as missed, or already approved, are left alone", () => {
    assert.equal(resolve({ missedShiftDetectedAt: null, missedShiftReviewStatus: "none" }, input), null);
    assert.equal(resolve({ missedShiftDetectedAt: new Date(), missedShiftReviewStatus: "approved" }, input), null);
});
