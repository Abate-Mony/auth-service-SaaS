// node --test tests/notification-category.test.cjs
// The web bell only counts notifications that need the reader to act.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { test } = require("node:test");

const root = path.resolve(__dirname, "..");
const ts = createRequire(path.join(root, "package.json"))("typescript");
const out = ts.transpileModule(fs.readFileSync(path.join(root, "src/utils/notificationCategory.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = { exports: {} };
vm.runInNewContext(out, { module: mod, exports: mod.exports, Set });
const C = mod.exports;
const plain = v => JSON.parse(JSON.stringify(v));

test("requests and reviews need action", () => {
    for (const t of ["overtime_review_reminder", "missed_shift_review_requested", "time_off_requested", "job_change_request_submitted", "shift_unfilled_urgent", "quote_request_submitted"]) {
        assert.equal(C.notificationCategory(t), "action", t);
    }
});

test("news is an update, including unknown or missing types", () => {
    for (const t of ["job_accepted", "worker_checked_in", "job_completed", "something_new", null, undefined, ""]) {
        assert.equal(C.notificationCategory(t), "update", String(t));
    }
});

test("category filters split the inbox exactly in two", () => {
    assert.deepEqual(plain(C.categoryTypeFilter("action")), { type: { $in: plain(C.ACTION_EVENTS) } });
    assert.deepEqual(plain(C.categoryTypeFilter("update")), { type: { $nin: plain(C.ACTION_EVENTS) } });
    assert.equal(C.categoryTypeFilter(undefined), null);
    assert.equal(C.categoryTypeFilter("anything"), null);
});
