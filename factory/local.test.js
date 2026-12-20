// node --test factory/local.test.js
const assert = require("node:assert");
const test = require("node:test");
const { slug, verdict } = require("./local.js");

test("branch names", () => {
  assert.equal(slug("Fix: login button doesn't work on Safari!"), "fix-login-button-doesn-t-work-on-safari");
  assert.equal(slug("!!!"), "change");
  assert.ok(slug("x".repeat(100)).length <= 40);
});

test("CI verdict", () => {
  const done = (conclusion) => ({ status: "completed", conclusion });
  assert.equal(verdict([], 10_000), "waiting", "CI may not have started yet");
  assert.equal(verdict([], 120_000), "none");
  assert.equal(verdict([done("success"), { status: "in_progress" }], 0), "waiting");
  assert.equal(verdict([done("success"), done("skipped")], 0), "green");
  assert.equal(verdict([done("success"), done("failure")], 0), "failed");
  assert.equal(verdict([done("cancelled")], 0), "failed");
});
