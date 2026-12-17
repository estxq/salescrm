// Manual (run from a COPY with an empty data/ dir, like the other tests): node security.test.mjs
// Proves the protections added in the security review: each check is the attack, and it must fail.
process.env.PORT = '3841';
await import('./server.js');
const B = 'http://localhost:3841';

const mk = () => {
  const jar = {};
  const call = async (p, m = 'GET', b, headers = {}) => {
    const r = await fetch(B + p, {
      method: m,
      headers: { 'content-type': 'application/json', cookie: Object.entries(jar).map(([k, v]) => k + '=' + v).join('; '), ...headers },
      body: typeof b === 'string' ? b : b ? JSON.stringify(b) : undefined,
    });
    for (const c of r.headers.getSetCookie?.() || []) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const v = kv.slice(i + 1);
      v ? (jar[kv.slice(0, i)] = v) : delete jar[kv.slice(0, i)];
    }
    const t = await r.text();
    let j;
    try { j = JSON.parse(t); } catch { j = t; }
    return { s: r.status, j, h: r.headers };
  };
  call.jar = jar;
  return call;
};
let bad = 0;
const chk = (n, c, d = '') => { console.log(c ? 'ok  ' : 'FAIL', n, c ? '' : String(d).slice(0, 300)); if (!c) bad++; };
const future = (days) => new Date(Date.now() + days * 86400000).toISOString();
const local = (iso) => new Date(new Date(iso).getTime() + 8 * 3600e3).toISOString().slice(0, 16);

// A team of one Caller and one Agent.
const caller = mk(), agent = mk(), anon = mk();
await caller('/api/auth/signup', 'POST', { mode: 'create', name: 'Cal', email: 'cal@x.com', password: 'caller-pass-1', role: 'caller', team_name: 'T', callers: 1, agents: 1 });
const me = await caller('/api/auth/me');
const code = me.j.invite.code;
await agent('/api/auth/signup', 'POST', { mode: 'join', name: 'Ann', email: 'ann@x.com', password: 'agent-pass-1', role: 'agent', invite_code: code });

// ---------- Headers ----------
const home = await anon('/');
chk('CSP set, scripts only from this site', /script-src 'self'/.test(home.h.get('content-security-policy') || '') && !/script-src[^;]*unsafe-inline/.test(home.h.get('content-security-policy') || ''));
chk('CSP forbids framing + base tag + objects', /frame-ancestors 'none'/.test(home.h.get('content-security-policy')) && /base-uri 'none'/.test(home.h.get('content-security-policy')) && /object-src 'none'/.test(home.h.get('content-security-policy')));
chk('nosniff + no-framing headers', home.h.get('x-content-type-options') === 'nosniff' && home.h.get('x-frame-options') === 'DENY');
chk('X-Powered-By not announced', !home.h.get('x-powered-by'));
const apiRes = await caller('/api/auth/me');
chk('API answers are never cached', /no-store/.test(apiRes.h.get('cache-control') || ''));

// ---------- Cross-site requests ----------
let r = await caller('/api/contacts', 'POST', { name: 'Evil', phone: '90000001' }, { origin: 'https://evil.example' });
chk('a POST claiming to come from another site is refused', r.s === 403, JSON.stringify(r));
r = await caller('/api/contacts', 'POST', { name: 'Evil', phone: '90000002' }, { 'sec-fetch-site': 'cross-site' });
chk('a POST the browser marks cross-site is refused', r.s === 403);
r = await caller('/api/auth/logout', 'POST', undefined, { origin: 'https://evil.example' });
chk('...including logout', r.s === 403);
chk('still logged in after those', (await caller('/api/auth/me')).s === 200);
r = await caller('/api/contacts', 'POST', { name: 'Fine', phone: '90000003', scheduled_at: future(5), scheduled_local: local(future(5)), zoom_link: 'https://zoom.us/j/123456789' }, { origin: B, 'sec-fetch-site': 'same-origin' });
chk('a POST from this site itself works', r.s === 201, JSON.stringify(r.j));
const fineDeal = r.j.deal;

