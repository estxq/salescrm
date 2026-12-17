import crypto from 'node:crypto';
import { getRaw, setRaw } from './db.js';

// ---------- Signing secret ----------
// Use SESSION_SECRET when it's set; otherwise make one once and keep it in the
// same store as everything else, so a serverless deploy works with no setup.
let secretPromise = null;
export function getSecret() {
  if (!secretPromise) {
    secretPromise = (async () => {
      if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
      let stored = await getRaw('auth_secret');
      if (!stored) {
        await setRaw('auth_secret', crypto.randomBytes(32).toString('hex'));
        stored = await getRaw('auth_secret'); // re-read: if two cold starts raced, both use whichever won
      }
      return stored;
    })().catch((err) => {
      secretPromise = null;
      throw err;
    });
  }
  return secretPromise;
}

// ---------- Passwords (scrypt, per-password salt) ----------
const scrypt = (password, salt) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key)))
  );

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

// Always does the same work whether or not the account exists, so response
// time doesn't reveal which emails are registered.
const DUMMY_HASH = `scrypt$${'00'.repeat(16)}$${'00'.repeat(64)}`;
export async function verifyPassword(password, stored) {
  const [scheme, saltHex, keyHex] = (stored || DUMMY_HASH).split('$');
  if (scheme !== 'scrypt') return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'));
  return stored ? crypto.timingSafeEqual(actual, expected) : false;
}

// ---------- Session cookie ----------
export const COOKIE_NAME = 'sh_session';
// Sliding: every request from a logged-in browser that's a day or more past
// the cookie's last renewal extends it, so regular use never gets logged out —
// only ~3 months of not opening the app at all does.
const SESSION_DAYS = 90;
const RENEW_AFTER_MS = 86400000;
const b64 = (buf) => Buffer.from(buf).toString('base64url');

async function sign(payload) {
  const body = b64(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', await getSecret()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

async function verify(token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const expected = crypto.createHmac('sha256', await getSecret()).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    return payload.exp > Date.now() ? payload : null;
  } catch {
    return null;
  }
}

export function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null; // a mangled cookie is just "no cookie", not a server error
      }
    }
  }
  return null;
}

const isHttps = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';

function setCookie(res, req, name, value, maxAgeSec) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (isHttps(req)) parts.push('Secure');
  const existing = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [].concat(existing || [], parts.join('; ')));
}

// `epoch` is the account's session_epoch (see lib/accounts.js). It is stamped into the cookie, and the cookie only
// counts while it still matches the account's — so changing or resetting a password (which bumps the epoch) signs
// out every other browser that was logged in with the old one, including one a thief might be holding.
export async function startSession(req, res, accountId, epoch = 0) {
  const token = await sign({ uid: accountId, ep: epoch || 0, iat: Date.now(), exp: Date.now() + SESSION_DAYS * 86400000 });
  setCookie(res, req, COOKIE_NAME, token, SESSION_DAYS * 86400);
}

export function endSession(req, res) {
  setCookie(res, req, COOKIE_NAME, '', 0);
}

// The signed contents of the request's session cookie ({ uid, ep, iat, exp }), or null.
export async function readSession(req) {
  return verify(readCookie(req, COOKIE_NAME));
}

// Renews the cookie when it's getting old (see SESSION_DAYS). Called with the account the cookie was just
// checked against.
export async function renewSession(req, res, payload, account) {
  if (res && Date.now() - (payload.iat || 0) > RENEW_AFTER_MS) await startSession(req, res, account.id, account.session_epoch || 0);
}

// Short-lived random value for an OAuth round trip (Zoom, Google), so the
// callback can prove it's the same browser that started it.
export function setOAuthState(req, res, state, provider = 'zoom') {
  setCookie(res, req, `sh_${provider}_state`, state, 600);
}
export function takeOAuthState(req, res, provider = 'zoom') {
  const state = readCookie(req, `sh_${provider}_state`);
  setCookie(res, req, `sh_${provider}_state`, '', 0);
  return state;
}
