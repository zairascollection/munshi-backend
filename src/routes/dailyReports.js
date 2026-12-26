// Daily routine reports: each person writes what they did today and what
// they plan for tomorrow. Who can read what:
//   owner   — everyone's
//   manager — everyone's except the owner's
//   staff / biller — only their own
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isOwner, isManagerOrAbove } = require("../utils/permissions");
const { karachiNow } = require("../services/backupMail");

const router = express.Router();
router.use(requireAuth);

const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const clip = (v) => String(v || "").trim().slice(0, 3000);

// Which users' reports this person may read.
async function visibleUsers(user) {
  if (isOwner(user)) {
    const { rows } = await pool.query("SELECT id, name, role FROM users ORDER BY name");
    return rows;
  }
  if (isManagerOrAbove(user)) {
    const { rows } = await pool.query("SELECT id, name, role FROM users WHERE role <> 'owner' OR id = $1 ORDER BY name", [user.id]);
    return rows;
  }
  return [{ id: user.id, name: user.name, role: user.role }];
}

// GET /daily-reports?day=YYYY-MM-DD
router.get("/", async (req, res) => {
  try {
    const day = isDay(req.query.day) ? req.query.day : karachiNow().day;
    const people = await visibleUsers(req.user);
    const ids = people.map((p) => p.id);
    const { rows: reports } = await pool.query(
      `SELECT id, user_id, user_name, role, day, done, plan, updated_at
         FROM daily_reports WHERE day = $1 AND user_id = ANY($2::uuid[]) ORDER BY user_name`,
      [day, ids]
    );
    const submitted = new Set(reports.map((r) => String(r.user_id)));
    // The owner is not expected to file one; everyone else is.
    const missing = isManagerOrAbove(req.user)
      ? people.filter((p) => p.role !== "owner" && !submitted.has(String(p.id))).map((p) => ({ id: p.id, name: p.name, role: p.role }))
      : [];
    const { rows: last } = await pool.query(
      "SELECT day, plan FROM daily_reports WHERE user_id = $1 AND day < $2 AND COALESCE(plan,'') <> '' ORDER BY day DESC LIMIT 1",
      [req.user.id, day]
    );
    res.json({
      day,
      reports: reports.map((r) => ({ ...r, day: String(r.day).slice(0, 10) })),
      missing,
      mine: reports.find((r) => String(r.user_id) === String(req.user.id)) || null,
      lastPlan: last[0] ? { day: String(last[0].day).slice(0, 10), plan: last[0].plan } : null,
      canSeeTeam: isManagerOrAbove(req.user),
    });
  } catch (err) {
    console.error("Daily reports failed:", err);
    res.status(500).json({ error: "Report load nahi hui", detail: err.message });
  }
});

// GET /daily-reports/mine — my last 14 reports.
router.get("/mine", async (req, res) => {
  const { rows } = await pool.query(
    "SELECT day, done, plan, updated_at FROM daily_reports WHERE user_id = $1 ORDER BY day DESC LIMIT 14",
    [req.user.id]
  );
  res.json(rows.map((r) => ({ ...r, day: String(r.day).slice(0, 10) })));
});

// PUT /daily-reports  { day?, done, plan } — write or replace MY report.
// Today or one of the last 3 days; nobody writes into someone else's.
router.put("/", async (req, res) => {
  try {
    const today = karachiNow().day;
    const day = isDay((req.body || {}).day) ? req.body.day : today;
    const ageDays = (Date.parse(today) - Date.parse(day)) / 86400000;
    if (ageDays < 0 || ageDays > 3) return res.status(400).json({ error: "Report sirf aaj ya pichle 3 din ki likhi ja sakti hai" });
    const done = clip(req.body.done), plan = clip(req.body.plan);
    if (!done && !plan) return res.status(400).json({ error: "Aaj kya kiya ya kal kya karna hai, kuch to likhein" });
    const { rows } = await pool.query(
      `INSERT INTO daily_reports (user_id, user_name, role, day, done, plan)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, day) DO UPDATE
          SET done = EXCLUDED.done, plan = EXCLUDED.plan, user_name = EXCLUDED.user_name,
              role = EXCLUDED.role, updated_at = now()
       RETURNING id, day, done, plan, updated_at`,
      [req.user.id, req.user.name, req.user.role, day, done, plan]
    );
    res.json({ ...rows[0], day: String(rows[0].day).slice(0, 10) });
  } catch (err) {
    console.error("Daily report save failed:", err);
    res.status(500).json({ error: "Report save nahi hui", detail: err.message });
  }
});

// GET /daily-reports/performance?from=&to=
// Per person: reports filed, bills made, sales, and how much they did in
// the app (every change is in the audit log under their name). Staff only
// ever get their own row.
router.get("/performance", async (req, res) => {
  try {
    const today = karachiNow().day;
    const to = isDay(req.query.to) ? req.query.to : today;
    const from = isDay(req.query.from) ? req.query.from : new Date(Date.parse(to) - 6 * 86400000).toISOString().slice(0, 10);
    const people = await visibleUsers(req.user);
    const out = [];
    for (const p of people) {
      const [rep, bills, act] = await Promise.all([
        pool.query("SELECT COUNT(*)::int AS c FROM daily_reports WHERE user_id = $1 AND day BETWEEN $2 AND $3", [p.id, from, to]),
        pool.query(
          `SELECT COUNT(*)::int AS c, COALESCE(SUM(sell),0) AS sales FROM orders
            WHERE billed_by = $1 AND date BETWEEN $2 AND $3 AND status <> 'Returned'`, [p.name, from, to]),
        pool.query(
          `SELECT COUNT(*)::int AS c FROM audit_log
            WHERE changed_by LIKE $1 AND (changed_at AT TIME ZONE 'Asia/Karachi')::date BETWEEN $2 AND $3`,
          [`${p.name} (%`, from, to]),
      ]);
      out.push({
        id: p.id, name: p.name, role: p.role,
        reports: rep.rows[0].c, bills: bills.rows[0].c, sales: Number(bills.rows[0].sales) || 0, activity: act.rows[0].c,
      });
    }
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    res.json({ from, to, days, people: out });
  } catch (err) {
    console.error("Performance failed:", err);
    res.status(500).json({ error: "Performance load nahi hui", detail: err.message });
  }
});

module.exports = router;
