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

test('admin account controls: find, edit, reset, suspend and restore, with a history', async () => {
  db.exec('DELETE FROM security_events; DELETE FROM blocked_ips');
  const boss = makeUser('admin', 'Boss Three');
  const a = await login(boss.email);
  const c = makeUser('customer', 'Cara Customer');
  let page = await a.get('/admin/users/find?q=Cara');
  assert.match(page.text, new RegExp(`/admin/users/${c.id}`));
  page = await a.get(`/admin/users/${c.id}`);
  assert.strictEqual(page.status, 200);
  // Edit details, including a new email (not confirmed unless ticked).
  await a.post(`/admin/users/${c.id}/details`, { name: 'Cara Smith', email: 'cara.new@test.local', phone: '0400 111 222', company: '' });
  let u = one('SELECT * FROM users WHERE id = ?', c.id);
  assert.strictEqual(u.name, 'Cara Smith');
  assert.strictEqual(u.email, 'cara.new@test.local');
  assert.strictEqual(u.email_verified_at, null);
  await a.post(`/admin/users/${c.id}/action/confirm-email`);
  assert.ok(one('SELECT email_verified_at FROM users WHERE id = ?', c.id).email_verified_at);
  await a.post(`/admin/users/${c.id}/action/send-reset`);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ?', c.id).n, 1);
  // Suspended: logged out and can't log in.
  const cb = await login('cara.new@test.local');
  await a.post(`/admin/users/${c.id}/action/suspend`, { reason: 'Testing' });
  assert.strictEqual((await cb.get('/dashboard')).status, 302);
  const again = browser();
  await again.get('/login');
  const res = await again.post('/login', { email: 'cara.new@test.local', password: 'longpassword' });
  assert.match(res.text, /This account is suspended/);
  await a.post(`/admin/users/${c.id}/action/restore`);
  await login('cara.new@test.local');
  page = await a.get(`/admin/users/${c.id}`);
  assert.match(page.text, /Suspended: Testing/);
  assert.match(page.text, /Restored the account/);

  // Tradie: business profile, status, ABN check and free Pro.
  const t = makeUser('tradie', 'Tom Tradie');
  db.prepare("INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurance_expiry) VALUES (?, 'Tom Tiling', '51824753556', 'housing', 'tiling', 'northern', 'pending', '2030-01-01')").run(t.id);
  await a.get(`/admin/users/${t.id}`);
  await a.post(`/admin/users/${t.id}/business`, { business_name: 'Tom Tiling & Stone', abn: '51 824 753 556', abn_checked: '1', trades: 'tiling', sectors: 'housing', regions: 'northern', insurer: 'QBE', insurance_expiry: '2030-01-01', status: 'approved', pro_until: '2030-06-30' });
  const p = one('SELECT * FROM tradie_profiles WHERE user_id = ?', t.id);
  assert.strictEqual(p.business_name, 'Tom Tiling & Stone');
  assert.strictEqual(p.status, 'approved');
  assert.strictEqual(p.abn_checked, '51824753556');
  assert.match(p.pro_until, /^2030-06-30/);

  // Support staff can look but not change; customers can't look.
  const support = makeUser('admin', 'Sue Support');
  db.prepare("UPDATE users SET admin_level = 'support' WHERE id = ?").run(support.id);
  const s = await login(support.email);
  assert.strictEqual((await s.get(`/admin/users/${c.id}`)).status, 200);
  await s.post(`/admin/users/${c.id}/details`, { name: 'Hacked', email: 'cara.new@test.local' });
  assert.strictEqual(one('SELECT name FROM users WHERE id = ?', c.id).name, 'Cara Smith');
  const cust = await login(makeUser('customer').email);
  assert.notStrictEqual((await cust.get(`/admin/users/${c.id}`)).status, 200);
});

