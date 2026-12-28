// Web Push so a pop-up reaches the phone even when Munshi is closed.
// The push carries no text (no encryption needed): the phone's service
// worker shows a generic "Munshi: nayi notification" and tapping it opens
// the app. VAPID keys are made once and kept in the settings table.
const crypto = require("crypto");
const pool = require("../db/pool");

let keys = null;
const b64u = (b) => Buffer.from(b).toString("base64url");

async function getKeys() {
  if (keys) return keys;
  const { rows } = await pool.query("SELECT value FROM settings WHERE key = 'vapid_keys'");
  if (rows[0]) { try { keys = JSON.parse(rows[0].value); return keys; } catch { /* regenerate */ } }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pub = publicKey.export({ format: "jwk" });
  const pubRaw = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, "base64url"), Buffer.from(pub.y, "base64url")]);
  keys = { publicKey: b64u(pubRaw), privateJwk: privateKey.export({ format: "jwk" }) };
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('vapid_keys', $1) ON CONFLICT (key) DO NOTHING`, [JSON.stringify(keys)]);
  const { rows: again } = await pool.query("SELECT value FROM settings WHERE key = 'vapid_keys'");
  keys = JSON.parse(again[0].value);
  return keys;
}

function vapidJwt(endpoint, k, now = Date.now()) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: process.env.VAPID_SUBJECT || "mailto:admin@munshi.app" }));
  const key = crypto.createPrivateKey({ key: k.privateJwk, format: "jwk" });
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${b64u(sig)}`;
}

async function sendOne(sub, k) {
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: { Authorization: `vapid t=${vapidJwt(sub.endpoint, k)}, k=${k.publicKey}`, TTL: "86400", Urgency: "high", "Content-Length": "0" },
  });
  if (res.status === 404 || res.status === 410) {
    await pool.query("DELETE FROM push_subscriptions WHERE id = $1", [sub.id]).catch(() => {});
    return false;
  }
  return res.ok;
}

async function sendToUsers(userIds) {
  try {
    if (!userIds.length) return 0;
    const k = await getKeys();
    const { rows } = await pool.query("SELECT * FROM push_subscriptions WHERE user_id = ANY($1::uuid[])", [userIds]);
    let sent = 0;
    for (const s of rows) { try { if (await sendOne(s, k)) sent += 1; } catch (err) { console.error("[push]", err.message); } }
    return sent;
  } catch (err) { console.error("[push] failed:", err.message); return 0; }
}

// Everyone who should see a board post (the poster is left out).
async function notifyBoardPost(post, posterId) {
  let ids = [];
  if (post.assignee_id) ids = [post.assignee_id];
  else {
    const { rows } = await pool.query(
      post.audience === "all" ? "SELECT id FROM users" : "SELECT id FROM users WHERE role = $1 OR role IN ('owner','manager')",
      post.audience === "all" ? [] : [post.audience]);
    ids = rows.map((r) => r.id);
  }
  return sendToUsers(ids.filter((id) => String(id) !== String(posterId)));
}

// Every 5 minutes: meetings starting in 10-15 min, and (from 6 pm) people
// who have not written today's report. Each is sent once.
const done = new Set();
let timer = null;
function startScheduler() {
  if (timer) return;
  const tick = async () => {
    try {
      const { karachiNow } = require("./backupMail");
      const { day, hour } = karachiNow();
      for (const k of done) if (!k.includes(day) && !k.startsWith("m:")) done.delete(k);
      const { rows: meets } = await pool.query(
        `SELECT id, audience FROM board_posts WHERE kind = 'meeting' AND status = 'open'
          AND event_at BETWEEN now() + interval '8 minutes' AND now() + interval '16 minutes'`);
      for (const m of meets) {
        if (done.has(`m:${m.id}`)) continue;
        done.add(`m:${m.id}`);
        const { rows } = await pool.query(m.audience === "all" ? "SELECT id FROM users" : "SELECT id FROM users WHERE role = $1 OR role IN ('owner','manager')", m.audience === "all" ? [] : [m.audience]);
        await sendToUsers(rows.map((r) => r.id));
      }
      if (hour >= 18 && !done.has(`r:${day}`)) {
        done.add(`r:${day}`);
        const { rows } = await pool.query(
          `SELECT u.id FROM users u WHERE u.role <> 'owner'
             AND NOT EXISTS (SELECT 1 FROM daily_reports d WHERE d.user_id = u.id AND d.day = $1)`, [day]);
        await sendToUsers(rows.map((r) => r.id));
      }
    } catch (err) { console.error("[push] scheduler:", err.message); }
  };
  timer = setInterval(tick, 5 * 60 * 1000);
}

module.exports = { getKeys, vapidJwt, sendToUsers, notifyBoardPost, startScheduler };
