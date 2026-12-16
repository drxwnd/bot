// Licences for trades that need one by law, the admin check, and the "not verified" reminder.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tradebench-lic-'));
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


function makeTradie(trades, name) {
  const t = makeUser('tradie', name);
  db.prepare(`INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurance_expiry, payouts_enabled, stripe_account_id, approved_at)
    VALUES (?, ?, '51824753556', 'housing', ?, 'northern', 'approved', '2030-01-01', 1, 'acct_x', datetime('now'))`).run(t.id, `${name} Co`, trades);
  return t;
}

function makeJob(customerId, trade) {
  return Number(db.prepare(`INSERT INTO jobs (customer_id, sector, title, trade, suburb, postcode, region, address, description, budget, timing, status)
    VALUES (?, 'housing', 'Add two power points', ?, 'Morley', '6062', 'northern', '1 Test St, Morley WA 6062', 'Two new double power points in the lounge room please.', 'under-500', 'flexible', 'open')`)
    .run(customerId, trade).lastInsertRowid);
}

const emailsTo = (to, kind) => db.prepare('SELECT * FROM emails WHERE to_email = ? AND kind = ?').all(to, kind);

test('licensed trades: no jobs or quotes until the licence is checked; other trades go ahead', async () => {
  const customer = makeUser('customer');
  const sparky = makeTradie('electrical,handyman', 'Volt');
  const elecJob = makeJob(customer.id, 'electrical');
  const handyJob = makeJob(customer.id, 'handyman');
  const t = await login(sparky.email);

  // Suggested jobs: the handyman job, not the electrical one.
  let page = await t.get('/dashboard/jobs');
  assert.ok(page.text.includes(`/jobs/${handyJob}`));
  assert.ok(!page.text.includes(`/jobs/${elecJob}`));

  // The electrical job page asks for the licence instead of showing the quote form.
  page = await t.get(`/jobs/${elecJob}`);
  assert.match(page.text, /Electrical work needs a licence by law/);
  assert.ok(!page.text.includes(`action="/jobs/${elecJob}/quotes"`));
  let res = await t.post(`/jobs/${elecJob}/quotes`, { amount: '300', message: 'Two double power points, supply and fit.' });
  assert.strictEqual(res.status, 302);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM quotes WHERE job_id = ?', elecJob).n, 0);
  res = await t.post(`/jobs/${handyJob}/quotes`, { amount: '300', message: 'Two double power points, supply and fit.' });
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM quotes WHERE job_id = ?', handyJob).n, 1);

  // The reminder at the bottom names what's missing and links to the Licences page.
  page = await t.get('/dashboard');
  assert.match(page.text, /class="verify-pop"/);
  assert.match(page.text, /not verified for electrical yet/);
  assert.match(page.text, /href="\/dashboard\/licences\?add=electrical-contractor#add">Verify now/);
  // ...but not on the page it points to.
  page = await t.get('/dashboard/licences');
  assert.ok(!page.text.includes('class="verify-pop"'));

  // Adding a licence: cleaned up, and the admin hears about it.
  res = await t.post('/dashboard/licences', { kind: 'electrical-contractor', number: ' ec 012345<script> ' });
  assert.strictEqual(res.status, 302);
  const lic = one('SELECT * FROM tradie_licences WHERE user_id = ?', sparky.id);
  assert.strictEqual(lic.number, 'EC 012345SCRIPT');
  assert.strictEqual(lic.status, 'pending');
  assert.strictEqual(emailsTo('boss@test.local', 'admin_licence').length, 1);
  // Waiting on us: no reminder, still no electrical quotes.
  page = await t.get('/dashboard');
  assert.ok(!page.text.includes('class="verify-pop"'));
  assert.ok(!(await t.get('/dashboard/jobs')).text.includes(`/jobs/${elecJob}`));

  // Bad input is refused.
  res = await t.post('/dashboard/licences', { kind: 'made-up', number: 'EC1' });
  assert.strictEqual(res.status, 400);

  // The admin marks it checked: verified, emailed, jobs and quoting open up, public profile shows it.
  const a = await login(makeUser('admin').email);
  page = await a.get('/admin/tradies');
  assert.match(page.text, /EC 012345SCRIPT/);
  assert.match(page.text, /ols\.demirs\.wa\.gov\.au/);
  res = await a.post(`/admin/licences/${lic.id}/checked`);
  assert.strictEqual(res.status, 302);
  assert.strictEqual(one('SELECT status FROM tradie_licences WHERE id = ?', lic.id).status, 'checked');
  assert.strictEqual(emailsTo(sparky.email, 'licence_checked').length, 1);
  assert.ok((await t.get('/dashboard/jobs')).text.includes(`/jobs/${elecJob}`));
  await t.get(`/jobs/${elecJob}`);
  await t.post(`/jobs/${elecJob}/quotes`, { amount: '300', message: 'Two double power points, supply and fit.' });
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM quotes WHERE job_id = ?', elecJob).n, 1);
  page = await browser().get(`/tradies/${sparky.id}`);
  assert.match(page.text, /Electrical contractor licence/);
  assert.match(page.text, /Checked on the register/);

  // A checked licence can't be removed by the tradie.
  await t.get('/dashboard/licences');
  await t.post(`/dashboard/licences/${lic.id}/delete`);
  assert.ok(one('SELECT id FROM tradie_licences WHERE id = ?', lic.id));
});

