// Admin control over people's accounts: find anyone, change their details, and the account-level
// switches (confirm email, send a password reset, log out everywhere, turn off two-step, suspend).
// For tradies, their business profile (which you can fill in for them), status, ABN check (on the ABN
// register by itself when ABR_GUID is set), licences and Pro too. You can also switch someone between
// customer and tradie while they have nothing that ties them to one side.
//
// Mounted inside the admin router, so it's admins only with two-step on. Viewing is open to support
// staff; changing anything needs the owner admin. Other admins' accounts are look-only here (staff are
// managed on the Staff page). Every change is written to admin_actions and shown on the person's page.

const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const C = require('../constants');
const config = require('../config');
const notify = require('../notify');
const twostep = require('../twostep');
const security = require('../security');
const { can } = require('../permissions');
const licences = require('../licences');
const abr = require('../abr');
const indexnow = require('../indexnow');
const { flash, logOutEverywhere } = require('../middleware');
const { oneLine, validAbn, list } = require('../helpers');

const router = express.Router();

db.exec(`CREATE TABLE IF NOT EXISTS admin_actions (
  id INTEGER PRIMARY KEY,
  admin_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec('CREATE INDEX IF NOT EXISTS admin_actions_user ON admin_actions (user_id, created_at)');

const q = {
  search: db.prepare(`
    SELECT u.id, u.name, u.email, u.phone, u.role, u.company, u.created_at, u.suspended_at, u.email_verified_at,
      p.business_name, p.status AS profile_status,
      (SELECT COUNT(*) FROM jobs WHERE customer_id = u.id) AS jobs
    FROM users u LEFT JOIN tradie_profiles p ON p.user_id = u.id
    WHERE u.password_hash != '!' AND (@q = '' OR u.name LIKE @like ESCAPE '\\' OR u.email LIKE @like ESCAPE '\\'
      OR COALESCE(u.phone, '') LIKE @like ESCAPE '\\' OR COALESCE(u.company, '') LIKE @like ESCAPE '\\'
      OR COALESCE(p.business_name, '') LIKE @like ESCAPE '\\' OR CAST(u.id AS TEXT) = @q)
      AND (@role = '' OR u.role = @role)
    ORDER BY u.created_at DESC, u.id DESC LIMIT 100`),
  user: db.prepare('SELECT * FROM users WHERE id = ?'),
  byEmail: db.prepare('SELECT id FROM users WHERE email = ? AND id != ?'),
  profile: db.prepare('SELECT * FROM tradie_profiles WHERE user_id = ?'),
  membership: db.prepare(`SELECT m.role, o.id AS owner_id, o.name AS owner_name, COALESCE(p.business_name, o.company, o.name) AS business
    FROM team_members m JOIN users o ON o.id = m.account_id LEFT JOIN tradie_profiles p ON p.user_id = o.id
    WHERE m.user_id = ? AND m.status = 'active'`),
  jobs: db.prepare("SELECT id, title, status, created_at FROM jobs WHERE customer_id = ? ORDER BY id DESC LIMIT 10"),
  quotes: db.prepare(`SELECT q.id, q.job_id, q.amount_cents, q.status, j.title FROM quotes q JOIN jobs j ON j.id = q.job_id
    WHERE q.tradie_id = ? ORDER BY q.id DESC LIMIT 10`),
  log: db.prepare(`SELECT a.*, COALESCE(x.name, 'an admin') AS admin_name FROM admin_actions a LEFT JOIN users x ON x.id = a.admin_id
    WHERE a.user_id = ? ORDER BY a.id DESC LIMIT 30`),
  addLog: db.prepare('INSERT INTO admin_actions (admin_id, user_id, action, detail) VALUES (?, ?, ?, ?)'),
  updateUser: db.prepare('UPDATE users SET name = @name, email = @email, phone = @phone, company = @company, email_alerts = @email_alerts WHERE id = @id'),
  unconfirm: db.prepare('UPDATE users SET email_verified_at = NULL WHERE id = ?'),
  confirm: db.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?"),
  suspend: db.prepare("UPDATE users SET suspended_at = datetime('now'), suspended_reason = ? WHERE id = ?"),
  restore: db.prepare('UPDATE users SET suspended_at = NULL, suspended_reason = NULL WHERE id = ?'),
  resetRecent: db.prepare("SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND expires_at > datetime('now')"),
  resetInsert: db.prepare("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 hour'))"),
  updateProfile: db.prepare(`UPDATE tradie_profiles SET business_name = @business_name, abn = @abn, trades = @trades, sectors = @sectors,
    other_trade = @other_trade, regions = @regions, tickets = @tickets, insurer = @insurer, insurance_expiry = @insurance_expiry,
    years_trading = @years_trading, bio = @bio, gst_registered = @gst_registered
    WHERE user_id = @user_id`),
  createProfile: db.prepare(`INSERT INTO tradie_profiles (user_id, business_name, abn, trades, sectors, other_trade, regions, tickets,
    insurer, insurance_expiry, years_trading, bio, gst_registered)
    VALUES (@user_id, @business_name, @abn, @trades, @sectors, @other_trade, @regions, @tickets, @insurer, @insurance_expiry,
    @years_trading, @bio, @gst_registered)`),
  jobCount: db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE customer_id = ?'),
  quoteCount: db.prepare('SELECT COUNT(*) AS n FROM quotes WHERE tradie_id = ?'),
  licenceCount: db.prepare('SELECT COUNT(*) AS n FROM tradie_licences WHERE user_id = ?'),
  setRole: db.prepare('UPDATE users SET role = ? WHERE id = ?'),
  licenceByKind: db.prepare('SELECT * FROM tradie_licences WHERE user_id = ? AND kind = ?'),
  licenceWaiting: db.prepare("UPDATE tradie_licences SET status = 'pending', note = NULL, checked_at = NULL, checked_by = NULL WHERE id = ?"),
  licenceDelete: db.prepare('DELETE FROM tradie_licences WHERE id = ?'),
  setStatus: db.prepare(`UPDATE tradie_profiles SET status = @status,
    approved_at = CASE WHEN @status = 'approved' THEN COALESCE(approved_at, datetime('now')) ELSE approved_at END,
    reject_reason = CASE WHEN @status = 'rejected' THEN @reason ELSE NULL END,
    rejected_at = CASE WHEN @status = 'rejected' THEN datetime('now') ELSE rejected_at END
    WHERE user_id = @user_id`),
  abnChecked: db.prepare("UPDATE tradie_profiles SET abn_checked = CASE WHEN ? THEN NULLIF(abn, '') ELSE NULL END WHERE user_id = ?"),
  setPro: db.prepare('UPDATE tradie_profiles SET pro_until = ? WHERE user_id = ?'),
};

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const clean = (s, n) => oneLine(s, n) || null;

// Changing things is for the owner admin. Support staff can look.
function mayChange(req, res, next) {
  if (can(req, 'team')) return next();
  flash(req, 'error', 'Support accounts can look but not change accounts. Ask the owner admin.');
  res.redirect(`/admin/users/${Number(req.params.id)}`);
}

// The person being managed. Admin accounts are look-only here.
function loadPerson(req, res, next) {
  const person = q.user.get(Number(req.params.id));
  if (!person || person.password_hash === '!') {
    flash(req, 'error', "That account doesn't exist (or was a removed team login).");
    return res.redirect('/admin/users');
  }
  req.person = person;
  if (req.method === 'POST' && person.role === 'admin') {
    flash(req, 'error', "Admin accounts are managed on the Staff page, not here.");
    return res.redirect(`/admin/users/${person.id}`);
  }
  next();
}

function log(req, action, detail = '') {
  q.addLog.run(req.user.id, req.person.id, action, String(detail).slice(0, 500));
}

router.get('/users/find', (req, res) => {
  const text = String(req.query.q || '').trim().slice(0, 80);
  const role = ['customer', 'tradie', 'admin'].includes(req.query.role) ? req.query.role : '';
  const like = `%${text.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  res.render('pages/admin-people', { title: 'Find an account', dashNav: 'users', people: q.search.all({ q: text, like, role }), text, role });
});

