// Getting started: customers go straight to the job form; tradies answer a few questions first.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tradebench-start-'));
process.env.DATA_DIR = tmp;
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');

const app = require('../server');
const db = require('../src/db');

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
  async function req(method, url, body, raw) {
    const headers = { cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') };
    let payload;
    if (raw) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      payload = raw.toString();
    } else if (body instanceof FormData) payload = body;
    else if (body) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      payload = new URLSearchParams({ _csrf: csrf, ...body }).toString();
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
    post: (u, b) => req('POST', u, b),
    // For repeated fields (several trades): send ready-made params, with the form token added.
    postRaw: (u, params) => {
      params.set('_csrf', csrf);
      return req('POST', u, Object.fromEntries([]), params);
    },
    form: (u, fields) => {
      const fd = new FormData();
      fd.set('_csrf', csrf);
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      return req('POST', u, fd);
    },
  };
}

test('people who need work done go straight to the job form, and sign up as they post', async () => {
  const b = browser();
  let res = await b.get('/start');
  assert.match(res.text, /What brings you here/);
  assert.match(res.text, /href="\/jobs\/new"/);

  // Old links to the customer questions land on the form with their answers filled in.
  res = await b.get('/start?path=need&who=hotel&trade=aircon&timing=urgent&region=kimberley');
  assert.strictEqual(res.location, '/jobs/new?sector=hotels&trade=aircon&timing=urgent&region=kimberley');
  res = await b.get(res.location);
  assert.strictEqual(res.status, 200);
  assert.match(res.text, /value="hotels" checked/);
  assert.match(res.text, /value="aircon" selected/);
  assert.match(res.text, /value="urgent" selected/);
  assert.match(res.text, /value="kimberley" selected/);
  assert.match(res.text, /Your details/);
  assert.match(res.text, /Post job and create account/);

  const job = {
    sector: 'hotels', title: 'Service four split systems', trade: 'aircon', address: '1 Test St, Bayswater WA 6053',
    description: 'Four wall-mounted split systems in guest rooms need a clean and service before summer.', budget: '500-2k', timing: 'urgent',
  };

  // An email that already has an account: nothing is created, and what they typed comes back.
  db.prepare("INSERT INTO users (email, password_hash, name, role) VALUES ('taken@test.local', '!', 'Taken', 'customer')").run();
  res = await b.form('/jobs', { ...job, name: 'Mia', email: 'taken@test.local', password: 'longpassword' });
  assert.strictEqual(res.status, 400);
  assert.match(res.text, /already an account with that email/);
  assert.match(res.text, /Service four split systems/);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);

  // A short password is refused the same way.
  res = await b.form('/jobs', { ...job, name: 'Mia', email: 'mia@test.local', password: 'short' });
  assert.strictEqual(res.status, 400);
  assert.match(res.text, /at least 8 characters/);

  res = await b.form('/jobs', { ...job, name: 'Mia', email: 'Mia@Test.local', phone: '0400 111 222', company: 'Coastal Stays', password: 'longpassword' });
  assert.strictEqual(res.status, 302);
  const jobId = Number(res.location.split('/').pop());
  const mia = db.prepare("SELECT * FROM users WHERE email = 'mia@test.local'").get();
  assert.ok(mia, 'account made');
  assert.strictEqual(mia.role, 'customer');
  assert.strictEqual(mia.company, 'Coastal Stays');
  assert.strictEqual(db.prepare('SELECT customer_id FROM jobs WHERE id = ?').get(jobId).customer_id, mia.id);

  // They're logged in, and the job page is theirs.
  res = await b.get(`/jobs/${jobId}`);
  assert.match(res.text, /your account is set up/);
  assert.strictEqual((await b.get('/dashboard')).status, 200);

  // The job form says how many checked tradies would see it.
  const api = await (await fetch(`${base}/api/locate?address=${encodeURIComponent('1 Test St, Bayswater WA 6053')}&trade=aircon&sector=hotels`)).json();
  assert.match(api.match, /still signing up/);
});

