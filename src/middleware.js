const crypto = require('crypto');
const db = require('./db');
const { can, ROLE_NAMES } = require('./permissions');
// Loaded first so its tables exist for the admin counts below.
require('./security');

const getUser = db.prepare("SELECT id, email, name, phone, role, company, admin_level, session_key, email_verified_at, totp_enabled_at, (password_hash = '!' OR suspended_at IS NOT NULL) AS disabled FROM users WHERE id = ?");
const getProfile = db.prepare('SELECT * FROM tradie_profiles WHERE user_id = ?');
const getMembership = db.prepare("SELECT * FROM team_members WHERE user_id = ? AND status = 'active'");

// Loads the signed-in user, a CSRF token and any flash message into res.locals.
function loadSession(req, res, next) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');

  req.user = req.session.uid ? getUser.get(req.session.uid) : null;
  // The session must carry the user's current key, the login mustn't have been disabled, and this
  // session mustn't have been logged out.
  // A login lasts 30 days from when it was made. The cookie says so too, but a copied cookie could be
  // replayed after that, and after its "logged out" record is tidied away, so the server checks.
  const tooOld = !req.session.iat || Date.now() - req.session.iat > 30 * 24 * 60 * 60 * 1000;
  if (req.user && (tooOld || req.session.sk !== req.user.session_key || req.user.disabled || isRevoked.get(req.session.sid || ''))) {
    req.user = null;
  }
  // Sessions from before session ids existed get one, so logging out can end them too.
  if (req.user && !req.session.sid) req.session.sid = crypto.randomBytes(16).toString('hex');
  if (req.session.uid && !req.user) {
    req.session.uid = null;
    req.session.sk = null;
  }

  // Work out whose account this person is acting for. Team members act for the owner.
  req.account = null;
  if (req.user) {
    const membership = getMembership.get(req.user.id);
    if (membership) {
      req.account = { ownerId: membership.account_id, role: membership.role, owner: getUser.get(membership.account_id) };
    } else if (req.user.role === 'admin') {
      req.account = { ownerId: req.user.id, role: req.user.admin_level === 'support' ? 'support' : 'owner', owner: req.user };
    } else {
      req.account = { ownerId: req.user.id, role: 'owner', owner: req.user };
    }
    req.account.roleName = ROLE_NAMES[req.account.role];
    if (req.user.role === 'tradie') req.user.profile = getProfile.get(req.account.ownerId) || null;
  }

  res.locals.user = req.user;
  res.locals.homeFor = homeFor;
  res.locals.adminCounts = req.user && req.user.role === 'admin' ? adminCountsQ.get() : null;
  res.locals.verifyNudge = req.method === 'GET' ? verifyNudge(req) : null;
  res.locals.account = req.account;
  res.locals.can = (action) => can(req, action);
  res.locals.csrf = req.session.csrf;
  res.locals.flash = req.session.flash || null;
  res.locals.path = req.path;
  req.session.flash = null;
  // Set once when an account is made (see welcome()), shown on the next page and then gone.
  res.locals.welcome = req.session.welcome || null;
  req.session.welcome = null;
  next();
}

// The reminder at the bottom of the page for a tradie who isn't verified yet and has something to do
// about it. Null when they're verified, or when they're just waiting on us. `key` changes with the
// reason, so dismissing one reminder doesn't hide a new one.
const NUDGE_SKIP = /^\/(start|dashboard\/profile|dashboard\/licences|verify-email|tour|logout)/;
function verifyNudge(req) {
  if (!req.user || req.user.role !== 'tradie' || !req.account || !can(req, 'profile') || NUDGE_SKIP.test(req.path)) return null;
  const p = req.user.profile;
  const today = new Date().toISOString().slice(0, 10);
  if (!p) return { key: 'details', title: "Your profile isn't verified yet", text: 'Add your business details so we can check you. Then you can quote on jobs.', href: '/dashboard/profile' };
  if (p.status === 'rejected') return { key: 'rejected', title: "We couldn't verify your profile", text: 'Fix what we flagged and save it to send it again, or ask us why.', href: '/dashboard/profile' };
  if (!p.insurance_expiry || p.insurance_expiry < today) return { key: 'insurance', title: 'Your insurance has expired', text: 'Add your new expiry date to stay verified and keep quoting.', href: '/dashboard/profile' };
  const missing = require('./licences').tradeStatus(req.account.ownerId, p.trades.split(',')).find((t) => t.status === 'missing' || t.status === 'rejected');
  if (missing) {
    return {
      key: `licence-${missing.trade}-${missing.status}`,
      title: `You're not verified for ${missing.tradeName.toLowerCase()} yet`,
      text: missing.status === 'rejected'
        ? `We couldn't confirm your ${missing.licenceName.toLowerCase()}. Check the number and add it again.`
        : `Add your ${missing.licenceName.toLowerCase()} so we can check it. Until then you won't get ${missing.tradeName.toLowerCase()} jobs.`,
      href: `/dashboard/licences?add=${missing.kinds[0]}#add`,
    };
  }
  // Approved without an ABN: they can quote, but don't have the Verified badge.
  if (p.status === 'approved' && !p.abn) {
    return { key: 'abn', title: 'Get the Verified badge', text: 'Add your ABN and we\'ll check it. Customers see a Verified badge on your profile and quotes.', href: '/dashboard/profile#abn' };
  }
  return null;
}