router.get('/users/:id', loadPerson, async (req, res) => {
  const p = req.person;
  const profile = p.role === 'tradie' ? q.profile.get(p.id) : null;
  res.render('pages/admin-person', {
    title: p.name,
    dashNav: 'users',
    person: p,
    profile,
    abnRecord: profile && profile.abn ? await abr.lookup(profile.abn) : null,
    abrOn: Boolean(config.abrGuid),
    licenceList: p.role === 'tradie' ? licences.forTradie(p.id) : [],
    licenceStatus: profile ? licences.tradeStatus(p.id, profile.trades.split(',')) : [],
    LICENCES: C.LICENCES,
    REGISTERS: C.REGISTERS,
    roleBlock: roleBlock(p),
    membership: q.membership.get(p.id) || null,
    jobs: p.role === 'customer' ? q.jobs.all(p.id) : [],
    quotes: p.role === 'tradie' ? q.quotes.all(p.id) : [],
    history: q.log.all(p.id),
    twoStepOn: twostep.isOn(p),
    mayChange: can(req, 'team') && p.role !== 'admin',
  });
});

// Name, email, phone, company, email alerts.
router.post('/users/:id/details', loadPerson, mayChange, (req, res) => {
  const p = req.person;
  const back = `/admin/users/${p.id}`;
  const values = {
    id: p.id,
    name: oneLine(req.body.name, 80),
    email: String(req.body.email || '').trim().toLowerCase().slice(0, 200),
    phone: clean(req.body.phone, 30),
    company: clean(req.body.company, 100),
    email_alerts: req.body.email_alerts ? 1 : 0,
  };
  if (!values.name) {
    flash(req, 'error', 'Enter a name.');
    return res.redirect(back);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) {
    flash(req, 'error', "That email address doesn't look right.");
    return res.redirect(back);
  }
  if (q.byEmail.get(values.email, p.id)) {
    flash(req, 'error', 'Another account already uses that email.');
    return res.redirect(back);
  }
  const changed = ['name', 'email', 'phone', 'company', 'email_alerts'].filter((k) => String(p[k] ?? '') !== String(values[k] ?? ''));
  if (!changed.length) {
    flash(req, 'info', 'Nothing changed.');
    return res.redirect(back);
  }
  db.transaction(() => {
    q.updateUser.run(values);
    // A new email address hasn't been confirmed by them, unless you say it has.
    if (values.email !== p.email) {
      if (req.body.email_confirmed) q.confirm.run(p.id);
      else q.unconfirm.run(p.id);
    }
  })();
  log(req, 'Changed details', changed.map((k) => (k === 'email' ? `email ${p.email} → ${values.email}` : k.replace('_', ' '))).join(', '));
  flash(req, 'success', 'Details saved.');
  res.redirect(back);
});

