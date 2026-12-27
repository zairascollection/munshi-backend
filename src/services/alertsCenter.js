// One place that works out everything the owner should be nagged about:
// low stock, stock that is not selling, payments that are late, parcels
// stuck on the road, orders nobody confirmed, supplier refunds not received,
// supplier bills without a photo or with a mismatch, and daily reports not
// written. Used by the Dashboard card, the 9 pm summary and the PDF reports.
const pool = require("../db/pool");
const { karachiNow } = require("./backupMail");

const n = (v) => Number(v) || 0;
const rs = (v) => "Rs " + Math.round(n(v)).toLocaleString("en-PK");
const dayMs = 86400000;
const addDays = (day, d) => new Date(Date.parse(day) + d * dayMs).toISOString().slice(0, 10);

async function setting(key, fallback) {
  try {
    const { rows } = await pool.query("SELECT value FROM settings WHERE key = $1", [key]);
    const v = rows[0] && Number(rows[0].value);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  } catch { return fallback; }
}

async function safe(fn) {
  try { return await fn(); } catch (err) { console.error("[alerts]", err.message); return null; }
}

async function buildAlerts() {
  const today = karachiNow().day;
  const deadDays = await setting("dead_stock_days", 60);
  const lateDays = await setting("late_payment_days", 7);
  const out = [];
  const push = (a) => { if (a && a.count > 0) out.push(a); };

  // ---- low stock
  push(await safe(async () => {
    const { rows } = await pool.query(
      `SELECT name, quantity, reorder FROM inventory
        WHERE quantity <= reorder AND (quantity > 0 OR COALESCE(alert_enabled,false))
        ORDER BY quantity ASC, name LIMIT 300`);
    const out0 = rows.filter((r) => n(r.quantity) <= 0).length;
    return {
      key: "low_stock", level: out0 ? "high" : "medium", tab: "inventory", count: rows.length,
      title: `Stock kam hai (${rows.length} item${out0 ? `, ${out0} khatam` : ""})`,
      detail: "Naya maal mangwane ka waqt.",
      items: rows.slice(0, 8).map((r) => `${r.name}: ${n(r.quantity)} bacha`),
    };
  }));

  // ---- old stock that is not selling
  push(await safe(async () => {
    const since = addDays(today, -deadDays);
    const { rows: inv } = await pool.query(
      `SELECT id, name, quantity, cost FROM inventory
        WHERE quantity > 0 AND created_at < now() - ($1::int * interval '1 day')`, [deadDays]);
    if (!inv.length) return null;
    const { rows: sold } = await pool.query(
      "SELECT product, items FROM orders WHERE date >= $1 AND status <> 'Returned'", [since]);
    const ids = new Set();
    let blob = "";
    sold.forEach((o) => {
      blob += ` ${String(o.product || "").toLowerCase()}`;
      const list = Array.isArray(o.items) ? o.items : [];
      list.forEach((it) => { if (it && it.id) ids.add(String(it.id)); if (it && it.name) blob += ` ${String(it.name).toLowerCase()}`; });
    });
    const dead = inv.filter((i) => !ids.has(String(i.id)) && !blob.includes(String(i.name || "").toLowerCase()));
    const value = dead.reduce((t, i) => t + n(i.quantity) * n(i.cost), 0);
    dead.sort((a, b) => n(b.quantity) * n(b.cost) - n(a.quantity) * n(a.cost));
    return {
      key: "dead_stock", level: "medium", tab: "insights", count: dead.length, value,
      title: `Purana stock nahi bik raha (${dead.length} item, ${rs(value)} phansa hua)`,
      detail: `Pichle ${deadDays} din mein ek bhi sale nahi. Sale laga kar ya bundle bana kar nikalein.`,
      items: dead.slice(0, 8).map((i) => `${i.name}: ${n(i.quantity)} pcs (${rs(n(i.quantity) * n(i.cost))})`),
    };
  }));

  // ---- late payments (delivered but not fully paid)
  push(await safe(async () => {
    const { rows } = await pool.query(
      `SELECT order_no, customer, phone, sell, amount_paid, date, due_date FROM orders
        WHERE status = 'Delivered' AND sell > amount_paid
          AND ((due_date IS NOT NULL AND due_date < $1::date) OR (due_date IS NULL AND date < $2::date))
        ORDER BY COALESCE(due_date, date) ASC LIMIT 300`, [today, addDays(today, -lateDays)]);
    const total = rows.reduce((t, r) => t + (n(r.sell) - n(r.amount_paid)), 0);
    const oldest = rows[0] ? Math.round((Date.parse(today) - Date.parse(String(rows[0].due_date || rows[0].date).slice(0, 10))) / dayMs) : 0;
    return {
      key: "late_payments", level: oldest > 30 ? "high" : "medium", tab: "orders", count: rows.length, value: total,
      title: `Late payments: ${rows.length} bill, ${rs(total)} baqi`,
      detail: `Sab se purana ${oldest} din se baqi hai. Orders mein "Baqaya" filter se reminder bhejein.`,
      items: rows.slice(0, 8).map((r) => `${r.customer} (${r.order_no}): ${rs(n(r.sell) - n(r.amount_paid))}`),
    };
  }));

  // ---- parcels stuck "Shipped" for over a week
  push(await safe(async () => {
    const { rows } = await pool.query(
      `SELECT order_no, customer, courier, date FROM orders
        WHERE status = 'Shipped' AND date < $1::date ORDER BY date ASC LIMIT 200`, [addDays(today, -7)]);
    return {
      key: "stuck_parcels", level: "high", tab: "orders", count: rows.length,
      title: `Parcel 7 din se zyada raaste mein (${rows.length})`,
      detail: "Courier se pooch lein, warna wapis aane ka khatra hai.",
      items: rows.slice(0, 8).map((r) => `${r.order_no} ${r.customer}${r.courier ? ` (${r.courier})` : ""}`),
    };
  }));

  // ---- COD orders nobody confirmed
  push(await safe(async () => {
    const { rows } = await pool.query(
      `SELECT order_no, customer FROM orders
        WHERE status = 'Pending' AND COALESCE(confirmation_status,'Not sent') <> 'Confirmed' AND date < $1::date
        ORDER BY date ASC LIMIT 200`, [today]);
    return {
      key: "unconfirmed", level: "medium", tab: "orders", count: rows.length,
      title: `Confirm nahi hue orders (${rows.length})`,
      detail: "Bhejne se pehle customer se confirm kar lein, return kam hote hain.",
      items: rows.slice(0, 8).map((r) => `${r.order_no} ${r.customer}`),
    };
  }));

  // ---- supplier refunds not received
  push(await safe(async () => {
    const { rows } = await pool.query(
      `SELECT r.ref_no, COALESCE(s.name, r.supplier_name) AS supplier, r.total, r.refund_amount
         FROM supplier_returns r LEFT JOIN suppliers s ON s.id = r.supplier_id
        WHERE r.status = 'Pending' AND r.date < $1::date AND r.total > r.refund_amount
        ORDER BY r.date ASC LIMIT 100`, [addDays(today, -14)]);
    const total = rows.reduce((t, r) => t + (n(r.total) - n(r.refund_amount)), 0);
    return {
      key: "supplier_refunds", level: "medium", tab: "supplierReturns", count: rows.length, value: total,
      title: `Supplier se wapsi ka paisa baqi (${rows.length} return, ${rs(total)})`,
      detail: "14 din se zyada ho gaye, supplier ko yaad dilayein.",
      items: rows.slice(0, 8).map((r) => `${r.ref_no} ${r.supplier || ""}: ${rs(n(r.total) - n(r.refund_amount))}`),
    };
  }));

  // ---- supplier bills: no photo / mismatch
  push(await safe(async () => {
    const { rows } = await pool.query(
      `SELECT po.po_no, s.name AS supplier, po.total, po.bill_amount, po.bill_qty,
              (po.bill_image IS NOT NULL) AS has_bill,
              (SELECT COALESCE(SUM(qty),0) FROM purchase_order_items i WHERE i.po_id = po.id) AS qty
         FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id
        WHERE po.date < $1::date AND po.date >= $2::date`, [today, addDays(today, -60)]);
    const bad = rows.filter((r) => !r.has_bill
      || (r.bill_amount !== null && Math.abs(n(r.bill_amount) - n(r.total)) > 0.5)
      || (r.bill_qty !== null && Math.abs(n(r.bill_qty) - n(r.qty)) > 0.5));
    return {
      key: "bill_issues", level: "medium", tab: "billsview", count: bad.length,
      title: `Supplier bills mein masla (${bad.length})`,
      detail: "Bill ki tasveer nahi lagi ya bill aur app ka hisaab alag hai (pichle 60 din).",
      items: bad.slice(0, 8).map((r) => `${r.po_no} ${r.supplier || ""}: ${!r.has_bill ? "tasveer nahi" : "hisaab mein farq"}`),
    };
  }));

  // ---- team did not write yesterday's report
  push(await safe(async () => {
    const yesterday = addDays(today, -1);
    const { rows: any } = await pool.query("SELECT 1 FROM daily_reports WHERE day >= $1::date LIMIT 1", [addDays(today, -14)]);
    if (!any.length) return null; // feature not in use yet
    const { rows } = await pool.query(
      `SELECT u.name FROM users u WHERE u.role <> 'owner'
          AND NOT EXISTS (SELECT 1 FROM daily_reports d WHERE d.user_id = u.id AND d.day = $1::date)`, [yesterday]);
    return {
      key: "missing_reports", level: "info", tab: "daily", count: rows.length,
      title: `Kal ki daily report nahi likhi (${rows.length})`,
      detail: rows.slice(0, 8).map((r) => r.name).join(", "),
      items: [],
    };
  }));

  const rank = { high: 0, medium: 1, info: 2 };
  out.sort((a, b) => rank[a.level] - rank[b.level]);
  return out;
}

function alertsText(alerts) {
  if (!alerts.length) return "Koi alert nahi — sab theek hai.";
  return alerts.map((a) => `${a.level === "high" ? "(!) " : "- "}${a.title}`).join("\n");
}

module.exports = { buildAlerts, alertsText };
