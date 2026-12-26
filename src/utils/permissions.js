// Three roles: owner (full access), manager (sees cost/salary/finance/
// reports but can't delete anything and can't touch Team or Accounts),
// staff (operational only — no cost, salary, profit, finance, delete).

// Always owner-only.
//
// "users" stays here deliberately. A manager who could create accounts
// could make themselves an owner, or delete the owner — which would undo
// every other safeguard here, including the change history that the owner
// relies on to supervise them. Everything else about the business is now
// open to a manager; only the keys to the building are not.
//
// "audit_log" is the owner's supervision record, so the people being
// supervised do not get to read it.
// Accounts (cash/bank/JazzCash/EasyPaisa) are open to the manager too, at
// the owner's later instruction. Team logins and the change history are not.
const OWNER_ONLY_RESOURCES = new Set(["users", "audit_log"]);
// Visible to manager and owner, hidden from staff.
const MANAGER_RESOURCES = new Set([
  "finance", "expenses", "affiliates", "ad_spend", "settings", "analytics",
  "suppliers", "purchases", "consignments", "customers", "accounts",
]);

function isOwner(user) {
  return user && user.role === "owner";
}

function isManagerOrAbove(user) {
  return user && (user.role === "owner" || user.role === "manager");
}

function canAccessResource(user, resource) {
  if (OWNER_ONLY_RESOURCES.has(resource)) return isOwner(user);
  if (MANAGER_RESOURCES.has(resource)) return isManagerOrAbove(user);
  return true;
}

// Owner and manager can delete (the owner asked for this). Every delete is
// written to the change history under the person's name, and the owner can
// still see it there. Staff and billers can never delete.
function canDelete(user) {
  return isManagerOrAbove(user);
}

// Strips cost/salary from records before sending them to staff. Managers
// see everything a record has (inventory cost is visible to everyone now,
// tracked instead via the audit log — see routes/auditLog.js).
function scrubForRole(user, resource, record) {
  if (isManagerOrAbove(user) || !record) return record;
  const clone = { ...record };
  if (resource === "orders") {
    delete clone.cost;
  }
  if (resource === "employees") {
    delete clone.salary;
  }
  return clone;
}

module.exports = { isOwner, isManagerOrAbove, canAccessResource, canDelete, scrubForRole, OWNER_ONLY_RESOURCES, MANAGER_RESOURCES };
