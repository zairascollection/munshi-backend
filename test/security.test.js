const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const t = require("../src/services/totp");
const cl = require("../src/services/cloudinary");

test("TOTP matches RFC 6238 vectors (SHA1)", () => {
  const secret = t.base32(Buffer.from("12345678901234567890"));
  assert.strictEqual(t.totp(secret, 59 * 1000).slice(-6), "287082");        // 94287082
  assert.strictEqual(t.totp(secret, 1111111109 * 1000), "081804");
  assert.strictEqual(t.totp(secret, 20000000000 * 1000), "353130");
});
test("verify accepts neighbours, rejects others", () => {
  const s = t.newSecret(), now = 1700000000000;
  assert.ok(t.verify(s, t.totp(s, now), now));
  assert.ok(t.verify(s, t.totp(s, now - 30000), now));
  assert.ok(!t.verify(s, t.totp(s, now - 120000), now));
  assert.ok(!t.verify(s, "abcdef", now));
});
test("recovery codes hash consistently", () => {
  const r = t.newRecoveryCodes(3);
  assert.strictEqual(r.plain.length, 3);
  assert.strictEqual(t.hashCode(r.plain[0].toUpperCase()), r.hashed[0]);
});
test("Cloudinary signature is sha1 of sorted params + secret", () => {
  const sig = cl.sign({ public_id: "sample", timestamp: 1315060510 }, "abcd");
  assert.strictEqual(sig, crypto.createHash("sha1").update("public_id=sample&timestamp=1315060510abcd").digest("hex"));
});
test("VAPID JWT verifies with the public key", async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pub = publicKey.export({ format: "jwk" });
  const k = { publicKey: "x", privateJwk: privateKey.export({ format: "jwk" }) };
  const poolPath = require.resolve("../src/db/pool");
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: { query: async () => ({ rows: [] }) } };
  const push = require("../src/services/push");
  const jwt = push.vapidJwt("https://fcm.googleapis.com/fcm/send/abc", k);
  const [h, b, s] = jwt.split(".");
  assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${b}`), { key: crypto.createPublicKey({ key: pub, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")));
  assert.strictEqual(JSON.parse(Buffer.from(b, "base64url")).aud, "https://fcm.googleapis.com");
});
