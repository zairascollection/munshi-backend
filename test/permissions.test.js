// Run with:  npm test   (Node's built-in runner, no extra packages)
// These pin down the access rules the owner chose, so a later change that
// quietly loosens one of them fails here instead of in the shop.
const test = require("node:test");
const assert = require("node:assert/strict");
const p = require("../src/utils/permissions");

const owner = { role: "owner" };
const manager = { role: "manager" };
const staff = { role: "staff" };
const biller = { role: "biller" };

test("owner and manager can delete; staff and billers cannot", () => {
  assert.equal(p.canDelete(owner), true);
  assert.equal(p.canDelete(manager), true);
  assert.equal(p.canDelete(staff), false);
  assert.equal(p.canDelete(biller), false);
});

test("team and history are owner-only; manager sees finance and accounts", () => {
  assert.equal(p.canAccessResource(manager, "accounts"), true);
  assert.equal(p.canAccessResource(staff, "accounts"), false);
  assert.equal(p.canAccessResource(manager, "audit_log"), false);
  assert.equal(p.canAccessResource(manager, "users"), false);
  assert.equal(p.canAccessResource(owner, "accounts"), true);
  assert.equal(p.canAccessResource(manager, "finance"), true);
  assert.equal(p.canAccessResource(staff, "finance"), false);
  assert.equal(p.canAccessResource(biller, "finance"), false);
});

test("staff never see cost or salary", () => {
  const order = p.scrubForRole(staff, "orders", { id: 1, sell: 100, cost: 60 });
  assert.equal("cost" in order, false);
  const kept = p.scrubForRole(manager, "orders", { id: 1, sell: 100, cost: 60 });
  assert.equal(kept.cost, 60);
});
