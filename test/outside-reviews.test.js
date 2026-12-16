// Reviews from customers outside Tradebench: the tradie's link, email confirmation, warning flags,
// and the admin check that every review (outside or from a job) goes through before it's public.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tradebench-msg-'));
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

function makeTradie(trade, name) {
  const t = makeUser('tradie', name);
  db.prepare(`INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurance_expiry, payouts_enabled, stripe_account_id, approved_at)
    VALUES (?, ?, '51824753556', 'housing', ?, 'northern', 'approved', '2030-01-01', 1, 'acct_x', datetime('now'))`).run(t.id, `${name} Co`, trade);
  return t;
}

function makeJob(customerId, status = 'open') {
  return Number(db.prepare(`INSERT INTO jobs (customer_id, sector, title, trade, suburb, postcode, region, address, description, budget, timing, status)
    VALUES (?, 'housing', 'Leaking kitchen tap', 'plumbing', 'Morley', '6062', 'northern', '1 Test St, Morley WA 6062', 'Kitchen tap drips all the time and the handle is loose.', 'under-500', 'flexible', ?)`)
    .run(customerId, status).lastInsertRowid);
}

function award(jobId, tradieId, status) {
  const quoteId = Number(db.prepare("INSERT INTO quotes (job_id, tradie_id, amount_cents, message, status) VALUES (?, ?, 20000, 'Replace the mixer and test for leaks.', 'accepted')").run(jobId, tradieId).lastInsertRowid);
  db.prepare('UPDATE jobs SET accepted_quote_id = ?, status = ? WHERE id = ?').run(quoteId, status, jobId);
  return quoteId;
}

async function login(email) {
  const b = browser();
  await b.get('/login');
  const res = await b.post('/login', { email, password: 'longpassword' });
  assert.strictEqual(res.status, 302, `login ${email}`);
  return b;
}


const outside = (tradieId) => db.prepare('SELECT * FROM outside_reviews WHERE tradie_id = ? ORDER BY id').all(tradieId);
const signals = (id) => db.prepare("SELECT * FROM review_signals WHERE kind = 'outside' AND review_id = ?").get(id);
const form = (extra = {}) => ({
  rating: '5', comment: 'Turned up on time, fixed the leak and cleaned up after. Would book again.',
  work: 'Fixed a leaking shower mixer', work_when: 'quarter', name: 'Rob Smith', suburb: 'Bayswater',
  email: 'rob@example.com', honest: '1',
  sig_screen: '390x844@3', sig_tz: 'Australia/Perth', sig_touch: '5', sig_platform: 'iOS', sig_auto: '0', ...extra,
});

let tradie;
let admin;
let link;


test('the tradie gets a review link (with a QR code) on their profile and reviews page', async () => {
  tradie = makeTradie('plumbing', 'Rita');
  admin = await login(makeUser('admin', 'Boss').email);
  const t = await login(tradie.email);
  const profile = await t.get(`/tradies/${tradie.id}`);
  assert.match(profile.text, /Get reviews from past customers/);
  assert.match(profile.text, /<svg/);
  link = profile.text.match(/value="http:\/\/[^"]+(\/review\/[A-Za-z0-9_-]+)"/)[1];
  assert.match((await t.get('/dashboard/reviews')).text, new RegExp(link));
  // Visitors don't see it.
  assert.doesNotMatch((await browser().get(`/tradies/${tradie.id}`)).text, /Get reviews from past customers/);
  // The tradie opening their own link gets the link back, not a form.
  const own = await t.get(link);
  assert.match(own.text, /your own review link/);
  assert.doesNotMatch(own.text, /name="comment"/);
});

