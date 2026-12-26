// Editable WhatsApp message formats. Everyone can read them (the buttons
// need them); owner and manager can change them. Stored as one JSON value
// in settings, merged over the built-in defaults so a missing one is never
// blank.
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isManagerOrAbove } = require("../utils/permissions");

const router = express.Router();
router.use(requireAuth);

// Placeholders: {naam} {order} {item} {amount} {baqaya} {courier} {tracking} {link} {dukan}
const DEFAULTS = {
  confirm: "Assalam o Alaikum {naam},\nAap ka order {order} ({item}) Rs {amount} ka hai. Kya aap confirm karte hain? Apna address aur number bhi check kar lein.\n\n— {dukan}",
  shipped: "Assalam o Alaikum {naam},\nAap ka order {order} ({item}) dispatch ho gaya hai.\nCourier: {courier}\nTracking: {tracking}\nStatus dekhein: {link}\n\n— {dukan}",
  delivered: "Assalam o Alaikum {naam},\nAap ka order {order} deliver ho gaya. Shukriya! Pasand aaye to hamein zaroor batayein.\n\n— {dukan}",
  payment: "Assalam o Alaikum {naam},\nAap ke order {order} ka Rs {baqaya} baqi hai. Meherbani kar ke jaldi ada kar dein. Shukriya!\n\n— {dukan}",
  returned: "Assalam o Alaikum {naam},\nAap ka order {order} wapis aa gaya hai. Koi masla ho to bata dein, hum madad ke liye hazir hain.\n\n— {dukan}",
  thanks: "Assalam o Alaikum {naam},\nKhareedari ka shukriya! Aap ke saath kaam karke khushi hui. Dobara zaroor aaiyega.\n\n— {dukan}",
  newcollection: "Assalam o Alaikum {naam}!\n{dukan} mein naya collection aa gaya hai. Dekhne ke liye reply karein. Shukriya!",
  sale: "Assalam o Alaikum {naam}!\n{dukan} mein sale lag gayi hai. Limited stock, jaldi order karein. Details ke liye reply karein.",
};

async function load() {
  const { rows } = await pool.query("SELECT value FROM settings WHERE key = 'wa_templates'");
  let saved = {};
  try { saved = rows[0] ? JSON.parse(rows[0].value) || {} : {}; } catch { saved = {}; }
  const out = { ...DEFAULTS };
  Object.keys(DEFAULTS).forEach((k) => { if (typeof saved[k] === "string" && saved[k].trim()) out[k] = saved[k]; });
  return out;
}

router.get("/", async (req, res) => {
  try { res.json({ templates: await load(), defaults: DEFAULTS }); }
  catch (err) { res.status(500).json({ error: "Templates load nahi huay", detail: err.message }); }
});

// PUT /wa-templates { templates: { confirm: "...", ... } } — empty text resets that one.
router.put("/", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf manager ya owner" });
  try {
    const incoming = (req.body || {}).templates || {};
    const current = await load();
    const next = {};
    Object.keys(DEFAULTS).forEach((k) => {
      const v = typeof incoming[k] === "string" ? incoming[k].slice(0, 1500) : current[k];
      next[k] = v.trim() ? v : DEFAULTS[k];
    });
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('wa_templates', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify(next)]
    );
    res.json({ templates: next, defaults: DEFAULTS });
  } catch (err) {
    res.status(500).json({ error: "Save nahi hua", detail: err.message });
  }
});

module.exports = router;
