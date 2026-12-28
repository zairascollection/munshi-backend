// Automatic WhatsApp messages to customers:
//  1. a receipt right after a bill is made, and
//  2. a payment reminder when money is still due after N days (default 15).
// Both are OFF until the owner switches them on in Settings. Customers who
// have not written to the shop in the last 24 hours can only be messaged
// with an approved Meta template, so we use the template names from the
// environment and fall back to plain text (works only inside the window).
const pool = require("../db/pool");
const wa = require("./whatsapp");
const { karachiNow } = require("./backupMail");

const rs = (v) => "Rs " + Math.round(Number(v) || 0).toLocaleString("en-PK");
const SHOP = () => process.env.SHOP_NAME || "Zaira's Collection";

async function flag(key) {
  try {
    const { rows } = await pool.query("SELECT value FROM settings WHERE key = $1", [key]);
    return rows[0] && String(rows[0].value) === "1";
  } catch { return false; }
}
async function num(key, fallback) {
  try {
    const { rows } = await pool.query("SELECT value FROM settings WHERE key = $1", [key]);
    const v = rows[0] && Number(rows[0].value);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  } catch { return fallback; }
}

async function record(order, phone, kind, ok, detail) {
  try {
    await pool.query(
      "INSERT INTO customer_messages (order_id, order_no, phone, kind, ok, detail) VALUES ($1,$2,$3,$4,$5,$6)",
      [order.id, order.order_no, phone, kind, ok, String(detail || "").slice(0, 300)]);
  } catch (err) { console.error("customer_messages insert failed:", err.message); }
}

function itemsSummary(order) {
  return String(order.product || "").slice(0, 300) || "-";
}

function receiptText(o) {
  const due = Math.max(0, Number(o.sell) - Number(o.amount_paid));
  return `Assalam o Alaikum ${o.customer},\n${SHOP()} se khareedari ka shukriya!\n\nBill: ${o.order_no}\n${itemsSummary(o)}\nKul: ${rs(o.sell)}\nAda shuda: ${rs(o.amount_paid)}` +
    (due > 0 ? `\nBaqaya: ${rs(due)}` : "\nShukriya, poori raqam mil gayi.");
}
function reminderText(o) {
  const due = Math.max(0, Number(o.sell) - Number(o.amount_paid));
  return `Assalam o Alaikum ${o.customer},\n${SHOP()} ki taraf se yaad dahani: bill ${o.order_no} ka ${rs(due)} baqaya hai. Meherbani karke jald ada kar dein. Agar ada ho chuka ho to is message ko nazar andaz karein. Shukriya.`;
}

async function deliver(order, kind) {
  const due = Math.max(0, Number(order.sell) - Number(order.amount_paid));
  const phone = order.phone;
  try {
    const tpl = kind === "receipt" ? process.env.WHATSAPP_BILL_TEMPLATE : process.env.WHATSAPP_REMINDER_TEMPLATE;
    let r;
    if (tpl) {
      const params = kind === "receipt"
        ? [order.customer, order.order_no, rs(order.sell), itemsSummary(order), SHOP()]
        : [order.customer, order.order_no, rs(due), SHOP()];
      r = await wa.sendTemplate(phone, tpl, params, { orderId: order.id });
    } else {
      r = await wa.sendText(phone, kind === "receipt" ? receiptText(order) : reminderText(order), { orderId: order.id });
    }
    if (r && r.skipped) { await record(order, phone, kind, false, r.reason); return { ok: false, reason: r.reason }; }
    await record(order, phone, kind, true, tpl ? `template ${tpl}` : "text");
    return { ok: true };
  } catch (err) {
    await record(order, phone, kind, false, err.message);
    return { ok: false, reason: err.message };
  }
}

// Called right after a new bill is saved. Never throws and never blocks the sale.
function onNewOrder(order) {
  (async () => {
    try {
      if (!order || !order.phone) return;
      if (order.status !== "Delivered") return;          // shipped orders get the usual confirmation flow
      if (!(await flag("auto_bill_whatsapp"))) return;
      await deliver(order, "receipt");
    } catch (err) { console.error("[customerNotify] receipt:", err.message); }
  })();
}

