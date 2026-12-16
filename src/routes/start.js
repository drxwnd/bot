// "Get started" for first-time visitors. People who need work done go straight to the job form,
// where they make their account as they post. Tradies answer a few quick questions (trades, kinds
// of work, areas), see matching jobs, then carry on in the same flow: make their account, confirm
// their email (or skip it for now), and add their business details. Then they're in.
//
// Each answer is a plain link or GET form, so the questions work without JavaScript and the back
// button behaves. Answers are kept in the URL until the end, then saved to the session.

const express = require('express');
const db = require('../db');
const C = require('../constants');
const { list } = require('../helpers');
const config = require('../config');
const accounts = require('../accounts');
const source = require('../source');
const notify = require('../notify');
const verification = require('../verification');
const { limit } = require('../ratelimit');
const { flash, logIn, welcome } = require('../middleware');

const signupLimit = limit('signup', 12, 60 * 60 * 1000);

const router = express.Router();

const PATHS = C.dict({ need: true, tradie: true });

// Older links to the customer questions carried who the work was for; it maps onto the job form's
// "Where's the work?" choice.
const SECTOR_FOR_WHO = C.dict({ home: 'housing', landlord: 'housing', hotel: 'hotels', mining: 'mining' });

const q = {
  openJobs: db.prepare(`
    SELECT id, sector, title, trade, suburb, region, budget, created_at,
      (SELECT COUNT(*) FROM quotes WHERE job_id = jobs.id AND status != 'withdrawn') AS quote_count
    FROM jobs WHERE status = 'open' ORDER BY created_at DESC LIMIT 200`),
};

// Reads the answers so far from the query string, dropping anything that isn't a valid option.
function readState(query) {
  const many = (value, valid) => [...new Set(String(value || '').split(','))].filter((v) => Object.hasOwn(valid, v));
  return {
    path: C.oneOf(PATHS, query.path),
    trades: many(query.trades, C.tradeName),
    sectors: many(query.sectors, C.sectorName),
    regions: many(query.regions, C.regionName),
  };
}

function toQuery(state) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(state)) {
    const v = Array.isArray(value) ? value.join(',') : value;
    if (v) params.set(key, v);
  }
  const s = params.toString();
  return s ? `/start?${s}` : '/start';
}

const STEPS = ['trades', 'sectors', 'regions'];
// After the questions: your matches and account (one page), your email, your business.
const AFTER = ['result', 'verify', 'business'];
const TOTAL = 1 + STEPS.length + AFTER.length;

function currentStep(state) {
  if (!state.path) return 'path';
  return STEPS.find((s) => !state[s].length) || 'result';
}

function progress(state, step) {
  if (step === 'path') return { at: 1, total: state.path ? TOTAL : 1 };
  const at = AFTER.includes(step) ? 1 + STEPS.length + AFTER.indexOf(step) + 1 : STEPS.indexOf(step) + 2;
  return { at, total: TOTAL };
}

// The link for "Back": the same state with the most recent answer removed.
function backLink(state, step) {
  if (step === 'path') return null;
  const steps = ['path', ...STEPS];
  const idx = step === 'result' ? steps.length - 1 : steps.indexOf(step) - 1;
  const back = { ...state };
  for (const s of steps.slice(idx)) back[s] = Array.isArray(back[s]) ? [] : '';
  return toQuery(back);
}

router.get('/start', (req, res) => {
  if (req.query.path === 'look') return res.redirect('/how-it-works');
  if (req.query.path === 'need') {
    const params = new URLSearchParams();
    const sector = C.oneOf(SECTOR_FOR_WHO, req.query.who) ? SECTOR_FOR_WHO[req.query.who] : '';
    if (sector) params.set('sector', sector);
    for (const [key, valid] of [['trade', C.tradeName], ['timing', C.timingName], ['region', C.regionName]]) {
      const v = C.oneOf(valid, req.query[key]);
      if (v) params.set(key, v);
    }
    const s = params.toString();
    return res.redirect(s ? `/jobs/new?${s}` : '/jobs/new');
  }

  res.render('pages/start', startView(req, readState(req.query)));
});

// Everything the get-started page needs for where the visitor is up to.
function startView(req, state, extra = {}) {
  const step = currentStep(state);
  req.res.locals.robots = 'noindex, follow';
  const view = {
    title: 'Get started',
    description: 'Post a job, or tell us about your trade business and see the jobs that match.',
    state,
    step,
    progress: progress(state, step),
    back: backLink(state, step),
    link: (changes) => toQuery({ ...state, ...changes }),
  };

  if (step === 'result') {
    req.session.intent = { path: 'tradie', trades: state.trades, sectors: state.sectors, regions: state.regions };
    view.jobs = q.openJobs
      .all()
      .filter((j) => (state.trades.includes(j.trade) || j.trade === 'other') && state.sectors.includes(j.sector) && state.regions.includes(j.region));
  }

  view.quizStep = view.progress.at;
  return { values: {}, ...view, ...extra };
}

