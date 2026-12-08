const crypto = require("crypto");

// Team passcode sign-in.
//
// App settings:
//   TEAM_PASSCODE  the passcode the team types (at least 12 characters)
//   AUTH_SECRET    a long random string used to sign sessions
//   SESSION_HOURS  optional, default 12
//
// Sessions are signed with a key derived from BOTH settings, so changing the
// passcode (or the secret) signs everyone out immediately.

const MIN_PASSCODE_LENGTH = 12;
const MAX_FAILURES = 10; // per client IP, per window, per server instance
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const FAILURE_DELAY_MS = 750;

class AuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function settings() {
  const passcode = process.env.TEAM_PASSCODE;
  const secret = process.env.AUTH_SECRET;
  if (!passcode || !secret) {
    throw new AuthError(500, "Sign-in isn't set up on the server. Add the TEAM_PASSCODE and AUTH_SECRET settings to the Function App.");
  }
  if (passcode.length < MIN_PASSCODE_LENGTH) {
    throw new AuthError(500, `The TEAM_PASSCODE setting must be at least ${MIN_PASSCODE_LENGTH} characters.`);
  }
  const hours = Number(process.env.SESSION_HOURS) || 12;
  return { passcode, secret, sessionMs: hours * 60 * 60 * 1000 };
}

function signingKey({ passcode, secret }) {
  return crypto.createHmac("sha256", secret).update(passcode).digest();
}

const sign = (key, data) => crypto.createHmac("sha256", key).update(data).digest("base64url");

const sha256 = (text) => crypto.createHash("sha256").update(String(text)).digest();

/** Constant-time comparison of the typed passcode with the configured one. */
function passcodeMatches(input, passcode) {
  return typeof input === "string" && crypto.timingSafeEqual(sha256(input), sha256(passcode));
}

function createSession(now = Date.now()) {
  const config = settings();
  const expiresAt = now + config.sessionMs;
  const payload = Buffer.from(JSON.stringify({ exp: expiresAt })).toString("base64url");
  return { token: `${payload}.${sign(signingKey(config), payload)}`, expiresAt };
}

/** Throws a 401 AuthError unless the Authorization header holds a valid, unexpired session. */
function verifySession(authorizationHeader, now = Date.now()) {
  const config = settings();
  const match = /^Bearer (\S+)$/.exec(authorizationHeader || "");
  if (!match) throw new AuthError(401, "Please sign in with the team passcode.");

  const [payload, signature] = match[1].split(".");
  if (!payload || !signature) throw new AuthError(401, "Please sign in with the team passcode.");

  const expected = Buffer.from(sign(signingKey(config), payload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    throw new AuthError(401, "Your session is no longer valid. Please sign in again.");
  }

  let exp;
  try {
    ({ exp } = JSON.parse(Buffer.from(payload, "base64url").toString()));
  } catch {
    throw new AuthError(401, "Your session is no longer valid. Please sign in again.");
  }
  if (!Number.isFinite(exp) || exp <= now) {
    throw new AuthError(401, "Your session has expired. Please sign in again.");
  }
}

// --- Failed-attempt limiting -------------------------------------------------
// In memory, so each server instance counts separately. It slows guessing; the
// real protection is a long passcode.
const failures = new Map();

function clientIp(req) {
  const forwarded = (req.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
  // Azure appends the port ("1.2.3.4:5678"); keep IPv6 addresses intact.
  return forwarded.replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, "$1") || "unknown";
}

function checkNotLockedOut(ip, now = Date.now()) {
  const entry = failures.get(ip);
  if (entry && entry.resetAt > now && entry.count >= MAX_FAILURES) {
    throw new AuthError(429, "Too many incorrect attempts. Please wait 15 minutes and try again.");
  }
}

function recordFailure(ip, now = Date.now()) {
  const entry = failures.get(ip);
  if (!entry || entry.resetAt <= now) {
    failures.set(ip, { count: 1, resetAt: now + FAILURE_WINDOW_MS });
  } else {
    entry.count++;
  }
}

/** Checks the passcode for a sign-in request and returns a new session. */
async function signIn(passcode, req) {
  const config = settings();
  const ip = clientIp(req);
  checkNotLockedOut(ip);

  if (!passcodeMatches(passcode, config.passcode)) {
    recordFailure(ip);
    await new Promise((r) => setTimeout(r, Number(process.env.AUTH_FAILURE_DELAY_MS ?? FAILURE_DELAY_MS)));
    throw new AuthError(401, "That passcode isn't right.");
  }
  failures.delete(ip);
  return createSession();
}

function resetFailuresForTests() {
  failures.clear();
}

module.exports = { signIn, createSession, verifySession, AuthError, MIN_PASSCODE_LENGTH, resetFailuresForTests };