// Orders with money still due, older than `reminder_after_days`, not
// reminded in the last N days, at most 3 reminders each.
async function dueReminders(days) {
  const { rows } = await pool.query(
    `SELECT o.* FROM orders o
      WHERE o.status = 'Delivered' AND o.phone IS NOT NULL AND o.phone <> ''
        AND o.sell > o.amount_paid
        AND o.date <= (now() AT TIME ZONE 'Asia/Karachi')::date - $1::int
        AND (SELECT COUNT(*) FROM customer_messages m WHERE m.order_id = o.id AND m.kind = 'reminder' AND m.ok) < 3
        AND NOT EXISTS (SELECT 1 FROM customer_messages m WHERE m.order_id = o.id AND m.kind = 'reminder'
                         AND m.created_at > now() - ($1::int || ' days')::interval)
      ORDER BY o.date ASC LIMIT 40`, [days]);
  return rows;
}

async function runReminders({ force = false } = {}) {
  if (!force && !(await flag("auto_payment_reminders"))) return { sent: 0, failed: 0, skipped: true };
  const days = await num("reminder_after_days", 15);
  const orders = await dueReminders(days);
  let sent = 0, failed = 0;
  for (const o of orders) {
    const r = await deliver(o, "reminder");
    if (r.ok) sent += 1; else failed += 1;
    await new Promise((res) => setTimeout(res, 1200));   // gentle pace
  }
  return { sent, failed, total: orders.length };
}


