// Production money rules: the hold after payment, the quote limits, refunds of the service fee, and
// keeping customers away from a test checkout until real card payments are switched on.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tradebench-hold-'));
process.env.DATA_DIR = tmp;
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');
process.env.STRIPE_SECRET_KEY = '';
process.env.ADMIN_EMAIL = 'boss@test.local';
process.env.RELEASE_HOLD_DAYS = '3';
process.env.NEW_TRADIE_HOLD_DAYS = '7';
process.env.NEW_TRADIE_JOBS = '3';
process.env.MAX_QUOTE_DOLLARS = '19999';
process.env.CUSTOMER_FEE_PERCENT = '2';

const app = require('../server');
const db = require('../src/db');
const config = require('../src/config');
const payments = require('../src/payments');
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

function makeUser(role, email = `u${++n}@test.local`) {
  return Number(db.prepare("INSERT INTO users (email, password_hash, name, phone, role, email_verified_at) VALUES (?, ?, ?, '0400 000 000', ?, datetime('now'))")
    .run(email, hash, `User ${n}`, role).lastInsertRowid);
}

function makeTradie(trade = 'electrical') {
  const id = makeUser('tradie');
  db.prepare(`INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurance_expiry, payouts_enabled, stripe_account_id, approved_at)
    VALUES (?, ?, '51824753556', 'housing,hotels', ?, 'northern', 'approved', '2030-01-01', 1, 'acct_x', datetime('now'))`).run(id, `Sparky ${id}`, trade);
  // Electrical work needs a checked licence to quote.
  if (trade === 'electrical') db.prepare("INSERT INTO tradie_licences (user_id, kind, number, status, checked_at) VALUES (?, 'electrical-contractor', ?, 'checked', datetime('now'))").run(id, `EC${id}`);
  return id;
}

function makeJob(customerId, { sector = 'housing', status = 'open' } = {}) {
  return Number(db.prepare(`INSERT INTO jobs (customer_id, sector, title, trade, suburb, postcode, region, address, description, budget, timing, status)
    VALUES (?, ?, 'Oven swap or removal', 'electrical', 'Morley', '6062', 'northern', '1 Test St, Morley WA 6062', 'Swap the oven and take the old one away please.', 'under-500', 'flexible', ?)`)
    .run(customerId, sector, status).lastInsertRowid);
}

// A job with an accepted quote and a payment held since `paidDaysAgo`.
function heldJob(customerId, tradieId, paidDaysAgo, amount = 30000) {
  const jobId = makeJob(customerId, { status: 'paid' });
  const quoteId = Number(db.prepare("INSERT INTO quotes (job_id, tradie_id, amount_cents, message, status) VALUES (?, ?, ?, 'Swap and dispose of the old oven.', 'accepted')").run(jobId, tradieId, amount).lastInsertRowid);
  db.prepare('UPDATE jobs SET accepted_quote_id = ? WHERE id = ?').run(quoteId, jobId);
  const paymentId = Number(db.prepare(`INSERT INTO payments (job_id, quote_id, amount_cents, fee_cents, customer_fee_cents, status, paid_at, stripe_charge_id, stripe_payment_intent)
    VALUES (?, ?, ?, 1500, 600, 'held', datetime('now', ?), 'ch_sim', 'pi_sim')`).run(jobId, quoteId, amount, `-${paidDaysAgo} days`).lastInsertRowid);
  return { jobId, quoteId, paymentId };
}

async function login(email) {
  const b = browser();
  await b.get('/login');
  const res = await b.post('/login', { email, password: 'longpassword' });
  assert.strictEqual(res.status, 302, `login ${email}`);
  return b;
}

const payment = (id) => one('SELECT * FROM payments WHERE id = ?', id);
const DAY = 24 * 60 * 60 * 1000;

test("signing off during the hold waits it out, then pays automatically; a new tradie's hold is longer", async () => {
  const customerId = makeUser('customer', 'cust1@test.local');
  const tradieId = makeTradie();
  const { jobId, paymentId } = heldJob(customerId, tradieId, 1);

  const b = await login('cust1@test.local');
  await b.get(`/jobs/${jobId}`);
  const res = await b.post(`/jobs/${jobId}/release`);
  assert.strictEqual(res.status, 302);
  let p = payment(paymentId);
  assert.strictEqual(p.status, 'held', 'not paid out yet');
  assert.ok(p.release_requested_at);
  assert.strictEqual(one('SELECT status FROM jobs WHERE id = ?', jobId).status, 'completed', 'signed off, so it can be reviewed');
  assert.match((await b.get(`/jobs/${jobId}`)).text, /goes to the tradie on/);

  // A brand-new tradie: 7 days from payment.
  const due = payments.releaseDueAt(p);
  const paid = new Date(`${p.paid_at.replace(' ', 'T')}Z`);
  assert.strictEqual(Math.round((due - paid) / DAY), 7);
  await mailer.flush();
  assert.ok(mailer.outbox.some((m) => m.kind === 'release_requested'), 'tradie told the payout date');

  assert.strictEqual(await payments.releaseDue(new Date(Date.now() + 2 * DAY)), 0);
  assert.strictEqual(payment(paymentId).status, 'held');
  assert.strictEqual(await payments.releaseDue(new Date(Date.now() + 7 * DAY)), 1);
  p = payment(paymentId);
  assert.strictEqual(p.status, 'released');
  assert.strictEqual(p.transfer_id, 'tr_simulated');

  // Once a tradie has 3 paid jobs, the hold is 3 days.
  heldJob(customerId, tradieId, 10);
  heldJob(customerId, tradieId, 10);
  for (const r of db.prepare("SELECT id FROM payments WHERE status = 'held'").all()) await payments.release(payment(r.id), { stripe_account_id: 'acct_x' });
  const later = heldJob(customerId, tradieId, 0);
  const lp = payment(later.paymentId);
  assert.strictEqual(Math.round((payments.releaseDueAt(lp) - new Date(`${lp.paid_at.replace(' ', 'T')}Z`)) / DAY), 3);
});

