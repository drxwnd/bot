const express = require('express');

const db = require('../db');
const config = require('../config');
const C = require('../constants');
const payments = require('../payments');
const uploads = require('../uploads');
const notify = require('../notify');
const licences = require('../licences');
const pro = require('../pro');
const address = require('../address');
const guard = require('../reviewguard');
const { perthDate, parseDollars, money, hasContactDetails, oneLine, quoteVersion } = require('../helpers');
const { limit, hit, ipKey } = require('../ratelimit');
const accounts = require('../accounts');
const indexnow = require('../indexnow');
const { quickBySlug, quickName } = require('../quickjobs');
const source = require('../source');
const verification = require('../verification');
const seo = require('../seo');
const { locate, errorMessage } = require('../locality');
const { flash, welcome, verifyCsrf, logIn, requireLogin, requireRole, requireCan, requireApprovedTradie } = require('../middleware');
const { can } = require('../permissions');

// Customer-side actions on a job. Admins act with the money permission instead.
function allowed(req, action) {
  return req.user.role === 'admin' ? can(req, 'money') : can(req, action);
}

function requireJobAction(action, message) {
  return (req, res, next) => {
    if (allowed(req, action)) return next();
    flash(req, 'error', message);
    res.redirect(`/jobs/${req.params.id}`);
  };
}
// The cheapest end of each budget band, to refuse a band that's over the job's quote cap.
const BUDGET_FLOOR = { 'under-500': 0, '500-2k': 50000, '2k-10k': 200000, '10k-50k': 1000000, 'over-50k': 5000000, offers: 0, unsure: 0 };
const capMessage = (sector) => sector === 'housing' && config.homeMaxQuoteCents
  ? `Jobs at a home are limited to ${money(config.maxQuoteFor('housing'))} for now. In WA, home building work over that needs a written contract with a small deposit, which held payment doesn't fit yet.`
  : `For now we only take jobs up to ${money(config.maxQuoteFor(sector))}. Bigger building jobs need a registered builder and a written contract.`;
// Customers who tried to pay while payments were switched off, so the admin hears about each job once.
const toldAdminUnpaid = new Set();
const MANAGER_ONLY = 'Only a manager or the account owner can do that. Ask them to take a look.';
// Every job emails the matching tradies, so one account can only post so many a day.
const JOBS_PER_DAY = 10;
const NO_CONTACTS_CUSTOMER = "Take out phone numbers, emails and web links. Only the tradie you pay gets your contact details, and they get them straight away.";
const NO_CONTACTS_TRADIE = "Take out phone numbers, emails and web links. The customer gets your contact details as soon as they pay.";

const router = express.Router();

// A tradie can be hired and paid only while approved, with insurance that hasn't run out. Approval
// can be taken away (or sent back for checking) after a quote is accepted, so pay checks it again.
const cleared = (tp) => Boolean(tp && tp.status === 'approved' && tp.insurance_expiry && tp.insurance_expiry >= new Date().toISOString().slice(0, 10));
const NOT_CLEARED = "That tradie can't take new jobs right now while we recheck their details. Pick another quote, or wait a day.";