// Signed-in tradies who are part-way through: where to send them next.
function nextFor(user) {
  if (!user || user.role !== 'tradie') return null;
  if (user.profile) return '/dashboard';
  if (!user.email_verified_at) return '/start/verify';
  return '/start/business';
}

// Make the tradie's account from the matches page, without leaving the flow.
router.post('/start/join', signupLimit, async (req, res, next) => {
  if (req.user) return res.redirect(nextFor(req.user) || '/dashboard');
  const state = readState(req.body);
  if (currentStep(state) !== 'result') return res.redirect(toQuery(state));
  const values = accounts.read(req.body);
  const password = String(req.body.password || '');
  const fail = (error) => res.status(400).render('pages/start', startView(req, state, { values, error }));

  const error = await accounts.problemAsync(values, password, 'tradie');
  if (error) return fail(error);
  values.source = source.label(req);
  let userId;
  try {
    userId = accounts.insert(values, await accounts.hash(password), 'tradie');
  } catch (err) {
    if (accounts.isTaken(err)) return fail(accounts.TAKEN);
    return next(err);
  }
  logIn(req, userId);
  req.session.intent = { path: 'tradie', trades: state.trades, sectors: state.sectors, regions: state.regions };
  verification.send(userId);
  notify.newSignup(userId);
  res.redirect('/start/verify');
});

// "Check your email": the page notices by itself once the link is opened (see app.js), or they can
// skip it for now. We can't approve a tradie until it's confirmed, and the dashboard keeps reminding them.
router.get('/start/verify', (req, res) => {
  const next = nextFor(req.user);
  if (!next) return res.redirect('/start');
  if (next !== '/start/verify') return res.redirect(next);
  res.locals.robots = 'noindex, nofollow';
  const domain = req.user.email.split('@')[1] || '';
  const inbox = /^(gmail|googlemail)\.com$/.test(domain) ? 'https://mail.google.com/mail/u/0/#search/from%3Atrade-bench.com'
    : /^(outlook|hotmail|live|msn)\./.test(domain) ? 'https://outlook.live.com/mail/'
    : /^(yahoo|ymail)\./.test(domain) ? 'https://mail.yahoo.com/'
    : /^(icloud|me|mac)\.com$/.test(domain) ? 'https://www.icloud.com/mail' : null;
  res.render('pages/start-verify', {
    title: 'Check your email',
    email: req.user.email,
    inbox,
    progress: progress({ path: 'tradie' }, 'verify'),
    quizStep: progress({ path: 'tradie' }, 'verify').at,
  });
});

router.get('/start/verify/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ verified: Boolean(req.user && req.user.email_verified_at), next: nextFor(req.user) });
});

router.post('/start/verify/resend', (req, res) => {
  if (!req.user) return res.redirect('/start');
  const sent = verification.send(req.user.id);
  flash(req, sent ? 'success' : 'info', sent ? `Sent again to ${req.user.email}. Check your junk folder too.` : "We've already sent a few. Wait a little, and check your junk folder.");
  res.redirect('/start/verify');
});

router.get('/start/verify/skip', (req, res) => {
  if (!req.user || req.user.role !== 'tradie') return res.redirect('/start');
  req.session.skippedVerify = true;
  res.redirect(req.user.profile ? '/dashboard' : '/start/business');
});

// Last step: the business details we check before they can quote, in the same look as the questions.
router.get('/start/business', (req, res) => {
  const user = req.user;
  if (!user || user.role !== 'tradie') return res.redirect('/start');
  if (user.profile) return res.redirect('/dashboard/profile');
  if (!user.email_verified_at && !req.session.skippedVerify) return res.redirect('/start/verify');
  const intent = req.session.intent;
  if (!intent || intent.path !== 'tradie' || !intent.trades || !intent.trades.length) return res.redirect('/dashboard/profile');
  res.locals.robots = 'noindex, nofollow';
  res.render('pages/start-business', startBusinessView(user, intent, {}));
});

function startBusinessView(user, intent, values, error) {
  return {
    title: 'Your business',
    values: { name: user.name, phone: user.phone, ...values },
    intent,
    error,
    progress: progress({ path: 'tradie' }, 'business'),
    quizStep: progress({ path: 'tradie' }, 'business').at,
  };
}

// "I'll do this later": into the site, with their answers kept for the business details page.
router.get('/start/later', (req, res) => {
  if (!req.user) return res.redirect('/start');
  welcome(req, req.user.name);
  flash(req, 'info', 'Add your business details when you can. We check them before you can quote.');
  res.redirect('/dashboard');
});

// Multi-select steps submit checkboxes; fold them into the URL state.
router.get('/start/pick', (req, res) => {
  const state = readState(req.query);
  for (const key of STEPS) {
    const picked = list(req.query[`pick_${key}`]).join(',');
    if (picked) state[key] = readState({ [key]: picked })[key];
  }
  res.redirect(toQuery(state));
});

module.exports = router;
module.exports.startBusinessView = startBusinessView;
