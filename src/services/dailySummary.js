// "Aaj ka khulasa": one short report of the day — sales, profit, returns,
// udhaar, low stock — shown on the Dashboard and e-mailed at 9 pm Karachi
// time (uses the same Resend setup as the backup e-mail).
const pool = require("../db/pool");
const { karachiNow } = require("./backupMail");

const n = (v) => Number(v) || 0;
const rs = (v) => "Rs " + Math.round(n(v)).toLocaleString("en-PK");

async function buildSummary(day = karachiNow().day) {
  const { rows: o } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE status <> 'Returned')::int AS orders,
            COALESCE(SUM(sell)  FILTER (WHERE status <> 'Returned'), 0) AS sales,
            COALESCE(SUM(cost)  FILTER (WHERE status <> 'Returned'), 0) AS cost
       FROM orders WHERE date = $1`, [day]);
  const { rows: ret } = await pool.query(
    "SELECT COUNT(*)::int AS c FROM orders WHERE status = 'Returned' AND returned_at = $1", [day]);
  const { rows: open } = await pool.query(
    "SELECT COUNT(*)::int AS c FROM orders WHERE status IN ('Pending','Shipped')");
  const { rows: ud } = await pool.query(
    `SELECT COALESCE(SUM(GREATEST(sell - amount_paid, 0)), 0) AS due, COUNT(*)::int AS bills
       FROM orders WHERE status <> 'Returned' AND sell > amount_paid`);
  const { rows: low } = await pool.query(
    `SELECT name, quantity, reorder FROM inventory
      WHERE COALESCE(alert_enabled, false) AND quantity <= reorder
      ORDER BY quantity ASC LIMIT 10`);
  const { rows: top } = await pool.query(
    `SELECT product, SUM(qty)::int AS units FROM orders
      WHERE date = $1 AND status <> 'Returned' AND COALESCE(product,'') <> ''
      GROUP BY product ORDER BY units DESC LIMIT 3`, [day]);
  // Who did what today, and who has not filed their daily report.
  const { rows: team } = await pool.query(
    `SELECT u.name, u.role,
            (SELECT COUNT(*) FROM orders o WHERE o.billed_by = u.name AND o.date = $1 AND o.status <> 'Returned')::int AS bills,
            (SELECT COALESCE(SUM(o.sell),0) FROM orders o WHERE o.billed_by = u.name AND o.date = $1 AND o.status <> 'Returned') AS sales,
            EXISTS (SELECT 1 FROM daily_reports d WHERE d.user_id = u.id AND d.day = $1) AS reported
       FROM users u WHERE u.role <> 'owner' ORDER BY u.name`, [day]).catch(() => ({ rows: [] }));
  const sales = n(o[0].sales), cost = n(o[0].cost);
  let alertLines = [];
  try {
    const al = await require("./alertsCenter").buildAlerts();
    alertLines = al.filter((x) => x.level !== "info").map((x) => `${x.title}: ${x.detail}`);
  } catch (err) { console.error("[summary] alerts:", err.message); }
  return {
    alertLines,
    day, orders: o[0].orders, sales, profit: sales - cost,
    returnsToday: ret[0].c, openOrders: open[0].c,
    udhaar: n(ud[0].due), udhaarBills: ud[0].bills,
    lowStock: low.map((r) => ({ name: r.name, quantity: n(r.quantity), reorder: n(r.reorder) })),
    top: top.map((r) => ({ product: r.product, units: r.units })),
    team: team.map((t) => ({ name: t.name, role: t.role, bills: t.bills, sales: n(t.sales), reported: t.reported })),
  };
}

function summaryText(s) {
  const lines = [
    `Zaira's Collection — aaj ka khulasa (${s.day})`,
    "",
    `Orders: ${s.orders}`,
    `Sale: ${rs(s.sales)}`,
    `Munafa (kaagaz par, delivery nikalne se pehle): ${rs(s.profit)}`,
    `Aaj wapis aaye: ${s.returnsToday}`,
    `Abhi pending / raaste mein: ${s.openOrders} orders`,
    `Udhaar baqi: ${rs(s.udhaar)} (${s.udhaarBills} bill)`,
  ];
  if (s.top.length) lines.push("", "Aaj sab se zyada bika:", ...s.top.map((t) => `- ${t.product} (${t.units})`));
  if (s.team.length) lines.push("", "Team aaj:", ...s.team.map((t) => `- ${t.name} (${t.role}): ${t.bills} bill, ${rs(t.sales)} · daily report ${t.reported ? "likhi" : "NAHI likhi"}`));
  if (s.lowStock.length) lines.push("", "Stock kam hai:", ...s.lowStock.map((i) => `- ${i.name}: ${i.quantity} bacha (reorder ${i.reorder})`));
  if (s.alertLines && s.alertLines.length) lines.push("", "Dhyan talab:", ...s.alertLines.map((l) => `- ${l}`));
  return lines.join("\n");
}

async function sendSummaryEmail() {
  if (!process.env.RESEND_API_KEY || !process.env.BACKUP_EMAIL) {
    return { ok: false, error: "RESEND_API_KEY ya BACKUP_EMAIL set nahi hai" };
  }
  try {
    const s = await buildSummary();
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.BACKUP_FROM || "Munshi <onboarding@resend.dev>",
        to: [process.env.BACKUP_EMAIL],
        subject: `Aaj ka khulasa — ${s.day}: sale ${rs(s.sales)}`,
        text: summaryText(s),
      }),
    });
    if (!res.ok) {
      let msg = `Resend ne mana kar diya (${res.status})`;
      try { const j = await res.json(); if (j && j.message) msg += `: ${j.message}`; } catch { /* no body */ }
      throw new Error(msg);
    }
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('summary_last_sent', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [s.day]);
    return { ok: true, to: process.env.BACKUP_EMAIL };
  } catch (err) {
    console.error("[summary] failed:", err.message);
    return { ok: false, error: err.message };
  }
}

// Every 10 minutes: from 9 pm Karachi time, send once per day. A failure
// is not retried until the next day, so a bad key cannot spam anyone.
let timer = null;
let lastTried = null;
function startScheduler() {
  if (timer) return;
  const tick = async () => {
    try {
      if (!process.env.RESEND_API_KEY || !process.env.BACKUP_EMAIL) return;
      const { day, hour } = karachiNow();
      if (hour < 21 || lastTried === day) return;
      const { rows } = await pool.query("SELECT value FROM settings WHERE key = 'summary_last_sent'");
      if (rows[0] && rows[0].value === day) { lastTried = day; return; }
      lastTried = day;
      await sendSummaryEmail();
    } catch (err) {
      console.error("[summary] tick failed:", err.message);
    }
  };
  timer = setInterval(tick, 10 * 60 * 1000);
  if (timer.unref) timer.unref();
}

module.exports = { buildSummary, summaryText, sendSummaryEmail, startScheduler };