test("a licence the admin can't confirm: tradie emailed, reminder comes back; others can't touch licences", async () => {
  const plumber = makeTradie('plumbing', 'Drip');
  const t = await login(plumber.email);
  await t.get('/dashboard/licences');
  await t.post('/dashboard/licences', { kind: 'plumbing-contractor', number: 'PL9999' });
  const lic = one('SELECT * FROM tradie_licences WHERE user_id = ?', plumber.id);

  // Only admins decide licences.
  const other = await login(makeTradie('plumbing', 'Other').email);
  await other.get('/dashboard');
  let res = await other.post(`/admin/licences/${lic.id}/checked`);
  assert.notStrictEqual(res.status, 302);
  assert.strictEqual(one('SELECT status FROM tradie_licences WHERE id = ?', lic.id).status, 'pending');
  // ...and a tradie can't remove someone else's.
  await other.get('/dashboard/licences');
  await other.post(`/dashboard/licences/${lic.id}/delete`);
  assert.ok(one('SELECT id FROM tradie_licences WHERE id = ?', lic.id));

  const a = await login(makeUser('admin').email);
  await a.get('/admin/tradies');
  await a.post(`/admin/licences/${lic.id}/reject`, { note: '' });
  assert.strictEqual(one('SELECT status FROM tradie_licences WHERE id = ?', lic.id).status, 'rejected');
  assert.strictEqual(emailsTo(plumber.email, 'licence_rejected').length, 1);
  const page = await t.get('/dashboard');
  assert.match(page.text, /couldn&#39;t confirm your plumbing contractor licence/);

  // Adding it again puts it back to waiting for a check.
  await t.get('/dashboard/licences');
  await t.post('/dashboard/licences', { kind: 'plumbing-contractor', number: 'PL1000' });
  assert.strictEqual(one('SELECT status, number FROM tradie_licences WHERE id = ?', lic.id).status, 'pending');
});

test('job alerts for a licensed trade only go to tradies with a checked licence', async () => {
  const customer = makeUser('customer');
  const withLicence = makeTradie('aircon', 'Cool');
  const without = makeTradie('aircon', 'Warm');
  db.prepare("INSERT INTO tradie_licences (user_id, kind, number, status) VALUES (?, 'arc', 'L111111', 'checked')").run(withLicence.id);
  const c = await login(customer.email);
  await c.get('/jobs/new');
  const notify = require('../src/notify');
  const jobId = makeJob(customer.id, 'aircon');
  notify.jobPosted(jobId);
  assert.strictEqual(emailsTo(withLicence.email, 'new_job').length, 1);
  assert.strictEqual(emailsTo(without.email, 'new_job').length, 0);
});

test('a tradie with no business details gets the reminder; customers never do', async () => {
  const fresh = makeUser('tradie', 'Newbie');
  const t = await login(fresh.email);
  const page = await t.get('/jobs');
  assert.match(page.text, /Your profile isn&#39;t verified yet/);
  assert.match(page.text, /href="\/dashboard\/profile">Verify now/);
  const c = await login(makeUser('customer').email);
  assert.ok(!(await c.get('/jobs')).text.includes('class="verify-pop"'));
});

test('ABN is optional: approved without one, no Verified badge until an ABN is added and checked', async () => {
  const t = makeUser('tradie', 'Abe');
  const b = await login(t.email);
  await b.get('/dashboard/profile');
  let res = await b.post('/dashboard/profile', { name: 'Abe', phone: '0400 000 000', business_name: 'Abe Tiling', abn: '', sectors: 'housing', trades: 'tiling', regions: 'northern', insurer: 'QBE', insurance_expiry: '2030-01-01' });
  assert.strictEqual(res.status, 302);
  let p = one('SELECT * FROM tradie_profiles WHERE user_id = ?', t.id);
  assert.strictEqual(p.abn, '');
  assert.strictEqual(p.status, 'pending');
  // A wrong ABN is still refused.
  res = await b.post('/dashboard/profile', { name: 'Abe', phone: '0400 000 000', business_name: 'Abe Tiling', abn: '123', sectors: 'housing', trades: 'tiling', regions: 'northern', insurer: 'QBE', insurance_expiry: '2030-01-01' });
  assert.strictEqual(res.status, 400);

  const a = await login(makeUser('admin').email);
  await a.get('/admin/tradies');
  await a.post(`/admin/tradies/${t.id}/approve`);
  assert.strictEqual(one('SELECT status FROM tradie_profiles WHERE user_id = ?', t.id).status, 'approved');
  let page = await browser().get(`/tradies/${t.id}`);
  assert.doesNotMatch(page.text, /class="tag verified"/);
  page = await b.get('/dashboard');
  assert.match(page.text, /Get the Verified badge/);

  // Adding an ABN later keeps them quoting; the admin checks it separately.
  await b.get('/dashboard/profile');
  await b.post('/dashboard/profile', { name: 'Abe', phone: '0400 000 000', business_name: 'Abe Tiling', abn: '51 824 753 556', sectors: 'housing', trades: 'tiling', regions: 'northern', insurer: 'QBE', insurance_expiry: '2030-01-01' });
  p = one('SELECT * FROM tradie_profiles WHERE user_id = ?', t.id);
  assert.strictEqual(p.status, 'approved');
  assert.strictEqual(p.abn, '51824753556');
  assert.doesNotMatch((await browser().get(`/tradies/${t.id}`)).text, /class="tag verified"/);
  page = await a.get('/admin/tradies');
  assert.match(page.text, new RegExp(`/admin/tradies/${t.id}/abn-checked`));
  await a.post(`/admin/tradies/${t.id}/abn-checked`);
  assert.match((await browser().get(`/tradies/${t.id}`)).text, /class="tag verified"/);
});

test('customers are warned before accepting a quote from a tradie who is not verified', async () => {
  const customer = makeUser('customer');
  const noAbn = makeUser('tradie', 'Nobn');
  db.prepare(`INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurance_expiry, approved_at)
    VALUES (?, 'Nobn Tiling', '', 'housing', 'tiling', 'northern', 'approved', '2030-01-01', datetime('now'))`).run(noAbn.id);
  const checked = makeUser('tradie', 'Abby');
  db.prepare(`INSERT INTO tradie_profiles (user_id, business_name, abn, abn_checked, sectors, trades, regions, status, insurance_expiry, approved_at)
    VALUES (?, 'Abby Tiling', '51824753556', '51824753556', 'housing', 'tiling', 'northern', 'approved', '2030-01-01', datetime('now'))`).run(checked.id);
  const jobId = makeJob(customer.id, 'tiling');
  for (const t of [noAbn, checked]) db.prepare("INSERT INTO quotes (job_id, tradie_id, amount_cents, message) VALUES (?, ?, 30000, 'Regrout and seal, materials included.')").run(jobId, t.id);
  const c = await login(customer.email);
  const page = await c.get(`/jobs/${jobId}`);
  const card = (name) => { const s = page.text.slice(page.text.indexOf(name)); return s.slice(0, s.indexOf('Accept quote')); };
  assert.match(card('Nobn Tiling'), /Not verified/);
  assert.match(card('Nobn Tiling'), /This tradie isn't verified/);
  assert.match(card('Nobn Tiling'), /data-confirm="Warning: this tradie is not verified/);
  assert.doesNotMatch(card('Abby Tiling'), /not verified|isn't verified/i);
  assert.match(card('Abby Tiling'), /class="tag verified">Verified/);
});

test('a turned-down tradie sees why, must change something to resubmit, and can ask support', async () => {
  const t = makeUser('tradie', 'Rae');
  db.prepare(`INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurer, insurance_expiry)
    VALUES (?, 'Rae Tiling', '', 'housing', 'tiling', 'northern', 'pending', 'QBE', '2020-01-01')`).run(t.id);
  const a = await login(makeUser('admin').email);
  await a.get('/admin/tradies');
  // A reason is needed.
  await a.post(`/admin/tradies/${t.id}/reject`, { reason: '' });
  assert.strictEqual(one('SELECT status FROM tradie_profiles WHERE user_id = ?', t.id).status, 'pending');
  await a.post(`/admin/tradies/${t.id}/reject`, { reason: 'Your insurance expired in 2020.' });
  let p = one('SELECT * FROM tradie_profiles WHERE user_id = ?', t.id);
  assert.strictEqual(p.status, 'rejected');
  const mail = one("SELECT body_text FROM emails WHERE kind = 'tradie_rejected' AND to_email = ? ORDER BY id DESC", t.email);
  assert.match(mail.body_text, /Your insurance expired in 2020/);

  const b = await login(t.email);
  let page = await b.get('/dashboard/profile');
  assert.match(page.text, /We couldn&#39;t approve your profile|We couldn't approve your profile/);
  assert.match(page.text, /Your insurance expired in 2020/);
  assert.match(page.text, /Ask us why/);
  const form = { name: 'Rae', phone: '0400 000 000', business_name: 'Rae Tiling', abn: '', sectors: 'housing', trades: 'tiling', regions: 'northern', insurer: 'QBE', insurance_expiry: '2020-01-01' };
  // Unchanged: refused.
  let res = await b.post('/dashboard/profile', form);
  assert.strictEqual(res.status, 400);
  assert.match(res.text, /Nothing(&#39;|')s changed/);
  // Ask support: saved, emailed to admins with replies going to the tradie.
  res = await b.post('/dashboard/profile/ask', { question: 'My insurance is current, what else?' });
  assert.strictEqual(res.status, 302);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM support_questions WHERE user_id = ?', t.id).n, 1);
  assert.ok(one("SELECT 1 AS x FROM emails WHERE kind = 'support_question' ORDER BY id DESC"));
  assert.match((await a.get('/admin/tradies')).text, /My insurance is current, what else\?/);
  // Changed: back to pending, reason cleared.
  res = await b.post('/dashboard/profile', { ...form, insurance_expiry: '2030-01-01' });
  assert.strictEqual(res.status, 302);
  p = one('SELECT * FROM tradie_profiles WHERE user_id = ?', t.id);
  assert.strictEqual(p.status, 'pending');
  assert.strictEqual(p.reject_reason, null);
});
