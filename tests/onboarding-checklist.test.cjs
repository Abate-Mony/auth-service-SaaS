// node --test tests/onboarding-checklist.test.cjs
// The dashboard checklist ticks steps off from real data and stops showing
// once everything is done or a manager hides it.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");
const ts = createRequire(path.join(root, "package.json"))("typescript");
const out = ts.transpileModule(fs.readFileSync(path.join(root, "src/utils/onboardingChecklist.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = { exports: {} };
vm.runInNewContext(out, { module: mod, exports: mod.exports });
const { buildOnboardingChecklist: build } = mod.exports;

test("a brand-new company sees all five steps to do", () => {
    const c = build({}, null);
    assert.deepEqual(Array.from(c.steps, s => s.id), ["client", "worker", "job", "clockIn", "invoice"]);
    assert.equal(c.doneCount, 0); assert.equal(c.total, 5); assert.equal(c.show, true);
});

test("done steps are counted and the checklist keeps showing until all are done", () => {
    const c = build({ client: true, worker: true }, null);
    assert.equal(c.doneCount, 2); assert.equal(c.complete, false); assert.equal(c.show, true);
    assert.equal(c.steps.find(s => s.id === "job").done, false);
});

test("an established company never sees it", () => {
    const c = build({ client: true, worker: true, job: true, clockIn: true, invoice: true }, null);
    assert.equal(c.complete, true); assert.equal(c.show, false);
});

test("hiding it stops it showing even with steps left", () => {
    const c = build({ client: true }, new Date());
    assert.equal(c.hidden, true); assert.equal(c.show, false);
});
