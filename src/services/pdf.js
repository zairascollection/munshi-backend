// A tiny PDF writer (text, rectangles, lines) with no dependencies, so a
// report can be produced on any server without installing anything. Uses
// the built-in Helvetica fonts; text outside Latin-1 becomes "?".
const W = 595, H = 842; // A4 in points

// Helvetica character widths (1/1000 em) for ASCII 32..126, used to right-align numbers.
const HW = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];

function clean(str) {
  return String(str === null || str === undefined ? "" : str)
    .replace(/[\u2013\u2014\u2212]/g, "-").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/\u2026/g, "...").replace(/[\u2192\u25b6]/g, ">").replace(/\u2713/g, "ok")
    .replace(/[^\x20-\x7e\xa0-\xff]/g, "?");
}
const esc = (s) => clean(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

function textWidth(str, size, bold) {
  let w = 0;
  for (const ch of clean(str)) {
    const c = ch.charCodeAt(0);
    w += c >= 32 && c <= 126 ? HW[c - 32] : 556;
  }
  return (w / 1000) * size * (bold ? 1.07 : 1);
}

const num = (v) => (Math.round(v * 100) / 100).toString();
const col = (c) => c.map((x) => num(x)).join(" ");

class Pdf {
  constructor() { this.pages = []; this.cur = null; this.images = []; this.addPage(); }
  addPage() { this.cur = []; this.pages.push(this.cur); return this.pages.length; }
  // y is measured from the TOP of the page, like a screen.
  text(x, y, str, { size = 10, bold = false, color = [0.1, 0.1, 0.1], align = "left" } = {}) {
    let px = x;
    if (align === "right") px = x - textWidth(str, size, bold);
    else if (align === "center") px = x - textWidth(str, size, bold) / 2;
    this.cur.push(`BT /${bold ? "F2" : "F1"} ${num(size)} Tf ${col(color)} rg ${num(px)} ${num(H - y)} Td (${esc(str)}) Tj ET`);
  }
  rect(x, y, w, h, { fill, stroke, lineWidth = 0.6 } = {}) {
    const ops = [];
    if (fill) ops.push(`${col(fill)} rg`);
    if (stroke) ops.push(`${col(stroke)} RG ${num(lineWidth)} w`);
    ops.push(`${num(x)} ${num(H - y - h)} ${num(w)} ${num(h)} re ${fill && stroke ? "B" : fill ? "f" : "S"}`);
    this.cur.push(ops.join(" "));
  }
  // JPEG only (the app stores photos as JPEG). `jpeg` = { data: Buffer, width, height, comps }.
  image(x, y, w, h, jpeg) {
    let i = this.images.indexOf(jpeg);
    if (i < 0) { this.images.push(jpeg); i = this.images.length - 1; }
    this.cur.push(`q ${num(w)} 0 0 ${num(h)} ${num(x)} ${num(H - y - h)} cm /Im${i + 1} Do Q`);
  }
  line(x1, y1, x2, y2, { color = [0.8, 0.8, 0.8], width = 0.5 } = {}) {
    this.cur.push(`${col(color)} RG ${num(width)} w ${num(x1)} ${num(H - y1)} m ${num(x2)} ${num(H - y2)} l S`);
  }
  build() {
    const objs = []; // index = object number - 1
    const add = (body) => { objs.push(body); return objs.length; };
    add("<< /Type /Catalog /Pages 2 0 R >>");           // 1
    add("PAGES");                                        // 2 (filled below)
    add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");       // 3
    add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");  // 4
    const imgNos = this.images.map((im) => add(
      `<< /Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /${im.comps === 1 ? "DeviceGray" : "DeviceRGB"} /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.data.length} >>\nstream\n${im.data.toString("latin1")}\nendstream`));
    const xobj = imgNos.length ? ` /XObject << ${imgNos.map((n, i) => `/Im${i + 1} ${n} 0 R`).join(" ")} >>` : "";
    const kids = [];
    for (const ops of this.pages) {
      const stream = ops.join("\n");
      const contentNo = add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
      const pageNo = add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobj} >> /Contents ${contentNo} 0 R >>`);
      kids.push(`${pageNo} 0 R`);
    }
    objs[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;

    let out = "%PDF-1.4\n";
    const offsets = [];
    objs.forEach((body, i) => {
      offsets.push(Buffer.byteLength(out, "latin1"));
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, "latin1");
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    offsets.forEach((o) => { out += `${String(o).padStart(10, "0")} 00000 n \n`; });
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  }
}

// Reads size and colour channels from a JPEG; null if it is not a usable one.
function readJpeg(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let o = 2;
  while (o + 9 < buf.length) {
    if (buf[o] !== 0xff) { o += 1; continue; }
    const m = buf[o + 1];
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { o += 2; continue; }
    const len = buf.readUInt16BE(o + 2);
    if ([0xc0, 0xc1, 0xc2].includes(m)) {
      const comps = buf[o + 9];
      if (![1, 3].includes(comps) || buf[o + 4] !== 8) return null;     // CMYK / odd depth: skip
      return { data: buf, height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7), comps };
    }
    o += 2 + len;
  }
  return null;
}

module.exports = { readJpeg, Pdf, textWidth, W, H, clean };
