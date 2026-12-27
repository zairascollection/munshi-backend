// Weekly and monthly PDF reports, built by Munshi itself. Sent to the
// owner by e-mail (Resend) and, when WhatsApp is set up, as a WhatsApp
// message with the PDF attached.
const pool = require("../db/pool");
const { Pdf, W, H } = require("./pdf");
const { karachiNow } = require("./backupMail");
const { buildAlerts } = require("./alertsCenter");

const n = (v) => Number(v) || 0;
const rs = (v) => "Rs " + Math.round(n(v)).toLocaleString("en-PK");
const dayMs = 86400000;
const addDays = (day, d) => new Date(Date.parse(day) + d * dayMs).toISOString().slice(0, 10);

const GOLD = [0.83, 0.69, 0.22], DARK = [0.06, 0.06, 0.07], GREY = [0.45, 0.45, 0.45];
const GREEN = [0.12, 0.56, 0.4], RED = [0.8, 0.23, 0.19], LIGHT = [0.96, 0.94, 0.9], INK = [0.1, 0.1, 0.1];

// scheduled=true gives the last COMPLETE week/month; otherwise the period up to today.
function periodFor(type, today = karachiNow().day, scheduled = false) {
  if (type === "monthly") {
    const [y, m] = today.split("-").map(Number);
    if (scheduled) {
      const pm = m === 1 ? 12 : m - 1, py = m === 1 ? y - 1 : y;
      const from = `${py}-${String(pm).padStart(2, "0")}-01`;
      const to = addDays(`${y}-${String(m).padStart(2, "0")}-01`, -1);
      return { from, to, label: `${from.slice(0, 7)} (mahana)` };
    }
    return { from: `${y}-${String(m).padStart(2, "0")}-01`, to: today, label: `${today.slice(0, 7)} (ab tak)` };
  }
  if (scheduled) {
    const wd = new Date(Date.parse(today)).getUTCDay(); // 0 Sun .. 6 Sat
    const sinceMonday = (wd + 6) % 7;
    const to = addDays(today, -sinceMonday - 1); // last Sunday
    return { from: addDays(to, -6), to, label: "pichla hafta" };
  }
  return { from: addDays(today, -6), to: today, label: "pichle 7 din" };
}

