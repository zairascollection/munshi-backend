// Self check-in / check-out with the phone's fingerprint (or face / screen
// lock). Everyone can punch themselves; owner and manager see everyone.
const express = require("express");
const pool = require("../db/pool");
const { requireAuth } = require("../middleware/auth");
const { isManagerOrAbove } = require("../utils/permissions");
const wa = require("../services/webauthn");
const { karachiNow } = require("../services/backupMail");

const router = express.Router();
router.use(requireAuth);

const originOf = (req) => req.headers.origin || "";
const allowedOrigin = (origin) => {
  if (!origin) return false;
  const list = process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(",").map((o) => o.trim()) : null;
  return !list || list.includes(origin);
};

async function requireFingerprintSetting() {
  const { rows } = await pool.query("SELECT value FROM settings WHERE key = 'punch_require_fingerprint'");
  return rows[0] && String(rows[0].value) === "1";
}

// GET /punch/me — today's punches, whether a fingerprint is registered.
router.get("/me", async (req, res) => {
  try {
    const { day } = karachiNow();
    const [{ rows: punches }, { rows: creds }] = await Promise.all([
      pool.query("SELECT kind, at, method FROM attendance_punches WHERE user_id = $1 AND day = $2 ORDER BY at", [req.user.id, day]),
      pool.query("SELECT credential_id, label, created_at FROM webauthn_credentials WHERE user_id = $1", [req.user.id]),
    ]);
    const last = punches[punches.length - 1];
    res.json({ day, punches, next: !last || last.kind === "out" ? "in" : "out", fingerprints: creds, requireFingerprint: await requireFingerprintSetting() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /punch/register-options, POST /punch/register — enrol this phone's fingerprint.
router.post("/register-options", async (req, res) => {
  const origin = originOf(req);
  if (!allowedOrigin(origin)) return res.status(400).json({ error: "Website ka pata nahi mila" });
  const { rows } = await pool.query("SELECT credential_id FROM webauthn_credentials WHERE user_id = $1", [req.user.id]);
  res.json(wa.registrationOptions(req.user, origin, rows.map((r) => r.credential_id)));
});
router.post("/register", async (req, res) => {
  try {
    const origin = originOf(req);
    if (!allowedOrigin(origin)) throw new Error("Website ka pata nahi mila");
    const { credentialId, jwk } = wa.verifyRegistration(req.user, origin, req.body || {});
    await pool.query(
      `INSERT INTO webauthn_credentials (user_id, credential_id, public_key, label) VALUES ($1,$2,$3,$4)
       ON CONFLICT (credential_id) DO NOTHING`,
      [req.user.id, credentialId, JSON.stringify(jwk), String((req.body && req.body.label) || "Phone").slice(0, 40)]);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ error: err.message }); }
});
router.delete("/fingerprints", async (req, res) => {
  await pool.query("DELETE FROM webauthn_credentials WHERE user_id = $1", [req.user.id]);
  res.json({ ok: true });
});

// POST /punch/options — challenge for the scan.
router.post("/options", async (req, res) => {
  const origin = originOf(req);
  if (!allowedOrigin(origin)) return res.status(400).json({ error: "Website ka pata nahi mila" });
  const { rows } = await pool.query("SELECT credential_id FROM webauthn_credentials WHERE user_id = $1", [req.user.id]);
  if (!rows.length) return res.status(409).json({ error: "Pehle is phone ka fingerprint register karein", needRegister: true });
  res.json(wa.authOptions(req.user, origin, rows.map((r) => r.credential_id)));
});

// POST /punch — { assertion } for a fingerprint punch, or { manual: true } if allowed.
// The server decides in/out (alternates through the day) and stamps the time.
router.post("/", async (req, res) => {
  try {
    const body = req.body || {};
    let method = "manual";
    if (body.assertion) {
      const origin = originOf(req);
      if (!allowedOrigin(origin)) throw new Error("Website ka pata nahi mila");
      const { rows } = await pool.query("SELECT * FROM webauthn_credentials WHERE user_id = $1 AND credential_id = $2", [req.user.id, body.assertion.id]);
      if (!rows[0]) throw new Error("Ye fingerprint aap ke naam par register nahi");
      const counter = wa.verifyAssertion(req.user, origin, body.assertion, rows[0]);
      await pool.query("UPDATE webauthn_credentials SET counter = $1 WHERE id = $2", [counter, rows[0].id]);
      method = "fingerprint";
    } else if (body.manual) {
      if (await requireFingerprintSetting()) throw new Error("Owner ne fingerprint zaroori kiya hua hai");
    } else {
      throw new Error("Fingerprint scan chahiye");
    }
    const { day } = karachiNow();
    const { rows: last } = await pool.query("SELECT kind, at FROM attendance_punches WHERE user_id = $1 AND day = $2 ORDER BY at DESC LIMIT 1", [req.user.id, day]);
    if (last[0] && Date.now() - new Date(last[0].at).getTime() < 60 * 1000) throw new Error("Abhi abhi punch ho chuka hai, 1 minute baad dobara karein");
    const kind = !last[0] || last[0].kind === "out" ? "in" : "out";
    const { rows } = await pool.query(
      `INSERT INTO attendance_punches (user_id, user_name, role, kind, day, method) VALUES ($1,$2,$3,$4,$5,$6) RETURNING kind, at, method`,
      [req.user.id, req.user.name, req.user.role, kind, day, method]);
    res.status(201).json(rows[0]);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// GET /punch/day?day=YYYY-MM-DD — everyone's punches (owner and manager).
router.get("/day", async (req, res) => {
  if (!isManagerOrAbove(req.user)) return res.status(403).json({ error: "Sirf owner ya manager" });
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.day || "") ? req.query.day : karachiNow().day;
  const { rows } = await pool.query(
    "SELECT user_id, user_name, role, kind, at, method FROM attendance_punches WHERE day = $1 ORDER BY user_name, at", [day]);
  const { rows: users } = await pool.query("SELECT id, name, role FROM users WHERE role <> 'owner' ORDER BY name");
  const people = users.map((u) => {
    const p = rows.filter((r) => String(r.user_id) === String(u.id));
    let mins = 0, openAt = null;
    p.forEach((x) => { if (x.kind === "in") openAt = new Date(x.at); else if (openAt) { mins += (new Date(x.at) - openAt) / 60000; openAt = null; } });
    return { id: u.id, name: u.name, role: u.role, punches: p, minutes: Math.round(mins), stillIn: Boolean(openAt),
             firstIn: (p.find((x) => x.kind === "in") || {}).at || null, lastOut: ([...p].reverse().find((x) => x.kind === "out") || {}).at || null };
  });
  res.json({ day, people });
});

module.exports = router;
