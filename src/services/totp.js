// Two-factor codes (Google Authenticator / Microsoft Authenticator style,
// RFC 6238) with no dependencies, plus one-time recovery codes.
const crypto = require("crypto");

const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf) {
  let bits = "", out = "";
  for (const b of buf) bits += b.toString(2).padStart(8, "0");
  for (let i = 0; i < bits.length; i += 5) out += ALPHA[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
}
function fromBase32(str) {
  let bits = "";
  for (const c of String(str).toUpperCase().replace(/[^A-Z2-7]/g, "")) bits += ALPHA.indexOf(c).toString(2).padStart(5, "0");
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

const newSecret = () => base32(crypto.randomBytes(20));

function hotp(secretB32, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", fromBase32(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const code = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(code % 1000000).padStart(6, "0");
}
const totp = (secret, now = Date.now()) => hotp(secret, Math.floor(now / 30000));

// Accepts the current code and one step either side (clock drift).
function verify(secret, code, now = Date.now()) {
  const c = String(code || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return false;
  const step = Math.floor(now / 30000);
  for (let d = -1; d <= 1; d++) {
    const expect = Buffer.from(hotp(secret, step + d));
    if (crypto.timingSafeEqual(expect, Buffer.from(c))) return true;
  }
  return false;
}

const otpauthUri = (secret, account, issuer = "Munshi") =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&digits=6&period=30`;

// Recovery codes: shown once, stored hashed, each works one time.
const hashCode = (c) => crypto.createHash("sha256").update(String(c).replace(/[\s-]/g, "").toLowerCase()).digest("hex");
function newRecoveryCodes(n = 8) {
  const plain = Array.from({ length: n }, () => {
    const s = crypto.randomBytes(5).toString("hex");
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
  return { plain, hashed: plain.map(hashCode) };
}

module.exports = { newSecret, totp, verify, otpauthUri, newRecoveryCodes, hashCode, base32, fromBase32 };