test('admin can fill in a tradie, plug in an ABN, verify licences and switch account type', async () => {
  db.exec('DELETE FROM security_events; DELETE FROM blocked_ips');
  const a = await login(makeUser('admin', 'Boss Five').email);
  // A customer who's really a tradie: switched over, then their profile filled in for them.
  const c = makeUser('customer', 'Pete Plumber');
  db.prepare("UPDATE users SET email_verified_at = datetime('now') WHERE id = ?").run(c.id);
  await a.get(`/admin/users/${c.id}`);
  await a.post(`/admin/users/${c.id}/action/make-tradie`);
  assert.strictEqual(one('SELECT role FROM users WHERE id = ?', c.id).role, 'tradie');
  let page = await a.get(`/admin/users/${c.id}`);
  assert.match(page.text, /Create business profile/);
  await a.post(`/admin/users/${c.id}/business`, { business_name: 'Pete Plumbing', abn: '51 824 753 556', abn_checked: '1', trades: 'plumbing', sectors: 'housing', regions: 'northern', gst_registered: '1', tickets: 'White card', status: 'approved' });
  const p = one('SELECT * FROM tradie_profiles WHERE user_id = ?', c.id);
  assert.strictEqual(p.business_name, 'Pete Plumbing');
  assert.strictEqual(p.abn_checked, '51824753556');
  assert.strictEqual(p.gst_registered, 1);
  assert.strictEqual(p.status, 'approved');
  // Licence added and verified in one go; then put back, turned down with a reason, and removed.
  await a.post(`/admin/users/${c.id}/licences`, { kind: 'plumbing-contractor', number: 'pc 1234', checked: '1' });
  let l = one('SELECT * FROM tradie_licences WHERE user_id = ?', c.id);
  assert.strictEqual(l.number, 'PC 1234');
  assert.strictEqual(l.status, 'checked');
  assert.ok(require('../src/licences').canWork(c.id, 'plumbing'));
  await a.post(`/admin/users/${c.id}/licences/${l.id}/pending`);
  assert.strictEqual(one('SELECT status FROM tradie_licences WHERE id = ?', l.id).status, 'pending');
  await a.post(`/admin/users/${c.id}/licences/${l.id}/rejected`, {});
  assert.strictEqual(one('SELECT status FROM tradie_licences WHERE id = ?', l.id).status, 'pending');
  await a.post(`/admin/users/${c.id}/licences/${l.id}/rejected`, { note: 'Expired' });
  assert.strictEqual(one('SELECT status FROM tradie_licences WHERE id = ?', l.id).status, 'rejected');
  // Someone else's licence can't be changed through this person.
  const other = makeUser('tradie');
  db.prepare("INSERT INTO tradie_licences (user_id, kind, number) VALUES (?, 'painter', 'X1')").run(other.id);
  const theirs = one('SELECT id FROM tradie_licences WHERE user_id = ?', other.id);
  await a.post(`/admin/users/${c.id}/licences/${theirs.id}/checked`);
  assert.strictEqual(one('SELECT status FROM tradie_licences WHERE id = ?', theirs.id).status, 'pending');
  await a.post(`/admin/users/${c.id}/licences/${l.id}/remove`);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM tradie_licences WHERE user_id = ?', c.id).n, 0);
  page = await a.get(`/admin/users/${c.id}`);
  assert.match(page.text, /Added Plumbing contractor licence<\/strong>: PC 1234, checked on the register/);
  assert.match(page.text, /Removed Plumbing contractor licence PC 1234/);
  // With a business profile they stay a tradie; a customer with jobs stays a customer.
  await a.post(`/admin/users/${c.id}/action/make-customer`);
  assert.strictEqual(one('SELECT role FROM users WHERE id = ?', c.id).role, 'tradie');
  const d = makeUser('customer');
  db.prepare("INSERT INTO jobs (customer_id, title, trade, suburb, postcode, region, description, budget, timing) VALUES (?, 'Tap', 'plumbing', 'Joondalup', '6027', 'northern', 'Leaky tap', 'under-500', 'flexible')").run(d.id);
  await a.post(`/admin/users/${d.id}/action/make-tradie`);
  assert.strictEqual(one('SELECT role FROM users WHERE id = ?', d.id).role, 'customer');
});

test('the ABN register answer is read safely', () => {
  const abr = require('../src/abr');
  const ok = abr.parse('cb({"Abn":"51824753556","AbnStatus":"Active","AbnStatusEffectiveFrom":"2000-01-01","EntityName":"SMITH, JO","EntityTypeName":"Individual/Sole Trader","Gst":null,"AddressState":"WA","AddressPostcode":"6010","BusinessName":["Jo Tiling"],"Message":""})');
  assert.strictEqual(ok.active, true);
  assert.strictEqual(ok.name, 'SMITH, JO');
  assert.deepStrictEqual(ok.businessNames, ['Jo Tiling']);
  assert.match(abr.parse('cb({"Abn":"","Message":"Search text is not a valid ABN or ACN"})').error, /not a valid/);
});

test('founding tradies: approval gives the first ones a free Pro month, once, and the email says so', async () => {
  db.exec('DELETE FROM security_events; DELETE FROM blocked_ips');
  const config = require('../src/config');
  const mailer = require('../src/mailer');
  const a = await login(makeUser('admin', 'Boss Four').email);
  const t = makeUser('tradie', 'Fran Founder');
  db.prepare("UPDATE users SET email_verified_at = datetime('now') WHERE id = ?").run(t.id);
  db.prepare("INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurance_expiry) VALUES (?, 'Fran Fencing', '', 'housing', 'fencing', 'northern', 'pending', '2030-01-01')").run(t.id);
  await a.get('/admin/tradies');
  await a.post(`/admin/tradies/${t.id}/approve`);
  const p = one('SELECT * FROM tradie_profiles WHERE user_id = ?', t.id);
  assert.strictEqual(p.status, 'approved');
  assert.ok(p.founding_pro_at);
  assert.ok(require('../src/pro').isPro(t.id));
  await mailer.flush();
  assert.ok(mailer.outbox.some((m) => m.to === t.email && /Pro free until/.test(m.text || m.body_text || '')));
  // Not given twice, and not once the places are gone.
  assert.strictEqual(require('../src/pro').foundingPerk(t.id), false);
  const was = config.foundingTradies;
  config.foundingTradies = 0;
  const u = makeUser('tradie');
  db.prepare("INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status) VALUES (?, 'X', '', 'housing', 'fencing', 'northern', 'pending')").run(u.id);
  assert.strictEqual(require('../src/pro').foundingPerk(u.id), false);
  config.foundingTradies = was;
  const page = await browser().get('/for-tradies');
  assert.match(page.text, /Founding tradies/);
});

test('a suspended tradie disappears from public pages, the sitemap and job alerts', async () => {
  const t = makeUser('tradie', 'Sam Suspended');
  db.prepare("INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status) VALUES (?, 'Sam Plumbing', '', 'housing', 'plumbing', 'northern', 'approved')").run(t.id);
  const b = browser();
  assert.strictEqual((await b.get(`/tradies/${t.id}`)).status, 200);
  db.prepare("UPDATE users SET suspended_at = datetime('now') WHERE id = ?").run(t.id);
  assert.strictEqual((await b.get(`/tradies/${t.id}`)).status, 404);
  assert.doesNotMatch((await b.get('/sitemap.xml')).text, new RegExp(`/tradies/${t.id}<`));
  assert.doesNotMatch((await b.get('/trades/plumbing')).text, /Sam Plumbing/);
});
