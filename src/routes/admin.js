const express = require('express');
const db = require('../db');
const payments = require('../payments');
const notify = require('../notify');
const indexnow = require('../indexnow');
const { flash, requireRole } = require('../middleware');
const messages = require('../messages');
const licences = require('../licences');
const pro = require('../pro');
const { can } = require('../permissions');
const config = require('../config');
const QRCode = require('qrcode');
const guard = require('../reviewguard');
const { feeFor, money, feeLabel, lastMonths } = require('../helpers');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const router = express.Router();
router.use(requireRole('admin'));
// The admin account can move money and approve tradies, so a stolen password alone mustn't open it.
router.use((req, res, next) => {
  if (!config.requireAdminTwoStep || req.user.totp_enabled_at) return next();
  flash(req, 'info', 'Admin pages need two-step login. Set it up below, then head back to Admin.');
  res.redirect('/dashboard/account/two-step');
});

const q = {
  // Where sign-ups and jobs came from in the last 30 days (src/source.js).
  sources: db.prepare(`
    SELECT COALESCE(source, 'not recorded') AS source,
      SUM(kind = 'signup') AS signups, SUM(kind = 'job') AS jobs
    FROM (
      SELECT source, 'signup' AS kind FROM users WHERE created_at > datetime('now', '-30 days') AND role != 'admin'
      UNION ALL SELECT source, 'job' FROM jobs WHERE created_at > datetime('now', '-30 days')
    ) GROUP BY 1 ORDER BY signups + jobs DESC LIMIT 30`),
  heard: db.prepare(`
    SELECT COALESCE(heard_from, 'not asked') AS heard, COUNT(*) AS n FROM users
    WHERE created_at > datetime('now', '-30 days') AND role != 'admin' GROUP BY 1 ORDER BY n DESC`),
  emailVerified: db.prepare('SELECT 1 FROM users WHERE id = ? AND email_verified_at IS NOT NULL'),
  tradies: db.prepare(`
    SELECT u.id, u.name, u.email, u.phone, u.created_at, u.email_verified_at, p.*
    FROM tradie_profiles p JOIN users u ON u.id = p.user_id
    ORDER BY p.status = 'pending' DESC, u.created_at DESC`),
  jobs: db.prepare(`
    SELECT j.id, j.title, j.suburb, j.status, j.created_at, u.name AS customer_name,
      (SELECT COUNT(*) FROM quotes WHERE job_id = j.id AND status != 'withdrawn') AS quote_count
    FROM jobs j JOIN users u ON u.id = j.customer_id ORDER BY j.created_at DESC LIMIT 200`),
  payments: db.prepare(`
    SELECT p.*, j.title, tp.business_name, tp.user_id AS tradie_id
    FROM payments p JOIN jobs j ON j.id = p.job_id
    JOIN quotes q ON q.id = p.quote_id JOIN tradie_profiles tp ON tp.user_id = q.tradie_id
    WHERE p.status != 'pending' ORDER BY p.created_at DESC LIMIT 200`),
  totals: db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'released' THEN fee_cents + customer_fee_cents
        WHEN status = 'refunded' THEN MAX(0, amount_cents + customer_fee_cents - COALESCE(refunded_cents, amount_cents + customer_fee_cents)) END), 0) AS fees_earned,
      COALESCE(SUM(CASE WHEN status = 'held' THEN amount_cents + customer_fee_cents END), 0) AS held,
      COALESCE(SUM(CASE WHEN status = 'released' THEN amount_cents END), 0) AS volume
    FROM payments`),
  supportQuestions: db.prepare("SELECT body, created_at FROM support_questions WHERE user_id = ? ORDER BY created_at DESC LIMIT 3"),
  setStatus: db.prepare(`
    UPDATE tradie_profiles SET status = ?, approved_at = CASE WHEN ? = 'approved' THEN datetime('now') ELSE approved_at END
    WHERE user_id = ?`),
  payment: db.prepare('SELECT * FROM payments WHERE id = ?'),
  emails: db.prepare('SELECT id, to_email, kind, subject, status, error, created_at FROM emails ORDER BY id DESC LIMIT 40'),
  health: db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM jobs WHERE created_at > datetime('now', '-30 days')) AS jobs_30d,
      (SELECT COUNT(*) FROM jobs j WHERE status = 'open'
        AND NOT EXISTS (SELECT 1 FROM quotes WHERE job_id = j.id AND status != 'withdrawn')) AS open_no_quotes,
      (SELECT ROUND(AVG(n), 1) FROM (SELECT COUNT(q.id) AS n FROM jobs j LEFT JOIN quotes q ON q.job_id = j.id AND q.status != 'withdrawn'
        WHERE j.created_at > datetime('now', '-30 days') GROUP BY j.id)) AS quotes_per_job,
      (SELECT COUNT(*) FROM payments WHERE status IN ('held', 'released') AND paid_at > datetime('now', '-30 days')) AS paid_30d,
      (SELECT COUNT(*) FROM tradie_profiles WHERE status = 'approved') AS tradies_live,
      (SELECT COUNT(*) FROM tradie_profiles WHERE status = 'approved' AND payouts_enabled = 1) AS tradies_payouts,
      (SELECT COUNT(*) FROM payments WHERE disputed = 1) AS disputes`),
  // People with a login, split by what they are. An account owner is a customer or a tradie business;
  // team logins act on someone else's account. Removed team logins ('!') aren't counted.
  users: db.prepare(`
    WITH owners AS (
      SELECT u.* FROM users u
      WHERE u.password_hash != '!'
        AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.user_id = u.id AND m.status = 'active')
    )
    SELECT
      (SELECT COUNT(*) FROM users WHERE password_hash != '!') AS logins,
      (SELECT COUNT(*) FROM owners WHERE role = 'customer') AS customers,
      (SELECT COUNT(DISTINCT j.customer_id) FROM jobs j JOIN owners o ON o.id = j.customer_id WHERE o.role = 'customer') AS customers_posted,
      (SELECT COUNT(*) FROM owners WHERE role = 'tradie') AS tradies,
      (SELECT COUNT(*) FROM owners o JOIN tradie_profiles p ON p.user_id = o.id WHERE p.status = 'approved') AS tradies_approved,
      (SELECT COUNT(*) FROM owners o JOIN tradie_profiles p ON p.user_id = o.id WHERE p.status = 'pending') AS tradies_pending,
      (SELECT COUNT(*) FROM owners o JOIN tradie_profiles p ON p.user_id = o.id WHERE p.status = 'rejected') AS tradies_rejected,
      (SELECT COUNT(*) FROM owners o WHERE o.role = 'tradie' AND NOT EXISTS (SELECT 1 FROM tradie_profiles p WHERE p.user_id = o.id)) AS tradies_unfinished,
      (SELECT COUNT(*) FROM team_members m JOIN users u ON u.id = m.user_id
        WHERE m.status = 'active' AND u.password_hash != '!' AND u.role != 'admin') AS team,
      (SELECT COUNT(*) FROM users WHERE role = 'admin' AND password_hash != '!') AS staff,
      (SELECT COUNT(*) FROM owners WHERE role IN ('customer', 'tradie') AND created_at > datetime('now', '-7 days')) AS new_7d,
      (SELECT COUNT(*) FROM owners WHERE role IN ('customer', 'tradie') AND created_at > datetime('now', '-30 days')) AS new_30d`),
  signupsByMonth: db.prepare(`
    SELECT strftime('%Y-%m', u.created_at) AS month, u.role, COUNT(*) AS n FROM users u
    WHERE u.role IN ('customer', 'tradie') AND u.password_hash != '!'
      AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.user_id = u.id AND m.status = 'active')
      AND u.created_at >= date('now', 'start of month', '-11 months')
    GROUP BY month, u.role`),
  newestUsers: db.prepare(`
    SELECT u.id, u.name, u.email, u.role, u.company, u.created_at, p.business_name, p.status AS profile_status,
      (SELECT COUNT(*) FROM jobs WHERE customer_id = u.id) AS jobs
    FROM users u LEFT JOIN tradie_profiles p ON p.user_id = u.id
    WHERE u.role IN ('customer', 'tradie') AND u.password_hash != '!'
      AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.user_id = u.id AND m.status = 'active')
    ORDER BY u.created_at DESC, u.id DESC LIMIT 10`),
  // For the charts: fees and money through the site by month, and jobs and quotes by month.
  moneyByMonth: db.prepare(`
    SELECT strftime('%Y-%m', released_at) AS month, SUM(fee_cents + customer_fee_cents) AS fees, SUM(amount_cents) AS volume, COUNT(*) AS jobs
    FROM payments WHERE status = 'released' AND released_at >= date('now', 'start of month', '-11 months') GROUP BY month`),
  jobsByMonth: db.prepare(`
    SELECT strftime('%Y-%m', created_at) AS month, COUNT(*) AS n FROM jobs
    WHERE created_at >= date('now', 'start of month', '-11 months') GROUP BY month`),
  quotesByMonth: db.prepare(`
    SELECT strftime('%Y-%m', created_at) AS month, COUNT(*) AS n FROM quotes
    WHERE status != 'withdrawn' AND created_at >= date('now', 'start of month', '-11 months') GROUP BY month`),
  tradieForPayment: db.prepare(`
    SELECT tp.* FROM payments p JOIN quotes q ON q.id = p.quote_id
    JOIN tradie_profiles tp ON tp.user_id = q.tradie_id WHERE p.id = ?`),
};

