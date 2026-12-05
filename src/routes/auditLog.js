const express = require("express");
const pool = require("../db/pool");
const { requireAuth, requireResourceAccess } = require("../middleware/auth");

const router = express.Router();

// ---------------------------------------------------------------
// Change history.
//
// Covers three kinds of entry: a field edit (old -> new), an "Added" line
// when a record is created, and a "Deleted" line carrying a summary of
// what the record held. The last one matters most — it is the only record
// that a thing ever existed.
//
// Inventory entries carry the product photo so the owner can recognise the
// item at a glance rather than decoding a SKU.
// ---------------------------------------------------------------
router.get("/", requireAuth, requireResourceAccess("audit_log"), async (req, res) => {
  const { resource, changedBy, action, limit } = req.query;
  const clauses = [];
  const values = [];

  if (resource) { values.push(resource); clauses.push(`a.resource = $${values.length}`); }
  if (changedBy) { values.push(`%${changedBy}%`); clauses.push(`a.changed_by ILIKE $${values.length}`); }
  // "Added" / "Deleted" live in the field column; anything else is an edit.
  if (action === "added") clauses.push(`a.field = 'Added'`);
  if (action === "deleted") clauses.push(`a.field = 'Deleted'`);
  if (action === "edited") clauses.push(`a.field NOT IN ('Added', 'Deleted')`);

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  values.push(Math.min(Number(limit) || 200, 1000));

  const { rows } = await pool.query(
    `SELECT a.*,
            CASE WHEN a.resource = 'inventory' AND inv.image IS NOT NULL
                 THEN '/inventory/' || inv.id::text || '/image?v=' || EXTRACT(EPOCH FROM inv.updated_at)::bigint::text
                 ELSE NULL END AS image_url
       FROM audit_log a
       LEFT JOIN inventory inv
              ON a.resource = 'inventory' AND inv.id = a.record_id
       ${where}
      ORDER BY a.changed_at DESC
      LIMIT $${values.length}`,
    values
  );
  res.json(rows);
});

// The distinct people who have made changes, for the filter dropdown.
router.get("/people", requireAuth, requireResourceAccess("audit_log"), async (req, res) => {
  const { rows } = await pool.query(
    "SELECT DISTINCT changed_by FROM audit_log ORDER BY changed_by"
  );
  res.json(rows.map((r) => r.changed_by).filter(Boolean));
});

// ---------------------------------------------------------------
// Undo a single edit. Only plain field edits on the tables listed here,
// only when the field still holds the value that edit wrote (so a later
// change is never silently overwritten), and the undo is itself logged.
// ---------------------------------------------------------------
const UNDO_TABLES = {
  inventory: "inventory", orders: "orders", employees: "employees", affiliates: "affiliates",
  accounts: "accounts", ad_spend: "ad_spend", expenses: "expenses", suppliers: "suppliers",
};
const NEVER_UNDO = new Set(["id", "created_at", "updated_at", "image", "items"]);
const sameValue = (a, b) => {
  const x = String(a ?? "").trim(), y = String(b ?? "").trim();
  if (x === y) return true;
  const nx = Number(x), ny = Number(y);
  return x !== "" && y !== "" && Number.isFinite(nx) && Number.isFinite(ny) && nx === ny;
};

router.post("/:id/undo", requireAuth, requireResourceAccess("audit_log"), async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM audit_log WHERE id = $1", [req.params.id]);
    const e = rows[0];
    if (!e) return res.status(404).json({ error: "Ye entry nahi mili" });
    const table = UNDO_TABLES[e.resource];
    if (!table || ["Added", "Deleted", "Undo"].includes(e.field) || NEVER_UNDO.has(e.field)) {
      return res.status(400).json({ error: "Is entry ko undo nahi kiya ja sakta" });
    }
    if (String(e.old_value || "").length >= 290 || String(e.new_value || "").length >= 290) {
      return res.status(400).json({ error: "Ye value bohat lambi hai, undo nahi ho sakta" });
    }
    const { rows: col } = await pool.query(
      "SELECT data_type FROM information_schema.columns WHERE table_name = $1 AND column_name = $2", [table, e.field]);
    if (!col[0] || ["jsonb", "json", "bytea", "ARRAY"].includes(col[0].data_type)) {
      return res.status(400).json({ error: "Is field ko undo nahi kiya ja sakta" });
    }
    // e.field was just matched against information_schema, so it is a real column name.
    const { rows: cur } = await pool.query(`SELECT ${JSON.stringify(e.field)}::text AS v FROM ${table} WHERE id = $1`, [e.record_id]);
    if (!cur[0]) return res.status(404).json({ error: "Wo record ab maujood nahi" });
    if (!sameValue(cur[0].v, e.new_value)) {
      return res.status(409).json({ error: `Is ke baad ye dobara badla ja chuka hai (ab: ${cur[0].v ?? "khali"}). Pehle wali tabdeeli undo karein.` });
    }
    const restored = e.old_value === "" ? null : e.old_value;
    await pool.query(`UPDATE ${table} SET ${JSON.stringify(e.field)} = $1 WHERE id = $2`, [restored, e.record_id]);
    await pool.query(
      `INSERT INTO audit_log (resource, record_id, record_label, field, old_value, new_value, changed_by, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [e.resource, e.record_id, e.record_label, e.field, e.new_value, e.old_value,
       `${req.user.name} (${req.user.email})`, "Undo (purani value wapis)"]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("Undo failed:", err);
    res.status(400).json({ error: "Undo nahi ho saka", detail: err.message });
  }
});

module.exports = router;
