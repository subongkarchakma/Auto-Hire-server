/**
 * JWKS client and strict EdDSA JWT verification for the Express backend.
 *
 * No third-party JWT library: tokens are verified with Node's built-in
 * `node:crypto` so the backend stays dependency-free. The validation rules
 * here mirror what Better Auth's `jwt` plugin issues (see the frontend's
 * `lib/auth.ts`).
 *
 * Two failure classes are deliberately kept apart so callers can tell a
 * broken token from a broken auth service:
 *
 *   - `InvalidTokenError`    -> 401 `invalid_token` (the caller's fault)
 *   - `AuthUnavailableError` -> 503 `auth_unavailable` (our fault, fail closed)
 */
import { createPublicKey, verify as cryptoVerify } from "node:crypto";

/** How long a fetched JWKS is trusted before it must be re-fetched. */
const JWKS_TTL_MS = 60_000;

export class InvalidTokenError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidTokenError";
  }
}

export class AuthUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthUnavailableError";
  }
}

/** Cached JWKS, keyed by `kid`. */
const cache = { keys: new Map(), expiresAt: 0, loaded: false };

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new AuthUnavailableError(`${name} is not configured`);
  }
  return value;
}

/**
 * Fetch `AUTH_JWKS_URL` and keep only usable Ed25519 public keys. Anything
 * unexpected about the response means the auth service is not usable, so it
 * fails closed rather than being reported as a bad token.
 */
async function refreshJwks() {
  const url = requireEnv("AUTH_JWKS_URL");

  let response;
  try {
    response = await fetch(url, { headers: { accept: "application/json" } });
  } catch (error) {
    throw new AuthUnavailableError(
      `JWKS endpoint unreachable: ${error.message}`
    );
  }

  if (!response.ok) {
    throw new AuthUnavailableError(
      `JWKS endpoint returned HTTP ${response.status}`
    );
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new AuthUnavailableError("JWKS response is not valid JSON");
  }

  if (!isPlainObject(body) || !Array.isArray(body.keys)) {
    throw new AuthUnavailableError("JWKS response has no `keys` array");
  }

  const keys = new Map();
  for (const jwk of body.keys) {
    if (!isPlainObject(jwk)) continue;
    if (typeof jwk.kid !== "string" || jwk.kid === "") continue;
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") continue;
    if (typeof jwk.x !== "string" || jwk.x === "") continue;
    if (jwk.alg !== undefined && jwk.alg !== "EdDSA") continue;
    keys.set(jwk.kid, jwk);
  }

  if (keys.size === 0) {
    throw new AuthUnavailableError("JWKS response contains no usable keys");
  }

  cache.keys = keys;
  cache.expiresAt = Date.now() + JWKS_TTL_MS;
  cache.loaded = true;
}

/**
 * Resolve the JWK for `kid`, re-fetching when the cache is stale or the key
 * is unknown. A failed refresh means validity cannot be determined, so it
 * fails closed as `AuthUnavailableError` instead of guessing.
 */
async function resolveKey(kid) {
  const isFresh = cache.loaded && Date.now() < cache.expiresAt;

  if (!isFresh || !cache.keys.has(kid)) {
    await refreshJwks();
  }

  const jwk = cache.keys.get(kid);
  if (!jwk) {
    // The refresh succeeded, so the key really is unknown to the issuer.
    throw new InvalidTokenError("token was signed with an unknown key id");
  }
  return jwk;
}

/** Decode one base64url segment, rejecting anything that is not one. */
function decodeBase64Url(segment, label) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment) || segment.length % 4 === 1) {
    throw new InvalidTokenError(`token has a malformed ${label} segment`);
  }

  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(
    base64 + "=".repeat((4 - (base64.length % 4)) % 4),
    "base64"
  );
}

function decodeSegment(segment, label) {
  const buffer = decodeBase64Url(segment, label);

  let parsed;
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new InvalidTokenError(`token has a malformed ${label} segment`);
  }

  if (!isPlainObject(parsed)) {
    throw new InvalidTokenError(`token has a malformed ${label} segment`);
  }
  return parsed;
}

/** Import a stored JWK as a Node public key, double-checking its type. */
function importPublicKey(jwk) {
  let key;
  try {
    key = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: "jwk" });
  } catch {
    throw new AuthUnavailableError("stored JWKS key could not be imported");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new AuthUnavailableError("stored JWKS key is not Ed25519");
  }
  return key;
}

/**
 * Verify a Better Auth JWT: structure, algorithm, key, signature, then
 * claims. Returns `{ header, payload }` on success.
 *
 * Throws `InvalidTokenError` for anything wrong with the token itself and
 * `AuthUnavailableError` when the auth service cannot be consulted.
 */
export async function verifyJwt(token) {
  if (typeof token !== "string" || token === "") {
    throw new InvalidTokenError("token is empty");
  }

  const segments = token.split(".");
  if (segments.length !== 3) {
    throw new InvalidTokenError("token must have exactly three segments");
  }

  const [encodedHeader, encodedPayload, encodedSignature] = segments;
  const header = decodeSegment(encodedHeader, "header");
  const payload = decodeSegment(encodedPayload, "payload");

  // Single allowed algorithm: this rejects `none`, `HS*`, `RS*`, `PS*` and
  // `ES*` outright.
  if (header.alg !== "EdDSA") {
    throw new InvalidTokenError("token uses an unsupported algorithm");
  }
  if (typeof header.kid !== "string" || header.kid === "") {
    throw new InvalidTokenError("token has no key id");
  }

  const jwk = await resolveKey(header.kid);
  const publicKey = importPublicKey(jwk);

  const signedData = Buffer.from(`${encodedHeader}.${encodedPayload}`, "utf8");
  const signature = decodeBase64Url(encodedSignature, "signature");

  let signatureValid;
  try {
    // Ed25519 signs the raw message, so the digest algorithm is `null`.
    signatureValid = cryptoVerify(null, signedData, publicKey, signature);
  } catch {
    throw new InvalidTokenError("token signature could not be verified");
  }
  if (!signatureValid) {
    throw new InvalidTokenError("token signature is invalid");
  }

  verifyClaims(payload);
  return { header, payload };
}

function verifyClaims(payload) {
  const issuer = requireEnv("JWT_ISSUER");
  const audience = requireEnv("JWT_AUDIENCE");

  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw new InvalidTokenError("token has no valid expiry");
  }
  // No clock skew tolerated, matching the issuer's own verification.
  if (payload.exp <= Math.floor(Date.now() / 1000)) {
    throw new InvalidTokenError("token has expired");
  }

  if (payload.iss !== issuer) {
    throw new InvalidTokenError("token has an unexpected issuer");
  }

  // The issuer sends `aud` as a string; accept an array too so a future
  // multi-audience token still validates the same way `jose` does.
  const aud = payload.aud;
  const audienceMatches =
    typeof aud === "string"
      ? aud === audience
      : Array.isArray(aud) && aud.includes(audience);
  if (!audienceMatches) {
    throw new InvalidTokenError("token has an unexpected audience");
  }

  // `sub` is the Mongo `_id` as a 24-character hex string; validating the
  // shape here means the caller can convert it without a throwing guard.
  if (typeof payload.sub !== "string" || !/^[0-9a-f]{24}$/i.test(payload.sub)) {
    throw new InvalidTokenError("token has an invalid subject");
  }
}
