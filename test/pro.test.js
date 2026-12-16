// Tradebench Pro (tradie membership) and job boosts.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tradebench-pro-'));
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
  const kind = { electrical: 'electrical-contractor', plumbing: 'plumbing-contractor', aircon: 'arc', painting: 'painter', scaffolding: 'scaffolding' }[trade];
  if (kind) db.prepare("INSERT INTO tradie_licences (user_id, kind, number, status, checked_at) VALUES (?, ?, ?, 'checked', datetime('now'))").run(t.id, kind, `L${t.id}`);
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


const notify = require('../src/notify');
const pro = require('../src/pro');
const payments = require('../src/payments');

function makeTradie(name, { proMember = false, status = 'approved' } = {}) {
  const t = makeUser('tradie', name);
  db.prepare(`INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurance_expiry, payouts_enabled, stripe_account_id, approved_at, pro_until, pro_sub_id)
    VALUES (?, ?, '51824753556', 'housing', 'tiling', 'northern', ?, '2030-01-01', 1, 'acct_x', datetime('now'), ?, ?)`)
    .run(t.id, `${name} Tiling`, status, proMember ? '2030-01-01 00:00:00' : null, proMember ? 'sub_simulated' : null);
  return t;
}

function makeJob(customerId, budget) {
  const id = Number(db.prepare(`INSERT INTO jobs (customer_id, sector, title, trade, suburb, postcode, region, address, description, budget, timing, status)
    VALUES (?, 'housing', 'Retile the main bathroom', 'tiling', 'Morley', '6062', 'northern', '1 Test St, Morley WA 6062', 'Strip and retile the bathroom floor and walls, about 8 square metres.', ?, 'flexible', 'open')`)
    .run(customerId, budget).lastInsertRowid);
  notify.jobPosted(id);
  return id;
}

const emailsTo = (to, kind) => db.prepare('SELECT * FROM emails WHERE to_email = ? AND kind = ?').all(to, kind);
const quotes = (jobId) => one('SELECT COUNT(*) AS n FROM quotes WHERE job_id = ?', jobId).n;
const QUOTE = { amount: '2500', message: 'Strip, waterproof and retile, all materials included.' };

let customer, proT, plainT;
before(() => {
  customer = makeUser('customer', 'Cara');
  proT = makeTradie('Prime', { proMember: true });
  plainT = makeTradie('Basic');
});

test('bigger jobs: Pro members get the first look, everyone else after it ends', async () => {
  const jobId = makeJob(customer.id, '2k-10k');
  assert.ok(one('SELECT early_until FROM jobs WHERE id = ?', jobId).early_until);
  assert.match(emailsTo(proT.email, 'new_job').at(-1).subject, /^Pro first look/);
  assert.strictEqual(emailsTo(plainT.email, 'new_job').length, 0);

  // The other tradie sees it locked and can't quote yet.
  const plain = await login(plainT.email);
  let page = await plain.get('/dashboard/jobs');
  assert.match(page.text, /Pro members get first look\. Opens to you in/);
  page = await plain.get(`/jobs/${jobId}`);
  assert.match(page.text, /Pro first look\./);
  assert.ok(!page.text.includes(`action="/jobs/${jobId}/quotes"`));
  await plain.post(`/jobs/${jobId}/quotes`, QUOTE);
  assert.strictEqual(quotes(jobId), 0);

  // The Pro member can.
  const p = await login(proT.email);
  await p.get(`/jobs/${jobId}`);
  await p.post(`/jobs/${jobId}/quotes`, QUOTE);
  assert.strictEqual(quotes(jobId), 1);

  // When the first look ends, everyone else is told and can quote.
  db.prepare("UPDATE jobs SET early_until = datetime('now', '-1 minute') WHERE id = ?").run(jobId);
  assert.strictEqual(pro.openEarlyJobs(), 1);
  assert.strictEqual(emailsTo(plainT.email, 'new_job').length, 1);
  assert.strictEqual(emailsTo(proT.email, 'new_job').length, 1, 'the Pro member is not told twice');
  await plain.get(`/jobs/${jobId}`);
  await plain.post(`/jobs/${jobId}/quotes`, QUOTE);
  assert.strictEqual(quotes(jobId), 2);
});