class Doc {
  constructor(title, subtitle) {
    this.pdf = new Pdf();
    this.title = title;
    this.y = 0;
    this.header(title, subtitle);
  }
  header(title, subtitle) {
    const p = this.pdf;
    p.rect(0, 0, W, 78, { fill: DARK });
    p.text(30, 38, "Zaira's Collection", { size: 20, bold: true, color: GOLD });
    p.text(30, 58, title, { size: 11, color: [0.9, 0.9, 0.9] });
    if (subtitle) p.text(W - 30, 58, subtitle, { size: 10, color: [0.75, 0.75, 0.75], align: "right" });
    this.y = 98;
  }
  ensure(h) {
    if (this.y + h <= H - 48) return;
    this.pdf.addPage();
    this.pdf.rect(0, 0, W, 6, { fill: GOLD });
    this.y = 32;
  }
  heading(txt) {
    this.ensure(34);
    this.pdf.text(30, this.y + 12, txt, { size: 12.5, bold: true, color: INK });
    this.pdf.line(30, this.y + 18, W - 30, this.y + 18, { color: GOLD, width: 1 });
    this.y += 28;
  }
  note(txt, color = GREY) {
    this.ensure(16);
    this.pdf.text(30, this.y + 10, txt, { size: 9.5, color });
    this.y += 15;
  }
  tiles(items) {
    const per = 4, gap = 10, w = (W - 60 - gap * (per - 1)) / per, h = 54;
    for (let i = 0; i < items.length; i += per) {
      this.ensure(h + 10);
      items.slice(i, i + per).forEach((t, k) => {
        const x = 30 + k * (w + gap);
        this.pdf.rect(x, this.y, w, h, { fill: LIGHT });
        this.pdf.text(x + 8, this.y + 15, t.label, { size: 8.5, color: GREY });
        this.pdf.text(x + 8, this.y + 33, t.value, { size: 13.5, bold: true, color: t.color || INK });
        if (t.sub) this.pdf.text(x + 8, this.y + 46, t.sub, { size: 8, color: t.subColor || GREY });
      });
      this.y += h + 10;
    }
  }
  bars(days) {
    const h = 92;
    this.ensure(h + 34);
    const pdf = this.pdf, x0 = 30, wTotal = W - 60;
    if (!days.length) { this.note("Is muddat mein koi sale nahi."); return; }
    const max = Math.max(...days.map((d) => d.revenue), 1);
    const slot = wTotal / days.length, bw = Math.min(22, slot * 0.7);
    pdf.line(x0, this.y + h, x0 + wTotal, this.y + h, { color: [0.7, 0.7, 0.7] });
    days.forEach((d, i) => {
      const bh = Math.max(1, (d.revenue / max) * (h - 14));
      pdf.rect(x0 + i * slot + (slot - bw) / 2, this.y + h - bh, bw, bh, { fill: GOLD });
    });
    pdf.text(x0, this.y + 8, `Sab se zyada din: ${rs(max)}`, { size: 8, color: GREY });
    pdf.text(x0, this.y + h + 11, days[0].date.slice(5), { size: 8, color: GREY });
    pdf.text(x0 + wTotal, this.y + h + 11, days[days.length - 1].date.slice(5), { size: 8, color: GREY, align: "right" });
    this.y += h + 24;
  }
  // cols: [{ label, x, align }]; x is the left edge, or the right edge when align is "right".
  table(cols, rows) {
    if (!rows.length) { this.note("Koi data nahi."); return; }
    const head = () => {
      this.ensure(30);
      this.pdf.rect(30, this.y, W - 60, 16, { fill: DARK });
      cols.forEach((c) => this.pdf.text(c.x, this.y + 11, c.label, { size: 8.5, bold: true, color: GOLD, align: c.align }));
      this.y += 18;
    };
    head();
    rows.forEach((r, i) => {
      if (this.y + 16 > H - 48) { this.ensure(1000); head(); }
      if (i % 2 === 0) this.pdf.rect(30, this.y - 1, W - 60, 15, { fill: [0.985, 0.98, 0.97] });
      cols.forEach((c, k) => {
        let v = r[k], color = INK;
        if (v && typeof v === "object") { color = v.color || INK; v = v.v; }
        const maxChars = c.max || 60;
        v = String(v === undefined || v === null ? "" : v);
        if (v.length > maxChars) v = `${v.slice(0, maxChars - 1)}...`;
        this.pdf.text(c.x, this.y + 10, v, { size: 9, color, align: c.align });
      });
      this.y += 15;
    });
    this.y += 8;
  }
  finish() {
    const total = this.pdf.pages.length;
    this.pdf.pages.forEach((ops, i) => {
      this.pdf.cur = ops;
      this.pdf.text(30, H - 24, "Munshi - Zaira's Collection", { size: 8, color: GREY });
      this.pdf.text(W - 30, H - 24, `Page ${i + 1} / ${total}`, { size: 8, color: GREY, align: "right" });
    });
    return this.pdf.build();
  }
}

const pct = (cur, prev) => {
  if (!prev) return null;
  return Math.round(((cur - prev) / Math.abs(prev)) * 100);
};
const change = (cur, prev) => {
  const p = pct(cur, prev);
  if (p === null) return {};
  return { sub: `${p >= 0 ? "+" : ""}${p}% pichle se`, subColor: p >= 0 ? GREEN : RED };
};

