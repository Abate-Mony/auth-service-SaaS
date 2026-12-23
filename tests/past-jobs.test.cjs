// node --test tests/past-jobs.test.cjs
// The New Job form's "You've done a job here before" card: which kinds of
// past job to offer, and in what order.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");
const serverRequire = createRequire(path.join(root, "package.json"));
const ts = serverRequire("typescript");
const out = ts.transpileModule(fs.readFileSync(path.join(root, "src/utils/pastJobs.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = { exports: {} };
vm.runInNewContext(out, { module: mod, exports: mod.exports, Date, Map });
const { groupPastJobs, jobKindKey } = mod.exports;

let n = 0;
const job = (title, date) => ({ _id: `j${++n}`, title, date: new Date(date) });
const summary = groups => Array.from(groups, g => `${g.latest.title}×${g.count}@${g.latest.date.toISOString().slice(0, 10)}`);

test("the same job name counts as one kind, whatever the case or punctuation", () => {
    assert.equal(jobKindKey("Bed Change - Chippenham"), jobKindKey("bed change chippenham"));
    assert.equal(jobKindKey("  Weekly   Clean "), "weekly clean");
});

test("most frequent kind first, and each kind offers its most recent job", () => {
    const groups = groupPastJobs([
        job("Deep clean", "2026-12-01"),
        job("Weekly clean", "2026-12-15"),
        job("weekly clean", "2026-12-08"),
        job("Weekly Clean", "2026-12-01"),
    ]);
    assert.deepEqual(summary(groups), ["Weekly clean×3@2026-12-15", "Deep clean×1@2026-12-01"]);
});

test("ties go to the most recently done kind", () => {
    const groups = groupPastJobs([job("Office clean", "2026-11-02"), job("Window clean", "2026-12-02")]);
    assert.deepEqual(summary(groups), ["Window clean×1@2026-12-02", "Office clean×1@2026-11-02"]);
});

test("at most three kinds, and nothing for a site with no history", () => {
    const many = ["A", "B", "C", "D"].map((t, i) => job(t, `2026-12-0${i + 1}`));
    assert.equal(groupPastJobs(many).length, 3);
    assert.equal(groupPastJobs([]).length, 0);
});
