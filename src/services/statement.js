// A customer's unpaid bills in full: which items, what each cost, what was
// paid and what is still due. Used for the WhatsApp text and the PDF.
const pool = require("../db/pool");
const { Pdf, textWidth, W, H, clean, readJpeg } = require("./pdf");

const n = (v) => Number(v) || 0;
const rs = (v) => "Rs " + Math.round(n(v)).toLocaleString("en-PK");
const SHOP = () => process.env.SHOP_NAME || "Zaira's Collection";

function itemLines(order) {
  let items = order.items;
  if (typeof items === "string") { try { items = JSON.parse(items); } catch { items = null; } }
  if (Array.isArray(items) && items.length) {
    return items.map((i) => ({ id: i.id || null, name: String(i.name || "Item"), qty: n(i.qty) || 1, price: n(i.price) }));
  }
  // Older bills and website orders only keep a summary like "3PC x1, 2pc x2".
  const parts = String(order.product || "").split(",").map((p) => p.trim()).filter(Boolean);
  return parts.map((p) => {
    const m = p.match(/^(.*)\s+x(\d+(?:\.\d+)?)$/i);
    return { name: (m ? m[1] : p).trim(), qty: m ? Number(m[2]) : 1, price: null };
  });
}

async function billsFor(phones) {
  if (!phones.length) return {};
  const { rows } = await pool.query(
    `SELECT id, order_no, customer, phone, date, product, items, sell, amount_paid, method
       FROM orders WHERE phone = ANY($1::text[]) AND status = 'Delivered' AND sell > amount_paid
      ORDER BY date ASC`, [phones]);
  const out = {};
  rows.forEach((o) => {
    (out[o.phone] = out[o.phone] || []).push({
      id: o.id, orderNo: o.order_no, customer: o.customer, date: String(o.date).slice(0, 10),
      items: itemLines(o), total: n(o.sell), paid: n(o.amount_paid), due: n(o.sell) - n(o.amount_paid), method: o.method,
    });
  });
  return out;
}

// Product photos for the PDF: id -> JPEG. Only items that carry an inventory
// id get a photo (older summary-only bills can't be matched safely, so they
// show none rather than a wrong picture). Database photos are already JPEG;
// Cloudinary ones are asked for as small JPEG thumbnails.
async function loadImages(bills) {
  const ids = [...new Set(bills.flatMap((b) => b.items.map((i) => i.id)).filter(Boolean))].slice(0, 40);
  if (!ids.length) return {};
  const { rows } = await pool.query("SELECT id, image FROM inventory WHERE id = ANY($1::uuid[]) AND image IS NOT NULL", [ids]).catch(() => ({ rows: [] }));
  const out = {};
  for (const r of rows) {
    try {
      let buf = null;
      if (/^data:image\/jpe?g;base64,/i.test(r.image)) buf = Buffer.from(r.image.split(",")[1], "base64");
      else if (/^https:\/\/res\.cloudinary\.com\//.test(r.image)) {
        const url = r.image.replace("/upload/", "/upload/f_jpg,w_160,h_160,c_fill,q_70/");
        const res = await fetch(url);
        if (res.ok) buf = Buffer.from(await res.arrayBuffer());
      }
      if (buf && buf.length <= 300 * 1024) { const j = readJpeg(buf); if (j) out[r.id] = j; }
    } catch { /* no photo for this item */ }
  }
  return out;
}

// Plain text for WhatsApp (kept under the 4096-character limit).
function statementText(name, bills) {
  const L = [`Assalam o Alaikum ${name},`, `${SHOP()} ki taraf se baqaya ki tafseel:`, ""];
  let total = 0;
  bills.slice(0, 12).forEach((b) => {
    total += b.due;
    L.push(`*Bill ${b.orderNo}* (${b.date})`);
    b.items.slice(0, 12).forEach((i) => L.push(`- ${i.name} x${i.qty}${i.price ? ` @ ${rs(i.price)}` : ""}`));
    L.push(`Kul ${rs(b.total)} | Ada ${rs(b.paid)} | *Baqaya ${rs(b.due)}*`, "");
  });
  if (bills.length > 12) { total = bills.reduce((s, b) => s + b.due, 0); L.push(`... aur ${bills.length - 12} bills (PDF mein poori list)`, ""); }
  L.push(`*Kul baqaya: ${rs(total)}*`, "", "Meherbani karke jald ada kar dein. Agar ada ho chuka ho to is message ko nazar andaz karein. Shukriya.");
  return L.join("\n").slice(0, 3900);
}

const DARK = [0.09, 0.08, 0.07], GOLD = [0.78, 0.63, 0.25], LIGHT = [0.96, 0.94, 0.89];

