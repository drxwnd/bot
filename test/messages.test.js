// Messages between customers and tradies, tradies rating customers, and "open to offers" budgets.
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

const thread = (jobId, tradieId) => db.prepare('SELECT * FROM messages WHERE job_id = ? AND tradie_id = ? ORDER BY id').all(jobId, tradieId);

test('a tradie asks a question, the customer is emailed, sees it as unread, and replies', async () => {
  const customer = makeUser('customer', 'Carla');
  const plumber = makeTradie('plumbing', 'Pete');
  const jobId = makeJob(customer.id);

  const t = await login(plumber.email);
  assert.match((await t.get(`/jobs/${jobId}`)).text, /Ask the customer a question/);
  await t.get(`/messages/${jobId}/${plumber.id}`);
  const res = await t.post(`/messages/${jobId}/${plumber.id}`, { body: 'Is the tap a single lever mixer, and do you have the new one already?' });
  assert.strictEqual(res.status, 302);
  assert.strictEqual(thread(jobId, plumber.id).length, 1);
  await mailer.flush();
  assert.ok(mailer.outbox.some((m) => m.to === customer.email && m.kind === 'message'), 'customer emailed');

  const c = await login(customer.email);
  assert.match((await c.get('/dashboard')).text, /Messages \(1\)/);
  const inbox = await c.get('/messages');
  assert.match(inbox.text, /Pete Co/);
  assert.match(inbox.text, /1 new/);
  await c.get(`/messages/${jobId}/${plumber.id}`);
  assert.ok(thread(jobId, plumber.id)[0].read_at, 'read when opened');
  assert.doesNotMatch((await c.get('/dashboard')).text, /Messages \(1\)/);
  await c.post(`/messages/${jobId}/${plumber.id}`, { body: 'Yes, single lever, and the new one is here.' });
  assert.strictEqual(thread(jobId, plumber.id)[1].from_side, 'customer');
});

test("contact details are refused until the job is paid, then they're fine", async () => {
  const customer = makeUser('customer', 'Dee');
  const plumber = makeTradie('plumbing', 'Phil');
  const jobId = makeJob(customer.id);
  const t = await login(plumber.email);
  await t.get(`/messages/${jobId}/${plumber.id}`);
  await t.post(`/messages/${jobId}/${plumber.id}`, { body: 'Easier to chat, call me on 0412 345 678' });
  assert.strictEqual(thread(jobId, plumber.id).length, 0);
  // What they typed comes back so they can fix it.
  assert.match((await t.get(`/messages/${jobId}/${plumber.id}`)).text, /call me on 0412 345 678<\/textarea>/);

  award(jobId, plumber.id, 'paid');
  await t.get(`/messages/${jobId}/${plumber.id}`);
  await t.post(`/messages/${jobId}/${plumber.id}`, { body: "I'll be there at 8. My mobile is 0412 345 678 if anything changes." });
  assert.strictEqual(thread(jobId, plumber.id).length, 1);
});

test("who can't message: wrong trade, other customers, cold starts, losing tradies; admins only read", async () => {
  const customer = makeUser('customer', 'Eve');
  const other = makeUser('customer', 'Olga');
  const plumber = makeTradie('plumbing', 'Pam');
  const winner = makeTradie('plumbing', 'Will');
  const sparky = makeTradie('electrical', 'Sid');
  const jobId = makeJob(customer.id);

  const s = await login(sparky.email);
  await s.get(`/messages/${jobId}/${sparky.id}`);
  await s.post(`/messages/${jobId}/${sparky.id}`, { body: 'Could I quote on this one too?' });
  assert.strictEqual(thread(jobId, sparky.id).length, 0, 'wrong trade');

  const o = await login(other.email);
  assert.strictEqual((await o.get(`/messages/${jobId}/${plumber.id}`)).status, 404, "someone else's job");

  const c = await login(customer.email);
  await c.get(`/messages/${jobId}/${plumber.id}`);
  await c.post(`/messages/${jobId}/${plumber.id}`, { body: 'Hi, are you free this week?' });
  assert.strictEqual(thread(jobId, plumber.id).length, 0, "customers don't start conversations with tradies who haven't quoted or written");

  const p = await login(plumber.email);
  await p.get(`/messages/${jobId}/${plumber.id}`);
  await p.post(`/messages/${jobId}/${plumber.id}`, { body: 'Is there access from the back lane?' });
  award(jobId, winner.id, 'awarded');
  await p.get(`/messages/${jobId}/${plumber.id}`);
  await p.post(`/messages/${jobId}/${plumber.id}`, { body: 'Still keen if it falls through.' });
  assert.strictEqual(thread(jobId, plumber.id).length, 1, 'closed once the job went to another tradie');

  const adminId = makeUser('admin').email;
  const a = await login(adminId);
  const page = await a.get(`/messages/${jobId}/${plumber.id}`);
  assert.strictEqual(page.status, 200);
  assert.match(page.text, /access from the back lane/);
  assert.doesNotMatch(page.text, /name="body"/);
});

test('the winning tradie rates the customer on a finished job; other tradies see it, the customer never does', async () => {
  const customer = makeUser('customer', 'Fiona');
  const plumber = makeTradie('plumbing', 'Gus');
  const nextPlumber = makeTradie('plumbing', 'Hal');
  const done = makeJob(customer.id);
  award(done, plumber.id, 'completed');

  const t = await login(plumber.email);
  assert.match((await t.get('/dashboard')).text, /Rate customer/);
  const page = await t.get(`/jobs/${done}`);
  assert.match(page.text, /How was Fiona to work for/);
  await t.post(`/jobs/${done}/customer-review`, { rating: '5', comment: 'Clear about the job and paid promptly.' });
  await t.post(`/jobs/${done}/customer-review`, { rating: '1', comment: 'second go' });
  const rows = db.prepare('SELECT * FROM customer_reviews WHERE job_id = ?').all(done);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].rating, 5);

  // Another tradie sees it on the customer's next job.
  const next = makeJob(customer.id);
  const h = await login(nextPlumber.email);
  const seen = await h.get(`/jobs/${next}`);
  assert.match(seen.text, /This customer:/);
  assert.match(seen.text, /paid promptly/);

  // The customer doesn't.
  const c = await login(customer.email);
  assert.doesNotMatch((await c.get(`/jobs/${next}`)).text, /paid promptly/);
  assert.doesNotMatch((await c.get(`/jobs/${done}`)).text, /paid promptly/);

  // A tradie who didn't do the job can't rate it.
  await h.post(`/jobs/${done}/customer-review`, { rating: '1' });
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM customer_reviews WHERE job_id = ?').get(done).n, 1);
});

test('"open to offers" is a budget a job can be posted with', async () => {
  const b = browser();
  await b.get('/jobs/new');
  assert.match((await b.get('/jobs/new')).text, /Open to offers/);
  const res = await b.form('/jobs', {
    sector: 'housing', title: 'Fix a sagging pergola', trade: 'carpentry', address: '1 Test St, Morley WA 6062',
    description: 'Timber pergola is sagging in the middle. Happy to hear what you would charge.', budget: 'offers', timing: 'flexible',
    name: 'Ivy', email: 'ivy@test.local', password: 'longpassword',
  });
  assert.strictEqual(res.status, 302);
  assert.strictEqual(one("SELECT budget FROM jobs WHERE title = 'Fix a sagging pergola'").budget, 'offers');
});
