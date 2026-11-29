const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const vm = require("node:vm");
// CommonJS packages (dayjs and its plugins) as `import x from "…"` expects them.
const withDefault = m => (m && m.__esModule ? m : Object.assign({ default: m }, m));

// Load a src/utils/*.ts file (and its ./ imports) through the TS transpiler.
const load = (file) => {
  const src = fs.readFileSync(path.join(__dirname, "../src/utils", file), "utf8");
  const { outputText } = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } });
  const mod = { exports: {} };
  const localRequire = (id) => (id.startsWith("./") ? load(id.slice(2).replace(/\.js$/, ".ts")) : withDefault(require(id)));
  vm.runInNewContext(outputText, { module: mod, exports: mod.exports, require: localRequire });
  return mod.exports;
};
const F = load("timesheetFormat.ts");
const A = load("addressFormat.ts");

test("tidyAddress removes repeats but keeps everything else", () => {
  assert.equal(A.tidyAddress("15 High St, Corsham SN13 0ES, UK, Corsham, SN13 0ES"), "15 High St, Corsham SN13 0ES, UK");
  assert.equal(A.tidyAddress("Calne, UK, Calne, UK, Calne"), "Calne, UK");
  assert.equal(A.tidyAddress("10 Middle Rank, Bradford on Avon, Bradford-on-Avon BA15 1NL, UK, Bradford-on-Avon, BA15 1NL"), "10 Middle Rank, Bradford-on-Avon BA15 1NL, UK");
  // Whole words only: "Box" is a different place from "Boxford Rd".
  assert.equal(A.tidyAddress("2 Boxford Rd, Box, SN13 8AA"), "2 Boxford Rd, Box, SN13 8AA");
  // Phone numbers are the manager's data — kept in storage.
  assert.equal(A.tidyAddress("House, 07479391536, Chippenham, Wiltshire, SN14 0UG, Wiltshire"), "House, 07479391536, Chippenham, Wiltshire, SN14 0UG");
  assert.equal(A.tidyAddress(""), "");
  assert.equal(A.tidyAddress("Unit 4, Corsham Business Park"), "Unit 4, Corsham Business Park");
  // A business name must not swallow the town (real case from the dry run).
  assert.equal(
    A.tidyAddress("Amesbury Dental Care, Salisbury Street, Amesbury, Salisbury SP4 7HD, UK"),
    "Amesbury Dental Care, Salisbury Street, Amesbury, Salisbury SP4 7HD, UK"
  );
  assert.equal(A.tidyAddress("Box Hill, Box, Corsham SN13 8AN"), "Box Hill, Box, Corsham SN13 8AN");
  assert.equal(A.tidyAddress("Chippenham SN14, UK, Chippenham, SN14"), "Chippenham SN14, UK");
  assert.equal(A.tidyAddress("15-27 Gee St, London EC1V 3RD, UK, London, EC1V 3RD"), "15-27 Gee St, London EC1V 3RD, UK");
});

test("cleanAddress removes repeats, countries and phone numbers", () => {
  assert.equal(F.cleanAddress("Calne", "Calne, UK, Calne, UK, Calne"), "Calne");
  assert.equal(F.cleanAddress("Corsham SN13", "15 High St, Corsham SN13 0ES, UK, Corsham, SN13 0ES"), "15 High St, Corsham SN13 0ES");
  assert.equal(
    F.cleanAddress("Bradford-on-Avon BA15", "10 Middle Rank, Bradford on Avon, Bradford-on-Avon BA15 1NL, UK, Bradford-on-Avon, BA15 1NL"),
    "10 Middle Rank, Bradford-on-Avon BA15 1NL"
  );
  assert.equal(
    F.cleanAddress("2 Tiddly Wink, Yatton Keynell, Chippenham SN14 7BY, UK", "2 Tiddly Wink, Yatton Keynell, Chippenham SN14 7BY, UK, Chippenham, SN14 7BY"),
    "2 Tiddly Wink, Yatton Keynell, Chippenham SN14 7BY"
  );
  assert.equal(F.cleanAddress("House, 07479391536, Chippenham, Wiltshire, SN14 0UG, Wiltshire"), "House, Chippenham, Wiltshire, SN14 0UG");
  assert.equal(F.cleanAddress("Box, Box, UK, Box"), "Box");
  assert.equal(F.cleanAddress(null, "", "—"), "");
});

test("cleanJobTitle drops (Copy)", () => {
  assert.equal(F.cleanJobTitle("Juno Manor Farm House Deep Clean (Copy)"), "Juno Manor Farm House Deep Clean");
  assert.equal(F.cleanJobTitle("Deep clean (copy) (Copy)"), "Deep clean");
  assert.equal(F.cleanJobTitle("Copy shop clean"), "Copy shop clean");
});

test("weekStartOf gives the Monday", () => {
  assert.equal(F.weekStartOf("2026-11-04"), "2026-11-02");
  assert.equal(F.weekStartOf("2026-11-02"), "2026-11-02");
  assert.equal(F.weekStartOf("2026-11-29"), "2026-11-23");
  assert.equal(F.weekStartOf("2026-11-01"), "2026-10-26");
});

test("describeRates", () => {
  assert.equal(F.describeRates([13, 13, 13], "£"), "£13.00/h");
  assert.equal(F.describeRates([14.5, 12, 13], "£"), "£12.00–£14.50/h");
  assert.equal(F.describeRates([0, null], "£"), null);
});

test("timesheet periods: Monday weeks in the company time zone", () => {
  const P = load("timesheetPeriod.ts");
  const iso = r => [r.start.toISOString(), r.end.toISOString()];
  // Sunday 29 Nov 2026 — belongs to the week that began Mon 23 Nov.
  const sun = new Date("2026-11-29T10:35:00Z");
  assert.deepEqual(iso(P.timesheetPeriodRange("weekly", sun, "Europe/London")), ["2026-11-23T00:00:00.000Z", "2026-11-30T00:00:00.000Z"]);
  // The fortnight contains the current week and is on the fixed 14-day grid.
  const [bs, be] = iso(P.timesheetPeriodRange("biweekly", sun, "Europe/London"));
  assert.equal(be > "2026-11-29", true);
  assert.equal(bs <= "2026-11-23T00:00:00.000Z", true);
  assert.equal((new Date(bs) - new Date("2024-01-01T00:00:00Z")) / 86400000 % 14, 0);
  assert.deepEqual(iso(P.timesheetPeriodRange("monthly", sun, "Europe/London")), ["2026-11-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"]);
  // Summer time: the week starts at local midnight (23:00 UTC the day before).
  assert.deepEqual(iso(P.timesheetPeriodRange("weekly", new Date("2026-07-01T12:00:00Z"), "Europe/London")), ["2026-06-28T23:00:00.000Z", "2026-07-05T23:00:00.000Z"]);
  // Monday just after local midnight counts as the new week.
  assert.equal(iso(P.timesheetPeriodRange("weekly", new Date("2026-07-05T23:30:00Z"), "Europe/London"))[0], "2026-07-05T23:00:00.000Z");
});
