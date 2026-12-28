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

// GET /summary/alerts — everything that needs attention (manager and owner).
router.get("/alerts", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf manager ya owner" });
  try {
    res.json(await require("../services/alertsCenter").buildAlerts());
  } catch (err) {
    res.status(500).json({ error: "Alerts nahi ban sake", detail: err.message });
  }
});

// GET /summary/report.pdf?type=weekly|monthly — download the PDF (manager and owner).
router.get("/report.pdf", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf manager ya owner" });
  try {
    const { buildReport, periodFor } = require("../services/periodReport");
    const type = req.query.type === "monthly" ? "monthly" : "weekly";
    const { karachiNow } = require("../services/backupMail");
    const per = periodFor(type, karachiNow().day, false);
    const { pdf } = await buildReport({ type, ...per });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="munshi-${type}-report-${per.from}_${per.to}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error("Report build failed:", err);
    res.status(500).json({ error: "Report nahi ban saki", detail: err.message });
  }
});

// POST /summary/report/send { type } — email + WhatsApp it now (owner).
router.post("/report/send", async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: "Sirf owner" });
  try {
    const type = req.body && req.body.type === "monthly" ? "monthly" : "weekly";
    const r = await require("../services/periodReport").deliverReport({ type, scheduled: false });
    res.json(r);
  } catch (err) {
    res.status(500).json({ error: "Report nahi bheji ja saki", detail: err.message });
  }
});

// GET /summary/customer-messages — recent automatic messages to customers.
router.get("/customer-messages", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf manager ya owner" });
  const { rows } = await require("../db/pool").query(
    "SELECT id, order_no, phone, kind, ok, detail, created_at FROM customer_messages ORDER BY created_at DESC LIMIT 40");
  res.json(rows);
});

// POST /summary/reminders/run — send due payment reminders now (owner).
router.post("/reminders/run", async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: "Sirf owner" });
  try { res.json(await require("../services/customerNotify").runReminders({ force: true })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /summary/winback/run — send "naya collection" to long-gone customers now (owner).
router.post("/winback/run", async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: "Sirf owner" });
  try { res.json(await require("../services/customerNotify").runWinback({ force: true })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /summary/pending-payments — everyone who still owes money (owner, manager).
router.get("/pending-payments", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf manager ya owner" });
  try { res.json(await require("../services/customerNotify").pendingList()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /summary/pending-payments/statement.pdf?phone= — the customer's statement as a PDF.
router.get("/pending-payments/statement.pdf", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf manager ya owner" });
  try {
    const { billsFor, statementPdfWithImages } = require("../services/statement");
    const phone = String(req.query.phone || "");
    const bills = (await billsFor([phone]))[phone] || [];
    if (!bills.length) return res.status(404).json({ error: "Is customer ka koi baqaya nahi" });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="baqaya-statement.pdf"');
    res.send(await statementPdfWithImages(bills[0].customer, phone, bills));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /summary/pending-payments/send { phones: [...] } — WhatsApp reminder now (owner, manager).
router.post("/pending-payments/send", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf manager ya owner" });
  const phones = Array.isArray(req.body && req.body.phones) ? req.body.phones.map(String) : [];
  if (!phones.length) return res.status(400).json({ error: "Kisi customer ko chunein" });
  try { res.json(await require("../services/customerNotify").sendPending(phones)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
