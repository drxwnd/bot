// Demo tour, for reviewing the whole site locally without signing up. Only exists when the server is
// started with DEMO_TOUR=1 and NOT in production (see server.js): it logs you in as any demo account
// with one click, so it must never be reachable on the live site.
//
//   $env:DATA_DIR='tour-data'; npm run demo; $env:DEMO_TOUR='1'; npm run dev   then open /tour
//
// /tour lists every page, grouped by who sees it. Every page gets a bar at the bottom with a note box;
// notes go to DATA_DIR/tour-notes.jsonl (one JSON object per line) for whoever fixes things next.

const fs = require('fs');
const path = require('path');
const express = require('express');
const db = require('../db');
const config = require('../config');
const { flash, logIn, logOut } = require('../middleware');

const router = express.Router();
const notesFile = path.join(config.dataDir, 'tour-notes.jsonl');

const one = (sql, ...args) => db.prepare(sql).get(...args) || null;
const userByEmail = (email) => one('SELECT id, name, role, email FROM users WHERE email = ?', email);

// Who you can view the site as. Each is a demo account (scripts/demo.js); `visitor` is logged out.
function people() {
  const pending = one("SELECT u.email FROM users u JOIN tradie_profiles p ON p.user_id = u.id WHERE p.status != 'approved' ORDER BY p.status = 'pending' DESC LIMIT 1");
  return [
    { key: 'visitor', label: 'Visitor (not logged in)', email: null },
    { key: 'homeowner', label: 'Sarah, homeowner', email: 'sarah@demo.local' },
    { key: 'homeowner2', label: 'Tom, homeowner', email: 'tom@demo.local' },
    { key: 'hotel', label: 'Mia, hotel group', email: 'mia@demo.local' },
    { key: 'manager', label: 'Leanne, property manager', email: 'leanne@demo.local' },
    { key: 'tradie', label: 'Dan, tiler with a team', email: 'dan@demo.local' },
    { key: 'electrician', label: 'Jake, electrician', email: 'jake@demo.local' },
    { key: 'pending', label: 'A tradie waiting for approval', email: pending && pending.email },
    { key: 'admin', label: 'Admin', email: 'admin@demo.local' },
  ].filter((p) => p.key === 'visitor' || p.email);
}

// Example records for the links, found in whatever demo data is loaded.
function examples() {
  const jobIn = (status, extra = '') => one(`SELECT j.id, j.title, u.email FROM jobs j JOIN users u ON u.id = j.customer_id WHERE j.status = ? ${extra} ORDER BY j.id LIMIT 1`, status);
  const dan = userByEmail('dan@demo.local');
  return {
    openWithQuotes: jobIn('open', "AND (SELECT COUNT(*) FROM quotes WHERE job_id = j.id AND status = 'pending') >= 1"),
    openQuick: jobIn('open', 'AND j.quick IS NOT NULL'),
    openForDan: one(`SELECT j.id, j.title FROM jobs j WHERE j.status = 'open' AND j.trade = 'tiling'
      AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.job_id = j.id AND q.tradie_id = ?) LIMIT 1`, dan ? dan.id : 0),
    awarded: jobIn('awarded'),
    paid: jobIn('paid'),
    completedForDan: one(`SELECT j.id, j.title FROM jobs j JOIN quotes q ON q.id = j.accepted_quote_id
      WHERE j.status = 'completed' AND q.tradie_id = ? AND NOT EXISTS (SELECT 1 FROM customer_reviews c WHERE c.job_id = j.id) LIMIT 1`, dan ? dan.id : 0),
    completed: jobIn('completed'),
    tradie: one("SELECT u.id, p.business_name FROM users u JOIN tradie_profiles p ON p.user_id = u.id WHERE p.status = 'approved' ORDER BY u.id LIMIT 1"),
    work: dan && one('SELECT id, title FROM work_orders WHERE account_id = ? ORDER BY id LIMIT 1', dan.id),
    invoice: dan && one('SELECT id, number FROM invoices WHERE account_id = ? ORDER BY id LIMIT 1', dan.id),
    invite: one("SELECT token FROM team_members WHERE token IS NOT NULL AND status != 'removed' LIMIT 1"),
    // A conversation on one of Sarah's jobs with Dan's business, for the message pages.
    thread: one(`SELECT m.job_id, m.tradie_id FROM messages m JOIN jobs j ON j.id = m.job_id JOIN users u ON u.id = j.customer_id
      WHERE u.email = 'sarah@demo.local' AND m.tradie_id = ? LIMIT 1`, dan ? dan.id : 0),
  };
}