const q = {
  job: db.prepare(`
    SELECT j.*, u.name AS customer_name, u.email AS customer_email, u.phone AS customer_phone,
      u.company AS customer_company
    FROM jobs j JOIN users u ON u.id = j.customer_id WHERE j.id = ?`),
  photos: db.prepare('SELECT filename FROM job_photos WHERE job_id = ?'),
  insertJob: db.prepare(`
    INSERT INTO jobs (customer_id, sector, title, trade, suburb, postcode, address, region, description, requirements, budget, timing, quick, source)
    VALUES (@customer_id, @sector, @title, @trade, @suburb, @postcode, @address, @region, @description, @requirements, @budget, @timing, @quick, @source)`),
  insertPhoto: db.prepare('INSERT INTO job_photos (job_id, filename) VALUES (?, ?)'),
  // Open jobs like this one, nearest first, for when this one's been filled.
  related: db.prepare(`
    SELECT j.id, j.sector, j.title, j.trade, j.suburb, j.region, j.budget, j.timing, j.quick, j.description, j.created_at,
      (SELECT COUNT(*) FROM quotes WHERE job_id = j.id AND status != 'withdrawn') AS quote_count,
      (SELECT COUNT(*) FROM job_photos WHERE job_id = j.id) AS photo_count
    FROM jobs j WHERE j.status = 'open' AND j.trade = @trade AND j.id != @id
    ORDER BY j.region = @region DESC, j.created_at DESC LIMIT 5`),
  postedToday: db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE customer_id = ? AND created_at > datetime('now', '-1 day')"),
  // Approved tradies who'd be told about a job like this one (see notify.jobPosted).
  tradiesFor: db.prepare(`
    SELECT COUNT(*) AS n FROM tradie_profiles
    WHERE status = 'approved' AND user_id NOT IN (SELECT id FROM users WHERE suspended_at IS NOT NULL)
      AND (',' || trades || ',') LIKE ('%,' || @trade || ',%')
      AND (',' || regions || ',') LIKE ('%,' || @region || ',%')
      AND (',' || sectors || ',') LIKE ('%,' || @sector || ',%')`),
  quotesForJob: db.prepare(`
    SELECT q.*, u.name AS tradie_name, u.email AS tradie_email, u.phone AS tradie_phone, u.email_verified_at AS tradie_verified,
      p.business_name, p.licence_no, p.years_trading, p.insurer, p.pro_until, p.abn, p.abn_checked, p.status AS tradie_status,
      (SELECT ROUND(AVG(rating), 1) FROM public_ratings WHERE tradie_id = q.tradie_id) AS rating,
      (SELECT COUNT(*) FROM public_ratings WHERE tradie_id = q.tradie_id) AS review_count
    FROM quotes q JOIN users u ON u.id = q.tradie_id JOIN tradie_profiles p ON p.user_id = q.tradie_id
    WHERE q.job_id = ? AND q.status != 'withdrawn' ORDER BY q.amount_cents ASC`),
  quote: db.prepare('SELECT * FROM quotes WHERE id = ?'),
  // Tradies to suggest to the customer for their job: Pro members first (labelled), then the best rated.
  recommended: db.prepare(`
    SELECT u.id, p.business_name, p.years_trading, p.pro_until, p.insurance_expiry, p.status,
      (SELECT ROUND(AVG(rating), 1) FROM public_ratings WHERE tradie_id = u.id) AS rating,
      (SELECT COUNT(*) FROM public_ratings WHERE tradie_id = u.id) AS review_count,
      (SELECT invited FROM job_alerts WHERE job_id = @job AND tradie_id = u.id) AS invited
    FROM tradie_profiles p JOIN users u ON u.id = p.user_id
    WHERE p.status = 'approved' AND u.suspended_at IS NULL AND u.id != @customer
      AND (',' || p.trades || ',') LIKE ('%,' || @trade || ',%')
      AND (',' || p.regions || ',') LIKE ('%,' || @region || ',%')
      AND (',' || p.sectors || ',') LIKE ('%,' || @sector || ',%')
      AND u.id NOT IN (SELECT tradie_id FROM quotes WHERE job_id = @job AND status != 'withdrawn')
    ORDER BY ${pro.proSql('p')} DESC, review_count DESC, rating DESC, p.approved_at ASC LIMIT 12`),
  invite: db.prepare(`
    INSERT INTO job_alerts (job_id, tradie_id, invited) VALUES (?, ?, 1)
    ON CONFLICT (job_id, tradie_id) DO UPDATE SET invited = 1 WHERE invited = 0`),
  customerVerified: db.prepare('SELECT 1 FROM users WHERE id = ? AND email_verified_at IS NOT NULL'),
  myQuote: db.prepare('SELECT * FROM quotes WHERE job_id = ? AND tradie_id = ?'),
  insertQuote: db.prepare(`
    INSERT INTO quotes (job_id, tradie_id, amount_cents, message, start_date) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (job_id, tradie_id) DO UPDATE SET
      amount_cents = excluded.amount_cents, message = excluded.message, start_date = excluded.start_date,
      status = 'pending', created_at = datetime('now')`),
  withdrawQuote: db.prepare(`UPDATE quotes SET status = 'withdrawn' WHERE id = ? AND status = 'pending'`),
  acceptQuote: db.prepare(`UPDATE quotes SET status = 'accepted' WHERE id = ?`),
  declineOthers: db.prepare(`UPDATE quotes SET status = 'declined' WHERE job_id = ? AND id != ? AND status = 'pending'`),
  awardJob: db.prepare(`UPDATE jobs SET status = 'awarded', accepted_quote_id = ?, awarded_at = datetime('now') WHERE id = ? AND status = 'open'`),
  liveQuotes: db.prepare("SELECT tradie_id, status FROM quotes WHERE job_id = ? AND status IN ('pending', 'accepted')"),
  cancelJob: db.prepare(`UPDATE jobs SET status = 'cancelled' WHERE id = ? AND status IN ('open', 'awarded')`),
  declineAll: db.prepare(`UPDATE quotes SET status = 'declined' WHERE job_id = ? AND status IN ('pending', 'accepted')`),
  profile: db.prepare('SELECT * FROM tradie_profiles WHERE user_id = ?'),
  review: db.prepare('SELECT * FROM reviews WHERE job_id = ?'),
  // Tradies' ratings of customers: only ever shown to tradies.
  customerReview: db.prepare('SELECT * FROM customer_reviews WHERE job_id = ?'),
  insertCustomerReview: db.prepare('INSERT INTO customer_reviews (job_id, tradie_id, customer_id, rating, comment) VALUES (?, ?, ?, ?, ?)'),
  customerRating: db.prepare('SELECT ROUND(AVG(rating), 1) AS rating, COUNT(*) AS n FROM customer_reviews WHERE customer_id = ?'),
  customerNotes: db.prepare("SELECT rating, comment, created_at FROM customer_reviews WHERE customer_id = ? AND comment IS NOT NULL AND comment != '' ORDER BY id DESC LIMIT 3"),
  insertReview: db.prepare(
    "INSERT INTO reviews (job_id, tradie_id, customer_id, rating, comment, status) VALUES (?, ?, ?, ?, ?, 'pending')",
  ),
};

function loadJob(req, res, next) {
  const job = q.job.get(Number(req.params.id));
  if (!job) {
    return res.status(404).render('pages/error', {
      title: 'Job not found',
      message: "That job doesn't exist or has been removed.",
    });
  }
  req.job = job;
  next();
}

function ownsJob(req, res, next) {
  if (req.account.ownerId === req.job.customer_id || req.user.role === 'admin') return next();
  res.status(403).render('pages/error', { title: 'Not your job', message: 'Only the person who posted this job can do that.' });
}