test('after the hold, signing off pays out straight away', async () => {
  const customerId = makeUser('customer', 'cust2@test.local');
  const tradieId = makeTradie();
  const { jobId, paymentId } = heldJob(customerId, tradieId, 8);
  const b = await login('cust2@test.local');
  await b.get(`/jobs/${jobId}`);
  await b.post(`/jobs/${jobId}/release`);
  assert.strictEqual(payment(paymentId).status, 'released');
});

test("a sign-off that can't be paid out when the hold ends stays held and tells the admin once", async () => {
  const customerId = makeUser('customer');
  const tradieId = makeTradie();
  const { paymentId } = heldJob(customerId, tradieId, 1);
  payments.requestRelease(payment(paymentId));
  db.prepare("UPDATE tradie_profiles SET status = 'rejected' WHERE user_id = ?").run(tradieId);
  await payments.releaseDue(new Date(Date.now() + 8 * DAY));
  await payments.releaseDue(new Date(Date.now() + 9 * DAY));
  assert.strictEqual(payment(paymentId).status, 'held');
  await mailer.flush();
  const alerts = mailer.outbox.filter((m) => m.kind === 'admin_alert' && m.text.includes(`Payment ${paymentId} `));
  assert.strictEqual(alerts.length, 1);
});

test('admin refunds: in full gives the service fee back, quote only keeps it', async () => {
  const customerId = makeUser('customer');
  const tradieId = makeTradie();
  const a = heldJob(customerId, tradieId, 1);
  const b = heldJob(customerId, tradieId, 1);
  await payments.refund(payment(a.paymentId), { full: true });
  await payments.refund(payment(b.paymentId));
  assert.strictEqual(payment(a.paymentId).refunded_cents, 30600);
  assert.strictEqual(payment(b.paymentId).refunded_cents, 30000);
});

test('quotes start at $80, and jobs at a home are capped at $7,499', async () => {
  assert.strictEqual(config.maxQuoteFor('housing'), 749900);
  assert.strictEqual(config.maxQuoteFor('hotels'), 1999900);

  const customerId = makeUser('customer');
  const tradieId = makeTradie();
  const email = one('SELECT email FROM users WHERE id = ?', tradieId).email;
  const home = makeJob(customerId);
  const hotel = makeJob(customerId, { sector: 'hotels' });
  const t = await login(email);
  const quote = async (jobId, amount) => {
    await t.get(`/jobs/${jobId}`);
    await t.post(`/jobs/${jobId}/quotes`, { amount, message: 'Disconnect, remove and dispose of the old oven, fit and test the new one.' });
    return one('SELECT amount_cents FROM quotes WHERE job_id = ? AND tradie_id = ?', jobId, tradieId);
  };
  assert.strictEqual(await quote(home, '79'), undefined, 'under $80 refused');
  assert.strictEqual(await quote(home, '7500'), undefined, 'over $7,499 on a home refused');
  assert.strictEqual((await quote(home, '7499')).amount_cents, 749900);
  assert.strictEqual((await quote(hotel, '12000')).amount_cents, 1200000, 'hotels go higher');

  // Posting a home job with a budget band that starts above the cap is refused.
  const c = browser();
  await c.get('/jobs/new');
  const res = await c.form('/jobs', {
    sector: 'housing', title: 'Full kitchen renovation', trade: 'electrical', address: '1 Test St, Morley WA 6062',
    description: 'Gut and refit the whole kitchen, new cabinets, benchtops and appliances.', budget: '10k-50k', timing: 'month',
    name: 'Nina', email: 'nina@test.local', password: 'longpassword',
  });
  assert.strictEqual(res.status, 400);
  assert.match(res.text, /Jobs at a home are limited to \$7,499/);
});

test("until card payments are live, customers can't reach checkout; listed test payers can", async () => {
  const customerId = makeUser('customer', 'cust3@test.local');
  const tradieId = makeTradie();
  const jobId = makeJob(customerId, { status: 'awarded' });
  const quoteId = Number(db.prepare("INSERT INTO quotes (job_id, tradie_id, amount_cents, message, status) VALUES (?, ?, 30000, 'Swap and dispose of the old oven.', 'accepted')").run(jobId, tradieId).lastInsertRowid);
  db.prepare('UPDATE jobs SET accepted_quote_id = ? WHERE id = ?').run(quoteId, jobId);

  config.paymentsLive = false;
  try {
    const b = await login('cust3@test.local');
    const page = await b.get(`/jobs/${jobId}`);
    assert.match(page.text, /Card payments switch on shortly/);
    assert.doesNotMatch(page.text, />Pay by card</);
    await b.post(`/jobs/${jobId}/pay`);
    assert.strictEqual(one('SELECT status FROM jobs WHERE id = ?', jobId).status, 'awarded', 'not paid');
    await mailer.flush();
    assert.ok(mailer.outbox.some((m) => m.kind === 'admin_alert' && m.text.includes(`job ${jobId} `)), 'admin told');

    config.testPayers.push('cust3@test.local');
    assert.match((await b.get(`/jobs/${jobId}`)).text, />Pay by card</);
  } finally {
    config.paymentsLive = true;
    config.testPayers.length = 0;
  }
});
