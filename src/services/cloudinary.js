// Photo hosting on Cloudinary, signed uploads over plain HTTPS (no package).
// Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET in
// Railway. Until then nothing changes: photos stay in the database.
const crypto = require("crypto");

function config() {
  const url = process.env.CLOUDINARY_URL && /^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/.exec(process.env.CLOUDINARY_URL);
  const c = url
    ? { apiKey: url[1], apiSecret: url[2], cloud: url[3] }
    : { apiKey: process.env.CLOUDINARY_API_KEY, apiSecret: process.env.CLOUDINARY_API_SECRET, cloud: process.env.CLOUDINARY_CLOUD_NAME };
  return c.apiKey && c.apiSecret && c.cloud ? c : null;
}
const configured = () => Boolean(config());

// Signature = sha1 of "k1=v1&k2=v2" (keys sorted, file/api_key/resource_type left out) + secret.
function sign(params, secret) {
  const str = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&");
  return crypto.createHash("sha1").update(str + secret).digest("hex");
}

async function upload(dataUrl, folder = "munshi") {
  const c = config();
  if (!c) throw new Error("Cloudinary set nahi hai");
  const timestamp = Math.floor(Date.now() / 1000);
  const toSign = { folder, timestamp };
  const form = new FormData();
  form.append("file", dataUrl);
  form.append("api_key", c.apiKey);
  form.append("timestamp", String(timestamp));
  form.append("folder", folder);
  form.append("signature", sign(toSign, c.apiSecret));
  const res = await fetch(`https://api.cloudinary.com/v1_1/${c.cloud}/image/upload`, { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.secure_url) throw new Error((data.error && data.error.message) || `Cloudinary HTTP ${res.status}`);
  return data.secure_url;
}

module.exports = { configured, upload, sign };