test('tradie path shows matching jobs and pre-fills business details', async () => {
  const b = browser();
  let res = await b.get('/start/pick?path=tradie&pick_trades=tiling&pick_trades=plumbing');
  assert.strictEqual(res.location, '/start?path=tradie&trades=tiling%2Cplumbing');
  res = await b.get('/start/pick?path=tradie&trades=tiling,plumbing&pick_sectors=housing');
  res = await b.get(res.location.replace('/start?', '/start/pick?') + '&pick_regions=northern&pick_regions=pilbara');
  res = await b.get(res.location);
  assert.match(res.text, /No matching jobs right this minute|match you/);
  assert.match(res.text, /Make your free account/);
  assert.match(res.text, /action="\/start\/join#join"/);

  // The account is made right there, without leaving the flow. A weak password is sent back with the answers kept.
  const answers = { path: 'tradie', trades: 'tiling,plumbing', sectors: 'housing', regions: 'northern,pilbara' };
  res = await b.post('/start/join', { ...answers, name: 'Terry', email: 'terry@test.local', phone: '0400 000 000', password: 'password123' });
  assert.strictEqual(res.status, 400);
  assert.match(res.text, /too easy to guess/);
  assert.match(res.text, /value="terry@test.local"/);
  res = await b.post('/start/join', { ...answers, name: 'Terry', email: 'terry@test.local', phone: '0400 000 000', password: 'longpassword' });
  assert.strictEqual(res.location, '/start/verify');
  res = await b.get('/start/verify');
  assert.match(res.text, /Check your email/);
  assert.match(res.text, /terry@test.local/);
  assert.match(res.text, /Skip for now/);
  assert.doesNotMatch(res.text, /class="welcome"/);
  res = await b.get('/start/verify/status');
  assert.deepStrictEqual(JSON.parse(res.text), { verified: false, next: '/start/verify' });
  // The business step waits until the email is confirmed or they skip.
  assert.strictEqual((await b.get('/start/business')).location, '/start/verify');
  res = await b.get('/dashboard/profile');
  assert.match(res.text, /value="tiling" checked/);
  assert.match(res.text, /value="plumbing" checked/);
  assert.match(res.text, /value="pilbara" checked/);
  assert.doesNotMatch(res.text, /value="painting" checked/);
});

test('logged-out visitors can open the job form, and a multipart post still needs the form token', async () => {
  const b = browser();
  const res = await b.get('/jobs/new');
  assert.strictEqual(res.status, 200);
  assert.match(res.text, /Your details/);
  const fd = new FormData();
  fd.set('title', 'No token on this one');
  const post = await fetch(`${base}/jobs`, { method: 'POST', body: fd, redirect: 'manual' });
  assert.strictEqual(post.status, 403);
  const look = await browser().get('/start?path=look');
  assert.strictEqual(look.location, '/how-it-works');
});

test('the admin page counts users by type', async () => {
  const bcrypt = require('bcryptjs');
  db.prepare("INSERT INTO users (email, password_hash, name, role) VALUES ('boss@test.local', ?, 'Boss', 'admin')").run(bcrypt.hashSync('longpassword', 4));
  const admin = browser();
  await admin.get('/login');
  await admin.post('/login', { email: 'boss@test.local', password: 'longpassword' });
  const res = await admin.get('/admin/users');
  assert.strictEqual(res.status, 200);
  // From the tests above: Mia posted a job as a new customer, Terry signed up as a tradie with no
  // business details yet, and the disabled login used for the "email taken" check isn't counted.
  assert.match(res.text, /<span>Customers<\/span><b>1<\/b>/);
  assert.match(res.text, /<span>Tradie businesses<\/span><b>1<\/b>/);
  assert.match(res.text, /Customer accounts<\/dt><dd>1 <span class="small muted">\(1 have posted a job\)/);
  assert.match(res.text, /Tradies not finished<\/dt><dd>1 /);
  assert.match(res.text, /Everyone with a login<\/dt><dd><strong>3<\/strong>/);
  assert.match(res.text, /2 new accounts \(1 customer, 1 tradie\)/);
  assert.match(res.text, /mia@test\.local/);
});

