const express = require("express");
const { requireAuth } = require("../middleware/auth");
const { isManagerOrAbove, isOwner } = require("../utils/permissions");
const { buildSummary, summaryText, sendSummaryEmail } = require("../services/dailySummary");

const router = express.Router();
router.use(requireAuth);

// GET /summary/daily — today's numbers (manager and owner; they include profit).
router.get("/daily", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf manager ya owner" });
  try {
    const s = await buildSummary();
    res.json({ ...s, text: summaryText(s) });
  } catch (err) {
    res.status(500).json({ error: "Khulasa nahi ban saka", detail: err.message });
  }
});

// POST /summary/send — e-mail it now (owner).
router.post("/send", async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: "Sirf owner" });
  const r = await sendSummaryEmail();
  res.status(r.ok ? 200 : 500).json(r);
});

module.exports = router;
