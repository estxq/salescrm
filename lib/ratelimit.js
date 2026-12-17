import crypto from 'node:crypto';
import { getKvClient } from './db.js';

// Counts how often something happens in a time window, so a login / reset / sign-up form can't be hammered.
//
// It has to be ATOMIC. The rest of this app stores whole lists as one value (read, change, write back), which
// is fine for contacts but not for counting wrong passwords: fifty guesses sent at once would all read "0
// failures so far" and all write back "1", and the lockout would never trigger. With Redis this uses INCR,
// which is atomic; locally (one process, no Redis) a plain in-memory map is just as good.
//
// `key` parts are hashed, so an email address never sits in the store in the clear.
const memory = new Map(); // key -> { n, resetAt }

const hashKey = (parts) => 'rl:' + crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);

// Records one hit and says whether it is still within `limit` for this window.
// Returns { ok, count, retryAfterSec }.
export async function hit(parts, { limit, windowSec }) {
  const key = hashKey(parts);
  const kv = await getKvClient();
  if (kv) {
    const count = await kv.incr(key);
    if (count === 1) await kv.expire(key, windowSec);
    let ttl = windowSec;
    if (count > limit) {
      ttl = await kv.ttl(key);
      if (ttl < 0) {
        await kv.expire(key, windowSec); // a key that somehow lost its expiry must not lock people out forever
        ttl = windowSec;
      }
    }
    return { ok: count <= limit, count, retryAfterSec: ttl };
  }
  const now = Date.now();
  let rec = memory.get(key);
  if (!rec || rec.resetAt <= now) {
    rec = { n: 0, resetAt: now + windowSec * 1000 };
    memory.set(key, rec);
    if (memory.size > 5000) for (const [k, v] of memory) if (v.resetAt <= now) memory.delete(k); // keep it small
  }
  rec.n += 1;
  return { ok: rec.n <= limit, count: rec.n, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
}

// Forgets a counter (e.g. after a successful login, so earlier typos don't count against the person).
export async function clear(parts) {
  const key = hashKey(parts);
  const kv = await getKvClient();
  if (kv) await kv.del(key);
  else memory.delete(key);
}

// Test hook: wipes the in-memory counters.
export function resetForTests() {
  memory.clear();
}

// The address a request really came from. On Vercel the platform sets these headers itself (a visitor can't
// choose them); anywhere else they could be forged, so only the socket address is trusted.
export function clientIp(req) {
  if (process.env.VERCEL) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return String(req.headers['x-real-ip'] || xff || req.socket?.remoteAddress || 'unknown');
  }
  return String(req.socket?.remoteAddress || 'unknown');
}