test('small jobs go to everyone at once', () => {
  const before = emailsTo(plainT.email, 'new_job').length;
  const jobId = makeJob(customer.id, 'under-500');
  assert.strictEqual(one('SELECT early_until FROM jobs WHERE id = ?', jobId).early_until, null);
  assert.strictEqual(emailsTo(plainT.email, 'new_job').length, before + 1);
});

test('joining and cancelling Pro (simulated payments)', async () => {
  const t = makeTradie('Joiner');
  const b = await login(t.email);
  let page = await b.get('/dashboard/pro');
  assert.match(page.text, /Get Pro for \$49\.00\/month/);
  let res = await b.post('/dashboard/pro');
  assert.strictEqual(res.location, '/dashboard/pro?joined=1');
  assert.ok(pro.isPro(t.id));
  page = await b.get('/dashboard/pro?joined=1');
  assert.match(page.text, /You're Pro/);
  res = await b.post('/dashboard/pro/cancel');
  const p = one('SELECT * FROM tradie_profiles WHERE user_id = ?', t.id);
  assert.strictEqual(p.pro_sub_id, null);
  assert.ok(pro.isPro(t.id), 'keeps Pro until the end of the month paid for');

  // Not until approved; and customers can't get there.
  const waiting = makeTradie('Waiting', { status: 'pending' });
  const w = await login(waiting.email);
  await w.get('/dashboard/pro');
  await w.post('/dashboard/pro');
  assert.ok(!pro.isPro(waiting.id));
  const c = await login(customer.email);
  res = await c.get('/dashboard/pro');
  assert.notStrictEqual(res.status, 200);
});

test('Pro through Stripe: checkout, then renewals and cancellations from Stripe', async () => {
  const t = makeTradie('Stripey');
  const made = [];
  const stub = {
    checkout: { sessions: { create: async (s) => { made.push(s); return { id: 'cs_test_pro1', url: 'https://checkout.stripe.test/pro' }; } } },
    subscriptions: { retrieve: async (id) => ({ id, status: 'active', items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 40 * 86400 }] } }) },
  };
  payments.useStripe(stub);
  try {
    const url = await pro.startPro({ id: t.id, email: t.email });
    assert.strictEqual(url, 'https://checkout.stripe.test/pro');
    assert.strictEqual(made[0].mode, 'subscription');
    assert.deepStrictEqual(made[0].line_items[0].price_data.recurring, { interval: 'month' });
    assert.strictEqual(made[0].line_items[0].price_data.unit_amount, 4900);
    assert.ok(!pro.isPro(t.id));

    const session = { id: 'cs_test_pro1', status: 'complete', payment_status: 'paid', subscription: 'sub_live1', metadata: made[0].metadata };
    // A session that isn't ours does nothing.
    assert.strictEqual(await pro.confirmSession({ ...session, id: 'cs_other' }), null);
    assert.ok(await pro.confirmSession(session));
    await pro.confirmSession(session); // the webhook and the return page both call it
    assert.ok(pro.isPro(t.id));
    assert.strictEqual(one('SELECT pro_sub_id FROM tradie_profiles WHERE user_id = ?', t.id).pro_sub_id, 'sub_live1');
    assert.strictEqual(one("SELECT COUNT(*) AS n FROM purchases WHERE user_id = ? AND status = 'paid'", t.id).n, 1);

    // Stripe says it was cancelled: Pro ends (after the paid-up date).
    pro.applySubscription({ id: 'sub_live1', status: 'canceled' });
    assert.strictEqual(one('SELECT pro_sub_id FROM tradie_profiles WHERE user_id = ?', t.id).pro_sub_id, null);
  } finally {
    payments.useStripe(null);
  }
});

