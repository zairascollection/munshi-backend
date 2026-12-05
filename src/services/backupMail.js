// Emails the database backup to the owner every night, so a lost Railway
// account or a bad deploy never means a lost business.
//
// Uses Resend's HTTP API (no extra package). Until a domain is verified,
// Resend only delivers to the e-mail the Resend account was created with
// — which is exactly what a backup to yourself needs.
//
// Env vars:
//   RESEND_API_KEY   — from resend.com > API Keys
//   BACKUP_EMAIL     — where to send (the same address the Resend account uses)
//   BACKUP_FROM      — optional; defaults to "Munshi Backup <onboarding@resend.dev>"
const zlib = require("zlib");
const pool = require("../db/pool");

const MAX_BYTES = 30 * 1024 * 1024; // stay well under typical e-mail limits
const KARACHI_OFFSET_MS = 5 * 60 * 60 * 1000;

const configured = () => Boolean(process.env.RESEND_API_KEY && process.env.BACKUP_EMAIL);

// Karachi calendar parts, whatever timezone the server runs in.
function karachiNow(now = Date.now()) {
  const d = new Date(now + KARACHI_OFFSET_MS);
  return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours(), weekday: d.getUTCDay() };
}

async function record({ day, kind, trigger, ok, bytes, error }) {
  try {
    await pool.query(
      "INSERT INTO backup_runs (day, kind, trigger, ok, bytes, error) VALUES ($1,$2,$3,$4,$5,$6)",
      [day, kind, trigger, ok, bytes || null, error ? String(error).slice(0, 400) : null]
    );
  } catch (err) {
    console.error("[backup-mail] could not log run:", err.message);
  }
}

// full = with photos (sent gzip-compressed); otherwise the light text-only file.
async function sendBackupEmail({ full = false, trigger = "manual" } = {}) {
  const { day } = karachiNow();
  const kind = full ? "full" : "light";
  if (!configured()) {
    const error = "RESEND_API_KEY ya BACKUP_EMAIL set nahi hai";
    await record({ day, kind, trigger, ok: false, error });
    return { ok: false, error };
  }
  try {
    const { buildBackup } = require("../routes/backup");
    const backup = await buildBackup({ includeImages: full });
    const json = Buffer.from(JSON.stringify(backup));
    const file = full ? zlib.gzipSync(json) : json;
    if (file.length > MAX_BYTES) {
      throw new Error(`Backup bohat bari hai (${Math.round(file.length / 1048576)} MB) — email nahi ho sakti. Settings se haath se download karein.`);
    }
    const filename = `munshi-backup-${day}${full ? "-full.json.gz" : "-light.json"}`;
    const rows = Object.values(backup.counts || {}).reduce((t, c) => t + c, 0);

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.BACKUP_FROM || "Munshi Backup <onboarding@resend.dev>",
        to: [process.env.BACKUP_EMAIL],
        subject: `Munshi backup — ${day}${full ? " (poora, photos ke saath)" : ""}`,
        text:
          `Zaira's Collection ka ${full ? "poora" : "halka (bina photos)"} backup.\n` +
          `Tareekh: ${day}\nTotal records: ${rows}\n\n` +
          `Isay delete na karein — kisi bhi din zaroorat par Munshi ki Settings > Backup se restore ho jata hai.` +
          (full ? "\n\nYe file .gz hai: pehle unzip karein (7-Zip / WinRAR), phir andar ki .json restore mein daalein." : "") +
          `\nIs email ko private rakhein: ismein customers ke naam aur number hain.`,
        attachments: [{ filename, content: file.toString("base64") }],
      }),
    });
    if (!res.ok) {
      let msg = `Resend ne mana kar diya (${res.status})`;
      try { const j = await res.json(); if (j && j.message) msg = `${msg}: ${j.message}`; } catch { /* no body */ }
      throw new Error(msg);
    }
    await record({ day, kind, trigger, ok: true, bytes: file.length });
    return { ok: true, kind, bytes: file.length, to: process.env.BACKUP_EMAIL };
  } catch (err) {
    console.error("[backup-mail] failed:", err.message);
    await record({ day, kind, trigger, ok: false, error: err.message });
    return { ok: false, error: err.message };
  }
}

async function status() {
  const { rows } = await pool.query(
    `SELECT day, kind, trigger, ok, bytes, error, created_at FROM backup_runs ORDER BY created_at DESC LIMIT 10`
  );
  const lastOk = rows.find((r) => r.ok) || null;
  return { configured: configured(), to: configured() ? process.env.BACKUP_EMAIL : null, lastOk, recent: rows };
}

// Runs every 10 minutes. From 2 am Karachi time it makes sure today has
// one successful scheduled backup (full on Sundays, light otherwise). If
// the server was asleep at 2 am it simply does it on the next tick; a
// failed attempt is retried after an hour, not in a loop.
let timer = null;
function startScheduler() {
  if (timer) return;
  const tick = async () => {
    try {
      if (!configured()) return;
      const { day, hour, weekday } = karachiNow();
      if (hour < 2) return;
      const { rows } = await pool.query(
        "SELECT ok, created_at FROM backup_runs WHERE day = $1 AND trigger = 'scheduled' ORDER BY created_at DESC",
        [day]
      );
      if (rows.some((r) => r.ok)) return;
      if (rows[0] && Date.now() - new Date(rows[0].created_at).getTime() < 60 * 60 * 1000) return;
      await sendBackupEmail({ full: weekday === 0, trigger: "scheduled" });
    } catch (err) {
      console.error("[backup-mail] scheduler tick failed:", err.message);
    }
  };
  timer = setInterval(tick, 10 * 60 * 1000);
  timer.unref && timer.unref();
  const first = setTimeout(tick, 60 * 1000); // first check a minute after boot
  first.unref && first.unref();
}

module.exports = { configured, sendBackupEmail, status, startScheduler, karachiNow };