function sections() {
  const ex = examples();
  const job = (j, as, label) => (j ? [{ as, path: `/jobs/${j.id}`, label: `${label}: "${j.title}"` }] : []);
  const owner = (j) => (j && j.email === 'tom@demo.local' ? 'homeowner2' : j && j.email === 'mia@demo.local' ? 'hotel' : j && j.email === 'leanne@demo.local' ? 'manager' : 'homeowner');
  return [
    {
      title: 'Public pages (what anyone sees)',
      pages: [
        { as: 'visitor', path: '/', label: 'Homepage' },
        { as: 'visitor', path: '/quick-jobs', label: 'Quick jobs' },
        { as: 'visitor', path: '/review/russo-demo', label: 'The review form a past customer opens from a tradie\'s link' },
        { as: 'visitor', path: '/jobs/new?quick=oven-swap', label: 'Posting a quick job (oven swap)' },
        { as: 'visitor', path: '/jobs/new', label: 'Posting any job (with sign-up on the same form)' },
        { as: 'visitor', path: '/start', label: 'Get started' },
        { as: 'visitor', path: '/how-it-works', label: 'How it works' },
        { as: 'visitor', path: '/for-tradies', label: 'For tradies' },
        { as: 'visitor', path: '/trades', label: 'Find a tradie: all trades' },
        { as: 'visitor', path: '/trades/tiling', label: 'A trade page (tilers)' },
        { as: 'visitor', path: '/trades/electrical/northern', label: 'A trade in an area (electricians, northern suburbs)' },
        { as: 'visitor', path: '/areas', label: 'All areas' },
        { as: 'visitor', path: '/areas/fremantle', label: 'An area page (Fremantle)' },
        { as: 'visitor', path: '/housing', label: 'Housing' },
        { as: 'visitor', path: '/hotels', label: 'Hotels' },
        { as: 'visitor', path: '/mining', label: 'Mining' },
        { as: 'visitor', path: '/jobs', label: 'Browse jobs' },
        { as: 'visitor', path: '/jobs?size=quick', label: 'Browse quick jobs only' },
        ...job(ex.openWithQuotes, 'visitor', 'An open job'),
        ...(ex.tradie ? [{ as: 'visitor', path: `/tradies/${ex.tradie.id}`, label: `A tradie's profile (${ex.tradie.business_name})` }] : []),
        { as: 'visitor', path: '/signup', label: 'Sign up as a customer' },
        { as: 'visitor', path: '/signup?as=tradie', label: 'Sign up as a tradie' },
        { as: 'visitor', path: '/login', label: 'Log in' },
        { as: 'visitor', path: '/forgot', label: 'Forgotten password' },
        ...(ex.invite ? [{ as: 'visitor', path: `/invite/${ex.invite.token}`, label: 'Team invite (what a new team member sees)' }] : []),
        { as: 'visitor', path: '/terms', label: 'Terms' },
        { as: 'visitor', path: '/privacy', label: 'Privacy' },
        { as: 'visitor', path: '/photo-credits', label: 'Photo credits' },
        { as: 'visitor', path: '/this-page-does-not-exist', label: 'Page not found' },
      ],
    },
    {
      title: 'Customers',
      pages: [
        { as: 'homeowner', path: '/dashboard', label: 'Dashboard' },
        { as: 'homeowner', path: '/dashboard/jobs', label: 'My jobs' },
        ...job(ex.openWithQuotes, owner(ex.openWithQuotes), 'Comparing quotes on a job'),
        ...job(ex.awarded, owner(ex.awarded), 'Quote accepted, waiting to pay'),
        ...job(ex.paid, owner(ex.paid), 'Paid, money held (release button)'),
        ...job(ex.completed, owner(ex.completed), 'Completed, with review'),
        ...(ex.tradie ? [{ as: 'homeowner', path: `/tradies/${ex.tradie.id}`, label: `A tradie's profile, as a customer sees it (${ex.tradie.business_name})` }] : []),
        { as: 'homeowner', path: '/messages', label: 'Messages' },
        ...(ex.thread ? [{ as: 'homeowner', path: `/messages/${ex.thread.job_id}/${ex.thread.tradie_id}`, label: 'A conversation with a tradie' }] : []),
        { as: 'homeowner', path: '/dashboard/payments', label: 'Payments' },
        { as: 'homeowner', path: '/dashboard/reviews', label: 'Reviews' },
        { as: 'homeowner', path: '/dashboard/account', label: 'Account' },
        { as: 'homeowner', path: '/dashboard/account/two-step', label: 'Two-step login setup' },
        { as: 'hotel', path: '/dashboard', label: 'Hotel group dashboard' },
        { as: 'hotel', path: '/team', label: 'Hotel group team' },
        { as: 'hotel', path: '/jobs/new?sector=hotels', label: 'Hotel posting a job' },
        { as: 'manager', path: '/dashboard', label: 'Property manager dashboard' },
      ],
    },
    {
      title: 'Tradies',
      pages: [
        { as: 'tradie', path: '/dashboard', label: 'Dashboard' },
        { as: 'tradie', path: '/dashboard/jobs', label: 'Find jobs' },
        ...job(ex.openForDan, 'tradie', 'Quoting on a job (try typing a price)'),
        ...job(ex.openQuick, 'electrician', 'A quick job, as an electrician'),
        ...job(ex.paid, 'tradie', 'A job someone else won'),
        { as: 'tradie', path: '/dashboard/quotes', label: 'My quotes' },
        { as: 'tradie', path: '/dashboard/reviews', label: 'Reviews, with your review link and QR code to send past customers' },
        { as: 'tradie', path: `/tradies/${ex.tradie ? ex.tradie.id : 0}`, label: 'Your own public profile (with the "get reviews" box only you see)' },
        { as: 'tradie', path: '/messages', label: 'Messages' },
        ...(ex.thread ? [{ as: 'tradie', path: `/messages/${ex.thread.job_id}/${ex.thread.tradie_id}`, label: 'A conversation with a customer' }] : []),
        ...job(ex.completedForDan, 'tradie', 'A finished job: rate the customer'),
        { as: 'tradie', path: '/work', label: 'Work: job list' },
        ...(ex.work ? [{ as: 'tradie', path: `/work/${ex.work.id}`, label: `A work order ("${ex.work.title}")` }] : []),
        { as: 'tradie', path: '/work/new', label: 'New work order' },
        { as: 'tradie', path: '/work/schedule', label: 'Schedule' },
        { as: 'tradie', path: '/work/settings', label: 'Work settings' },
        { as: 'tradie', path: '/invoices', label: 'Invoices' },
        ...(ex.invoice ? [{ as: 'tradie', path: `/invoices/${ex.invoice.id}`, label: `An invoice (${ex.invoice.number})` }] : []),
        { as: 'tradie', path: '/dashboard/earnings', label: 'Earnings' },
        { as: 'tradie', path: '/dashboard/reviews', label: 'Reviews and replies' },
        { as: 'tradie', path: '/dashboard/profile', label: 'Business profile' },
        { as: 'tradie', path: '/dashboard/profile/photos', label: 'Logo and photos' },
        { as: 'tradie', path: '/dashboard/payouts', label: 'Payouts' },
        { as: 'tradie', path: '/team', label: 'Team' },
        { as: 'tradie', path: '/dashboard/account', label: 'Account' },
        { as: 'pending', path: '/dashboard', label: 'Waiting for approval' },
        { as: 'pending', path: '/dashboard/profile', label: 'Business details form' },
      ],
    },
    {
      title: 'Admin',
      pages: [
        { as: 'admin', path: '/admin', label: 'Admin: set-up, tradies to approve, jobs, payments, sources, emails' },
        { as: 'admin', path: '/admin/reviews', label: 'Check reviews: approve or reject, with warning flags and device details' },
        { as: 'admin', path: '/messages', label: 'All conversations (read-only, for disputes)' },
        { as: 'admin', path: '/admin/flyer/tradies', label: 'Printable flyer for tradies' },
        { as: 'admin', path: '/admin/flyer/customers', label: 'Printable flyer for customers' },
      ],
    },
  ];
}