async function buildReport({ type, from, to, label }) {
  const { buildAnalytics } = require("../routes/analytics");
  const len = Math.round((Date.parse(to) - Date.parse(from)) / dayMs) + 1;
  const prevTo = addDays(from, -1), prevFrom = addDays(prevTo, -(len - 1));
  const [cur, prev, alerts] = await Promise.all([
    buildAnalytics({ from, to }), buildAnalytics({ from: prevFrom, to: prevTo }), buildAlerts().catch(() => []),
  ]);
  const s = cur.summary, ps = prev.summary;

  const doc = new Doc(`${type === "monthly" ? "Monthly" : "Weekly"} report  |  ${from} se ${to}`, label);

  doc.heading("Ek nazar mein");
  doc.tiles([
    { label: "Sale (wapsi nikal kar)", value: rs(s.revenue), ...change(s.revenue, ps.revenue) },
    { label: "Orders", value: String(s.orders), ...change(s.orders, ps.orders) },
    { label: "Return rate", value: `${s.returnRate}%`, sub: `${s.returnedOrders} parcel wapis`, subColor: s.returnRate > 15 ? RED : GREY, color: s.returnRate > 15 ? RED : INK },
    { label: "Asli munafa (net)", value: rs(s.netProfit), color: s.netProfit >= 0 ? GREEN : RED, ...change(s.netProfit, ps.netProfit) },
    { label: "Gross munafa", value: rs(s.grossProfit) },
    { label: "Average order", value: rs(s.aov) },
    { label: "Ad spend", value: rs(s.adSpend) },
    { label: "Delivery + return kharcha", value: rs(s.codCosts) },
  ]);

  doc.heading("Roz ki sale");
  doc.bars(cur.daily.map((d) => ({ date: d.date, revenue: d.revenue })));

  doc.heading("Sab se acha chalne wale items (munafa ke hisaab se)");
  doc.table(
    [{ label: "Item", x: 34, max: 52 }, { label: "Bika", x: 350, align: "right" }, { label: "Sale", x: 450, align: "right" }, { label: "Munafa", x: 560, align: "right" }],
    cur.byProduct.slice(0, 10).map((p) => [p.name, p.units, rs(p.revenue), { v: rs(p.profit), color: p.profit >= 0 ? GREEN : RED }])
  );

  const sold = cur.byProduct.filter((p) => p.returnedUnits > 0).sort((a, b) => b.returnedUnits - a.returnedUnits).slice(0, 5);
  if (sold.length) {
    doc.heading("Sab se zyada wapis aane wale items");
    doc.table([{ label: "Item", x: 34, max: 60 }, { label: "Wapis", x: 350, align: "right" }, { label: "Bika", x: 450, align: "right" }],
      sold.map((p) => [p.name, { v: p.returnedUnits, color: RED }, p.units]));
  }

  doc.heading("Shehar-wise");
  doc.table(
    [{ label: "Shehar", x: 34, max: 30 }, { label: "Orders", x: 270, align: "right" }, { label: "Wapis", x: 340, align: "right" }, { label: "Return %", x: 420, align: "right" }, { label: "Sale", x: 560, align: "right" }],
    cur.byCity.slice(0, 8).map((g) => [g.key, g.orders, g.returned, { v: `${g.returnRate}%`, color: g.returnRate > 20 ? RED : INK }, rs(g.revenue)])
  );

  doc.heading("Courier-wise");
  doc.table(
    [{ label: "Courier", x: 34, max: 30 }, { label: "Orders", x: 270, align: "right" }, { label: "Delivered", x: 350, align: "right" }, { label: "Wapis", x: 420, align: "right" }, { label: "Return %", x: 500, align: "right" }],
    cur.byCourier.slice(0, 8).map((g) => [g.key, g.orders, g.delivered, g.returned, { v: `${g.returnRate}%`, color: g.returnRate > 20 ? RED : INK }])
  );

  doc.heading("Team (bills banane wale)");
  doc.table(
    [{ label: "Naam", x: 34, max: 30 }, { label: "Orders", x: 300, align: "right" }, { label: "Sale", x: 420, align: "right" }, { label: "Wapis", x: 500, align: "right" }],
    cur.byStaff.slice(0, 10).map((g) => [g.key, g.orders, rs(g.revenue), g.returned])
  );

  if (cur.expensesByCategory.length) {
    doc.heading("Kharche (category-wise)");
    doc.table([{ label: "Category", x: 34, max: 40 }, { label: "Raqam", x: 420, align: "right" }],
      cur.expensesByCategory.map((e) => [e.category, rs(e.amount)]));
  }

  // money still to collect + the alerts that matter
  const { rows: udhaar } = await pool.query(
    `SELECT COALESCE(SUM(GREATEST(sell - amount_paid, 0)),0) AS due, COUNT(*)::int AS c
       FROM orders WHERE status <> 'Returned' AND sell > amount_paid`);
  const { rows: stock } = await pool.query(
    "SELECT COALESCE(SUM(quantity * cost),0) AS cost, COALESCE(SUM(quantity),0) AS qty FROM inventory");
  doc.heading("Paisa aur stock ki surat-e-haal");
  doc.tiles([
    { label: "Customers par baqaya", value: rs(udhaar[0].due), sub: `${udhaar[0].c} bill`, color: n(udhaar[0].due) > 0 ? RED : INK },
    { label: "Stock mein lagi raqam", value: rs(stock[0].cost), sub: `${Math.round(n(stock[0].qty))} pieces` },
  ]);

  doc.heading("Alerts");
  if (!alerts.length) doc.note("Koi alert nahi, sab theek hai.", GREEN);
  alerts.forEach((a) => {
    doc.note(`${a.level === "high" ? "(!) " : "- "}${a.title}`, a.level === "high" ? RED : INK);
    (a.items || []).slice(0, 4).forEach((t) => doc.note(`     ${t}`));
  });

  return {
    pdf: doc.finish(),
    summary: { from, to, label, revenue: s.revenue, orders: s.orders, netProfit: s.netProfit, returnRate: s.returnRate, alerts: alerts.length },
  };
}