// ---- Job board ----

router.get('/jobs', (req, res) => {
  const trade = C.oneOf(C.tradeName, req.query.trade);
  const region = C.oneOf(C.regionName, req.query.region);
  const sector = C.oneOf(C.sectorName, req.query.sector);
  // ?size=quick shows only quick jobs (small jobs with a set scope).
  const quickOnly = req.query.size === 'quick';
  const where = ["j.status = 'open'"];
  const params = {};
  if (sector) { where.push('j.sector = @sector'); params.sector = sector; }
  if (quickOnly) where.push('j.quick IS NOT NULL');
  if (trade) { where.push('j.trade = @trade'); params.trade = trade; }
  if (region) { where.push('j.region = @region'); params.region = region; }
  // ?q= search: every word must be in the title, description or suburb.
  const query = String(req.query.q || '').trim().slice(0, 80);
  query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6).forEach((w, i) => {
    where.push(`(j.title LIKE @w${i} ESCAPE '\\' OR j.description LIKE @w${i} ESCAPE '\\' OR j.suburb LIKE @w${i} ESCAPE '\\')`);
    params[`w${i}`] = `%${w.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  });

  const jobs = db
    .prepare(`
      SELECT j.id, j.sector, j.title, j.trade, j.suburb, j.region, j.budget, j.timing, j.quick, j.description, j.created_at,
        (SELECT COUNT(*) FROM quotes WHERE job_id = j.id AND status != 'withdrawn') AS quote_count,
        (SELECT COUNT(*) FROM job_photos WHERE job_id = j.id) AS photo_count,
        COALESCE(j.boosted_until > datetime('now'), 0) AS boosted, j.early_until
      FROM jobs j WHERE ${where.join(' AND ')} ORDER BY boosted DESC, j.created_at DESC LIMIT 100`)
    .all(params);

  // Filtered views are near-duplicates of the main board, so keep them out of the index.
  if (trade || region || sector || quickOnly || query) res.locals.robots = 'noindex, follow';
  res.render('pages/jobs', {
    title: quickOnly ? 'Quick jobs in Perth and WA' : sector ? `${C.sectorName[sector]} jobs in WA` : 'Open trade jobs in Perth and WA',
    description: 'Repair, maintenance and building jobs posted by homeowners, hotels and mining companies across WA. Free for tradies to quote, no lead fees.',
    jobs,
    trade,
    region,
    sector,
    quickOnly,
    query,
  });
});

// ---- Post a job ----

// New visitors fill in the job and their details on the same form, and the account is made when they
// post. Nothing to sign up for before they've said what they need.
router.get('/jobs/new', (req, res) => {
  if (req.user && req.user.role === 'tradie') {
    flash(req, 'info', 'Tradie accounts quote on jobs. Use a separate customer account to post one.');
    return res.redirect('/jobs');
  }
  // A quick job fills in the trade, title and budget, so posting it takes a minute.
  const quick = quickBySlug[C.oneOf(quickName, req.query.quick)] || null;
  res.render('pages/job-new', {
    title: quick ? `Post a quick job: ${quick.name}` : 'Post a job',
    values: {
      quick: quick ? quick.slug : '',
      // A search on the Quick jobs page with no matching template carries what was typed over as the title.
      title: quick ? quick.name : oneLine(req.query.title, 120),
      budget: quick ? quick.budget : '',
      trade: quick ? quick.trade : C.oneOf(C.tradeName, req.query.trade),
      sector: C.oneOf(C.sectorName, req.query.sector, 'housing'),
      timing: C.oneOf(C.timingName, req.query.timing),
      region: C.oneOf(C.regionName, req.query.region),
    },
    newUser: req.user ? null : {},
  });
});

// Someone posting without an account is signing up, so they share the sign-up page's rate limit.
const signupLimit = limit('signup', 12, 60 * 60 * 1000);
function mayPost(req, res, next) {
  if (!req.user) return signupLimit(req, res, next);
  requireRole('customer', 'admin')(req, res, () => requireCan('post')(req, res, next));
}

router.post(
  '/jobs',
  mayPost,
  uploads.receive('photos', 6),
  verifyCsrf,
  async (req, res, next) => {
    const b = req.body;
    // Set when a visitor is making their account with this job.
    const newUser = req.user ? null : accounts.read(b);
    const password = String(b.password || '');
    const values = {
      customer_id: req.user ? req.account.ownerId : null,
      sector: C.oneOf(C.sectorName, b.sector),
      title: oneLine(b.title, 120),
      trade: C.oneOf(C.tradeName, b.trade),
      address: String(b.address || '').trim().slice(0, 200),
      suburb: '',
      postcode: '',
      // Blank means "work it out from the address". Customers can override a wrong guess.
      region: C.oneOf(C.regionName, b.region),
      description: String(b.description || '').trim().slice(0, 5000),
      // Each sector has its own extra field on the form; keep only the one that matches.
      requirements: String(b[`requirements_${C.oneOf(C.sectorName, b.sector)}`] || '').trim().slice(0, 2000) || null,
      budget: C.oneOf(C.budgetName, b.budget),
      timing: C.oneOf(C.timingName, b.timing),
      quick: C.oneOf(quickName, b.quick) || null,
      source: source.label(req),
    };
    if (newUser) newUser.source = values.source;

    let error = null;
    if (!values.sector) error = 'Pick whether this is for a home, a hotel or a mine site.';
    else if (values.title.length < 6) error = 'Give the job a short title, e.g. "Regrout shower and replace 4 cracked tiles".';
    else if (!C.tradeName[values.trade]) error = 'Pick the trade that best fits the job.';
    else if (values.sector === 'mining' && !values.requirements) error = 'Add the site requirements so tradies know what they need before quoting.';
    else if (!values.address) error = 'Enter the address of the job. Only the suburb is shown publicly.';
    else if (!C.budgetName[values.budget]) error = 'Pick a rough budget.';
    else if (config.maxQuoteFor(values.sector) && BUDGET_FLOOR[values.budget] >= config.maxQuoteFor(values.sector)) error = capMessage(values.sector);
    else if (!C.timingName[values.timing]) error = 'Pick when you need it done.';
    else if (hasContactDetails(values.title, values.description, values.requirements)) error = NO_CONTACTS_CUSTOMER;
    else if (values.customer_id && q.postedToday.get(values.customer_id).n >= JOBS_PER_DAY) error = `You've posted ${JOBS_PER_DAY} jobs today, which is our daily limit. Email ${config.supportEmail} if you need more.`;

    if (!error) {
      const place = locate(values.address);
      if (place.error) error = errorMessage(place);
      else Object.assign(values, { suburb: place.suburb, postcode: place.postcode, region: values.region || place.region });
    }

    if (!error && newUser) error = await accounts.problemAsync(newUser, password, 'customer');
    if (!error && req.uploadError) error = req.uploadError;
    const fail = (message) => res.status(400).render('pages/job-new', { title: 'Post a job', values, newUser, error: message });
    if (error) return fail(error);

    let photos;
    let passwordHash;
    try {
      if (newUser) passwordHash = await accounts.hash(password);
      photos = await uploads.saveAll(req.files);
    } catch (err) {
      return next(err);
    }
    let id;
    try {
      id = db.transaction(() => {
        if (newUser) values.customer_id = accounts.insert(newUser, passwordHash, 'customer');
        const jobId = Number(q.insertJob.run(values).lastInsertRowid);
        for (const f of photos.saved) q.insertPhoto.run(jobId, f);
        return jobId;
      })();
    } catch (err) {
      for (const f of photos.saved) uploads.remove(f);
      if (accounts.isTaken(err)) return fail(accounts.TAKEN);
      return next(err);
    }
    if (newUser) {
      logIn(req, values.customer_id);
      verification.send(values.customer_id);
      welcome(req, newUser.name);
    }
    if (photos.skipped) flash(req, 'info', uploads.UNREADABLE);

    notify.jobPosted(id, { newAccount: Boolean(newUser) });
    indexnow.submit(`/jobs/${id}`);
    if (!photos.skipped) {
      flash(req, 'success', newUser
        ? `Your job is live and your account is set up. We'll email you at ${newUser.email} as quotes come in.`
        : "Your job is live. We'll email you as quotes come in.");
    }
    res.redirect(`/jobs/${id}`);
  },
);

// Live preview on the job form: shows what will be public before the job is posted, and how many
// checked tradies will hear about it.
// Address suggestions as the customer types (src/address.js).
router.get('/api/address', async (req, res) => {
  // Each lookup may cost money (Google) or lean on a free service (Photon): 400 an hour per person.
  if (!hit(`address|${ipKey(req.ip)}`, 400, 60 * 60 * 1000)) {
    require('../security').record(req, 'rate_limited', 'address lookup');
    return res.status(429).json({ suggestions: [] });
  }
  const session = /^[A-Za-z0-9-]{8,64}$/.test(req.query.s || '') ? req.query.s : '';
  res.set('Cache-Control', 'private, max-age=3600');
  res.json({ suggestions: await address.suggest(req.query.q, session) });
});

router.get('/api/locate', (req, res) => {
  const place = locate(String(req.query.address || '').slice(0, 200));
  if (place.error) return res.json({ ok: false, message: place.error === 'empty' ? '' : errorMessage(place) });
  const trade = C.oneOf(C.tradeName, req.query.trade);
  const sector = C.oneOf(C.sectorName, req.query.sector);
  const region = C.oneOf(C.regionName, req.query.region) || place.region;
  let match = null;
  if (trade && sector) {
    const n = q.tradiesFor.get({ trade: trade === 'other' ? 'handyman' : trade, region, sector }).n;
    match = n
      ? `${n} checked tradie${n === 1 ? '' : 's'} cover${n === 1 ? 's' : ''} this kind of job here.`
      : "We're still signing up tradies for this kind of job here. Post anyway and we'll find someone.";
  }
  res.json({ ok: true, suburb: place.suburb, region: place.region, regionName: C.regionName[place.region], match });
});

// ---- Job page ----

router.get('/jobs/:id', loadJob, (req, res) => {
  const job = req.job;
  const user = req.user;
  const isOwner = user && (req.account.ownerId === job.customer_id || user.role === 'admin');
  const isTradie = user && user.role === 'tradie';

  if (job.status === 'cancelled' && !isOwner) {
    return res.status(404).render('pages/error', { title: 'Job closed', message: 'This job has been closed by the customer.' });
  }

  const quotes = isOwner ? q.quotesForJob.all(job.id) : [];
  const myQuote = isTradie ? q.myQuote.get(job.id, req.account.ownerId) : null;
  const accepted = job.accepted_quote_id ? q.quote.get(job.accepted_quote_id) : null;
  const isAwardedTradie = Boolean(accepted && user && accepted.tradie_id === req.account.ownerId);

  // Workers see their jobs in the Work area, which leaves out prices.
  if (isTradie && !can(req, 'quote')) {
    const work = isAwardedTradie && db.prepare('SELECT id FROM work_orders WHERE job_id = ?').get(job.id);
    return res.redirect(work ? `/work/${work.id}` : '/work');
  }

  // Only the job owner, the winning tradie and admins see anything past "taking quotes".
  if (job.status !== 'open' && !isOwner && !isAwardedTradie) {
    return res.render('pages/error', {
      title: 'Job filled',
      message: 'This job has been awarded to another tradie.',
      related: q.related.all({ trade: job.trade, region: job.region, id: job.id }),
      relatedTrade: job.trade,
      relatedRegion: job.region,
    });
  }

  let awardedTradie = null;
  if (accepted && isOwner) awardedTradie = quotes.find((x) => x.id === accepted.id) || null;

  // Only open jobs are useful to searchers. Awarded, paid or closed ones drop out of the index.
  if (job.status !== 'open') res.locals.robots = 'noindex, nofollow';
  // The review form is on the page: note when, to tell how long it took to fill in.
  if (job.status === 'completed' && isOwner) req.session.reviewFormAt = Date.now();
  const crumbs = [
    { name: 'Home', path: '/' },
    { name: 'Jobs', path: '/jobs' },
    { name: C.tradeName[job.trade], path: `/trades/${job.trade}` },
    { name: `#${String(job.id).padStart(4, '0')}`, path: `/jobs/${job.id}` },
  ];
  // For the customer's open job: tradies to invite, and boosting.
  const recommended = isOwner && job.status === 'open' ? recommendedFor(job).slice(0, 3) : [];
  res.render('pages/job', {
    recommended,
    canInvite: Boolean(isOwner && allowed(req, 'accept')),
    boost: {
      on: pro.boostOn(),
      active: pro.isBoosted(job),
      price: config.boostCents,
      days: config.boostDays,
      canPay: Boolean(isOwner && allowed(req, 'pay') && config.canPay(req.user)),
    },
    isPro: pro.isPro,
    proOn: pro.proOn(),
    firstLook: isTradie ? pro.firstLookMinutes(job, req.account.ownerId) : 0,
    firstLookText: isTradie ? pro.waitText(pro.firstLookMinutes(job, req.account.ownerId)) : '',
    justBoosted: req.query.boosted === '1',
    licenceOk: req.user && req.user.role === 'tradie' && req.account ? licences.canWork(req.account.ownerId, job.trade) : false,
    // Keep the suburb in the page title (it's what people search for) and shorten the job title instead.
    title: (() => {
      const room = 60 - job.suburb.length - 2;
      const t = job.title.length <= room ? job.title
        : job.title.slice(0, room - 1).replace(/[\s,;:.-]+\S*$/, '').replace(/(\s+(a|an|the|on|of|in|and|with|for|to|at))+$/i, '') + '…';
      return `${t}, ${job.suburb}`;
    })(),
    description: seo.truncate(`${C.tradeName[job.trade]} job in ${job.suburb}. ${job.description}`),
    breadcrumbs: job.trade === 'other' ? null : crumbs,
    jsonld: job.trade === 'other' ? [] : [seo.breadcrumbList(crumbs)],
    job,
    photos: q.photos.all(job.id),
    customerVerified: Boolean(q.customerVerified.get(job.customer_id)),
    quotes,
    myQuote,
    accepted,
    awardedTradie,
    isOwner,
    isTradie,
    canAccept: Boolean(isOwner && allowed(req, 'accept')),
    canPay: Boolean(isOwner && allowed(req, 'pay')),
    isAwardedTradie,
    // Contact details are swapped only once the money is held, so the job stays on the platform.
    contactsVisible: job.status === 'paid' || job.status === 'completed',
    payment: payments.paymentForJob(job.id),
    // A sign-off waiting out the hold after payment: when the payout goes to the tradie.
    payoutDue: (() => {
      const p = payments.paymentForJob(job.id);
      return p && p.status === 'held' && p.release_requested_at ? payments.releaseDueAt(p) : null;
    })(),
    review: q.review.get(job.id),
    customerReview: isAwardedTradie ? q.customerReview.get(job.id) : null,
    // What other tradies said about this customer, for tradies deciding whether to quote.
    customerRating: isTradie ? { ...q.customerRating.get(job.customer_id), notes: q.customerNotes.all(job.customer_id) } : null,
    paymentsAvailable: payments.available,
    paymentsOpen: config.canPay(req.user),
    simulatedPayments: payments.simulated,
    justPaid: req.query.paid === '1',
  });
});

// ---- Boost and invites ----

function recommendedFor(job) {
  const trade = job.trade === 'other' ? 'handyman' : job.trade;
  return q.recommended.all({ job: job.id, customer: job.customer_id, trade, region: job.region, sector: job.sector })
    .filter((t) => cleared(t) && licences.canWork(t.id, trade));
}

// Back from Stripe after paying for Pro or a boost.
router.get('/pay/done', requireLogin, async (req, res, next) => {
  try {
    const id = String(req.query.session_id || '');
    if (!payments.stripe || !/^cs_[A-Za-z0-9_]+$/.test(id)) return res.redirect('/dashboard');
    const session = await payments.stripe.checkout.sessions.retrieve(id);
    const purchase = pro.purchase(Number(session.metadata?.purchase_id));
    if (!purchase || purchase.user_id !== req.account.ownerId) return res.redirect('/dashboard');
    await pro.confirmSession(session);
    res.redirect(pro.doneUrl(purchase));
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:id/boost', requireLogin, loadJob, ownsJob, requireJobAction('pay', MANAGER_ONLY), async (req, res, next) => {
  const job = req.job;
  if (!pro.boostOn() || job.status !== 'open') return res.redirect(`/jobs/${job.id}`);
  if (pro.isBoosted(job)) {
    flash(req, 'info', 'This job is already boosted.');
    return res.redirect(`/jobs/${job.id}`);
  }
  if (!config.canPay(req.user)) {
    flash(req, 'info', `Card payments switch on shortly. Questions? Email ${config.supportEmail}.`);
    return res.redirect(`/jobs/${job.id}`);
  }
  try {
    const url = await pro.startBoost({ id: req.account.ownerId, email: req.user.email }, job);
    res.redirect(303, url);
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:id/invite/:tradie', requireLogin, loadJob, ownsJob, requireJobAction('accept', MANAGER_ONLY), limit('invite', 30, 24 * 60 * 60 * 1000), (req, res) => {
  const job = req.job;
  const tradie = job.status === 'open' && recommendedFor(job).find((t) => t.id === Number(req.params.tradie));
  if (!tradie) {
    flash(req, 'error', "That tradie can't be invited to this job.");
    return res.redirect(`/jobs/${job.id}`);
  }
  if (q.invite.run(job.id, tradie.id).changes) notify.jobInvite(job.id, tradie.id);
  flash(req, 'success', `We've asked ${tradie.business_name} to quote. They'll get an email now.`);
  res.redirect(`/jobs/${job.id}#recommended`);
});

router.post('/jobs/:id/cancel', requireLogin, loadJob, ownsJob, requireJobAction('accept', MANAGER_ONLY), (req, res) => {
  const payment = payments.paymentForJob(req.job.id);
  if (payment && payment.status !== 'pending') {
    flash(req, 'error', `This job has been paid. Email ${config.supportEmail} and we'll sort out a refund.`);
    return res.redirect(`/jobs/${req.job.id}`);
  }
  const quoted = q.liveQuotes.all(req.job.id);
  db.transaction(() => {
    q.cancelJob.run(req.job.id);
    q.declineAll.run(req.job.id);
  })();
  notify.jobClosed(req.job.id, quoted);
  indexnow.submit(`/jobs/${req.job.id}`);
  // Close any checkout page that's still open, so nobody can pay for a cancelled job.
  if (payment) payments.expireCheckout(payment).catch((err) => console.error('Could not expire checkout:', err.message));
  flash(req, 'success', 'Job closed. Tradies can no longer see it.');
  res.redirect('/dashboard');
});

// ---- Quotes ----

router.post('/jobs/:id/quotes', requireRole('tradie'), requireCan('quote'), requireApprovedTradie, limit('quote', 60, 60 * 60 * 1000), loadJob, (req, res) => {
  const job = req.job;
  if (job.status !== 'open') {
    flash(req, 'error', 'This job is no longer taking quotes.');
    return res.redirect(`/jobs/${job.id}`);
  }
  const amount = parseDollars(req.body.amount);
  const message = String(req.body.message || '').trim().slice(0, 3000);
  const start = /^\d{4}-\d{2}-\d{2}$/.test(req.body.start_date || '') ? req.body.start_date : null;
  const profile = req.user.profile;
  const today = new Date().toISOString().slice(0, 10);

  if (job.customer_id === req.account.ownerId) {
    flash(req, 'error', "You can't quote on your own job.");
  } else if (job.trade !== 'other' && !profile.trades.split(',').includes(job.trade)) {
    flash(req, 'error', `This is a ${C.tradeName[job.trade].toLowerCase()} job. Add that trade to your business details (we'll check it) to quote on it.`);
  } else if (pro.firstLookMinutes(job, req.account.ownerId)) {
    flash(req, 'error', `Pro members get the first look at this job. It opens to you in ${pro.waitText(pro.firstLookMinutes(job, req.account.ownerId))}.`);
  } else if (!licences.canWork(req.account.ownerId, job.trade)) {
    flash(req, 'error', `${C.tradeName[job.trade]} work needs a licence by law. Add your ${C.licenceName[C.TRADE_LICENCES[job.trade][0]].toLowerCase()} on your Licences page, and you can quote once we've checked it.`);
  } else if (!profile.insurance_expiry || profile.insurance_expiry < today) {
    flash(req, 'error', 'Your public liability insurance has expired. Update the expiry date in your business details to keep quoting.');
  } else if (!amount) {
    flash(req, 'error', 'Enter your price in dollars, e.g. 850 or 1,250.');
  } else if (amount < config.minQuoteCents) {
    flash(req, 'error', `Quotes start at ${money(config.minQuoteCents)}. For a smaller job, quote the minimum and say what else you'll do while you're there.`);
  } else if (config.maxQuoteFor(job.sector) && amount > config.maxQuoteFor(job.sector)) {
    flash(req, 'error', `${capMessage(job.sector)} Arrange anything bigger with the customer directly.`);
  } else if (message.length < 20) {
    flash(req, 'error', "Add a short note about what's included so the customer can compare quotes.");
  } else if (hasContactDetails(message)) {
    flash(req, 'error', NO_CONTACTS_TRADIE);
  } else {
    const before = q.myQuote.get(job.id, req.account.ownerId);
    q.insertQuote.run(job.id, req.account.ownerId, amount, message, start);
    notify.quoteReceived(q.myQuote.get(job.id, req.account.ownerId).id, { updated: Boolean(before && before.status === 'pending') });
    flash(req, 'success', "Quote sent. We've emailed the customer, and we'll email you if they accept.");
  }
  res.redirect(`/jobs/${job.id}#quote`);
});

router.post('/quotes/:id/withdraw', requireRole('tradie'), requireCan('quote'), (req, res) => {
  const quote = q.quote.get(Number(req.params.id));
  if (quote && quote.tradie_id === req.account.ownerId) {
    q.withdrawQuote.run(quote.id);
    flash(req, 'success', 'Quote withdrawn.');
    return res.redirect(`/jobs/${quote.job_id}`);
  }
  res.redirect('/dashboard');
});

router.post('/quotes/:id/accept', requireLogin, (req, res, next) => {
  const quote = q.quote.get(Number(req.params.id));
  const job = quote && q.job.get(quote.job_id);
  if (!job) return next();
  if (job.customer_id !== req.account.ownerId && req.user.role !== 'admin') return res.redirect('/dashboard');
  if (!allowed(req, 'accept')) {
    flash(req, 'error', MANAGER_ONLY);
    return res.redirect(`/jobs/${job.id}`);
  }

  if (job.status !== 'open' || quote.status !== 'pending') {
    flash(req, 'error', 'That quote can no longer be accepted.');
    return res.redirect(`/jobs/${job.id}`);
  }
  // The price must still be the one the customer was looking at, in case the tradie changed it since.
  if (Number(req.body.amount_cents) !== quote.amount_cents) {
    flash(req, 'error', `The tradie updated this quote to ${money(quote.amount_cents)}. Check the new price before accepting.`);
    return res.redirect(`/jobs/${job.id}#quotes`);
  }
  // ...and so must what it says is included.
  if (req.body.quote_version !== quoteVersion(quote)) {
    flash(req, 'error', 'The tradie changed the details of this quote since you opened the page. Read it again before accepting.');
    return res.redirect(`/jobs/${job.id}#quotes`);
  }
  // And the tradie must still be approved, with insurance that hasn't run out.
  if (!cleared(q.profile.get(quote.tradie_id))) {
    flash(req, 'error', NOT_CLEARED);
    return res.redirect(`/jobs/${job.id}#quotes`);
  }
  db.transaction(() => {
    q.awardJob.run(quote.id, job.id);
    q.acceptQuote.run(quote.id);
    q.declineOthers.run(job.id, quote.id);
  })();
  notify.quoteAccepted(quote.id);
  // The job page drops out of search now it's filled.
  indexnow.submit(`/jobs/${job.id}`);
  flash(req, 'success', 'Quote accepted. Pay now to lock it in. We hold the money until you confirm the job is done.');
  res.redirect(`/jobs/${job.id}#payment`);
});

// ---- Payment ----

router.post('/jobs/:id/pay', requireLogin, loadJob, ownsJob, requireJobAction('pay', MANAGER_ONLY), async (req, res, next) => {
  const job = req.job;
  if (job.status !== 'awarded') return res.redirect(`/jobs/${job.id}`);
  const quote = q.quote.get(job.accepted_quote_id);
  // Until real card payments are switched on, a customer never meets a test checkout.
  if (!config.canPay(req.user)) {
    if (!toldAdminUnpaid.has(job.id)) {
      toldAdminUnpaid.add(job.id);
      notify.adminAlert(`${req.user.name} tried to pay for job ${job.id} ("${job.title}", ${money(quote.amount_cents)}), but card payments aren't live yet. Get in touch with them.`);
    }
    flash(req, 'info', `Card payments switch on shortly. Your accepted quote is saved, and we'll email you as soon as you can pay. Questions? Email ${config.supportEmail}.`);
    return res.redirect(`/jobs/${job.id}#payment`);
  }
  if (!cleared(q.profile.get(quote.tradie_id))) {
    flash(req, 'error', `That tradie can't take new jobs right now while we recheck their details. Wait a day before paying, or email ${config.supportEmail} if you'd rather cancel.`);
    return res.redirect(`/jobs/${job.id}#payment`);
  }
  try {
    const url = await payments.startCheckout(job, quote, req.user);
    res.redirect(303, url);
  } catch (err) {
    next(err);
  }
});

router.get('/jobs/:id/paid', requireLogin, loadJob, ownsJob, async (req, res, next) => {
  try {
    // Only the checkout page we made for this job is looked up at Stripe, so made-up ids can't be used
    // to spend the site's Stripe request budget. The webhook confirms payments either way.
    const payment = payments.paymentForJob(req.job.id);
    const sessionId = String(req.query.session_id || '');
    if (sessionId && payment && payment.status === 'pending' && payment.stripe_session_id === sessionId) {
      await payments.confirmCheckoutSession(sessionId);
    }
    res.redirect(`/jobs/${req.job.id}?paid=1`);
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:id/release', requireLogin, loadJob, ownsJob, requireJobAction('pay', MANAGER_ONLY), async (req, res, next) => {
  const job = req.job;
  const payment = payments.paymentForJob(job.id);
  if (!payment || payment.status !== 'held') return res.redirect(`/jobs/${job.id}`);
  if (payment.disputed) {
    flash(req, 'error', `This payment is under a card dispute, so it can't be released yet. Email ${config.supportEmail} and we'll help.`);
    return res.redirect(`/jobs/${job.id}`);
  }

  if (payment.refunded_cents > 0) {
    flash(req, 'error', `Part of this payment has been refunded, so it can't be released here. Email ${config.supportEmail} and we'll sort it out.`);
    return res.redirect(`/jobs/${job.id}`);
  }

  const quote = q.quote.get(job.accepted_quote_id);
  const profile = q.profile.get(quote.tradie_id);
  // If Tradebench has turned the tradie down since the customer paid, an admin looks before any payout.
  if (profile.status === 'rejected') {
    flash(req, 'error', `We need to check something with this tradie before the money goes to them. It's safe with us. Email ${config.supportEmail} and we'll sort it out.`);
    return res.redirect(`/jobs/${job.id}`);
  }
  if (!profile.stripe_account_id || !profile.payouts_enabled) {
    flash(req, 'error', "The tradie hasn't finished setting up payouts yet. The money is safe with us. Try again once they're set up.");
    return res.redirect(`/jobs/${job.id}`);
  }
  // Inside the hold after payment: record the sign-off, and the payout goes out when the hold ends.
  if (payments.releaseDueAt(payment) > new Date()) {
    const due = payments.requestRelease(payment) || payments.releaseDueAt(payment);
    flash(req, 'success', `Thanks, the job's signed off. We hold every payment for a few days to protect against card fraud, so ${notify.businessOf(quote.tradie_id)} gets paid on ${perthDate(due)}. Leave a review below to help the next person pick a tradie.`);
    return res.redirect(`/jobs/${job.id}#review`);
  }
  try {
    await payments.release(payment, profile);
    flash(req, 'success', 'Payment released. Thanks for using us. Leave a review below to help the next person pick a tradie.');
    res.redirect(`/jobs/${job.id}#review`);
  } catch (err) {
    next(err);
  }
});

// ---- Tradie rates the customer (only other tradies see it) ----

router.post('/jobs/:id/customer-review', requireRole('tradie'), requireCan('quote'), loadJob, (req, res) => {
  const job = req.job;
  const quote = job.accepted_quote_id && q.quote.get(job.accepted_quote_id);
  if (!quote || quote.tradie_id !== req.account.ownerId || job.status !== 'completed' || q.customerReview.get(job.id)) {
    return res.redirect(`/jobs/${job.id}`);
  }
  const rating = Number(req.body.rating);
  const comment = String(req.body.comment || '').trim().slice(0, 1000) || null;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    flash(req, 'error', 'Pick a star rating.');
    return res.redirect(`/jobs/${job.id}#rate-customer`);
  }
  if (hasContactDetails(comment)) {
    flash(req, 'error', 'Leave phone numbers, emails and web links out of the rating.');
    return res.redirect(`/jobs/${job.id}#rate-customer`);
  }
  q.insertCustomerReview.run(job.id, req.account.ownerId, job.customer_id, rating, comment);
  flash(req, 'success', 'Thanks. Other tradies will see your rating when this customer posts a job. The customer never sees it.');
  res.redirect(`/jobs/${job.id}`);
});

// ---- Review ----

router.post('/jobs/:id/review', requireLogin, loadJob, ownsJob, (req, res) => {
  const job = req.job;
  // Reviews come from the customer business itself, not staff and not Tradebench admins.
  if (req.user.role === 'admin' || !can(req, 'accept')) {
    flash(req, 'error', 'Only the account owner or a manager can leave the review.');
    return res.redirect(`/jobs/${job.id}#review`);
  }
  const rating = Number(req.body.rating);
  const comment = String(req.body.comment || '').trim().slice(0, 2000) || null;
  if (job.status !== 'completed' || q.review.get(job.id)) return res.redirect(`/jobs/${job.id}`);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    flash(req, 'error', 'Pick a star rating.');
    return res.redirect(`/jobs/${job.id}#review`);
  }
  if (hasContactDetails(comment)) {
    flash(req, 'error', 'Leave phone numbers, emails and web links out of the review. It goes on the public profile.');
    return res.redirect(`/jobs/${job.id}#review`);
  }
  const quote = q.quote.get(job.accepted_quote_id);
  const reviewId = Number(q.insertReview.run(job.id, quote.tradie_id, job.customer_id, rating, comment).lastInsertRowid);
  // Checked by an admin before it goes public; the tradie is told once it's approved.
  const flags = guard.check(req, 'job', reviewId, quote.tradie_id, { commentLength: (comment || '').length, fillStartedAt: req.session.reviewFormAt });
  const business = db.prepare('SELECT business_name FROM tradie_profiles WHERE user_id = ?').get(quote.tradie_id);
  notify.reviewToCheck(business ? business.business_name : 'a tradie', rating, `for job ${job.id} ("${job.title}")`, flags.length);
  flash(req, 'success', "Thanks for the review. We check every review before it goes public, so it'll show on their profile within a day.");
  res.redirect(`/jobs/${job.id}`);
});

module.exports = router;