// ---------- Text that would run as code ----------
for (const [label, link] of [['javascript: link', 'javascript:alert(document.cookie)'], ['quote that breaks out of an attribute', 'https://zoom.us/j/1"onmouseover="alert(1)'], ['markup in a link', 'https://zoom.us/j/1<img src=x onerror=alert(1)>'], ['plain http-less text', 'zoom.us/j/123']]) {
  r = await caller('/api/contacts', 'POST', { name: 'X ' + label, phone: '9' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0'), scheduled_at: future(6), scheduled_local: local(future(6)), zoom_link: link });
  chk(`Zoom link refused: ${label}`, r.s === 400, JSON.stringify(r.j));
}
r = await caller(`/api/deals/${fineDeal.id}/reschedule`, 'POST', { scheduled_at: future(7), scheduled_local: local(future(7)), zoom_link: 'javascript:alert(1)' });
chk('...also when rescheduling', r.s === 400);
r = await caller(`/api/deals/${fineDeal.id}/schedule`, 'POST', { scheduled_at: future(7), scheduled_local: local(future(7)), zoom_link: 'data:text/html,<script>alert(1)</script>' });
chk('...and when scheduling', r.s === 400);

// ---------- Values that are not text ----------
r = await caller('/api/contacts', 'POST', { name: { $gt: '' }, phone: '90001111' });
chk('a name that is an object is refused', r.s === 400, JSON.stringify(r.j));
r = await caller('/api/contacts', 'POST', { name: ['a', 'b'], phone: '90001112' });
chk('a name that is a list is refused', r.s === 400);
r = await caller(`/api/contacts/${fineDeal.contact_id}`, 'PATCH', { name: { x: 1 } });
chk('editing a name into an object is refused', r.s === 400);
r = await caller(`/api/contacts/${fineDeal.contact_id}`, 'PATCH', { name: 12345, notes: 'n'.repeat(5000) });
chk('a number becomes text, notes are capped', r.s === 200 && r.j.name === '12345' && r.j.notes.length === 2000, JSON.stringify(r.j).slice(0, 150));
chk('the contact list still loads afterwards', (await caller('/api/contacts')).s === 200 && (await agent('/api/contacts')).s === 200);
await caller(`/api/contacts/${fineDeal.contact_id}`, 'PATCH', { name: 'Fine' });
r = await caller('/api/contacts', 'POST', '{"name": "oops"');
chk('broken JSON is a 400, not a server error', r.s === 400, JSON.stringify(r));
const big = await caller('/api/contacts', 'POST', { name: 'x', notes: 'y'.repeat(300000) });
chk('an oversized request is refused', big.s === 413 || big.s === 400, big.s);

// ---------- Calendar file injection ----------
await caller(`/api/contacts/${fineDeal.contact_id}`, 'PATCH', { name: 'Bob\r\nATTENDEE:mailto:evil@x.com\nDESCRIPTION:pwn' });
const ics = await caller(`/api/deals/${fineDeal.id}/calendar.ics`);
const lines = String(ics.j).split(/\r\n/);
chk('a name with line breaks cannot add lines to the .ics file', ics.s === 200 && !lines.some((l) => /^ATTENDEE/.test(l)) && lines.filter((l) => /^DESCRIPTION/.test(l)).length === 1, lines.join(' | ').slice(0, 300));
await caller(`/api/contacts/${fineDeal.contact_id}`, 'PATCH', { name: 'Fine' });

// ---------- Zoom meeting ids ----------
for (const evil of ['..%2Fusers%2Fme', '%2e%2e%2fusers%2fme%2f', '123%2F..%2F..%2Fusers%2Fme', 'abc', '1e9', '12 34']) {
  for (const [m, path, body] of [
    ['DELETE', `/api/zoom-meetings/${evil}`, {}],
    ['POST', `/api/zoom-meetings/${evil}/reschedule`, { scheduled_at: future(8), scheduled_local: local(future(8)) }],
  ]) {
    r = await caller(path, m, body);
    chk(`${m} with Zoom id "${decodeURIComponent(evil)}" never reaches Zoom`, r.s === 400 && /not a Zoom meeting id/.test(r.j.error || ''), JSON.stringify(r));
  }
  r = await agent(`/api/zoom-meetings/${evil}/outcome`, 'POST', { outcome: 'follow_up' });
  chk(`Agent route with "${decodeURIComponent(evil)}" refused too`, r.s === 400);
}

// ---------- Who may read what ----------
chk('Agent cannot read the leads sheet', (await agent('/api/leads')).s === 403);
chk('Caller can', (await caller('/api/leads')).s === 200);

// ---------- Cron ----------
process.env.CRON_SECRET = 'cron-secret-value';
chk('cron without the secret is refused', (await anon('/api/cron/reminders')).s === 401);
chk('cron with a wrong secret of the same length is refused', (await anon('/api/cron/reminders', 'GET', undefined, { authorization: 'Bearer cron-secret-valuX' })).s === 401);
chk('cron with the secret works', (await anon('/api/cron/reminders', 'GET', undefined, { authorization: 'Bearer cron-secret-value' })).s === 200);
delete process.env.CRON_SECRET;
const first = await anon('/api/cron/reminders');
const second = await anon('/api/cron/reminders');
chk('with no secret set it still cannot be hammered', first.s === 200 && second.s === 429, `${first.s} ${second.s}`);

// ---------- Mangled cookie ----------
r = await anon('/api/auth/me', 'GET', undefined, { cookie: 'sh_session=%E0%A4%A' });
chk('a mangled cookie is "not logged in", not a crash', r.s === 401, r.s);

// ---------- Sessions end when the password changes ----------
const stolen = mk();
await stolen('/api/auth/login', 'POST', { email: 'cal@x.com', password: 'caller-pass-1' });
chk('a second browser is signed in', (await stolen('/api/auth/me')).s === 200);
r = await caller('/api/auth/change-password', 'POST', { current_password: 'caller-pass-1', new_password: 'caller-pass-2' });
chk('password changed', r.s === 200);
chk('the other browser is signed out by it', (await stolen('/api/auth/me')).s === 401);
chk('...and every API call from it is refused', (await stolen('/api/contacts')).s === 401);
chk('the browser that changed it stays signed in', (await caller('/api/auth/me')).s === 200);
chk('...and keeps working through the gate', (await caller('/api/contacts')).s === 200);

// ---------- ...and when it is reset ----------
const thief = mk();
await thief('/api/auth/login', 'POST', { email: 'cal@x.com', password: 'caller-pass-2' });
const notifCode = async () => {
  const n = (await agent('/api/notifications?status=new')).j.filter((x) => x.type === 'password_reset');
  return n.length ? n[0].message.match(/(\d{3}) (\d{3})/).slice(1, 3).join('') : null;
};
await anon('/api/auth/forgot-password', 'POST', { email: 'cal@x.com' });
let real = await notifCode();
chk('the teammate sees a reset code', /^\d{6}$/.test(real || ''), real);
const wrongOf = (c) => String((Number(c) + 1) % 1000000).padStart(6, '0');
r = await anon('/api/auth/reset-password', 'POST', { email: 'cal@x.com', code: real, new_password: 'caller-pass-3' });
chk('reset with the right code works', r.s === 200, JSON.stringify(r.j));
chk('a browser logged in before the reset is signed out', (await thief('/api/auth/me')).s === 401);
chk('the new password works', (await mk()('/api/auth/login', 'POST', { email: 'cal@x.com', password: 'caller-pass-3' })).s === 200);

// ---------- Guessing reset codes, forever ----------
// Each code allows 6 guesses, and asking for a new code used to hand out 6 more, without end.
let guesses = 0;
let spentRight = null;
for (let round = 0; round < 3 && guesses < 10; round++) {
  await anon('/api/auth/forgot-password', 'POST', { email: 'cal@x.com' });
  real = await notifCode();
  if (!real) break;
  spentRight = real;
  for (let i = 0; i < 6 && guesses < 10; i++) {
    await anon('/api/auth/reset-password', 'POST', { email: 'cal@x.com', code: wrongOf(real), new_password: 'whatever-123' });
    guesses++;
  }
  // a fresh code is allowed once the last one is spent (unless the hourly cap has been reached)
}
await anon('/api/auth/forgot-password', 'POST', { email: 'cal@x.com' });
real = (await notifCode()) || spentRight;
r = await anon('/api/auth/reset-password', 'POST', { email: 'cal@x.com', code: real, new_password: 'caller-pass-4' });
chk('after 10 wrong guesses, even the right code is refused (new codes do not refill the guesses)', r.s === 400, JSON.stringify(r.j));
chk('...and the password was not changed', (await mk()('/api/auth/login', 'POST', { email: 'cal@x.com', password: 'caller-pass-3' })).s === 200);

// ---------- A flood of simultaneous login guesses ----------
const attacker = mk();
const flood = await Promise.all(Array.from({ length: 60 }, (_, i) => attacker('/api/auth/login', 'POST', { email: 'ann@x.com', password: 'guess-' + i })));
const reachedPasswordCheck = flood.filter((x) => x.s === 401).length;
chk(`60 guesses at once: only ${reachedPasswordCheck} (max 10) were even checked`, reachedPasswordCheck <= 10, reachedPasswordCheck);
chk('...the rest were turned away', flood.filter((x) => x.s === 429).length >= 50);
chk('while it is locked even the right password is refused', (await mk()('/api/auth/login', 'POST', { email: 'ann@x.com', password: 'agent-pass-1' })).s === 429);

// ---------- Passwords cannot be absurdly long ----------
r = await mk()('/api/auth/signup', 'POST', { mode: 'create', name: 'Long', email: 'long@x.com', password: 'p'.repeat(500), role: 'caller', team_name: 'L' });
chk('a 500-character password is refused', r.s === 400, JSON.stringify(r.j));

// ---------- Sign-ups from one address are limited ----------
const results = [];
for (let i = 0; i < 25; i++) results.push((await mk()('/api/auth/signup', 'POST', { mode: 'join', name: 'N' + i, email: `spray${i}@x.com`, password: 'password-' + i, role: 'agent', invite_code: 'AAAA-AAAA' })).s);
chk('guessing invite codes from one address is cut off', results.includes(429), results.join(','));

console.log(bad ? `${bad} FAILED` : 'ALL PASSED');
process.exit(bad ? 1 : 0);