test('quick jobs: pick one, the form is filled in, and it shows on the board with a tag', async () => {
  const b = browser();
  let res = await b.get('/quick-jobs');
  assert.strictEqual(res.status, 200);
  assert.match(res.text, /Oven swap or removal/);
  assert.match(res.text, /href="\/jobs\/new\?quick=oven-swap"/);

  res = await b.get('/jobs/new?quick=oven-swap');
  assert.match(res.text, /Quick job: Oven swap or removal/);
  assert.match(res.text, /licensed electrician/);
  assert.match(res.text, /name="quick" value="oven-swap"/);
  assert.match(res.text, /value="electrical" selected/);
  assert.match(res.text, /value="under-500" selected/);
  assert.match(res.text, /value="Oven swap or removal"/);

  // An unknown quick job is just an ordinary form.
  res = await b.get('/jobs/new?quick=__proto__');
  assert.doesNotMatch(res.text, /Quick job:/);

  res = await b.form('/jobs', {
    quick: 'oven-swap', sector: 'housing', title: 'Oven swap or removal', trade: 'electrical', address: '1 Test St, Bayswater WA 6053',
    description: 'New 60cm wall oven bought. Take the old one out and away, and wire the new one in.', budget: 'under-500', timing: 'two-weeks',
    name: 'Ollie', email: 'ollie@test.local', password: 'longpassword',
  });
  assert.strictEqual(res.status, 302);
  const jobId = Number(res.location.split('/').pop());
  assert.strictEqual(db.prepare('SELECT quick FROM jobs WHERE id = ?').get(jobId).quick, 'oven-swap');

  const board = await browser().get('/jobs?size=quick');
  assert.match(board.text, /Quick job/);
  assert.match(board.text, new RegExp(`/jobs/${jobId}`));
  // Ordinary jobs don't show on the quick board.
  assert.doesNotMatch(board.text, /Service four split systems/);
  assert.match((await browser().get('/quick-jobs')).text, /1 open now/);
  assert.match((await browser().get('/sitemap.xml')).text, /\/quick-jobs/);
});

test('where people came from is saved with their account and job', async () => {
  const b = browser();
  await b.get('/quick-jobs?utm_source=flyer&utm_campaign=morley-dec');
  // Later pages don't overwrite the first visit's source.
  await b.get('/jobs/new?quick=tap-swap&utm_source=other');
  const res = await b.form('/jobs', {
    quick: 'tap-swap', sector: 'housing', title: 'Tap or mixer swap', trade: 'plumbing', address: '1 Test St, Bayswater WA 6053',
    description: 'Kitchen mixer drips and the handle is loose. New mixer is here ready to go in.', budget: 'under-500', timing: 'urgent',
    name: 'Fran', email: 'fran@test.local', password: 'longpassword', heard_from: 'friend',
  });
  assert.strictEqual(res.status, 302);
  const fran = db.prepare("SELECT * FROM users WHERE email = 'fran@test.local'").get();
  assert.strictEqual(fran.source, 'flyer / morley-dec');
  assert.strictEqual(fran.heard_from, 'friend');
  assert.strictEqual(db.prepare('SELECT source FROM jobs WHERE customer_id = ?').get(fran.id).source, 'flyer / morley-dec');
});