// ---------------------------------------------------------------
// Delivery: e-mail (always, if Resend is set) + WhatsApp (if set up).
// ---------------------------------------------------------------
async function emailPdf({ subject, text, filename, pdf }) {
  if (!process.env.RESEND_API_KEY || !process.env.BACKUP_EMAIL) return { skipped: true, reason: "Email set nahi hai" };
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.BACKUP_FROM || "Munshi <onboarding@resend.dev>",
      to: [process.env.BACKUP_EMAIL], subject, text,
      attachments: [{ filename, content: pdf.toString("base64") }],
    }),
  });
  if (!res.ok) {
    let msg = `Resend ${res.status}`;
    try { const j = await res.json(); if (j && j.message) msg += `: ${j.message}`; } catch { /* no body */ }
    throw new Error(msg);
  }
  return { ok: true };
}

async function deliverReport({ type, scheduled = false }) {
  const per = periodFor(type, karachiNow().day, scheduled);
  const { pdf, summary } = await buildReport({ type, ...per });
  const filename = `munshi-${type}-report-${per.from}_${per.to}.pdf`;
  const caption =
    `*${type === "monthly" ? "Monthly" : "Weekly"} report* (${per.from} se ${per.to})\n` +
    `Sale: ${rs(summary.revenue)} | Orders: ${summary.orders}\n` +
    `Asli munafa: ${rs(summary.netProfit)} | Return rate: ${summary.returnRate}%` +
    (summary.alerts ? `\nAlerts: ${summary.alerts}` : "");

  const result = { filename, bytes: pdf.length, email: null, whatsapp: null };
  try { result.email = await emailPdf({ subject: `Munshi ${type} report: ${per.from} se ${per.to}`, text: caption.replace(/\*/g, ""), filename, pdf }); }
  catch (err) { result.email = { ok: false, error: err.message }; }

  const wa = require("./whatsapp");
  if (wa.configured() && process.env.OWNER_WHATSAPP) {
    try { result.whatsapp = await wa.sendDocument(process.env.OWNER_WHATSAPP, pdf, filename, caption); }
    catch (err) {
      result.whatsapp = { ok: false, error: err.message };
      // The PDF could not go (24-hour window); at least the numbers should.
      try { await wa.sendText(process.env.OWNER_WHATSAPP, `${caption}\n\n(PDF email par bhej di gayi hai.)`); } catch { /* ignore */ }
    }
  } else {
    result.whatsapp = { skipped: true, reason: "WhatsApp set nahi hai" };
  }
  result.ok = Boolean((result.email && result.email.ok) || (result.whatsapp && result.whatsapp.ok));
  return result;
}

// Mondays from 9 am: last week. The 1st of the month from 9 am: last month.
// Each runs once; a failure is retried at the next tick only until it has
// been tried twice in a day so a wrong key cannot loop.
let timer = null;
const tries = {};
function startScheduler() {
  if (timer) return;
  const tick = async () => {
    try {
      const { day, hour, weekday } = karachiNow();
      if (hour < 9) return;
      const jobs = [];
      if (weekday === 1) jobs.push(["weekly", `report_weekly_last`, day]);
      if (day.endsWith("-01")) jobs.push(["monthly", `report_monthly_last`, day]);
      for (const [type, key, stamp] of jobs) {
        const { rows } = await pool.query("SELECT value FROM settings WHERE key = $1", [key]);
        if (rows[0] && rows[0].value === stamp) continue;
        const tk = `${key}:${stamp}`;
        if ((tries[tk] || 0) >= 2) continue;
        tries[tk] = (tries[tk] || 0) + 1;
        const r = await deliverReport({ type, scheduled: true });
        if (r.ok) {
          await pool.query(
            `INSERT INTO settings (key, value) VALUES ($1, $2)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, stamp]);
        }
      }
    } catch (err) {
      console.error("[report] tick failed:", err.message);
    }
  };
  timer = setInterval(tick, 10 * 60 * 1000);
  if (timer.unref) timer.unref();
}

module.exports = { buildReport, deliverReport, periodFor, startScheduler };
