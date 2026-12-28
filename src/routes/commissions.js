// Targets and commission per person. Sales are credited to whoever sold
// (sold_by), falling back to whoever typed the bill (billed_by).
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isManagerOrAbove, isOwner } = require("../utils/permissions");
const { karachiNow } = require("../services/backupMail");

const router = express.Router();
router.use(requireAuth);
const n = (v) => Number(v) || 0;
const monthOf = (q) => (/^\d{4}-\d{2}$/.test(q || "") ? q : karachiNow().day.slice(0, 7));

async function figures(month, onlyName) {
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.role, COALESCE(t.monthly_target,0) AS target, COALESCE(t.commission_pct,0) AS pct,
            COALESCE(s.sales,0) AS sales, COALESCE(s.bills,0) AS bills, COALESCE(s.returns,0) AS returns
       FROM users u
       LEFT JOIN staff_targets t ON t.user_id = u.id
       LEFT JOIN (
         SELECT COALESCE(NULLIF(sold_by,''), billed_by) AS who,
                SUM(sell) FILTER (WHERE status <> 'Returned') AS sales,
                COUNT(*) FILTER (WHERE status <> 'Returned') AS bills,
                COALESCE(SUM(sell) FILTER (WHERE status = 'Returned'),0) AS returns
           FROM orders WHERE to_char(date,'YYYY-MM') = $1 GROUP BY 1) s ON s.who = u.name
      WHERE u.role <> 'owner' AND ($2::text IS NULL OR u.name = $2)
      ORDER BY COALESCE(s.sales,0) DESC, u.name`, [month, onlyName || null]);
  return rows.map((r) => {
    const sales = n(r.sales), target = n(r.target), pct = n(r.pct);
    return { id: r.id, name: r.name, role: r.role, target, pct, sales, bills: n(r.bills), returns: n(r.returns),
             achieved: target > 0 ? Math.round((sales / target) * 100) : null, commission: Math.round(sales * pct / 100) };
  });
}

// GET /commissions/me?month= — my own numbers (everyone).
router.get("/me", async (req, res) => {
  try {
    const month = monthOf(req.query.month);
    const [me] = await figures(month, req.user.name);
    res.json({ month, me: me || null });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /commissions?month= — everyone (owner, manager).
router.get("/", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf owner ya manager" });
  try { const month = monthOf(req.query.month); res.json({ month, people: await figures(month) }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /commissions/:userId { monthly_target, commission_pct } — owner.
router.put("/:userId", async (req, res) => {
  if (!isOwner(req.user)) return res.status(403).json({ error: "Sirf owner target aur commission tay kar sakta hai" });
  const target = Math.max(0, n(req.body && req.body.monthly_target));
  const pct = Math.min(100, Math.max(0, n(req.body && req.body.commission_pct)));
  await pool.query(
    `INSERT INTO staff_targets (user_id, monthly_target, commission_pct) VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO UPDATE SET monthly_target = EXCLUDED.monthly_target, commission_pct = EXCLUDED.commission_pct, updated_at = now()`,
    [req.params.userId, target, pct]);
  res.json({ ok: true });
});

module.exports = router;