test('quick jobs search: other words find the right template, and no match offers a custom job', async () => {
  const quickjobs = require('../src/quickjobs');
  const C = require('../src/constants');
  const names = (q) => quickjobs.search(q, C.tradeName).map((j) => j.slug);
  assert.ok(names('stove').includes('oven-swap'));
  assert.ok(names('leaking tap').includes('tap-swap'));
  assert.ok(names('blocked').includes('blocked-drain'));
  assert.ok(names('ikea').includes('flatpack'));
  assert.ok(!names('stove').includes('tap-swap'));
  assert.deepStrictEqual(names('zzzz'), []);
  assert.strictEqual(names('').length, quickjobs.QUICK_JOBS.length);
  // Every template has a known trade and group, and a budget the form accepts.
  for (const q of quickjobs.QUICK_JOBS) {
    assert.ok(C.tradeName[q.trade], `${q.slug} trade`);
    assert.ok(quickjobs.GROUPS.some((g) => g.slug === q.group), `${q.slug} group`);
    assert.ok(C.budgetName[q.budget], `${q.slug} budget`);
  }

  const b = browser();
  let res = await b.get('/quick-jobs?q=stove');
  assert.match(res.text, /<li data-quick-item data-search="[^"]*oven[^"]*" >/);
  assert.match(res.text, /data-quick-none hidden/);
  res = await b.get('/quick-jobs?q=pergola');
  assert.match(res.text, /No template for "<span data-quick-term>pergola/);
  assert.match(res.text, /href="\/jobs\/new\?title=pergola"/);
  res = await b.get('/jobs/new?title=Build%20a%20pergola');
  assert.match(res.text, /value="Build a pergola"/);
  // A template's own budget is filled in.
  res = await b.get('/jobs/new?quick=hot-water');
  assert.match(res.text, /value="500-2k" selected/);
});

test('a tradie can go from the questions to their dashboard without leaving the flow', async () => {
  const b = browser();
  await b.get('/start?path=tradie&trades=fencing,other&sectors=housing,commercial&regions=northern');
  const answers = { path: 'tradie', trades: 'fencing,other', sectors: 'housing,commercial', regions: 'northern' };
  let res = await b.post('/start/join', { ...answers, name: 'Pia Nguyen', email: 'pia@test.local', phone: '0400 111 222', password: 'PiaNguyen1!' });
  assert.strictEqual(res.status, 400, 'a password made of their own name is refused');
  assert.match(res.text, /name or email/);
  res = await b.post('/start/join', { ...answers, name: 'Pia Nguyen', email: 'pia@test.local', phone: '0400 111 222', password: 'gecko orbit kettle' });
  assert.strictEqual(res.location, '/start/verify');

  // Opening the emailed link moves them on to the last step.
  const mailer = require('../src/mailer');
  await mailer.flush();
  const mail = [...mailer.outbox].reverse().find((m) => m.to === 'pia@test.local' && /verify-email/.test(m.text));
  const link = mail.text.match(/\/verify-email\/[\w-]+/)[0];
  res = await b.get(link);
  assert.strictEqual(res.location, '/start/business');
  assert.deepStrictEqual(JSON.parse((await b.get('/start/verify/status')).text), { verified: true, next: '/start/business' });

  res = await b.get('/start/business');
  assert.match(res.text, /Last step: your business/);
  assert.match(res.text, /What's your trade\?/);
  assert.match(res.text, /name="sectors" value="commercial"/);

  const business = { from: 'start', name: 'Pia Nguyen', phone: '0400 111 222', sectors: 'housing', trades: 'fencing', regions: 'northern',
    business_name: 'Pia Fencing', abn: '51824753556', insurer: 'QBE', insurance_expiry: '2030-01-01' };
  res = await b.post('/dashboard/profile', { ...business, trades: 'other' });
  assert.strictEqual(res.status, 400);
  assert.match(res.text, /Last step: your business/, 'mistakes come back in the same flow');
  assert.match(res.text, /what your trade is/);

  const params = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...business, other_trade: 'Pool fencing' })) params.append(k, v);
  params.append('trades', 'other');
  params.append('sectors', 'commercial');
  res = await b.postRaw('/dashboard/profile', params);
  assert.strictEqual(res.location, '/dashboard');
  const p = db.prepare("SELECT * FROM tradie_profiles WHERE business_name = 'Pia Fencing'").get();
  assert.strictEqual(p.trades, 'fencing,other');
  assert.strictEqual(p.sectors, 'housing,commercial');
  assert.strictEqual(p.other_trade, 'Pool fencing');

  res = await b.get('/dashboard');
  assert.match(res.text, /class="welcome"/);
  assert.match(res.text, /Welcome to Tradebench, Pia/);
  res = await b.get('/dashboard');
  assert.doesNotMatch(res.text, /class="welcome"/, 'only once');
});

