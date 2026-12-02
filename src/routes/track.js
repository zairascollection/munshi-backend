// Public "where is my order" lookup. No login — the customer proves it is
// their order by giving BOTH the order number and the phone number on it,
// and only a few harmless fields come back (never cost, profit or other
// customers' data). A small per-IP limit stops number guessing.
const express = require("express");
const pool = require("../db/pool");

const router = express.Router();
const hits = new Map(); // ip -> [timestamps]
const WINDOW_MS = 10 * 60 * 1000;
const MAX_HITS = 20;

function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  return list.length > MAX_HITS;
}

router.get("/", async (req, res) => {
  const ip = req.ip || "x";
  if (limited(ip)) return res.status(429).json({ error: "Bohat zyada koshishein — thori der baad dobara try karein" });

  const orderNo = String(req.query.order || "").trim();
  const phoneDigits = String(req.query.phone || "").replace(/\D/g, "");
  if (!orderNo || phoneDigits.length < 7) return res.status(400).json({ error: "Order number aur phone number dono likhein" });
  const last = phoneDigits.slice(-10);

  try {
    const { rows } = await pool.query(
      `SELECT order_no, customer, product, sell, status, courier, tracking, date,
              wc_status, return_reason
         FROM orders
        WHERE (order_no = $1 OR order_no = '#' || $1 OR wc_order_id::text = $1)
          AND RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = $2
        ORDER BY created_at DESC LIMIT 1`,
      [orderNo.replace(/^#/, ""), last]
    );
    if (rows.length === 0) return res.status(404).json({ error: "Is order number aur phone par koi order nahi mila" });
    const o = rows[0];
    // First name only — enough to feel right, nothing more.
    res.json({
      orderNo: o.order_no, customer: String(o.customer || "").split(" ")[0],
      product: o.product, amount: Number(o.sell), status: o.status,
      courier: o.courier, tracking: o.tracking, date: o.date,
    });
  } catch (err) {
    console.error("track failed:", err);
    res.status(500).json({ error: "Abhi lookup nahi ho saka" });
  }
});

module.exports = router;