// ---- Win-back: a "naya collection" message to customers who have not bought for a while ----
async function winbackCandidates(days, limit) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (o.phone) o.id, o.phone, o.customer, o.order_no, o.date
       FROM orders o
      WHERE o.status = 'Delivered' AND o.phone IS NOT NULL AND o.phone <> ''
        AND o.phone NOT IN (SELECT phone FROM customers WHERE cod_blocked)
        AND NOT EXISTS (SELECT 1 FROM orders n WHERE n.phone = o.phone AND n.status <> 'Returned'
                         AND n.date > (now() AT TIME ZONE 'Asia/Karachi')::date - $1::int)
        AND NOT EXISTS (SELECT 1 FROM customer_messages m WHERE m.phone = o.phone AND m.kind = 'winback'
                         AND m.created_at > now() - interval '90 days')
      ORDER BY o.phone, o.date DESC
      LIMIT $2`, [days, limit]);
  return rows;
}

async function winbackText(o) {
  let tpl = "Assalam o Alaikum {naam}!\n{dukan} mein naya collection aa gaya hai. Dekhne ke liye reply karein. Shukriya!";
  try {
    const { rows } = await pool.query("SELECT value FROM settings WHERE key = 'wa_templates'");
    const saved = rows[0] ? JSON.parse(rows[0].value) : {};
    if (saved && typeof saved.newcollection === "string" && saved.newcollection.trim()) tpl = saved.newcollection;
  } catch { /* defaults */ }
  return tpl.replace(/\{naam\}/g, o.customer || "").replace(/\{dukan\}/g, SHOP());
}

async function runWinback({ force = false } = {}) {
  if (!force && !(await flag("auto_winback"))) return { sent: 0, failed: 0, skipped: true };
  const days = await num("winback_days", 60);
  const list = await winbackCandidates(days, 15);          // at most 15 a day
  let sent = 0, failed = 0;
  for (const o of list) {
    try {
      const tpl = process.env.WHATSAPP_WINBACK_TEMPLATE;
      const r = tpl
        ? await wa.sendTemplate(o.phone, tpl, [o.customer || "", SHOP()], { orderId: o.id })
        : await wa.sendText(o.phone, await winbackText(o), { orderId: o.id });
      if (r && r.skipped) throw new Error(r.reason);
      await record(o, o.phone, "winback", true, tpl ? `template ${tpl}` : "text"); sent += 1;
    } catch (err) { await record(o, o.phone, "winback", false, err.message); failed += 1; }
    await new Promise((res) => setTimeout(res, 1500));
  }
  return { sent, failed, total: list.length };
}

// ---- Everyone who still owes money (manual list + "send now") ----
async function pendingList() {
  const { rows } = await pool.query(
    `SELECT o.phone, MAX(o.customer) AS customer, COUNT(*)::int AS bills,
            SUM(o.sell - o.amount_paid) AS due, MIN(o.date) AS oldest,
            (ARRAY_AGG(o.id ORDER BY o.date ASC))[1] AS first_id,
            ARRAY_AGG(o.order_no ORDER BY o.date ASC) AS order_nos,
            (SELECT MAX(m.created_at) FROM customer_messages m WHERE m.phone = o.phone AND m.kind = 'reminder' AND m.ok) AS last_reminder
       FROM orders o
      WHERE o.status = 'Delivered' AND o.sell > o.amount_paid AND o.phone IS NOT NULL AND o.phone <> ''
      GROUP BY o.phone ORDER BY MIN(o.date) ASC LIMIT 200`);
  const today = Date.parse(karachiNow().day);
  const { billsFor, statementText } = require("./statement");
  const bills = await billsFor(rows.map((r) => r.phone));
  return rows.map((r) => ({
    text: statementText(r.customer, bills[r.phone] || []),
    phone: r.phone, customer: r.customer, bills: r.bills, due: Number(r.due), oldest: String(r.oldest).slice(0, 10),
    days: Math.max(0, Math.round((today - Date.parse(String(r.oldest).slice(0, 10))) / 86400000)),
    orderNos: r.order_nos, firstId: r.first_id, lastReminder: r.last_reminder,
  }));
}

// One message per customer: every unpaid bill with its items, plus a PDF
// statement attached. Template mode needs a template with a Document header
// (WHATSAPP_REMINDER_TEMPLATE_DOC=1); text mode sends the details as text and
// tries the PDF as a second message.
async function remindCustomer(c) {
  const { billsFor, statementText, statementPdfWithImages } = require("./statement");
  const nos = c.orderNos.slice(0, 5).join(", ") + (c.orderNos.length > 5 ? " ..." : "");
  const order = { id: c.firstId, order_no: c.orderNos[0], customer: c.customer, phone: c.phone };
  try {
    const bills = (await billsFor([c.phone]))[c.phone] || [];
    if (!bills.length) throw new Error("Koi baqaya nahi mila");
    const filename = `Baqaya-${String(c.customer || "customer").replace(/[^A-Za-z0-9]+/g, "-")}.pdf`;
    const pdf = await statementPdfWithImages(c.customer, c.phone, bills);
    const tpl = process.env.WHATSAPP_REMINDER_TEMPLATE;
    let note;
    if (tpl) {
      const withDoc = process.env.WHATSAPP_REMINDER_TEMPLATE_DOC === "1";
      const r = await wa.sendTemplate(c.phone, tpl, [c.customer, nos, rs(c.due), SHOP()], { orderId: c.firstId, document: withDoc ? { buffer: pdf, filename } : undefined });
      if (r && r.skipped) { await record(order, c.phone, "reminder", false, r.reason); return { ok: false, reason: r.reason }; }
      note = `template ${tpl}${withDoc ? " + PDF" : ""}`;
    } else {
      const r = await wa.sendText(c.phone, statementText(c.customer, bills), { orderId: c.firstId });
      if (r && r.skipped) { await record(order, c.phone, "reminder", false, r.reason); return { ok: false, reason: r.reason }; }
      note = "text";
      try { await wa.sendDocument(c.phone, pdf, filename, `Baqaya ka hisaab: ${rs(c.due)}`); note += " + PDF"; }
      catch (e) { note += ` (PDF nahi gayi: ${e.message})`; }
    }
    await record(order, c.phone, "reminder", true, note);
    return { ok: true };
  } catch (err) {
    await record(order, c.phone, "reminder", false, err.message);
    return { ok: false, reason: err.message };
  }
}

// phones = list of phone numbers to remind (max 30 per click). Anyone reminded
// in the last 2 days is skipped so nobody gets pestered.
async function sendPending(phones) {
  const list = (await pendingList()).filter((c) => phones.includes(c.phone)).slice(0, 30);
  let sent = 0, failed = 0, skipped = 0, lastError = null;
  for (const c of list) {
    if (c.lastReminder && Date.now() - new Date(c.lastReminder).getTime() < 2 * 86400000) { skipped += 1; continue; }
    const r = await remindCustomer(c);
    if (r.ok) sent += 1; else { failed += 1; lastError = r.reason; }
    await new Promise((res) => setTimeout(res, 1200));
  }
  return { sent, failed, skipped, lastError };
}

let timer = null;
function startScheduler() {
  if (timer) return;
  const tick = async () => {
    try {
      const { day, hour } = karachiNow();
      if (hour < 11) return;
      const { rows } = await pool.query("SELECT value FROM settings WHERE key = 'reminders_last_run'");
      if (rows[0] && rows[0].value === day) return;
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ('reminders_last_run', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [day]);
      const r = await runReminders();
      if (r.sent || r.failed) console.log("[customerNotify] reminders:", r);
      const w = await runWinback();
      if (w.sent || w.failed) console.log("[customerNotify] winback:", w);
    } catch (err) { console.error("[customerNotify] scheduler:", err.message); }
  };
  timer = setInterval(tick, 10 * 60 * 1000);
  setTimeout(tick, 60 * 1000);
}

module.exports = { onNewOrder, runReminders, runWinback, pendingList, sendPending, deliver, startScheduler, receiptText, reminderText };