test('the old tradie sign-up link goes to get-started instead', async () => {
  const res = await browser().get('/signup?as=tradie');
  assert.strictEqual(res.location, '/start?path=tradie');
});

test('a tradie in a licensed trade can add the licence on the last sign-up step', async () => {
  const b = browser();
  await b.get('/start?path=tradie&trades=electrical&sectors=housing&regions=northern');
  const answers = { path: 'tradie', trades: 'electrical', sectors: 'housing', regions: 'northern' };
  let res = await b.post('/start/join', { ...answers, name: 'Ellie Watts', email: 'ellie@test.local', phone: '0400 222 333', password: 'gecko orbit kettle' });
  assert.strictEqual(res.location, '/start/verify');
  await b.get('/start/verify');
  await b.get('/start/verify/skip');
  res = await b.get('/start/business');
  assert.match(res.text, /Electrical contractor licence/);
  assert.match(res.text, /name="licence_kind" value="electrical-contractor"/);
  res = await b.post('/dashboard/profile', { from: 'start', name: 'Ellie Watts', phone: '0400 222 333', sectors: 'housing', trades: 'electrical', regions: 'northern',
    business_name: 'Watts Electrical', abn: '51824753556', insurer: 'QBE', insurance_expiry: '2030-01-01', licence_kind: 'electrical-contractor', licence_number: 'ec 4455' });
  assert.strictEqual(res.location, '/dashboard');
  const p = db.prepare("SELECT user_id FROM tradie_profiles WHERE business_name = 'Watts Electrical'").get();
  const lic = db.prepare('SELECT * FROM tradie_licences WHERE user_id = ?').get(p.user_id);
  assert.strictEqual(lic.number, 'EC 4455');
  assert.strictEqual(lic.status, 'pending');
});

test('address suggestions: WA only, typed house number kept, cached, and quiet when the service is down', async () => {
  const address = require('../src/address');
  const calls = [];
  address.clear();
  address.lookup.fetch = async (url) => {
    calls.push(url);
    if (/fail/.test(url)) throw new Error('down');
    return { ok: true, json: async () => ({ features: [
      { properties: { type: 'street', street: 'Walter Road West', district: 'Morley', city: 'Perth', state: 'Western Australia', postcode: '6062', countrycode: 'AU' } },
      { properties: { type: 'house', housenumber: '7', street: 'Walter Road West', district: 'Morley', state: 'Western Australia', postcode: '6062', countrycode: 'AU' } },
      { properties: { type: 'street', street: 'Walter Road', city: 'Adelaide', state: 'South Australia', postcode: '5000', countrycode: 'AU' } },
      { properties: { type: 'house', name: 'Newman Mine Camp', city: 'Newman', state: 'Western Australia', postcode: '6753', countrycode: 'AU' } },
    ] }) };
  };
  try {
    let res = await fetch(`${base}/api/address?q=${encodeURIComponent('12 walter rd morley')}`);
    let data = await res.json();
    // A different house number on the same street is left out.
    assert.deepStrictEqual(data.suggestions, ['12 Walter Road West, Morley WA 6062', 'Newman Mine Camp, Newman WA 6753']);
    assert.match(calls[0], /photon\.komoot\.io/);
    // Asked again: from the cache.
    await fetch(`${base}/api/address?q=${encodeURIComponent('12 walter rd morley')}`);
    assert.strictEqual(calls.length, 1);
    // Too short to look up, and a broken service gives no suggestions rather than an error.
    data = await (await fetch(`${base}/api/address?q=ab`)).json();
    assert.deepStrictEqual(data.suggestions, []);
    res = await fetch(`${base}/api/address?q=please+fail`);
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual((await res.json()).suggestions, []);
    assert.strictEqual(address.typedNumber('Unit 3/45 Smith St'), '3/45');
  } finally {
    address.lookup.fetch = (...a) => fetch(...a);
    address.clear();
  }
});