// New customer and tradie accounts in each of the last 12 months, for the chart.
function signupMonths() {
  const rows = q.signupsByMonth.all();
  const count = (key, role) => (rows.find((r) => r.month === key && r.role === role) || { n: 0 }).n;
  return lastMonths(12).map((m) => {
    const customers = count(m.key, 'customer');
    const tradies = count(m.key, 'tradie');
    const n = customers + tradies;
    return {
      ...m,
      n,
      tip: `${m.long}: ${n} new account${n === 1 ? '' : 's'} (${customers} customer${customers === 1 ? '' : 's'}, ${tradies} tradie${tradies === 1 ? '' : 's'})`,
    };
  });
}

const setupList = () => [
  ['Card payments', config.stripeSecretKey ? (config.stripeSecretKey.startsWith('sk_live_') ? 'Live' : `Test mode, no real money. Checkout is hidden from customers${config.testPayers.length ? ` except ${config.testPayers.join(', ')}` : ''}`) : 'Not set up (simulated)', config.stripeSecretKey.startsWith('sk_live_')],
  ['Payout hold', `${config.releaseHoldDays} days after payment, ${Math.max(config.releaseHoldDays, config.newTradieHoldDays)} for a tradie's first ${config.newTradieJobs} jobs`, true],
  ['Quotes', `From ${config.minQuoteCents / 100}. Jobs at a home up to ${config.maxQuoteFor('housing') / 100 || 'any'}, other work up to ${config.maxQuoteFor('hotels') / 100 || 'any'}`, true],
  ['Stripe webhook', config.stripeWebhookSecret ? 'Set' : 'Not set', Boolean(config.stripeWebhookSecret)],
  ['Email', config.resendApiKey ? 'Resend' : config.postmarkToken ? 'Postmark' : 'Not set up, emails are only logged below', config.emailEnabled],
  ['Tradie fee', `${config.feePercent}%${config.minFeeCents ? `, minimum ${config.minFeeCents / 100}` : ', no minimum'}`, true],
  ['Customer service fee', config.customerFeePercent ? require('../helpers').customerFeeLabel : 'Off', true],
  ['Stripe card fee we allow for', `${config.stripePercent}% + ${config.stripeFixedCents}c (our fee never goes below it)`, true],
  ['Visitor stats', config.plausibleDomain ? `Plausible (${config.plausibleDomain})` : 'Off', Boolean(config.plausibleDomain)],
];

