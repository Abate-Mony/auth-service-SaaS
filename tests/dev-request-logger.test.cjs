const assert = require("node:assert/strict");
const test = require("node:test");

test("development logger is explicitly enabled, production and unset are disabled", async () => {
  const { createDevRequestLogger } = await import("../dist/middleware/devRequestLogger.js");
  assert.equal(typeof createDevRequestLogger("development"), "function");
  assert.equal(createDevRequestLogger("production"), null);
  assert.equal(createDevRequestLogger("test"), null);
  assert.equal(createDevRequestLogger(""), null);
});

test("request log removes query strings and public access tokens", async () => {
  const { requestLogPath } = await import("../dist/middleware/devRequestLogger.js");
  assert.equal(requestLogPath("/api/v1/jobs?page=1"), "/api/v1/jobs");
  assert.equal(requestLogPath("/api/v1/invitations/validate?token=secret"), "/api/v1/invitations/validate");
  assert.equal(requestLogPath("/api/v1/quotes/public/secret/respond?foo=bar"), "/api/v1/quotes/public/[redacted]/respond");
  assert.equal(requestLogPath("/api/v1/portal/invitations/secret/accept"), "/api/v1/portal/invitations/[redacted]/accept");
  assert.equal(requestLogPath("/api/v1/jobs/abc"), "/api/v1/jobs/abc");
});
