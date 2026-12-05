const test = require("node:test");
const assert = require("node:assert/strict");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://u:p@localhost/x";
const { _lock } = require("../src/routes/auth");

test("5 wrong passwords lock the login for 15 minutes", () => {
  const key = "e:test@example.com";
  const t0 = 1_000_000;
  for (let i = 0; i < _lock.LOCK_AFTER - 1; i++) _lock.recordFail(key, t0 + i);
  assert.equal(_lock.lockState(key, t0 + 10).locked, false);
  _lock.recordFail(key, t0 + 20);
  assert.equal(_lock.lockState(key, t0 + 30).locked, true);
  assert.equal(_lock.lockState(key, t0 + 16 * 60 * 1000).locked, false);
});

test("a good login clears the count", () => {
  const key = "e:ok@example.com";
  for (let i = 0; i < 4; i++) _lock.recordFail(key, 5);
  _lock.clearFails(key);
  _lock.recordFail(key, 6);
  assert.equal(_lock.lockState(key, 7).locked, false);
});