test('boosting a job: pinned to the top, labelled, and tradies told again', async () => {
  const jobId = makeJob(customer.id, 'under-500');
  const older = makeJob(customer.id, 'under-500');
  db.prepare("UPDATE jobs SET created_at = datetime('now', '-2 days') WHERE id = ?").run(jobId);
  const c = await login(customer.email);
  let page = await c.get(`/jobs/${jobId}`);
  assert.match(page.text, /Boost for \$19\.00/);

  // Someone else can't boost it.
  const other = await login(makeUser('customer').email);
  await other.get('/jobs');
  await other.post(`/jobs/${jobId}/boost`);
  assert.strictEqual(one('SELECT boosted_until FROM jobs WHERE id = ?', jobId).boosted_until, null);

  await c.get(`/jobs/${jobId}`);
  const res = await c.post(`/jobs/${jobId}/boost`);
  assert.strictEqual(res.location, `/jobs/${jobId}?boosted=1`);
  assert.ok(one('SELECT boosted_until FROM jobs WHERE id = ?', jobId).boosted_until);
  assert.strictEqual(one("SELECT COUNT(*) AS n FROM purchases WHERE kind = 'boost' AND job_id = ? AND status = 'paid'", jobId).n, 1);
  assert.ok(emailsTo(plainT.email, 'boosted_job').some((e) => /^Wants quotes fast/.test(e.subject)));

  // Top of the board even though it's older, with the label.
  page = await browser().get('/jobs');
  assert.ok(page.text.indexOf(`href="/jobs/${jobId}"`) < page.text.indexOf(`href="/jobs/${older}"`));
  assert.match(page.text, /class="boost-mark">Boosted/);
  page = await c.get(`/jobs/${jobId}?boosted=1`);
  assert.match(page.text, /Your job is boosted/);
  assert.ok(!page.text.includes('Boost for $19.00'));
});

test('customers see Pro tradies first, labelled, and can invite one to quote', async () => {
  const jobId = makeJob(customer.id, '2k-10k');
  const c = await login(customer.email);
  let page = await c.get(`/jobs/${jobId}`);
  assert.match(page.text, /Tradies for this job/);
  // Three suggestions, Pro members first (earlier tests made several).
  let box = page.text.slice(page.text.indexOf('id="recommended"'));
  box = box.slice(0, box.indexOf('</section>'));
  assert.match(box, /Prime Tiling/);
  assert.strictEqual((box.match(/<li>/g) || []).length, 3);
  assert.match(box.slice(0, box.indexOf('</li>')), /class="pro-mark">Pro/);
  assert.match(page.text, /Pro tradies pay a monthly membership and are shown first/);

  // Inviting a tradie lets them quote straight away, even in the Pro first look.
  await c.post(`/jobs/${jobId}/invite/${plainT.id}`);
  assert.strictEqual(emailsTo(plainT.email, 'job_invite').length, 1);
  await c.get(`/jobs/${jobId}`);
  await c.post(`/jobs/${jobId}/invite/${plainT.id}`);
  assert.strictEqual(emailsTo(plainT.email, 'job_invite').length, 1, 'only invited once');
  const plain = await login(plainT.email);
  await plain.get(`/jobs/${jobId}`);
  await plain.post(`/jobs/${jobId}/quotes`, QUOTE);
  assert.strictEqual(quotes(jobId), 1);

  // A tradie who doesn't do this work can't be invited.
  const sparky = makeUser('tradie', 'Zap');
  db.prepare(`INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurance_expiry, approved_at)
    VALUES (?, 'Zap Co', '51824753556', 'housing', 'fencing', 'northern', 'approved', '2030-01-01', datetime('now'))`).run(sparky.id);
  await c.get(`/jobs/${jobId}`);
  await c.post(`/jobs/${jobId}/invite/${sparky.id}`);
  assert.strictEqual(emailsTo(sparky.email, 'job_invite').length, 0);
});

test('the tradie directory lists Pro members first, labelled, with a note why', async () => {
  const page = await browser().get('/areas/northern');
  assert.ok(page.text.indexOf('Prime Tiling') < page.text.indexOf('Basic Tiling'));
  assert.match(page.text, /class="pro-mark">Pro/);
  assert.match(page.text, /Pro tradies pay a monthly membership and are shown first/);
});
