// Browser error reports. The app's crash handler POSTs here (no login
// needed, so a crash on the login screen is caught too); only the owner
// can read them back. Small, rate-limited and truncated so it can't be
// used to fill the database.
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isOwner } = require("../utils/permissions");

const router = express.Router();
const hits = new Map();
const WINDOW_MS = 10 * 60 * 1000;
const MAX_HITS = 30;

router.post("/", async (req, res) => {
  const now = Date.now();
  const list = (hits.get(req.ip) || []).filter((t) => now - t < WINDOW_MS);
  list.push(now);
  hits.set(req.ip, list);
  if (list.length > MAX_HITS) return res.status(429).json({ ok: false });

  const b = req.body || {};
  const cut = (v, n) => (v == null ? null : String(v).slice(0, n));
  if (!b.message) return res.status(400).json({ ok: false });
  try {
    await pool.query(
      `INSERT INTO client_errors (message, stack, page, user_label, user_agent, build)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [cut(b.message, 500), cut(b.stack, 3000), cut(b.page, 300), cut(b.user, 120), cut(req.headers["user-agent"], 300), cut(b.build, 40)]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("client error save failed:", err.message);
    res.status(500).json({ ok: false });
  }
});

router.get("/", requireAuth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: "Owner only" });
  const { rows } = await pool.query("SELECT * FROM client_errors ORDER BY created_at DESC LIMIT 100");
  res.json(rows);
});

router.delete("/", requireAuth, async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: "Owner only" });
  await pool.query("DELETE FROM client_errors");
  res.json({ ok: true });
});

module.exports = router;