// Why someone can't be switched between customer and tradie (null if they can). Only while nothing ties
// them to their side: no jobs posted as a customer; no business profile, quotes or licences as a tradie.
function roleBlock(p) {
  if (p.role === 'customer') return q.jobCount.get(p.id).n ? "They've posted jobs as a customer, so they stay a customer. They can make a separate tradie account with another email." : null;
  if (p.role !== 'tradie') return 'Staff accounts stay staff.';
  if (q.membership.get(p.id)) return "They're on a business's team. Remove them from that team first.";
  if (q.profile.get(p.id)) return 'They have a business profile, so they stay a tradie.';
  if (q.quoteCount.get(p.id).n || q.licenceCount.get(p.id).n) return 'They have quotes or licences, so they stay a tradie.';
  return null;
}

// The one-click account switches.
const ACTIONS = {
  'confirm-email': (req) => {
    q.confirm.run(req.person.id);
    return ['Marked email confirmed', 'Email marked as confirmed.'];
  },
  'send-reset': (req) => {
    if (q.resetRecent.get(req.person.id).n >= 3) return [null, 'Three reset emails have gone to them in the last hour already. Wait a bit.'];
    const token = crypto.randomBytes(24).toString('base64url');
    q.resetInsert.run(crypto.createHash('sha256').update(token).digest('hex'), req.person.id);
    notify.passwordReset(req.person, `${config.siteUrl}/reset/${token}`);
    return ['Sent a password reset email', `Password reset email sent to ${req.person.email}. The link works for an hour.`];
  },
  'log-out': (req) => {
    logOutEverywhere(req.person.id);
    return ['Logged them out everywhere', "They've been logged out on every device."];
  },
  'two-step-off': (req) => {
    if (!twostep.isOn(req.person)) return [null, "Two-step login isn't on for them."];
    twostep.turnOff(req.person.id);
    logOutEverywhere(req.person.id);
    return ['Turned off two-step login', "Two-step login is off and they've been logged out. They can log in with just their password and set it up again."];
  },
  suspend: (req) => {
    const reason = oneLine(req.body.reason, 200) || 'No reason given';
    q.suspend.run(reason, req.person.id);
    logOutEverywhere(req.person.id);
    return [`Suspended: ${reason}`, "Suspended. They're logged out and can't log in until you restore the account."];
  },
  restore: (req) => {
    q.restore.run(req.person.id);
    return ['Restored the account', 'Restored. They can log in again.'];
  },
  'make-tradie': (req) => switchRole(req, 'customer', 'tradie'),
  'make-customer': (req) => switchRole(req, 'tradie', 'customer'),
};

