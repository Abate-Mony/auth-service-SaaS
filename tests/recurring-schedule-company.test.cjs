// node --test tests/recurring-schedule-company.test.cjs
//
// Reproduces the "hidden recurring schedule" bug without a database: a
// schedule whose company is missing, saved as text or wrong must be flagged
// (so the repair script fixes it) and must NOT match the generator's filter
// (so it stops creating jobs nobody can see in the Recurring tab).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");
const serverRequire = createRequire(path.join(root, "package.json"));
const ts = serverRequire("typescript");
const { ObjectId } = serverRequire("mongoose").Types;

function load(file) {
    const out = ts.transpileModule(fs.readFileSync(path.join(root, "src/utils", file), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const module = { exports: {} };
    vm.runInNewContext(out, { module, exports: module.exports, require: serverRequire });
    return module.exports;
}
const C = load("recurringScheduleCompany.ts");
// Results come from the vm sandbox; copy them so strict deepEqual compares plain objects.
const classify = (...a) => ({ ...C.classifyScheduleCompany(...a) });

const companyA = new ObjectId("64b000000000000000000001");
const companyB = new ObjectId("64b000000000000000000002");
const A = "64b000000000000000000001"; // Job.company is stored as text

test("a schedule with the template's company as an ObjectId is fine", () => {
    assert.deepEqual(classify(companyA, A), { status: "ok", fixTo: null });
    assert.deepEqual(classify(companyA, undefined), { status: "ok", fixTo: null });
});

test("the three ways a schedule ends up hidden are detected, with the fix", () => {
    assert.deepEqual(classify(undefined, A), { status: "missing", fixTo: A });
    assert.deepEqual(classify(null, A), { status: "missing", fixTo: A });
    assert.deepEqual(classify(A, A), { status: "text", fixTo: A });
    assert.deepEqual(classify(companyB, A), { status: "mismatch", fixTo: A });
});

test("no fix is guessed when there is no trustworthy company", () => {
    assert.deepEqual(classify(undefined, undefined), { status: "missing", fixTo: null });
    assert.deepEqual(classify(42, "not-an-id"), { status: "invalid", fixTo: null });
    // Text that is a valid id can still be converted on its own.
    assert.deepEqual(classify(A, undefined), { status: "text", fixTo: A });
});

// Tiny evaluator for the two filters, enough to check what the generator picks.
const typeIs = (v, t) => (t === "objectId" ? C.isObjectId(v) : false);
function matches(doc, filter) {
    return Object.entries(filter).every(([k, cond]) => {
        const v = doc[k];
        if (cond && typeof cond === "object") {
            if ("$type" in cond) return typeIs(v, cond.$type);
            if ("$not" in cond) return !typeIs(v, cond.$not.$type);
        }
        return v === cond;
    });
}

test("the daily generator only runs schedules that can appear in the Recurring tab", () => {
    const schedules = [
        { name: "good", active: true, company: companyA },
        { name: "no company", active: true },
        { name: "company as text", active: true, company: A },
        { name: "stopped", active: false, company: companyA },
    ];
    const run = schedules.filter(s => matches(s, C.generatableScheduleFilter)).map(s => s.name);
    const skipped = schedules.filter(s => matches(s, C.skippedScheduleFilter)).map(s => s.name);
    assert.deepEqual(run, ["good"]);
    assert.deepEqual(skipped, ["no company", "company as text"]);
});