test('a job can be posted without details', async () => {
  const bcrypt = require('bcryptjs');
  db.prepare("INSERT INTO users (email, password_hash, name, phone, role, email_verified_at) VALUES ('nodetails@test.local', ?, 'Noel', '0400 999 111', 'customer', datetime('now'))").run(bcrypt.hashSync('longpassword', 4));
  const b = browser();
  await b.get('/login');
  await b.post('/login', { email: 'nodetails@test.local', password: 'longpassword' });
  let res = await b.get('/jobs/new');
  assert.match(res.text, /Details <span class="hint" style="display:inline">\(optional\)/);
  assert.doesNotMatch(res.text, /<textarea id="description"[^>]*required/);
  res = await b.post('/jobs', { sector: 'housing', title: 'Leaking kitchen sink', trade: 'plumbing', description: '', address: '12 Walter Rd West, Morley WA 6062', budget: 'under-500', timing: 'flexible' });
  assert.strictEqual(res.status, 302, res.text.match(/notice error[^>]*>([^<]*)/)?.[1]);
  const job = db.prepare("SELECT * FROM jobs WHERE title = 'Leaking kitchen sink'").get();
  assert.strictEqual(job.description, '');
  res = await b.get(`/jobs/${job.id}`);
  assert.match(res.text, /No extra details yet/);
});

test('quick jobs: tradies get a feed of posted quick jobs, customers get the menu', async () => {
  const bcrypt = require('bcryptjs');
  const hash = bcrypt.hashSync('longpassword', 4);
  const cust = db.prepare("INSERT INTO users (email, password_hash, name, role, email_verified_at) VALUES ('qcust@test.local', ?, 'Quinn', 'customer', datetime('now'))").run(hash).lastInsertRowid;
  const tid = db.prepare("INSERT INTO users (email, password_hash, name, role, email_verified_at) VALUES ('qtradie@test.local', ?, 'Tess', 'tradie', datetime('now'))").run(hash).lastInsertRowid;
  db.prepare("INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, regions, status, insurance_expiry) VALUES (?, 'Tess Tiling', '', 'housing', 'tiling', 'northern', 'approved', '2030-01-01')").run(tid);
  const add = (title, trade, region, quick) => db.prepare("INSERT INTO jobs (customer_id, sector, title, trade, suburb, postcode, address, region, description, budget, timing, quick) VALUES (?, 'housing', ?, ?, 'Morley', '6062', '1 Test St, Morley WA 6062', ?, '', 'under-500', 'flexible', ?)").run(cust, title, trade, region, quick);
  add('Feed tile job', 'tiling', 'northern', 'cracked-tiles');
  add('Feed far tile job', 'tiling', 'southern', 'cracked-tiles');
  add('Feed big ordinary job', 'tiling', 'northern', null);
  const t = browser();
  await t.get('/login');
  await t.post('/login', { email: 'qtradie@test.local', password: 'longpassword' });
  const page = (await t.get('/quick-jobs')).text;
  const yours = page.slice(page.indexOf('For your trades and areas'), page.indexOf('Other quick jobs'));
  assert.match(yours, /Feed tile job/);
  assert.doesNotMatch(yours, /Feed far tile job/);
  assert.match(page.slice(page.indexOf('Other quick jobs')), /Feed far tile job/);
  assert.doesNotMatch(page, /Feed big ordinary job/);
  assert.doesNotMatch(page, /Use this/);
  // Customers still get the menu of quick jobs to post.
  const c = browser();
  await c.get('/login');
  await c.post('/login', { email: 'qcust@test.local', password: 'longpassword' });
  assert.match((await c.get('/quick-jobs')).text, /Use this/);
});