function statementPdf(name, phone, bills, images = {}) {
  const pdf = new Pdf();
  let y = 0;
  const header = (first) => {
    if (first) {
      pdf.rect(0, 0, W, 78, { fill: DARK });
      pdf.rect(0, 78, W, 4, { fill: GOLD });
      pdf.text(30, 34, SHOP(), { size: 20, bold: true, color: [1, 1, 1] });
      pdf.text(30, 56, "Baqaya ka hisaab (Statement)", { size: 11, color: [0.85, 0.8, 0.65] });
      pdf.text(W - 30, 34, clean(name || ""), { size: 12, bold: true, color: [1, 1, 1], align: "right" });
      pdf.text(W - 30, 52, clean(String(phone || "")), { size: 10, color: [0.85, 0.8, 0.65], align: "right" });
      pdf.text(W - 30, 66, new Date().toISOString().slice(0, 10), { size: 9, color: [0.7, 0.7, 0.7], align: "right" });
      y = 104;
    } else { y = 40; }
  };
  const ensure = (need) => { if (y + need > H - 60) { pdf.addPage(); header(false); } };
  header(true);

  let grand = 0;
  for (const b of bills) {
    grand += b.due;
    ensure(125 + b.items.length * 40);
    pdf.rect(30, y, W - 60, 20, { fill: DARK });
    pdf.text(38, y + 14, `Bill ${clean(b.orderNo)}`, { size: 10.5, bold: true, color: [1, 1, 1] });
    pdf.text(W - 38, y + 14, b.date, { size: 10, color: [0.85, 0.8, 0.65], align: "right" });
    y += 26;
    pdf.text(38, y + 8, "Item", { size: 8.5, bold: true, color: [0.4, 0.4, 0.4] });
    pdf.text(350, y + 8, "Qty", { size: 8.5, bold: true, color: [0.4, 0.4, 0.4], align: "right" });
    pdf.text(430, y + 8, "Qeemat", { size: 8.5, bold: true, color: [0.4, 0.4, 0.4], align: "right" });
    pdf.text(W - 38, y + 8, "Raqam", { size: 8.5, bold: true, color: [0.4, 0.4, 0.4], align: "right" });
    y += 14;
    pdf.line(30, y, W - 30, y);
    for (const i of b.items) {
      const img = i.id && images[i.id];
      const rowH = img ? 38 : 16;
      ensure(rowH + 4);
      let nm = clean(i.name);
      const left = img ? 80 : 38, maxW = img ? 250 : 290;
      while (nm.length > 3 && textWidth(nm, 9.5, false) > maxW) nm = nm.slice(0, -2);
      const ty = y + (img ? 22 : 12);
      if (img) {                                   // keep the photo's shape inside a 34x34 box
        const k = Math.min(34 / img.width, 34 / img.height), iw = img.width * k, ih = img.height * k;
        pdf.image(38 + (34 - iw) / 2, y + 2 + (34 - ih) / 2, iw, ih, img);
      }
      pdf.text(left, ty, nm, { size: 9.5 });
      pdf.text(350, ty, String(i.qty), { size: 9.5, align: "right" });
      if (i.price) {
        pdf.text(430, ty, rs(i.price), { size: 9.5, align: "right" });
        pdf.text(W - 38, ty, rs(i.price * i.qty), { size: 9.5, align: "right" });
      }
      y += rowH;
    }
    pdf.line(30, y + 2, W - 30, y + 2);
    y += 8;
    ensure(48);
    pdf.text(W - 140, y + 10, "Kul bill:", { size: 9.5, align: "right" });  pdf.text(W - 38, y + 10, rs(b.total), { size: 9.5, align: "right" });
    pdf.text(W - 140, y + 24, "Ada shuda:", { size: 9.5, align: "right" }); pdf.text(W - 38, y + 24, rs(b.paid), { size: 9.5, align: "right" });
    pdf.rect(W - 230, y + 30, 200, 18, { fill: LIGHT });
    pdf.text(W - 140, y + 43, "Is bill ka baqaya:", { size: 10, bold: true, align: "right" });
    pdf.text(W - 38, y + 43, rs(b.due), { size: 10, bold: true, color: [0.7, 0.15, 0.1], align: "right" });
    y += 66;
  }
  ensure(60);
  pdf.rect(30, y, W - 60, 30, { fill: DARK });
  pdf.text(40, y + 20, "KUL BAQAYA", { size: 12, bold: true, color: [1, 1, 1] });
  pdf.text(W - 40, y + 20, rs(grand), { size: 14, bold: true, color: GOLD, align: "right" });
  y += 46;
  pdf.text(30, y, "Meherbani karke jald ada kar dein. Agar ada ho chuka ho to is ko nazar andaz karein. Shukriya.", { size: 9, color: [0.4, 0.4, 0.4] });
  return pdf.build();
}

// PDF with product photos (async because the photos are loaded first).
async function statementPdfWithImages(name, phone, bills) {
  let images = {};
  try { images = await loadImages(bills); } catch (err) { console.error("[statement] photos:", err.message); }
  return statementPdf(name, phone, bills, images);
}

module.exports = { billsFor, statementText, statementPdf, statementPdfWithImages };
