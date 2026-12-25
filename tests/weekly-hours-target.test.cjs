const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const vm = require("node:vm");

const src = fs.readFileSync(path.join(__dirname, "../src/utils/weeklyHoursTarget.ts"), "utf8");
const { outputText } = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
});
const mod = { exports: {} };
vm.runInNewContext(outputText, { module: mod, exports: mod.exports, require });
const { isWeeklyHoursTarget, effectiveWeeklyHoursTarget, companyWeeklyHoursTarget } = mod.exports;

test("existing workers inherit 40 without migration", () => {
  assert.equal(effectiveWeeklyHoursTarget(undefined, undefined), 40);
  assert.equal(effectiveWeeklyHoursTarget(null, 35), 35);
});

test("explicit worker targets, including zero, take priority", () => {
  assert.equal(effectiveWeeklyHoursTarget(20, 40), 20);
  assert.equal(effectiveWeeklyHoursTarget(18.5, 40), 18.5);
  assert.equal(effectiveWeeklyHoursTarget(0, 40), 0);
  assert.equal(effectiveWeeklyHoursTarget(null, 0), 0);
});

test("only finite numeric values between 0 and 168 are accepted", () => {
  for (const valid of [0, 20, 18.5, 168]) assert.equal(isWeeklyHoursTarget(valid), true);
  for (const invalid of [-1, 169, NaN, Infinity, "20", null, undefined, true]) {
    assert.equal(isWeeklyHoursTarget(invalid), false);
  }
});

test("company totals sum individual and inherited targets", () => {
  assert.equal(companyWeeklyHoursTarget([{},{ weeklyHoursTarget: 20 },{ weeklyHoursTarget: 0 }], 40), 60);
  assert.equal(companyWeeklyHoursTarget([{ weeklyHoursTarget: 18.5 }, { weeklyHoursTarget: 15.25 }], 40), 33.75);
  assert.equal(companyWeeklyHoursTarget([], 40), 0);
});

test("explicit company-wide target is retained; zero returns to derived targets", () => {
  const workers = [{ weeklyHoursTarget: 20 }, {}];
  assert.equal(companyWeeklyHoursTarget(workers, 40, 75), 75);
  assert.equal(companyWeeklyHoursTarget(workers, 40, 0), 60);
});