test('an outside customer reviews: confirm email, admin sees signals, approves, it shows labelled', async () => {
  const b = browser();
  await b.get(link);
  // Slow enough not to look like a bot.
  db.prepare('SELECT 1').get();
  const res = await b.post(link, form());
  assert.strictEqual(res.status, 302, (res.text.match(/notice error">([^<]+)/) || [])[1]);
  const [review] = outside(tradie.id);
  assert.strictEqual(review.status, 'unconfirmed');
  const s = signals(review.id);
  assert.strictEqual(s.ip, '127.0.0.1');
  assert.strictEqual(s.timezone, 'Australia/Perth');
  assert.strictEqual(s.screen, '390x844@3');
  assert.ok(s.device_id, 'device id cookie recorded');
  // Same IP as the tradie's own login (in tests everyone is 127.0.0.1).
  assert.ok(JSON.parse(s.flags).includes('tradie_ip'));
  assert.ok(JSON.parse(s.flags).includes('fast'), 'filled in within a second');

  // Can't approve before the email is confirmed.
  await admin.get('/admin/reviews');
  await admin.post(`/admin/reviews/outside/${review.id}/approve`);
  assert.strictEqual(outside(tradie.id)[0].status, 'unconfirmed');

  await mailer.flush();
  const mail = mailer.outbox.find((m) => m.to === 'rob@example.com' && m.kind === 'review_confirm');
  assert.ok(mail, 'confirm email sent');
  const confirmPath = mail.text.match(/(\/review\/confirm\/[A-Za-z0-9_-]+)/)[1];
  assert.match((await b.get(confirmPath)).text, /that's confirmed/);
  assert.strictEqual(outside(tradie.id)[0].status, 'pending');
  await mailer.flush();
  assert.ok(mailer.outbox.some((m) => m.kind === 'review_to_check'), 'admin told');
  // Used links don't work twice.
  assert.strictEqual((await b.get(confirmPath)).status, 404);

  // Not public yet.
  assert.doesNotMatch((await browser().get(`/tradies/${tradie.id}`)).text, /fixed the leak/);
  const queue = await admin.get('/admin/reviews');
  assert.match(queue.text, /fixed the leak/);
  assert.match(queue.text, /Same internet connection/);
  assert.match(queue.text, /Australia\/Perth/);

  await admin.post(`/admin/reviews/outside/${review.id}/approve`);
  const page = await browser().get(`/tradies/${tradie.id}`);
  assert.match(page.text, /fixed the leak/);
  assert.match(page.text, /Job done outside Tradebench/);
  assert.match(page.text, /★<\/span> 5\.0 from 1 review/);
  assert.doesNotMatch(page.text, /rob@example\.com/);
  await mailer.flush();
  assert.ok(mailer.outbox.some((m) => m.to.startsWith('u') && m.kind === 'review_received'), 'tradie told');
});

test('bots and repeats: honeypot, automation, no JavaScript, same email twice, the tradie on their own device', async () => {
  // Honeypot: looks like it worked, saves nothing.
  const bot = browser();
  await bot.get(link);
  const before = outside(tradie.id).length;
  assert.strictEqual((await bot.post(link, form({ website: 'http://spam.example', email: 'bot@example.com' }))).status, 302);
  assert.strictEqual(outside(tradie.id).length, before);

  // A script with no browser details, saying it's automated, using a throwaway email.
  const script = browser();
  await script.get(link);
  await script.post(link, form({ email: 'x@mailinator.com', sig_screen: '', sig_tz: '', sig_auto: '1' }));
  const flags = JSON.parse(signals(outside(tradie.id).at(-1).id).flags);
  for (const f of ['automated', 'no_js', 'throwaway_email', 'repeat_ip']) assert.ok(flags.includes(f), f);

  // The same email can't review the same business twice.
  const again = browser();
  await again.get(link);
  const res = await again.post(link, form());
  assert.strictEqual(res.status, 422);
  assert.match(res.text, /already reviewed this business/);

  // The tradie logs out and reviews themselves from the same browser: caught by the device id.
  const t = await login(tradie.email);
  await t.get('/dashboard');
  await t.post('/logout');
  await t.get(link);
  const selfRes = await t.post(link, form({ email: 'definitely.a.customer@example.com', name: 'Totally Real' }));
  assert.strictEqual(selfRes.status, 302, (selfRes.text.match(/notice error">([^<]+)/) || [])[1]);
  const selfSig = signals(outside(tradie.id).at(-1).id);
  const self = JSON.parse(selfSig.flags);
  assert.ok(self.includes('tradie_device'), 'same device as the tradie');
  assert.ok(self.includes('repeat_device') || self.includes('tradie_device'));
});

test('contact details and short reviews are refused', async () => {
  const b = browser();
  await b.get(link);
  let res = await b.post(link, form({ email: 'kim@example.com', comment: 'Great job, call me on 0412 345 678 anytime' }));
  assert.strictEqual(res.status, 422);
  res = await b.post(link, form({ email: 'kim@example.com', comment: 'Good.' }));
  assert.match(res.text, /20 characters/);
});

test('a new tradie with no business details yet can open every dashboard page without an error', async () => {
  const fresh = makeUser('tradie', 'Brand New');
  const b = await login(fresh.email);
  const pages = ['/dashboard', '/dashboard/account', '/dashboard/account/two-step', '/dashboard/earnings', '/dashboard/earnings.csv',
    '/dashboard/jobs', '/dashboard/payments', '/dashboard/payouts', '/dashboard/profile', '/dashboard/profile/photos', '/dashboard/quotes',
    '/dashboard/reviews', '/invoices', '/messages', '/team', '/work', '/work/new', '/work/schedule', '/work/settings'];
  for (const page of pages) {
    const res = await b.get(page);
    assert.ok(res.status < 500, `${page} gave ${res.status}`);
  }
  const reviews = await b.get('/dashboard/reviews');
  assert.strictEqual(reviews.location, '/dashboard/profile');
});
