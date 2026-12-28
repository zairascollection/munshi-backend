// Moves photos out of the database to Cloudinary. Owner only.
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isOwner } = require("../utils/permissions");
const cloud = require("../services/cloudinary");

const router = express.Router();
router.use(requireAuth);
router.use((req, res, next) => (isOwner(req.user) ? next() : res.status(403).json({ error: "Sirf owner" })));

const TABLES = [["inventory", "image"], ["employees", "image"]];

router.get("/status", async (req, res) => {
  const out = { configured: cloud.configured(), tables: {} };
  for (const [t, c] of TABLES) {
    const { rows } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE ${c} LIKE 'data:%')::int AS in_db, COUNT(*) FILTER (WHERE ${c} LIKE 'http%')::int AS on_cloud FROM ${t}`);
    out.tables[t] = rows[0];
  }
  res.json(out);
});

// POST /media/migrate — uploads up to 8 photos per call; the original stays
// in the database until Cloudinary has confirmed the upload.
router.post("/migrate", async (req, res) => {
  if (!cloud.configured()) return res.status(400).json({ error: "Pehle Railway mein Cloudinary ki 3 values daalein" });
  let moved = 0, failed = 0, lastError = null;
  for (const [t, c] of TABLES) {
    if (moved + failed >= 8) break;
    const { rows } = await pool.query(`SELECT id, ${c} AS img FROM ${t} WHERE ${c} LIKE 'data:%' LIMIT $1`, [8 - moved - failed]);
    for (const r of rows) {
      try {
        const url = await cloud.upload(r.img, `munshi/${t}`);
        await pool.query(`UPDATE ${t} SET ${c} = $1 WHERE id = $2 AND ${c} = $3`, [url, r.id, r.img]);
        moved += 1;
      } catch (err) { failed += 1; lastError = err.message; }
    }
  }
  const left = {};
  for (const [t, c] of TABLES) left[t] = (await pool.query(`SELECT COUNT(*)::int AS n FROM ${t} WHERE ${c} LIKE 'data:%'`)).rows[0].n;
  res.json({ moved, failed, lastError, left });
});

module.exports = router;
