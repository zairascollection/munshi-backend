const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const push = require("../services/push");

const router = express.Router();
router.use(requireAuth);

router.get("/key", async (req, res) => {
  try { res.json({ key: (await push.getKeys()).publicKey }); } catch (err) { res.status(500).json({ error: err.message }); }
});
router.post("/subscribe", async (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (!endpoint || !/^https:\/\//.test(endpoint)) return res.status(400).json({ error: "Subscription sahi nahi" });
  await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint) VALUES ($1,$2)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id`, [req.user.id, endpoint]);
  res.json({ ok: true });
});
router.post("/unsubscribe", async (req, res) => {
  await pool.query("DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2", [req.user.id, (req.body || {}).endpoint || ""]);
  res.json({ ok: true });
});
router.post("/test", async (req, res) => {
  const sent = await push.sendToUsers([req.user.id]);
  res.json({ sent });
});

module.exports = router;
