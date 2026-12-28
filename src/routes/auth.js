const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const pool = require("../db/pool");
const { requireAuth, requireResourceAccess } = require("../middleware/auth");
const totp = require("../services/totp");

const router = express.Router();

function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, role: user.role, sellerType: user.seller_type || null },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "7d" }
  );
}

// Brute-force guard: 5 wrong passwords for one email (or from one IP) and
// that login is locked for 15 minutes. Kept in memory — a restart clears
// it, which is fine for a lock this short.
const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60 * 1000;
const fails = new Map(); // key -> { count, first, lockedUntil }
function lockState(key, now = Date.now()) {
  const f = fails.get(key);
  if (!f) return { locked: false };
  if (f.lockedUntil && f.lockedUntil > now) return { locked: true, minutes: Math.ceil((f.lockedUntil - now) / 60000) };
  if (f.lockedUntil && f.lockedUntil <= now) fails.delete(key);
  return { locked: false };
}
function recordFail(key, now = Date.now()) {
  const f = fails.get(key) || { count: 0, first: now, lockedUntil: 0 };
  if (now - f.first > LOCK_MS) { f.count = 0; f.first = now; }
  f.count += 1;
  if (f.count >= LOCK_AFTER) f.lockedUntil = now + LOCK_MS;
  fails.set(key, f);
}
const clearFails = (key) => fails.delete(key);

// POST /auth/login  { email, password }
router.post("/login", async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: "email and password required" });

  const keys = [`e:${String(email).toLowerCase()}`, `i:${req.ip}`];
  for (const k of keys) {
    const st = lockState(k);
    if (st.locked) return res.status(429).json({ error: `Bohat zyada ghalat koshishein — ${st.minutes} minute baad dobara try karein` });
  }

  const { rows } = await pool.query("SELECT * FROM users WHERE email = $1", [email.toLowerCase()]);
  const user = rows[0];
  const ok = user ? await bcrypt.compare(password, user.password_hash) : false;
  if (!ok) {
    keys.forEach((k) => recordFail(k));
    return res.status(401).json({ error: "Invalid email or password" });
  }
  keys.forEach(clearFails);

  // Two-step login for people who switched 2FA on. DISABLE_2FA_EMAILS in
  // Railway is the emergency way back in if a phone is lost.
  const bypass = (process.env.DISABLE_2FA_EMAILS || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  if (user.totp_enabled && !bypass.includes(user.email.toLowerCase())) {
    const challenge = jwt.sign({ id: user.id, purpose: "2fa" }, process.env.JWT_SECRET, { expiresIn: "5m" });
    return res.json({ need2fa: true, challenge });
  }
  sendLogin(res, user);
});

function sendLogin(res, user) {
  res.json({
    token: signToken(user),
    user: { id: user.id, name: user.name, email: user.email, role: user.role, sellerType: user.seller_type || null },
  });
}

// POST /auth/login-2fa  { challenge, code }  — code from the authenticator app, or a recovery code
router.post("/login-2fa", async (req, res) => {
  const { challenge, code } = req.body || {};
  let payload;
  try { payload = jwt.verify(String(challenge || ""), process.env.JWT_SECRET); } catch { return res.status(401).json({ error: "Login ka waqt khatam, dobara login karein" }); }
  if (payload.purpose !== "2fa") return res.status(401).json({ error: "Galat request" });
  const key = `2:${payload.id}`;
  const st = lockState(key);
  if (st.locked) return res.status(429).json({ error: `Bohat zyada ghalat code. ${st.minutes} minute baad dobara try karein` });
  const { rows } = await pool.query("SELECT * FROM users WHERE id = $1", [payload.id]);
  const user = rows[0];
  if (!user || !user.totp_enabled) return res.status(401).json({ error: "Galat request" });
  let ok = totp.verify(user.totp_secret, code);
  if (!ok) {
    const h = totp.hashCode(code);
    const list = Array.isArray(user.totp_recovery) ? user.totp_recovery : [];
    if (list.includes(h)) {
      ok = true;
      await pool.query("UPDATE users SET totp_recovery = $1 WHERE id = $2", [JSON.stringify(list.filter((x) => x !== h)), user.id]);
    }
  }
  if (!ok) { recordFail(key); return res.status(401).json({ error: "Code galat hai" }); }
  clearFails(key);
  sendLogin(res, user);
});

