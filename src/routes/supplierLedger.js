// One page per supplier: what we bought, what we paid, what we sent back,
// what they still owe us as refund, and the net we have to pay. Owner/manager.
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isManagerOrAbove } = require("../utils/permissions");

const router = express.Router();
router.use(requireAuth);
router.use((req, res, next) => (isManagerOrAbove(req.user) ? next() : res.status(403).json({ error: "Sirf owner ya manager" })));
const n = (v) => Number(v) || 0;

router.get("/", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.name, s.phone, s.city,
              COALESCE(p.bought,0) AS bought, COALESCE(p.paid,0) AS paid, COALESCE(p.pos,0) AS pos, p.last_buy,
              COALESCE(r.returned,0) AS returned, COALESCE(r.refunded,0) AS refunded, COALESCE(r.rets,0) AS rets
         FROM suppliers s
         LEFT JOIN (SELECT supplier_id, SUM(total) AS bought, SUM(amount_paid) AS paid, COUNT(*) AS pos, MAX(date) AS last_buy
                      FROM purchase_orders WHERE status = 'Received' GROUP BY supplier_id) p ON p.supplier_id = s.id
         LEFT JOIN (SELECT supplier_id, SUM(total) AS returned, SUM(refund_amount) AS refunded, COUNT(*) AS rets
                      FROM supplier_returns WHERE status <> 'Cancelled' GROUP BY supplier_id) r ON r.supplier_id = s.id
        ORDER BY s.name`);
    res.json(rows.map((r) => {
      const bought = n(r.bought), paid = n(r.paid), returned = n(r.returned), refunded = n(r.refunded);
      const unpaid = Math.max(0, bought - paid), refundDue = Math.max(0, returned - refunded);
      return { id: r.id, name: r.name, phone: r.phone, city: r.city, bought, paid, unpaid, returned, refunded, refundDue,
               net: unpaid - refundDue, orders: n(r.pos), returns: n(r.rets), lastBuy: r.last_buy ? String(r.last_buy).slice(0, 10) : null };
    }));
  } catch (err) { res.status(500).json({ error: "Hisaab nahi ban saka", detail: err.message }); }
});

// GET /supplier-ledger/:id — every purchase and return, newest first.
router.get("/:id", async (req, res) => {
  try {
    const { rows: buys } = await pool.query(
      "SELECT id, po_no AS ref, date, total, amount_paid, status FROM purchase_orders WHERE supplier_id = $1 ORDER BY date DESC, created_at DESC LIMIT 100", [req.params.id]);
    const { rows: rets } = await pool.query(
      "SELECT id, ref_no AS ref, date, total, refund_amount, status FROM supplier_returns WHERE supplier_id = $1 ORDER BY date DESC, created_at DESC LIMIT 100", [req.params.id]);
    res.json({
      purchases: buys.map((b) => ({ ...b, date: String(b.date).slice(0, 10), total: n(b.total), amount_paid: n(b.amount_paid) })),
      returns: rets.map((b) => ({ ...b, date: String(b.date).slice(0, 10), total: n(b.total), refund_amount: n(b.refund_amount) })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