function readNotes() {
  try {
    return fs.readFileSync(notesFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

// Every page: who you're viewing as, for the bar at the bottom.
router.use((req, res, next) => {
  res.locals.tour = { as: req.user ? `${req.user.name} (${req.user.role})` : 'a visitor (not logged in)', path: req.originalUrl };
  next();
});

router.get('/tour', (req, res) => {
  res.locals.robots = 'noindex, nofollow';
  res.render('pages/tour', { title: 'Demo tour', sections: sections(), people: people(), notes: readNotes() });
});

// View the site as a demo account, then go to `next`.
router.get('/tour/as/:who', (req, res) => {
  const who = people().find((p) => p.key === req.params.who);
  const next = String(req.query.next || '/');
  const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/';
  if (!who) return res.redirect('/tour');
  if (req.session) logOut(req);
  if (who.email) {
    const user = userByEmail(who.email);
    if (!user) return res.redirect('/tour');
    req.session = req.session || {};
    logIn(req, user.id);
  }
  res.redirect(safeNext);
});

router.post('/tour/notes', (req, res) => {
  const note = String(req.body.note || '').trim().slice(0, 4000);
  const page = String(req.body.page || '').slice(0, 300);
  if (note) {
    fs.appendFileSync(notesFile, `${JSON.stringify({ at: new Date().toISOString(), page, as: String(req.body.as || '').slice(0, 100), note })}\n`);
    flash(req, 'success', 'Note saved. Keep going, or see all notes on the tour page.');
  }
  res.redirect(page.startsWith('/') && !page.startsWith('//') ? page : '/tour');
});

module.exports = router;