// Twelve months of fees earned, money paid out to tradies, and jobs posted, for the charts.
function chartMonths() {
  const by = (rows) => Object.fromEntries(rows.map((r) => [r.month, r]));
  const money = by(q.moneyByMonth.all());
  const jobs = by(q.jobsByMonth.all());
  const quotes = by(q.quotesByMonth.all());
  const months = lastMonths(12);
  return {
    fees: months.map((m) => {
      const r = money[m.key] || { fees: 0, jobs: 0 };
      return { ...m, cents: r.fees, tip: `${m.long}: ${moneyFmt(r.fees)} in fees from ${plural(r.jobs, 'paid job')}` };
    }),
    volume: months.map((m) => {
      const r = money[m.key] || { volume: 0, jobs: 0 };
      return { ...m, cents: r.volume, tip: `${m.long}: ${moneyFmt(r.volume)} paid out for ${plural(r.jobs, 'job')}` };
    }),
    jobs: months.map((m) => {
      const n = (jobs[m.key] || { n: 0 }).n;
      const qn = (quotes[m.key] || { n: 0 }).n;
      return { ...m, n, tip: `${m.long}: ${plural(n, 'job')} posted, ${plural(qn, 'quote')} sent` };
    }),
  };
}
const moneyFmt = (c) => money(c);

