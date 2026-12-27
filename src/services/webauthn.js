// Minimal WebAuthn (fingerprint / face / screen-lock on the person's own
// phone) with no dependencies. It stores each person's public key and
// checks a fresh signed challenge every time they punch in or out, with
// "user verification" (the fingerprint itself) required.
// Supports ES256 (Android, iPhone) and RS256 (Windows Hello).
const crypto = require("crypto");

// ---- tiny CBOR reader (only what WebAuthn uses) ----
function cborDecode(buf) {
  let o = 0;
  function readLen(info) {
    if (info < 24) return info;
    if (info === 24) return buf[o++];
    if (info === 25) { const v = buf.readUInt16BE(o); o += 2; return v; }
    if (info === 26) { const v = buf.readUInt32BE(o); o += 4; return v; }
    throw new Error("CBOR length not supported");
  }
  function item() {
    const b = buf[o++];
    const major = b >> 5, info = b & 31;
    if (major === 0) return readLen(info);
    if (major === 1) return -1 - readLen(info);
    if (major === 2) { const n = readLen(info); const v = buf.subarray(o, o + n); o += n; return Buffer.from(v); }
    if (major === 3) { const n = readLen(info); const v = buf.toString("utf8", o, o + n); o += n; return v; }
    if (major === 4) { const n = readLen(info); const a = []; for (let i = 0; i < n; i++) a.push(item()); return a; }
    if (major === 5) { const n = readLen(info); const m = new Map(); for (let i = 0; i < n; i++) { const k = item(); m.set(k, item()); } return m; }
    if (major === 7) { if (info === 20) return false; if (info === 21) return true; if (info === 22) return null; }
    throw new Error("CBOR type not supported");
  }
  return { value: item(), end: o };
}

const b64u = (b) => Buffer.from(b).toString("base64url");
const fromB64u = (s) => Buffer.from(String(s || ""), "base64url");
const sha256 = (b) => crypto.createHash("sha256").update(b).digest();

// ---- challenges: one-time, 5 minutes ----
const challenges = new Map();
function newChallenge(userId, purpose) {
  const c = crypto.randomBytes(32);
  challenges.set(`${purpose}:${userId}`, { c: b64u(c), exp: Date.now() + 5 * 60 * 1000 });
  return b64u(c);
}
function takeChallenge(userId, purpose) {
  const k = `${purpose}:${userId}`;
  const v = challenges.get(k);
  challenges.delete(k);
  if (!v || v.exp < Date.now()) return null;
  return v.c;
}

function checkClientData(clientDataJSON, type, expectedChallenge, origin) {
  const cd = JSON.parse(fromB64u(clientDataJSON).toString("utf8"));
  if (cd.type !== type) throw new Error("Galat request type");
  if (cd.challenge !== expectedChallenge) throw new Error("Challenge purana ya galat hai, dobara koshish karein");
  if (!origin || cd.origin !== origin) throw new Error("Website ka pata match nahi hua");
  return cd;
}

function parseAuthData(ad) {
  if (ad.length < 37) throw new Error("authData chhota hai");
  return { rpIdHash: ad.subarray(0, 32), flags: ad[32], counter: ad.readUInt32BE(33), rest: ad.subarray(37) };
}

function coseToJwk(cose) {
  const kty = cose.get(1), alg = cose.get(3);
  if (kty === 2 && alg === -7) {
    return { kty: "EC", crv: "P-256", x: b64u(cose.get(-2)), y: b64u(cose.get(-3)), alg: "ES256" };
  }
  if (kty === 3 && alg === -257) {
    return { kty: "RSA", n: b64u(cose.get(-1)), e: b64u(cose.get(-2)), alg: "RS256" };
  }
  throw new Error("Is device ki key type support nahi hai");
}

function registrationOptions(user, origin, existingIds) {
  const rpId = new URL(origin).hostname;
  return {
    challenge: newChallenge(user.id, "reg"),
    rp: { name: "Munshi", id: rpId },
    user: { id: b64u(Buffer.from(String(user.id))), name: user.email || user.name, displayName: user.name },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
    excludeCredentials: (existingIds || []).map((id) => ({ type: "public-key", id })),
    timeout: 60000, attestation: "none",
  };
}

// Returns { credentialId, jwk }
function verifyRegistration(user, origin, body) {
  const expected = takeChallenge(user.id, "reg");
  if (!expected) throw new Error("Challenge khatam, dobara koshish karein");
  checkClientData(body.clientDataJSON, "webauthn.create", expected, origin);
  const att = cborDecode(fromB64u(body.attestationObject)).value;
  const authData = att.get("authData");
  const ad = parseAuthData(authData);
  if (!ad.rpIdHash.equals(sha256(new URL(origin).hostname))) throw new Error("rpId match nahi hua");
  if (!(ad.flags & 0x01) || !(ad.flags & 0x04)) throw new Error("Fingerprint / screen lock confirm nahi hua");
  if (!(ad.flags & 0x40)) throw new Error("Key ka data nahi mila");
  const rest = ad.rest;
  const credLen = rest.readUInt16BE(16);
  const credentialId = b64u(rest.subarray(18, 18 + credLen));
  const cose = cborDecode(rest.subarray(18 + credLen)).value;
  return { credentialId, jwk: coseToJwk(cose) };
}

function authOptions(user, origin, credentialIds) {
  return {
    challenge: newChallenge(user.id, "auth"),
    rpId: new URL(origin).hostname,
    allowCredentials: credentialIds.map((id) => ({ type: "public-key", id })),
    userVerification: "required", timeout: 60000,
  };
}

// cred = { credential_id, public_key (jwk object), counter }. Returns new counter.
function verifyAssertion(user, origin, body, cred) {
  const expected = takeChallenge(user.id, "auth");
  if (!expected) throw new Error("Challenge khatam, dobara koshish karein");
  checkClientData(body.clientDataJSON, "webauthn.get", expected, origin);
  const authData = fromB64u(body.authenticatorData);
  const ad = parseAuthData(authData);
  if (!ad.rpIdHash.equals(sha256(new URL(origin).hostname))) throw new Error("rpId match nahi hua");
  if (!(ad.flags & 0x01) || !(ad.flags & 0x04)) throw new Error("Fingerprint confirm nahi hua");
  const key = crypto.createPublicKey({ key: cred.public_key, format: "jwk" });
  const signed = Buffer.concat([authData, sha256(fromB64u(body.clientDataJSON))]);
  const ok = crypto.verify("sha256", signed, key, fromB64u(body.signature));
  if (!ok) throw new Error("Fingerprint ka signature sahi nahi nikla");
  if (ad.counter !== 0 && cred.counter && ad.counter <= Number(cred.counter)) throw new Error("Ye scan purana lagta hai");
  return ad.counter;
}

module.exports = { registrationOptions, verifyRegistration, authOptions, verifyAssertion, cborDecode, b64u };
