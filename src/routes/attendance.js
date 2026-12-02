// Daily attendance + advances. Manager and owner only (employees and
// salaries are not for staff eyes). Salary deduction is worked out in the
// app from these rows: salary / 30 per absent day, half for a half day.
const express = require("express");
const pool = require("../db/pool");
const { requireAuth, requireResourceAccess } = require("../middleware/auth");
const { isManagerOrAbove } = require("../utils/permissions");

const router = express.Router();
router.use(requireAuth);
router.use((req, res, next) => (isManagerOrAbove(req.user) ? next() : res.status(403).json({ error: "Manager access required" })));

// GET /attendance?month=YYYY-MM
router.get("/", async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : new Date().toISOString().slice(0, 7);
  const { rows } = await pool.query(
    `SELECT employee_id, to_char(day, 'YYYY-MM-DD') AS day, status, advance, note
       FROM attendance WHERE to_char(day, 'YYYY-MM') = $1`,
    [month]
  );
  res.json({ month, rows: rows.map((r) => ({ ...r, advance: Number(r.advance) })) });
});

// PUT /attendance  { employeeId, day, status, advance?, note? }  — status "" clears the day
router.put("/", async (req, res) => {
  const { employeeId, day, status, advance, note } = req.body || {};
  if (!employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(day || "")) return res.status(400).json({ error: "employeeId aur day zaroori hain" });
  if (!status) {
    await pool.query("DELETE FROM attendance WHERE employee_id = $1 AND day = $2", [employeeId, day]);
    return res.json({ ok: true, cleared: true });
  }
  if (!["P", "A", "L", "H"].includes(status)) return res.status(400).json({ error: "status P/A/L/H hona chahiye" });
  await pool.query(
    `INSERT INTO attendance (employee_id, day, status, advance, note, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (employee_id, day) DO UPDATE
       SET status = EXCLUDED.status, advance = EXCLUDED.advance, note = EXCLUDED.note,
           updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [employeeId, day, status, Math.max(0, Number(advance) || 0), note || null, req.user.name]
  );
  res.json({ ok: true });
});

module.exports = router;