// Search box on the jobs list: title, suburb, customer or job number.
function searchJobs(jobs, query) {
  const words = query.toLowerCase().replace(/^#0*/, '').split(/\s+/).filter(Boolean);
  if (!words.length) return jobs;
  return jobs.filter((j) => {
    const text = `${j.id} ${j.title} ${j.suburb} ${j.customer_name}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

// The admin dashboard: an overview, then one page per area, all with the same side menu.
// Pro members and boosts. Monthly Pro income is members x today's price (Stripe has the exact figures).
const extrasQ = db.prepare(`
  SELECT
    (SELECT COUNT(*) FROM tradie_profiles p WHERE ${pro.proSql('p')} AND p.pro_sub_id IS NOT NULL AND p.pro_cancelling = 0) AS pro_renewing,
    (SELECT COUNT(*) FROM tradie_profiles p WHERE ${pro.proSql('p')}) AS pro_members,
    (SELECT COUNT(*) FROM purchases WHERE kind = 'boost' AND status = 'paid' AND paid_at > datetime('now', '-30 days')) AS boosts_30d,
    (SELECT COALESCE(SUM(amount_cents), 0) FROM purchases WHERE kind = 'boost' AND status = 'paid' AND paid_at > datetime('now', '-30 days')) AS boost_cents_30d,
    (SELECT COALESCE(SUM(amount_cents), 0) FROM purchases WHERE status = 'paid') AS extras_total`);
const extras = () => ({ ...extrasQ.get(), proPrice: config.proMonthlyCents });

router.get('/', (req, res) => {
  const tradies = q.tradies.all();
  res.render('pages/admin', {
    extras: extras(),
    title: 'Admin',
    section: 'overview',
    dashNav: 'overview',
    users: q.users.get(),
    signups: signupMonths(),
    newestUsers: q.newestUsers.all().slice(0, 5),
    waitingTradies: tradies.filter((t) => t.status === 'pending'),
    jobs: q.jobs.all().slice(0, 6),
    threads: messages.inbox(req).slice(0, 5),
    charts: chartMonths(),
    totals: q.totals.get(),
    health: q.health.get(),
  });
});

router.get('/jobs', (req, res) => {
  const query = String(req.query.q || '').trim().slice(0, 80);
  res.render('pages/admin', { title: 'Jobs', section: 'jobs', dashNav: 'jobs', query, jobs: searchJobs(q.jobs.all(), query), charts: query ? null : chartMonths() });
});

router.get('/tradies', (req, res) => {
  const tradies = q.tradies.all().map((t) => ({
    ...t,
    licences: licences.forTradie(t.user_id),
    questions: q.supportQuestions.all(t.user_id),
    needs: licences.tradeStatus(t.user_id, t.trades.split(',')).filter((s) => s.status === 'missing' || s.status === 'rejected'),
  }));
  res.render('pages/admin', { title: 'Tradies', section: 'tradies', dashNav: 'tradies', tradies });
});

// Finding and managing individual accounts.
router.use(require('./admin-people'));

router.get('/users', (req, res) => {
  res.render('pages/admin', {
    title: 'People', section: 'users', dashNav: 'users',
    users: q.users.get(), signups: signupMonths(), newestUsers: q.newestUsers.all(),
  });
});

router.get('/payments', (req, res) => {
  res.render('pages/admin', { title: 'Payments', section: 'payments', dashNav: 'payments', payments: q.payments.all(), totals: q.totals.get(), charts: chartMonths(), extras: extras() });
});

router.get('/emails', (req, res) => {
  res.render('pages/admin', { title: 'Emails', section: 'emails', dashNav: 'emails', emails: q.emails.all() });
});

// Attacks: what's been tried, from where, and who's blocked (src/security.js).
router.get('/security', (req, res) => {
  res.render('pages/admin', { title: 'Security', section: 'security', dashNav: 'security', sec: require('../security').overview() });
});

router.post('/security/unblock', (req, res) => {
  const ip = String(req.body.ip || '').slice(0, 64);
  if (require('../security').unblock(ip)) flash(req, 'success', `Unblocked ${ip}.`);
  res.redirect('/admin/security');
});

router.get('/setup', (req, res) => {
  res.render('pages/admin', {
    title: 'Set-up and growth', section: 'setup', dashNav: 'setup',
    setup: setupList(), health: q.health.get(), sources: q.sources.all(), heard: q.heard.all(),
  });
});

// Printable A4 flyers with a QR code, for handing out to tradies and to property managers.
// Open in a browser and print, or "Save as PDF".
const FLYERS = {
  tradies: { path: '/for-tradies', source: 'flyer-tradies' },
  customers: { path: '/jobs/new', source: 'flyer-customers' },
};

router.get('/flyer/:who', async (req, res, next) => {
  const flyer = Object.hasOwn(FLYERS, req.params.who) ? FLYERS[req.params.who] : null;
  if (!flyer) return next();
  const target = `${config.siteUrl}${flyer.path}?utm_source=${flyer.source}`;
  const qr = await QRCode.toString(target, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#1c1b18', light: '#0000' } });
  res.locals.robots = 'noindex, nofollow';
  res.render('pages/flyer', {
    title: 'Flyer',
    who: req.params.who,
    qr,
    shortUrl: config.siteUrl.replace(/^https?:\/\//, '') + flyer.path,
    example: { quote: 150000, fee: feeFor(150000) },
    money,
    feeLabel,
  });
});

// ---- Reviews: every review is checked here before it goes public ----

const rq = {
  jobPending: db.prepare(`
    SELECT 'job' AS kind, r.id, r.tradie_id, r.rating, r.comment, r.status, r.created_at, r.moderated_at,
      u.name AS reviewer, u.email, u.created_at AS reviewer_since, 1 AS email_confirmed,
      j.id AS job_id, j.title AS work, j.suburb, p.business_name
    FROM reviews r JOIN users u ON u.id = r.customer_id JOIN jobs j ON j.id = r.job_id JOIN tradie_profiles p ON p.user_id = r.tradie_id
    WHERE r.status = 'pending' ORDER BY r.created_at`),
  outsidePending: db.prepare(`
    SELECT 'outside' AS kind, o.id, o.tradie_id, o.rating, o.comment, o.status, o.created_at, o.moderated_at,
      o.name AS reviewer, o.email, NULL AS reviewer_since, o.email_confirmed_at IS NOT NULL AS email_confirmed,
      NULL AS job_id, o.work, o.suburb, o.work_when, p.business_name
    FROM outside_reviews o JOIN tradie_profiles p ON p.user_id = o.tradie_id
    WHERE o.status IN ('pending', 'unconfirmed') AND o.created_at > datetime('now', '-14 days') ORDER BY o.status = 'unconfirmed', o.created_at`),
  decided: db.prepare(`
    SELECT * FROM (
      SELECT 'job' AS kind, r.id, r.rating, r.status, r.moderated_at, u.name AS reviewer, p.business_name, r.tradie_id
      FROM reviews r JOIN users u ON u.id = r.customer_id JOIN tradie_profiles p ON p.user_id = r.tradie_id WHERE r.moderated_at IS NOT NULL
      UNION ALL
      SELECT 'outside', o.id, o.rating, o.status, o.moderated_at, o.name, p.business_name, o.tradie_id
      FROM outside_reviews o JOIN tradie_profiles p ON p.user_id = o.tradie_id WHERE o.moderated_at IS NOT NULL
    ) ORDER BY moderated_at DESC LIMIT 25`),
  counts: db.prepare(`
    SELECT (SELECT COUNT(*) FROM reviews WHERE status = 'pending') + (SELECT COUNT(*) FROM outside_reviews WHERE status = 'pending') AS waiting`),
  setJob: db.prepare("UPDATE reviews SET status = ?, moderated_at = datetime('now'), moderated_by = ? WHERE id = ? AND status = 'pending'"),
  setOutside: db.prepare("UPDATE outside_reviews SET status = ?, moderated_at = datetime('now'), moderated_by = ? WHERE id = ? AND status IN ('pending', 'unconfirmed')"),
  outside: db.prepare('SELECT * FROM outside_reviews WHERE id = ?'),
  job: db.prepare('SELECT * FROM reviews WHERE id = ?'),
};

router.get('/reviews', (req, res) => {
  const { whenName } = require('./reviews');
  const withSignals = (r) => {
    const s = guard.signals(r.kind, r.id);
    const flags = s ? s.flags : [];
    if (!r.email_confirmed) flags.unshift('unconfirmed');
    return { ...r, signals: s, flags, serious: flags.some((f) => guard.SERIOUS.has(f)), device: s ? guard.deviceName(s.user_agent) : null };
  };
  res.render('pages/admin-reviews', {
    title: 'Check reviews',
    dashNav: 'reviews',
    waiting: [...rq.jobPending.all(), ...rq.outsidePending.all()].map(withSignals).sort((a, b) => a.created_at.localeCompare(b.created_at)),
    decided: rq.decided.all(),
    FLAGS: { ...guard.FLAGS, unconfirmed: "The reviewer hasn't clicked the link in their confirm email yet" },
    SERIOUS: guard.SERIOUS,
    whenName,
  });
});

router.post('/reviews/:kind/:id/:action', (req, res, next) => {
  const { kind, action } = req.params;
  if (!['job', 'outside'].includes(kind) || !['approve', 'reject'].includes(action)) return next();
  const id = Number(req.params.id);
  const status = action === 'approve' ? 'approved' : 'rejected';
  if (kind === 'outside' && status === 'approved' && rq.outside.get(id)?.status === 'unconfirmed') {
    flash(req, 'error', "That reviewer hasn't confirmed their email yet, so it can't be approved. You can reject it, or wait for them to confirm.");
    return res.redirect('/admin/reviews');
  }
  const changed = (kind === 'job' ? rq.setJob : rq.setOutside).run(status, req.user.id, id).changes;
  if (changed && status === 'approved') {
    // The tradie hears about a review once it's public.
    if (kind === 'job') notify.reviewReceived(id);
    else notify.outsideReviewApproved(id);
    const row = (kind === 'job' ? rq.job : rq.outside).get(id);
    indexnow.submit(`/tradies/${row.tradie_id}`);
  }
  flash(req, 'success', changed ? `Review ${status}.${status === 'approved' ? " It's on their profile now, and we've told the tradie." : ''}` : 'That review was already decided.');
  res.redirect('/admin/reviews');
});

// A licence the admin has looked up on the register: verified, or couldn't be confirmed (with a reason).
router.post('/licences/:id/:action', (req, res, next) => {
  const status = { checked: 'checked', reject: 'rejected' }[req.params.action];
  const licence = licences.one(Number(req.params.id));
  if (!status || !licence) return next();
  const note = status === 'rejected' ? String(req.body.note || '').trim().slice(0, 200) : null;
  licences.decide(licence.id, status, note, req.user.id);
  notify.licenceDecided(licence.id);
  flash(req, 'success', status === 'checked' ? `Licence ${licence.number} marked verified. We've emailed them.` : `Licence ${licence.number} marked not confirmed. We've emailed them.`);
  res.redirect('/admin/tradies');
});

// An ABN an approved tradie added later, checked on the ABR: they get the Verified badge.
router.post('/tradies/:id/abn-checked', (req, res) => {
  const changed = db.prepare("UPDATE tradie_profiles SET abn_checked = abn WHERE user_id = ? AND abn != ''").run(Number(req.params.id)).changes;
  if (changed) flash(req, 'success', 'ABN marked checked. They now have the Verified badge.');
  res.redirect('/admin/tradies');
});

router.post('/tradies/:id/:action', (req, res, next) => {
  if (!['approve', 'reject'].includes(req.params.action)) return next();
  const status = req.params.action === 'approve' ? 'approved' : 'rejected';
  const id = Number(req.params.id);
  // Approval is what makes a tradie Verified, and that needs an email they've proved is theirs.
  if (status === 'approved' && !q.emailVerified.get(id)) {
    flash(req, 'error', "This tradie hasn't confirmed their email yet, so they can't be approved. They can send a new link from their Account page.");
    return res.redirect('/admin/tradies');
  }
  // A rejection says why, so the tradie knows what to fix.
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (status === 'rejected' && !reason) {
    flash(req, 'error', 'Say why you are turning them down, so they know what to fix.');
    return res.redirect('/admin/tradies');
  }
  if (status === 'approved') db.prepare("UPDATE tradie_profiles SET abn_checked = NULLIF(abn, ''), reject_reason = NULL, rejected_at = NULL WHERE user_id = ?").run(id);
  else db.prepare("UPDATE tradie_profiles SET reject_reason = ?, rejected_at = datetime('now') WHERE user_id = ?").run(reason, id);
  if (q.setStatus.run(status, status, id).changes) {
    if (status === 'approved') require('../pro').foundingPerk(id);
    notify.tradieReviewed(id, status);
    // Their public profile appears (approved) or goes away (rejected).
    indexnow.submit(`/tradies/${id}`);
  }
  flash(req, 'success', `Tradie ${status}. We've emailed them.`);
  res.redirect('/admin/tradies');
});

router.post('/payments/:id/:action', async (req, res, next) => {
  if (!['release', 'refund'].includes(req.params.action)) return next();
  if (!can(req, 'money')) {
    flash(req, 'error', "Support accounts can't release or refund payments. Ask the account owner.");
    return res.redirect('/admin/payments');
  }
  const payment = q.payment.get(Number(req.params.id));
  if (!payment) return res.redirect('/admin/payments');
  if (req.params.action === 'release' && payment.disputed) {
    flash(req, 'error', 'This payment is under a card dispute. Sort it out in Stripe before releasing.');
    return res.redirect('/admin/payments');
  }
  try {
    if (req.params.action === 'release') await payments.release(payment, q.tradieForPayment.get(payment.id));
    // A no-show, or a job cancelled before work started, gets everything back including the secure
    // service fee. Quote-only is for a part-done job where the fee stays.
    else await payments.refund(payment, { full: req.body.full === '1' });
    flash(req, 'success', `Payment ${req.params.action === 'release' ? 'released' : 'refunded'}.`);
  } catch (err) {
    flash(req, 'error', err.message);
  }
  res.redirect('/admin/payments');
});

module.exports = router;
