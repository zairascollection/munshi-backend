// Simulates a phone's authenticator with Node crypto and checks that the
// server accepts a genuine scan and refuses forged / replayed / wrong ones.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const wa = require("../src/services/webauthn");

const origin = "https://munshi.example.com";
const user = { id: "u1", name: "Ali", email: "ali@x.com" };
const sha = (b) => crypto.createHash("sha256").update(b).digest();
const b64u = (b) => Buffer.from(b).toString("base64url");

function cborBytes(buf) { return Buffer.concat([Buffer.from([0x40 + buf.length < 0x58 ? 0x40 + buf.length : 0]), buf]); }
function enc(v) {
  if (typeof v === "number") return v >= 0 ? (v < 24 ? Buffer.from([v]) : Buffer.from([24, v])) : (-1 - v < 24 ? Buffer.from([0x20 + (-1 - v)]) : (-1 - v < 256 ? Buffer.from([0x38, -1 - v]) : Buffer.from([0x39, (-1 - v) >> 8, (-1 - v) & 255])));
  if (Buffer.isBuffer(v)) { const h = v.length < 24 ? Buffer.from([0x40 + v.length]) : Buffer.from([0x58, v.length]); return Buffer.concat([h, v]); }
  if (typeof v === "string") { const b = Buffer.from(v); const h = b.length < 24 ? Buffer.from([0x60 + b.length]) : Buffer.from([0x78, b.length]); return Buffer.concat([h, b]); }
  if (v instanceof Map) { const parts = [Buffer.from([0xa0 + v.size])]; for (const [k, x] of v) { parts.push(enc(k), enc(x)); } return Buffer.concat(parts); }
  throw new Error("enc");
}

const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = publicKey.export({ format: "jwk" });
const credId = crypto.randomBytes(16);

function register(flags = 0x45, o = origin) {
  const opts = wa.registrationOptions(user, o, []);
  const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]);
  const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
  const authData = Buffer.concat([sha(new URL(o).hostname), Buffer.from([flags]), Buffer.alloc(4), Buffer.alloc(16), len, credId, enc(cose)]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: opts.challenge, origin: o }));
  const attestationObject = enc(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
  return { clientDataJSON: b64u(clientDataJSON), attestationObject: b64u(attestationObject) };
}

function assertion({ flags = 0x05, counter = 1, key = privateKey, type = "webauthn.get", o = origin } = {}) {
  const opts = wa.authOptions(user, o, [b64u(credId)]);
  const c = Buffer.alloc(4); c.writeUInt32BE(counter);
  const authenticatorData = Buffer.concat([sha(new URL(o).hostname), Buffer.from([flags]), c]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type, challenge: opts.challenge, origin: o }));
  const signature = crypto.sign("sha256", Buffer.concat([authenticatorData, sha(clientDataJSON)]), key);
  return { authenticatorData: b64u(authenticatorData), clientDataJSON: b64u(clientDataJSON), signature: b64u(signature) };
}

test("registration stores the public key", () => {
  const r = wa.verifyRegistration(user, origin, register());
  assert.strictEqual(r.credentialId, b64u(credId));
  assert.strictEqual(r.jwk.x, jwk.x);
});
test("registration without fingerprint is refused", () => {
  assert.throws(() => wa.verifyRegistration(user, origin, register(0x41)), /confirm nahi/);
});
test("genuine scan is accepted; replay and forgery are not", () => {
  const cred = { credential_id: b64u(credId), public_key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, counter: 0 };
  assert.strictEqual(wa.verifyAssertion(user, origin, assertion(), cred), 1);
  const other = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  assert.throws(() => wa.verifyAssertion(user, origin, assertion({ key: other }), cred), /signature/);
  assert.throws(() => wa.verifyAssertion(user, origin, assertion({ flags: 0x01 }), cred), /Fingerprint/);
  assert.throws(() => wa.verifyAssertion(user, origin, assertion({ counter: 1 }), { ...cred, counter: 5 }), /purana/);
  assert.throws(() => wa.verifyAssertion(user, "https://evil.example.com", assertion(), cred), /match nahi|challenge/i);
  // a challenge can only be used once
  const a = assertion();
  wa.verifyAssertion(user, origin, a, cred);
  assert.throws(() => wa.verifyAssertion(user, origin, a, cred), /Challenge/);
});