// --- Turn 2FA on / off (the signed-in person, for their own login) ---
router.get("/2fa", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT totp_enabled, totp_recovery FROM users WHERE id = $1", [req.user.id]);
  res.json({ enabled: Boolean(rows[0] && rows[0].totp_enabled), recoveryLeft: rows[0] && Array.isArray(rows[0].totp_recovery) ? rows[0].totp_recovery.length : 0 });
});
router.post("/2fa/setup", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT email, totp_enabled FROM users WHERE id = $1", [req.user.id]);
  if (!rows[0]) return res.status(404).json({ error: "User nahi mila" });
  if (rows[0].totp_enabled) return res.status(400).json({ error: "2FA pehle se chalu hai" });
  const secret = totp.newSecret();
  await pool.query("UPDATE users SET totp_secret = $1 WHERE id = $2", [secret, req.user.id]);
  res.json({ secret, uri: totp.otpauthUri(secret, rows[0].email) });
});
router.post("/2fa/enable", requireAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT totp_secret, totp_enabled FROM users WHERE id = $1", [req.user.id]);
  const u = rows[0];
  if (!u || !u.totp_secret) return res.status(400).json({ error: "Pehle setup karein" });
  if (u.totp_enabled) return res.status(400).json({ error: "2FA pehle se chalu hai" });
  if (!totp.verify(u.totp_secret, (req.body || {}).code)) return res.status(400).json({ error: "Code galat hai. Authenticator app ka naya code likhein" });
  const rec = totp.newRecoveryCodes(8);
  await pool.query("UPDATE users SET totp_enabled = true, totp_recovery = $1 WHERE id = $2", [JSON.stringify(rec.hashed), req.user.id]);
  res.json({ ok: true, recoveryCodes: rec.plain });
});
router.post("/2fa/disable", requireAuth, async (req, res) => {
  const { password, code } = req.body || {};
  const { rows } = await pool.query("SELECT * FROM users WHERE id = $1", [req.user.id]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(String(password || ""), u.password_hash))) return res.status(400).json({ error: "Password galat hai" });
  if (u.totp_enabled && !totp.verify(u.totp_secret, code)) return res.status(400).json({ error: "Code galat hai" });
  await pool.query("UPDATE users SET totp_enabled = false, totp_secret = NULL, totp_recovery = NULL WHERE id = $1", [req.user.id]);
  res.json({ ok: true });
});

// GET /auth/me
router.get("/me", requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// POST /auth/users  (owner only) — create a staff, manager, or owner login
router.post("/users", requireAuth, requireResourceAccess("users"), async (req, res) => {
  const { name, email, password, role } = req.body || {};
  const sellerType = role === "biller" ? (req.body.sellerType === "Affiliate" ? "Affiliate" : "Staff") : null;
  if (!name || !email || !password || !["owner", "staff", "manager", "biller", "worker"].includes(role)) {
    return res.status(400).json({ error: "name, email, password, role(owner|manager|staff|biller|worker) required" });
  }
  const password_hash = await bcrypt.hash(password, 10);
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, password_hash, role, seller_type)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, email, role, seller_type`,
      [name, email.toLowerCase(), password_hash, role, sellerType]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === "23505") return res.status(409).json({ error: "Email already in use" });
    throw err;
  }
});

// GET /auth/users  (owner only) — list the team
router.get("/users", requireAuth, requireResourceAccess("users"), async (req, res) => {
  const { rows } = await pool.query(
    "SELECT id, name, email, role, seller_type, created_at FROM users ORDER BY created_at ASC"
  );
  res.json(rows);
});

// DELETE /auth/users/:id  (owner only) — revoke someone's access
router.delete("/users/:id", requireAuth, requireResourceAccess("users"), async (req, res) => {
  if (req.params.id === req.user.id) {
    return res.status(400).json({ error: "You can't remove your own login" });
  }
  const { rows: target } = await pool.query("SELECT role FROM users WHERE id = $1", [req.params.id]);
  if (!target[0]) return res.status(404).json({ error: "Not found" });

  if (target[0].role === "owner") {
    const { rows: owners } = await pool.query("SELECT id FROM users WHERE role = 'owner'");
    if (owners.length <= 1) {
      return res.status(400).json({ error: "Can't remove the last owner account" });
    }
  }

  await pool.query("DELETE FROM users WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// GET /auth/profile  — get current user profile
router.get("/profile", requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    "SELECT id, name, email, role, created_at FROM users WHERE id = $1",
    [req.user.id]
  );
  if (!rows[0]) return res.status(404).json({ error: "User not found" });
  res.json({ user: rows[0] });
});

// POST /auth/change-password  — user changes own password
router.post("/change-password", requireAuth, async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body || {};
    if (!oldPassword || !newPassword) {
      return res.status(400).json({ error: "Old and new password required" });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: "New password must be at least 6 characters" });
    }

    const { rows } = await pool.query("SELECT password_hash FROM users WHERE id = $1", [req.user.id]);
    if (rows.length === 0) return res.status(404).json({ error: "User not found" });

    const passwordMatch = await bcrypt.compare(oldPassword, rows[0].password_hash);
    if (!passwordMatch) return res.status(401).json({ error: "Current password is incorrect" });

    const newPasswordHash = await bcrypt.hash(newPassword, 10);
    await pool.query("UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2", [newPasswordHash, req.user.id]);

    res.json({ ok: true, message: "Password changed successfully" });
  } catch (err) {
    console.error("Change password error:", err);
    res.status(500).json({ error: "Failed to change password" });
  }
});

module.exports = router;
module.exports._lock = { lockState, recordFail, clearFails, LOCK_AFTER };