function switchRole(req, from, to) {
  const p = req.person;
  if (p.role !== from) return [null, `They're already a ${p.role}.`];
  const block = roleBlock(p);
  if (block) return [null, block];
  q.setRole.run(to, p.id);
  // Their open pages were built for the old side.
  logOutEverywhere(p.id);
  return [`Changed from ${from} to ${to}`, to === 'tradie'
    ? "They're a tradie now. Fill in their business profile below, or they'll be asked for it when they next log in."
    : "They're a customer now."];
}

router.post('/users/:id/action/:action', loadPerson, mayChange, (req, res) => {
  const fn = ACTIONS[req.params.action];
  if (fn) {
    const [logText, message] = fn(req);
    if (logText) log(req, logText);
    flash(req, logText ? 'success' : 'info', message);
  }
  res.redirect(`/admin/users/${req.person.id}`);
});

// A tradie's business profile (made here if they haven't filled it in), status, ABN check and Pro.
router.post('/users/:id/business', loadPerson, mayChange, (req, res) => {
  const p = req.person;
  const back = `/admin/users/${p.id}#business`;
  if (p.role !== 'tradie') {
    flash(req, 'error', 'Only tradies have a business profile. Switch them to a tradie first.');
    return res.redirect(back);
  }
  const existing = q.profile.get(p.id);
  const before = existing || { status: 'pending', abn: '', abn_checked: null, pro_until: null };
  const b = req.body;
  const values = {
    user_id: p.id,
    business_name: oneLine(b.business_name, 100),
    abn: String(b.abn || '').replace(/\s/g, ''),
    trades: list(b.trades).filter((t) => C.tradeName[t]).join(','),
    sectors: list(b.sectors).filter((s) => C.sectorName[s]).join(','),
    regions: list(b.regions).filter((r) => C.regionName[r]).join(','),
    other_trade: null,
    tickets: String(b.tickets || '').trim().slice(0, 1000) || null,
    gst_registered: b.gst_registered ? 1 : 0,
    insurer: clean(b.insurer, 100),
    insurance_expiry: isDate(b.insurance_expiry) ? b.insurance_expiry : null,
    years_trading: /^\d{1,2}$/.test(String(b.years_trading || '')) ? Number(b.years_trading) : null,
    bio: String(b.bio || '').trim().slice(0, 1500) || null,
  };
  if (values.trades.split(',').includes('other')) values.other_trade = oneLine(b.other_trade, 60) || null;
  let error = null;
  if (!values.business_name) error = 'Enter a business name.';
  else if (values.abn && !validAbn(values.abn)) error = "That ABN doesn't pass the ABN check digits.";
  else if (!values.trades || !values.sectors || !values.regions) error = 'Pick at least one trade, kind of work and area.';
  else if (values.trades.split(',').includes('other') && !values.other_trade) error = 'You ticked "Something else". Say what their trade is.';
  const status = ['pending', 'approved', 'rejected'].includes(b.status) ? b.status : before.status;
  const reason = oneLine(b.reject_reason, 300);
  if (!error && status === 'rejected' && before.status !== 'rejected' && !reason) error = 'Say why you are turning them down (they see this).';
  if (!error && status === 'approved' && !p.email_verified_at) error = "They haven't confirmed their email yet. Confirm it above first if you know it's theirs.";
  const proUntil = b.pro_until ? (isDate(b.pro_until) ? `${b.pro_until} 23:59:59` : 'bad') : null;
  if (!error && proUntil === 'bad') error = 'Pro until needs a date, or leave it blank for no Pro.';
  if (error) {
    flash(req, 'error', error);
    return res.redirect(back);
  }

  const changes = [];
  db.transaction(() => {
    if (existing) {
      q.updateProfile.run(values);
      for (const k of ['business_name', 'abn', 'trades', 'other_trade', 'sectors', 'regions', 'tickets', 'insurer', 'insurance_expiry', 'years_trading', 'bio', 'gst_registered']) {
        if (String(before[k] ?? '') !== String(values[k] ?? '')) changes.push(k.replace(/_/g, ' '));
      }
    } else {
      q.createProfile.run(values);
      changes.push('filled in their business profile');
    }
    if (status !== before.status) {
      q.setStatus.run({ user_id: p.id, status, reason: reason || null });
      changes.push(`status ${before.status} → ${status}${status === 'rejected' ? ` (${reason})` : ''}`);
    }
    const wantChecked = Boolean(b.abn_checked) && Boolean(values.abn);
    const wasChecked = Boolean(before.abn && before.abn_checked === before.abn);
    if (wantChecked !== wasChecked || (wantChecked && values.abn !== before.abn)) {
      q.abnChecked.run(wantChecked ? 1 : 0, p.id);
      changes.push(wantChecked ? 'ABN marked checked' : 'ABN not checked');
    }
    const oldPro = before.pro_until || null;
    if ((oldPro || '').slice(0, 10) !== (proUntil || '').slice(0, 10)) {
      q.setPro.run(proUntil, p.id);
      changes.push(proUntil ? `Pro until ${proUntil.slice(0, 10)}` : 'Pro removed');
    }
  })();
  if (!changes.length) {
    flash(req, 'info', 'Nothing changed.');
    return res.redirect(back);
  }
  if (status === 'approved' && before.status !== 'approved' && require('../pro').foundingPerk(p.id)) log(req, 'Gave the free founding Pro month');
  if (status !== before.status && status !== 'pending') notify.tradieReviewed(p.id, status);
  // Their public profile appears or goes away.
  if (status !== before.status && (status === 'approved' || before.status === 'approved')) indexnow.submit(`/tradies/${p.id}`);
  log(req, 'Changed business profile', changes.join(', '));
  flash(req, 'success', `Saved${status !== before.status ? ` and emailed them that they're ${status}` : ''}.`);
  res.redirect(back);
});

// Licences. Add one for them (you can mark it checked straight away if you've looked it up on the
// register), or change where one is at. They're emailed when a licence is checked or can't be confirmed.
router.post('/users/:id/licences', loadPerson, mayChange, (req, res) => {
  const p = req.person;
  const back = `/admin/users/${p.id}#licences`;
  const kind = C.LICENCES.find((l) => l.slug === req.body.kind);
  const number = licences.cleanNumber(req.body.number);
  if (p.role !== 'tradie') flash(req, 'error', 'Only tradies have licences.');
  else if (!kind) flash(req, 'error', 'Pick the kind of licence.');
  else if (!number) flash(req, 'error', 'Enter the licence number.');
  else {
    licences.add(p.id, kind.slug, number);
    const row = q.licenceByKind.get(p.id, kind.slug);
    const checked = Boolean(req.body.checked);
    if (checked && row.status !== 'checked') {
      licences.decide(row.id, 'checked', null, req.user.id);
      notify.licenceDecided(row.id);
    }
    log(req, `Added ${kind.name}`, `${number}${checked ? ', checked on the register' : ''}`);
    flash(req, 'success', checked ? `${kind.name} ${number} added and verified. We've emailed them.` : `${kind.name} ${number} added. It's waiting to be checked.`);
  }
  res.redirect(back);
});

router.post('/users/:id/licences/:lid/:action', loadPerson, mayChange, (req, res) => {
  const p = req.person;
  const back = `/admin/users/${p.id}#licences`;
  const licence = licences.one(Number(req.params.lid));
  const action = req.params.action;
  if (!licence || licence.user_id !== p.id || !['checked', 'rejected', 'pending', 'remove'].includes(action)) {
    flash(req, 'error', "That licence isn't theirs, or that isn't something you can do to it.");
    return res.redirect(back);
  }
  const name = `${C.licenceName[licence.kind] || licence.kind} ${licence.number}`;
  if (action === 'remove') {
    q.licenceDelete.run(licence.id);
    log(req, `Removed ${name}`);
    flash(req, 'success', `Removed ${name}.`);
  } else if (action === 'pending') {
    q.licenceWaiting.run(licence.id);
    log(req, `Put ${name} back to waiting`);
    flash(req, 'success', `${name} is waiting to be checked again. They can't quote on jobs that need it until it's checked.`);
  } else {
    const note = action === 'rejected' ? oneLine(req.body.note, 200) : null;
    if (action === 'rejected' && !note) {
      flash(req, 'error', "Say why it couldn't be confirmed (they see this).");
      return res.redirect(back);
    }
    licences.decide(licence.id, action, note, req.user.id);
    notify.licenceDecided(licence.id);
    log(req, action === 'checked' ? `Verified ${name}` : `Couldn't confirm ${name}`, note || '');
    flash(req, 'success', action === 'checked' ? `${name} verified. We've emailed them.` : `${name} marked not confirmed. We've emailed them why.`);
  }
  res.redirect(back);
});

module.exports = router;
