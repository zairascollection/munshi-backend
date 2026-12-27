// Bill portal API. One endpoint writes a whole bill — stock check, stock
// deduction, cost and the order row — in a single transaction, so a bill
// from a phone can never half-save. It is what the bill-only logins
// (staff / affiliate members) use, and it works for every other role too.
//
// A biller never sees cost: price and stock come back from here without
// it, and the cost stored on the order is read from the database, never
// from the client.
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isManagerOrAbove, scrubForRole } = require("../utils/permissions");
const { logCreate, logChanges } = require("../utils/auditLog");

let pushStockSafe = () => {};
try { ({ pushStockSafe } = require("../services/woocommerce")); } catch { /* optional */ }

const router = express.Router();
router.use(requireAuth);

// Stock list for picking articles — no cost column.
router.get("/items", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, sku, category, quantity, price, size, color, parent_name,
              (image IS NOT NULL) AS has_image, updated_at
         FROM inventory ORDER BY name ASC`
    );
    res.json(rows.map((r) => ({
      id: r.id, name: r.name, sku: r.sku, category: r.category,
      quantity: Number(r.quantity), price: Number(r.price),
      size: r.size, color: r.color, parentName: r.parent_name,
      imageUrl: r.has_image ? `/inventory/${r.id}/image?v=${new Date(r.updated_at).getTime()}` : null,
    })));
  } catch (err) {
    console.error("bill/items failed:", err);
    res.status(500).json({ error: "Stock list load nahi hui" });
  }
});

// The caller's own recent bills (so a biller can see what they sold).
router.get("/mine", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM orders WHERE billed_by = $1 ORDER BY created_at DESC LIMIT 60`,
      [req.user.name]
    );
    res.json(rows.map((r) => scrubForRole(req.user, "orders", r)));
  } catch (err) {
    console.error("bill/mine failed:", err);
    res.status(500).json({ error: "Bills load nahi huye" });
  }
});

router.post("/", async (req, res) => {
  const b = req.body || {};
  const customer = String(b.customer || "").trim();
  const phone = String(b.phone || "").trim();
  const digits = phone.replace(/\D/g, "");
  const email = String(b.email || "").trim();

  // Customer name and number are compulsory; email is optional.
  if (!customer) return res.status(400).json({ error: "Customer ka naam zaroori hai" });
  if (digits.length < 10) return res.status(400).json({ error: "Customer ka sahi phone number zaroori hai (kam az kam 10 digits)" });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Email theek nahi hai (ya khali chhor dein)" });

  // Merge duplicate lines.
  const wanted = new Map();
  for (const it of Array.isArray(b.items) ? b.items : []) {
    if (!it || !it.id) continue;
    wanted.set(String(it.id), (wanted.get(String(it.id)) || 0) + Math.max(1, Math.floor(Number(it.qty) || 1)));
  }
  if (wanted.size === 0) return res.status(400).json({ error: "Kam az kam ek article chunein" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: stock } = await client.query(
      "SELECT * FROM inventory WHERE id = ANY($1::uuid[]) FOR UPDATE",
      [[...wanted.keys()]]
    );
    const byId = new Map(stock.map((r) => [r.id, r]));
    const lines = [];
    for (const [id, qty] of wanted) {
      const inv = byId.get(id);
      if (!inv) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Koi article inventory mein nahi mila" }); }
      if (Number(inv.quantity) < qty) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: `${inv.name}: sirf ${Number(inv.quantity)} baqi hain` });
      }
      lines.push({ inv, qty });
    }

    const subtotal = lines.reduce((s, l) => s + Number(l.inv.price) * l.qty, 0);
    const cost = lines.reduce((s, l) => s + Number(l.inv.cost || 0) * l.qty, 0);
    // Only staff above biller level may discount; a biller sells at list price.
    const canDiscount = req.user.role !== "biller";
    const discount = canDiscount ? Math.min(Math.max(0, Number(b.discount) || 0), subtotal) : 0;
    const total = subtotal - discount;

    const mode = ["Paid", "Partial", "Pending"].includes(b.mode) ? b.mode : "Paid";
    const amountPaid = mode === "Paid" ? total : mode === "Partial" ? Math.min(total, Math.max(0, Number(b.amountPaid) || 0)) : 0;
    const ship = b.delivery === "ship";
    const sellerType = req.user.role === "biller" ? (req.user.sellerType || "Staff") : (b.soldByType || "Staff");
    const soldBy = req.user.role === "biller" ? req.user.name : (b.soldBy || req.user.name);
    const items = lines.map((l) => ({ id: l.inv.id, name: l.inv.name, qty: l.qty, price: Number(l.inv.price) }));
    const orderNo = "INV-" + Math.floor(10000 + Math.random() * 90000);

    const { rows } = await client.query(
      `INSERT INTO orders
         (order_no, customer, phone, customer_email, product, qty, sell, cost, courier, status,
          amount_paid, due_date, method, date, billed_by, city, channel, sold_by, sold_by_type, items, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,(now() AT TIME ZONE 'Asia/Karachi')::date,$14,$15,$16,$17,$18,$19,'manual')
       RETURNING *`,
      [
        orderNo, customer, phone, email || null,
        lines.map((l) => `${l.inv.name} x${l.qty}`).join(", "),
        lines.reduce((s, l) => s + l.qty, 0), total, cost,
        ship ? null : "In-store", ship ? "Pending" : "Delivered",
        amountPaid, amountPaid < total ? (b.dueDate || null) : null,
        String(b.method || "Cash"), req.user.name, b.city ? String(b.city) : null,
        ship ? "Website / Ship" : "Walk-in / POS", soldBy, sellerType, JSON.stringify(items),
      ]
    );

    const changed = [];
    for (const l of lines) {
      const { rows: after } = await client.query(
        "UPDATE inventory SET quantity = quantity - $1, updated_at = now() WHERE id = $2 RETURNING *",
        [l.qty, l.inv.id]
      );
      changed.push({ before: l.inv, after: after[0] });
    }
    await client.query("COMMIT");

    // History + website stock only after the bill is safely saved.
    await logCreate({
      resource: "orders", recordId: rows[0].id,
      recordLabel: `${rows[0].order_no} — ${rows[0].customer}`, row: rows[0], user: req.user,
    });
    for (const c of changed) {
      await logChanges({
        resource: "inventory", recordId: c.after.id, recordLabel: c.after.name,
        before: c.before, after: c.after, user: req.user, columns: ["quantity"],
      });
      pushStockSafe(c.after);
    }

    try { require("../services/customerNotify").onNewOrder(rows[0]); } catch (e) { console.error("notify:", e.message); }
    const order = scrubForRole(req.user, "orders", rows[0]);
    if (!isManagerOrAbove(req.user)) delete order.cost;
    res.status(201).json({ order, items, subtotal, discount, total });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* already rolled back */ }
    console.error("bill create failed:", err);
    res.status(500).json({ error: "Bill save nahi hua — dobara koshish karein" });
  } finally {
    client.release();
  }
});

module.exports = router;