// For the admin side menu: tradies and reviews to check, card disputes, failed emails this week.
const adminCountsQ = db.prepare(`
  SELECT
    (SELECT COUNT(*) FROM tradie_profiles WHERE status = 'pending') AS tradies,
    (SELECT COUNT(*) FROM tradie_licences WHERE status = 'pending') AS licences,
    (SELECT COUNT(*) FROM reviews WHERE status = 'pending') + (SELECT COUNT(*) FROM outside_reviews WHERE status = 'pending') AS reviews,
    (SELECT COUNT(*) FROM payments WHERE disputed = 1) AS disputes,
    (SELECT COUNT(*) FROM emails WHERE status = 'failed' AND created_at > datetime('now', '-7 days')) AS failedEmails,
    (SELECT COUNT(*) FROM blocked_ips WHERE until > datetime('now')) AS blocked`);

// Log a user in: a fresh CSRF token and the user's current session key.
const keyFor = db.prepare('SELECT session_key FROM users WHERE id = ?');
function logIn(req, userId) {
  req.session.uid = userId;
  req.session.sk = keyFor.get(userId).session_key;
  req.session.sid = crypto.randomBytes(16).toString('hex');
  req.session.iat = Date.now();
  req.session.csrf = crypto.randomBytes(24).toString('hex');
  // Remember this IP and device for this person (to spot a business reviewing itself).
  require('./reviewguard').recordDevice(req, userId);
}

// Log out just this session. The cookie is cleared, and its id is remembered until the cookie
// would have expired (30 days), so a copy of it can't be used either.
const revoke = db.prepare("INSERT OR IGNORE INTO revoked_sessions (sid, expires_at) VALUES (?, datetime('now', '+31 days'))");
const pruneRevoked = db.prepare("DELETE FROM revoked_sessions WHERE expires_at < datetime('now')");
const isRevoked = db.prepare('SELECT 1 FROM revoked_sessions WHERE sid = ?');
function logOut(req) {
  if (req.session && req.session.sid) {
    revoke.run(req.session.sid);
    pruneRevoked.run();
  }
  req.session = null;
}

// Change a user's session key, which logs them out on every device.
const rotate = db.prepare('UPDATE users SET session_key = lower(hex(randomblob(16))) WHERE id = ?');
function logOutEverywhere(userId) {
  rotate.run(userId);
}

// The short "Welcome to Tradebench" moment on the first page after signing up.
function welcome(req, name) {
  req.session.welcome = { name: String(name || '').trim().split(/\s+/)[0].slice(0, 40) };
}

function flash(req, type, text) {
  req.session.flash = { type, text };
}

// Constant-time string compare that copes with different lengths and multibyte input.
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function verifyCsrf(req, res, next) {
  if (req.method !== 'POST') return next();
  const sent = String((req.body && req.body._csrf) || req.get('x-csrf-token') || '');
  const expected = req.session.csrf;
  if (expected && safeEqual(sent, expected)) return next();
  require('./security').record(req, 'csrf', sent ? 'wrong form token' : 'no form token');
  res.status(403).render('pages/error', {
    title: 'Form expired',
    message: 'That form timed out. Go back, refresh the page and try again.',
  });
}

// Where a logged-in person's home is: their dashboard.
function homeFor(user) {
  return user && user.role === 'admin' ? '/admin' : '/dashboard';
}

// A page that isn't for this kind of account: on a normal page visit, take them to their own dashboard
// with a note instead of showing an error. (Forms and other requests still get the error.)
function notForYou(req, res, message) {
  if (req.method === 'GET' && req.accepts('html')) {
    flash(req, 'info', "That page isn't part of your account, so here's your dashboard.");
    return res.redirect(homeFor(req.user));
  }
  require('./security').record(req, 'forbidden', message.slice(0, 120));
  res.status(403).render('pages/error', { title: 'Not available', message });
}

function requireLogin(req, res, next) {
  if (req.user) return next();
  flash(req, 'info', 'Log in to keep going.');
  res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return requireLogin(req, res, next);
    if (roles.includes(req.user.role)) return next();
    if (roles.includes('admin')) require('./security').record(req, 'admin_probe', `a ${req.user.role} account`);
    notForYou(req, res, "Your account doesn't have access to that page.");
  };
}

function requireCan(action) {
  return (req, res, next) => {
    if (!req.user) return requireLogin(req, res, next);
    if (can(req, action)) return next();
    notForYou(req, res, "Your role on this account doesn't allow that. Ask the account owner if you need access.");
  };
}

function requireApprovedTradie(req, res, next) {
  const p = req.user && req.user.profile;
  if (p && p.status === 'approved') return next();
  flash(req, 'info', "Your account is still being checked. You'll be able to quote once it's approved.");
  res.redirect('/dashboard');
}

module.exports = { homeFor, notForYou, loadSession, flash, welcome, verifyCsrf, safeEqual, logIn, logOut, logOutEverywhere, requireLogin, requireRole, requireCan, requireApprovedTradie };
