// Licences for trades that need one by law, the admin check, and the "not verified" reminder.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tradebench-watch-'));
process.env.DATA_DIR = tmp;
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');
process.env.STRIPE_SECRET_KEY = '';
process.env.ADMIN_EMAIL = 'boss@test.local';

const app = require('../server');
const db = require('../src/db');
const mailer = require('../src/mailer');

let server;
let base;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function browser() {
  const cookies = {};
  let csrf = null;
  async function req(method, url, body) {
    const headers = { cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') };
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      const params = new URLSearchParams({ _csrf: csrf });
      for (const [k, v] of Object.entries(body)) params.append(k, v);
      payload = params.toString();
    }
    const res = await fetch(base + url, { method, headers, body: payload, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      cookies[pair.slice(0, i)] = pair.slice(i + 1);
    }
    const text = await res.text();
    const m = text.match(/name="_csrf" value="([a-f0-9]+)"/);
    if (m) csrf = m[1];
    return { status: res.status, location: res.headers.get('location'), text };
  }
  return {
    get: (u) => req('GET', u),
    post: (u, b = {}) => req('POST', u, b),
    form: (u, fields) => {
      const fd = new FormData();
      fd.set('_csrf', csrf);
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      return req('POST', u, fd);
    },
  };
}

const hash = bcrypt.hashSync('longpassword', 4);
const one = (sql, ...a) => db.prepare(sql).get(...a);
let n = 0;

function makeUser(role, name = `User ${++n}`) {
  const email = `u${++n}@test.local`;
  const id = Number(db.prepare("INSERT INTO users (email, password_hash, name, phone, role, email_verified_at) VALUES (?, ?, ?, '0400 000 000', ?, datetime('now'))")
    .run(email, hash, name, role).lastInsertRowid);
  return { id, email };
}
async function login(email) {
  const b = browser();
  await b.get('/login');
  const res = await b.post('/login', { email, password: 'longpassword' });
  assert.strictEqual(res.status, 302, `login ${email}`);
  return b;
}

const security = require('../src/security');
const alerts = [];
security.onAlert = (key, text) => alerts.push({ key, text });
const events = (kind) => one('SELECT COUNT(*) AS n FROM security_events WHERE kind = ?', kind).n;

test('scanners, attack strings and forged forms are recorded; ordinary 404s and searches are not', async () => {
  const b = browser();
  await b.get('/jobs?q=select tiles from bunnings');
  await b.get('/no-such-page');
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM security_events').n, 0);
  let res = await b.get('/.env');
  assert.strictEqual(res.status, 404);
  assert.strictEqual(res.text, 'Not found');
  await b.get('/wp-admin/setup-config.php');
  assert.strictEqual(events('probe'), 2);
  await b.get('/jobs?q=1%27%20OR%201%3D1');
  assert.strictEqual(events('injection'), 1);
  res = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=a@b.c&password=x' });
  assert.strictEqual(res.status, 403);
  assert.strictEqual(events('csrf'), 1);
  // A forged Stripe notice is recorded and emailed straight away (when Stripe is set up; here it's a 404).
  db.exec('DELETE FROM security_events');
});

test('admins hear about wrong passwords on admin accounts; customers poking at admin pages are noted', async () => {
  alerts.length = 0;
  security.resetAlerts();
  const admin = makeUser('admin', 'Boss');
  const b = browser();
  await b.get('/login');
  await b.post('/login', { email: admin.email, password: 'wrong-password' });
  assert.strictEqual(events('admin_login_failed'), 1);
  assert.ok(alerts.some((a) => a.key === 'admin_login_failed' && /Wrong password on an admin account/.test(a.text) && !a.text.includes(admin.email)));
  const c = await login(makeUser('customer').email);
  await c.get('/admin/payments');
  assert.strictEqual(events('admin_probe'), 1);
  db.exec('DELETE FROM security_events');
});

test('an address that keeps attacking is blocked for an hour, the admin is emailed, and can unblock it', async () => {
  alerts.length = 0;
  security.resetAlerts();
  const admin = makeUser('admin', 'Boss Two');
  const a = await login(admin.email);
  const b = browser();
  for (let i = 0; i < 14; i++) await b.get(`/.git/config?${i}`);
  // Blocked: even ordinary pages are refused for this address...
  const res = await b.get('/');
  assert.strictEqual(res.status, 429);
  assert.match(res.text, /Try again in an hour/);
  assert.ok(alerts.some((x) => x.key.startsWith('blocked|') && /blocked address/.test(x.text)));
  // ...but a logged-in admin on the same address isn't locked out, and sees it on the Security page.
  const page = await a.get('/admin/security');
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /Blocked right now/);
  assert.match(page.text, /Looked for files that hackers go after/);
  await a.post('/admin/security/unblock', { ip: '127.0.0.1' });
  assert.strictEqual((await b.get('/')).status, 200);
  // Customers can't see the page.
  db.exec('DELETE FROM security_events');
  const c = await login(makeUser('customer').email);
  assert.notStrictEqual((await c.get('/admin/security')).status, 200);
});
