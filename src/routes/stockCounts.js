// Physical stock count: snapshot what the app says is on the shelf, type in
// what is really there, see the gaps and what they cost. Owner and manager.
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isManagerOrAbove } = require("../utils/permissions");
const { logChanges } = require("../utils/auditLog");
const { karachiNow } = require("../services/backupMail");

const router = express.Router();
router.use(requireAuth);
router.use((req, res, next) => (isManagerOrAbove(req.user) ? next() : res.status(403).json({ error: "Sirf owner ya manager" })));

const n = (v) => Number(v) || 0;

router.get("/", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.*, (SELECT COUNT(*)::int FROM stock_count_lines l WHERE l.count_id = c.id) AS items,
            (SELECT COUNT(*)::int FROM stock_count_lines l WHERE l.count_id = c.id AND l.counted IS NOT NULL) AS counted_items,
            (SELECT COALESCE(SUM((l.counted - l.expected) * l.price),0) FROM stock_count_lines l WHERE l.count_id = c.id AND l.counted IS NOT NULL) AS gap_value
       FROM stock_counts c ORDER BY c.created_at DESC LIMIT 30`);
  res.json(rows.map((r) => ({ ...r, gap_value: n(r.gap_value) })));
});

// POST /stock-counts — start a count (snapshot of current stock).
router.post("/", async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "INSERT INTO stock_counts (day, note, created_by) VALUES ($1,$2,$3) RETURNING *",
      [karachiNow().day, String((req.body && req.body.note) || "").slice(0, 200) || null, req.user.name]);
    await client.query(
      `INSERT INTO stock_count_lines (count_id, inventory_id, name, sku, price, expected)
       SELECT $1, id, name, sku, price, quantity FROM inventory`, [rows[0].id]);
    await client.query("COMMIT");
    res.status(201).json(rows[0]);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    res.status(500).json({ error: err.message });
  } finally { client.release(); }
});

router.get("/:id", async (req, res) => {
  const { rows: c } = await pool.query("SELECT * FROM stock_counts WHERE id = $1", [req.params.id]);
  if (!c[0]) return res.status(404).json({ error: "Count nahi mili" });
  const { rows } = await pool.query("SELECT inventory_id, name, sku, price, expected, counted FROM stock_count_lines WHERE count_id = $1 ORDER BY name", [req.params.id]);
  res.json({ ...c[0], lines: rows.map((l) => ({ ...l, price: n(l.price), expected: n(l.expected), counted: l.counted === null ? null : n(l.counted) })) });
});

// PUT /stock-counts/:id/lines { lines: [{ inventory_id, counted }] } — save typed counts.
router.put("/:id/lines", async (req, res) => {
  const lines = Array.isArray(req.body && req.body.lines) ? req.body.lines : [];
  const { rows: c } = await pool.query("SELECT status FROM stock_counts WHERE id = $1", [req.params.id]);
  if (!c[0]) return res.status(404).json({ error: "Count nahi mili" });
  if (c[0].status === "done") return res.status(400).json({ error: "Ye count khatam ho chuki hai" });
  for (const l of lines) {
    const counted = l.counted === "" || l.counted === null || l.counted === undefined ? null : Math.max(0, n(l.counted));
    await pool.query("UPDATE stock_count_lines SET counted = $1 WHERE count_id = $2 AND inventory_id = $3", [counted, req.params.id, l.inventory_id]);
  }
  res.json({ ok: true });
});

// POST /stock-counts/:id/finish { apply: true|false } — close it; optionally
// set the app's stock to the counted numbers (each change goes in History).
router.post("/:id/finish", async (req, res) => {
  const { rows: c } = await pool.query("SELECT * FROM stock_counts WHERE id = $1", [req.params.id]);
  if (!c[0]) return res.status(404).json({ error: "Count nahi mili" });
  if (c[0].status === "done") return res.status(400).json({ error: "Ye count pehle hi khatam hai" });
  let changed = 0;
  if (req.body && req.body.apply) {
    const { rows } = await pool.query(
      `SELECT l.inventory_id, l.counted, i.quantity AS current FROM stock_count_lines l JOIN inventory i ON i.id = l.inventory_id
        WHERE l.count_id = $1 AND l.counted IS NOT NULL AND l.counted <> i.quantity`, [req.params.id]);
    for (const r of rows) {
      const { rows: before } = await pool.query("SELECT * FROM inventory WHERE id = $1", [r.inventory_id]);
      const { rows: after } = await pool.query("UPDATE inventory SET quantity = $1, updated_at = now() WHERE id = $2 RETURNING *", [r.counted, r.inventory_id]);
      try {
        await logChanges({ resource: "inventory", recordId: r.inventory_id, recordLabel: after[0].name, before: before[0], after: after[0], user: req.user, columns: ["quantity"] });
      } catch (e) { console.error("count audit:", e.message); }
      changed += 1;
    }
  }
  await pool.query("UPDATE stock_counts SET status = 'done', applied = $2, finished_at = now() WHERE id = $1", [req.params.id, Boolean(req.body && req.body.apply)]);
  res.json({ ok: true, changed });
});

router.delete("/:id", async (req, res) => {
  await pool.query("DELETE FROM stock_counts WHERE id = $1 AND status = 'open'", [req.params.id]);
  res.json({ ok: true });
});

module.exports = router;
