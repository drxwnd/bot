const express = require('express');
const db = require('../db');
const C = require('../constants');
const payments = require('../payments');
const notify = require('../notify');
const { validAbn, list, hasContactDetails, oneLine } = require('../helpers');
const { flash, welcome, requireLogin, requireRole, requireCan, verifyCsrf } = require('../middleware');
const { startBusinessView } = require('./start');
const uploads = require('../uploads');
const { can } = require('../permissions');
const licences = require('../licences');
const pro = require('../pro');
const config = require('../config');
const { hit } = require('../ratelimit');

const router = express.Router();

const q = {
  upsertProfile: db.prepare(`
    INSERT INTO tradie_profiles (user_id, business_name, abn, sectors, trades, other_trade, regions, licence_no, tickets, insurer, insurance_expiry, years_trading, bio)
    VALUES (@user_id, @business_name, @abn, @sectors, @trades, @other_trade, @regions, @licence_no, @tickets, @insurer, @insurance_expiry, @years_trading, @bio)
    ON CONFLICT (user_id) DO UPDATE SET
      business_name = excluded.business_name, abn = excluded.abn, sectors = excluded.sectors, trades = excluded.trades, other_trade = excluded.other_trade,
      regions = excluded.regions, tickets = excluded.tickets, licence_no = excluded.licence_no, insurer = excluded.insurer,
      insurance_expiry = excluded.insurance_expiry, years_trading = excluded.years_trading, bio = excluded.bio`),
  updateUser: db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?'),
  recheck: db.prepare("UPDATE tradie_profiles SET status = 'pending', reject_reason = NULL WHERE user_id = ?"),
  myQuestions: db.prepare("SELECT body, created_at FROM support_questions WHERE user_id = ? ORDER BY created_at DESC LIMIT 5"),
  questionsToday: db.prepare("SELECT COUNT(*) AS n FROM support_questions WHERE user_id = ? AND created_at > datetime('now', '-1 day')"),
  addQuestion: db.prepare('INSERT INTO support_questions (user_id, topic, body) VALUES (?, ?, ?)'),
  licenceChangedSince: db.prepare('SELECT 1 FROM tradie_licences WHERE user_id = ? AND created_at > ?'),
};

// A real calendar date in YYYY-MM-DD form.
const isRealDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

// Changes to these need checking again before the tradie can keep quoting.
// Has a turned-down tradie changed anything since? (Their details here, or a licence.)
function changedSince(before, values) {
  const same = (a, b) => String(a ?? '') === String(b ?? '');
  const fields = ['business_name', 'abn', 'tickets', 'insurer', 'insurance_expiry', 'years_trading', 'bio', 'other_trade'];
  if (fields.some((f) => !same(before[f], values[f]))) return true;
  if (['sectors', 'trades', 'regions'].some((f) => !same(before[f], values[f].join(',')))) return true;
  return Boolean(before.rejected_at && q.licenceChangedSince.get(before.user_id, before.rejected_at));
}

function needsRecheck(before, values) {
  if (!before || before.status !== 'approved') return false;
  const today = new Date().toISOString().slice(0, 10);
  const oldTrades = before.trades.split(',');
  return (
    before.business_name !== values.business_name ||
    // Adding an ABN for the first time is checked on its own (see below), without stopping quoting.
    (before.abn && before.abn !== values.abn) ||
    (before.licence_no || null) !== values.licence_no ||
    (before.insurer || null) !== values.insurer ||
    // A new expiry date on a policy that had already run out is checked by us before they quote again.
    (values.insurance_expiry !== before.insurance_expiry && ((values.insurance_expiry || '') < today || (before.insurance_expiry || '') < today)) ||
    values.trades.some((t) => !oldTrades.includes(t)) ||
    (values.trades.includes('other') && (before.other_trade || null) !== values.other_trade)
  );
}

// A new tradie's first visit uses what they told the get-started quiz.
function prefillFromQuiz(intent, base) {
  const fromQuiz = intent && intent.path === 'tradie' ? intent : {};
  return {
    ...base,
    sectors: fromQuiz.sectors && fromQuiz.sectors.length ? fromQuiz.sectors : ['housing'],
    trades: fromQuiz.trades || [],
    regions: fromQuiz.regions || [],
  };
}

// ---- Logo and photos of past work, shown on the public profile ----

const MAX_WORK_PHOTOS = 24;
const photoQ = {
  list: db.prepare('SELECT * FROM tradie_photos WHERE user_id = ? ORDER BY id DESC'),
  count: db.prepare('SELECT COUNT(*) AS n FROM tradie_photos WHERE user_id = ?'),
  add: db.prepare('INSERT INTO tradie_photos (user_id, filename, caption) VALUES (?, ?, ?)'),
  one: db.prepare('SELECT * FROM tradie_photos WHERE id = ? AND user_id = ?'),
  remove: db.prepare('DELETE FROM tradie_photos WHERE id = ?'),
  setLogo: db.prepare('UPDATE tradie_profiles SET logo = ? WHERE user_id = ?'),
};

router.get('/dashboard/profile/photos', requireRole('tradie'), requireCan('profile'), (req, res) => {
  if (!req.user.profile) return res.redirect('/dashboard/profile');
  res.render('pages/profile-photos', {
    title: 'Logo and photos',
    dashNav: 'photos',
    profile: req.user.profile,
    photos: photoQ.list.all(req.account.ownerId),
    max: MAX_WORK_PHOTOS,
  });
});

router.post(
  '/dashboard/profile/photos',
  requireRole('tradie'),
  requireCan('profile'),
  uploads.receive('photos', 8),
  verifyCsrf,
  async (req, res, next) => {
    const id = req.account.ownerId;
    if (!req.user.profile) return res.redirect('/dashboard/profile');
    if (req.uploadError) {
      flash(req, 'error', req.uploadError);
      return res.redirect('/dashboard/profile/photos');
    }
    try {
      if (req.body.kind === 'logo') {
        if (!req.files || !req.files.length) throw Object.assign(new Error(), { friendly: 'Choose an image for your logo.' });
        const name = await uploads.save(req.files[0], { maxSide: 600 });
        if (req.user.profile.logo) uploads.remove(req.user.profile.logo);
        photoQ.setLogo.run(name, id);
        flash(req, 'success', 'Logo updated.');
      } else {
        const room = MAX_WORK_PHOTOS - photoQ.count.get(id).n;
        const files = (req.files || []).slice(0, Math.max(0, room));
        if (!files.length) throw Object.assign(new Error(), { friendly: room <= 0 ? `You can have up to ${MAX_WORK_PHOTOS} photos. Remove some first.` : 'Choose some photos to add.' });
        const caption = oneLine(req.body.caption, 120) || null;
        if (hasContactDetails(caption)) throw Object.assign(new Error(), { friendly: 'Leave phone numbers, emails and web links out of the caption.' });
        const { saved, skipped } = await uploads.saveAll(files);
        for (const f of saved) photoQ.add.run(id, f, caption);
        flash(req, skipped ? 'info' : 'success', skipped ? uploads.UNREADABLE : `${saved.length} photo${saved.length === 1 ? '' : 's'} added to your profile.`);
      }
    } catch (err) {
      if (!err.friendly) return next(err);
      flash(req, 'error', err.friendly);
    }
    res.redirect('/dashboard/profile/photos');
  },
);

router.post('/dashboard/profile/photos/:id/delete', requireRole('tradie'), requireCan('profile'), (req, res) => {
  const photo = photoQ.one.get(Number(req.params.id), req.account.ownerId);
  if (photo) {
    photoQ.remove.run(photo.id);
    uploads.remove(photo.filename);
    flash(req, 'success', 'Photo removed.');
  }
  res.redirect('/dashboard/profile/photos');
});

router.post('/dashboard/profile/logo/delete', requireRole('tradie'), requireCan('profile'), (req, res) => {
  if (req.user.profile && req.user.profile.logo) {
    uploads.remove(req.user.profile.logo);
    photoQ.setLogo.run(null, req.account.ownerId);
  }
  res.redirect('/dashboard/profile/photos');
});

// ---- Tradebench Pro: the monthly membership ----

router.get('/dashboard/pro', requireRole('tradie'), requireCan('money'), (req, res, next) => {
  if (!pro.proOn()) return next();
  const profile = req.user.profile;
  res.render('pages/pro', {
    title: 'Tradebench Pro',
    dashNav: 'pro',
    profile,
    active: pro.isPro(profile),
    price: config.proMonthlyCents,
    hours: config.earlyAccessHours,
    approved: Boolean(profile && profile.status === 'approved'),
    canPay: config.canPay(req.user),
    joined: req.query.joined === '1',
  });
});

router.post('/dashboard/pro', requireRole('tradie'), requireCan('money'), async (req, res, next) => {
  const profile = req.user.profile;
  if (!pro.proOn() || pro.isPro(profile)) return res.redirect('/dashboard/pro');
  if (!profile || profile.status !== 'approved') {
    flash(req, 'info', "You can join Pro once we've checked your business details.");
    return res.redirect('/dashboard/pro');
  }
  if (!config.canPay(req.user)) {
    flash(req, 'info', `Card payments switch on shortly. Questions? Email ${config.supportEmail}.`);
    return res.redirect('/dashboard/pro');
  }
  try {
    res.redirect(303, await pro.startPro({ id: req.account.ownerId, email: req.user.email }));
  } catch (err) {
    next(err);
  }
});

router.post('/dashboard/pro/:action', requireRole('tradie'), requireCan('money'), async (req, res, next) => {
  const cancel = { cancel: true, resume: false }[req.params.action];
  if (cancel === undefined) return next();
  try {
    if (await pro.setCancel(req.account.ownerId, cancel)) {
      flash(req, 'success', cancel ? "Pro won't renew. You keep it until the end of the month you've paid for." : "Pro will keep renewing. Welcome back.");
    }
    res.redirect('/dashboard/pro');
  } catch (err) {
    next(err);
  }
});

// ---- Licences: for the trades that need one, added any time after sign-up ----

function licencesView(req, extra = {}) {
  const profile = req.user.profile;
  const trades = profile ? profile.trades.split(',') : [];
  return {
    title: 'Licences',
    dashNav: 'licences',
    licences: licences.forTradie(req.account.ownerId),
    trades: licences.tradeStatus(req.account.ownerId, trades),
    values: {},
    ...extra,
  };
}

router.get('/dashboard/licences', requireRole('tradie'), requireCan('profile'), (req, res) => {
  const want = C.oneOf(C.licenceName, req.query.add);
  res.render('pages/licences', licencesView(req, { values: { kind: want || '' } }));
});

router.post('/dashboard/licences', requireRole('tradie'), requireCan('profile'), (req, res) => {
  const kind = C.oneOf(C.licenceName, req.body.kind);
  const number = licences.cleanNumber(req.body.number);
  let error = null;
  if (!hit(`licence|${req.account.ownerId}`, 20, 60 * 60 * 1000)) error = "That's a lot of changes in a short time. Try again in an hour.";
  else if (!kind) error = 'Pick which licence it is.';
  else if (number.length < 3) error = 'Enter the licence number as it shows on your licence, including any letters at the start.';
  if (error) return res.status(400).render('pages/licences', licencesView(req, { error, values: { kind, number } }));
  licences.add(req.account.ownerId, kind, number);
  notify.licenceAdded(req.account.ownerId, kind);
  flash(req, 'success', `Thanks. We'll check your ${C.licenceName[kind].toLowerCase()} on the register, usually within one business day.`);
  res.redirect('/dashboard/licences');
});

router.post('/dashboard/licences/:id/delete', requireRole('tradie'), requireCan('profile'), (req, res) => {
  if (licences.remove(Number(req.params.id), req.account.ownerId)) flash(req, 'info', 'Licence removed.');
  res.redirect('/dashboard/licences');
});

router.get('/dashboard/profile', requireRole('tradie'), requireCan('profile'), (req, res) => {
  const p = req.user.profile;
  const owner = req.account.owner;
  const values = p
    ? { ...p, sectors: p.sectors.split(','), trades: p.trades.split(','), regions: p.regions.split(','), name: owner.name, phone: owner.phone }
    : prefillFromQuiz(req.session.intent, { name: owner.name, phone: owner.phone });
  res.render('pages/profile-edit', { title: 'Business details', values, questions: q.myQuestions.all(req.account.ownerId) });
});

// A turned-down tradie asks support why. It's emailed to the admins, with replies going to the tradie.
router.post('/dashboard/profile/ask', requireRole('tradie'), requireCan('profile'), (req, res) => {
  const p = req.user.profile;
  const body = String(req.body.question || '').trim().slice(0, 1000);
  if (!p || p.status !== 'rejected') return res.redirect('/dashboard/profile');
  if (body.length < 5) {
    flash(req, 'error', 'Write your question first.');
    return res.redirect('/dashboard/profile#ask');
  }
  if (q.questionsToday.get(req.account.ownerId).n >= 3) {
    flash(req, 'error', "You've asked a few times today. We'll get back to you by email.");
    return res.redirect('/dashboard/profile#ask');
  }
  q.addQuestion.run(req.account.ownerId, 'rejection', body);
  notify.supportQuestion(req.account.owner, p, body);
  flash(req, 'success', "Sent. We'll reply by email, usually within a business day.");
  res.redirect('/dashboard/profile#ask');
});

router.post('/dashboard/profile', requireRole('tradie'), requireCan('profile'), (req, res) => {
  const b = req.body;
  const owner = req.account.owner;
  // The name and phone are the owner's own. Customers get that phone once they pay, so only the
  // owner can change it, not a manager.
  const isOwner = req.account.role === 'owner';
  const values = {
    user_id: req.account.ownerId,
    name: isOwner ? oneLine(b.name, 80) : owner.name,
    phone: isOwner ? oneLine(b.phone, 30) : owner.phone || '',
    business_name: oneLine(b.business_name, 100),
    abn: String(b.abn || '').replace(/\s/g, ''),
    sectors: list(b.sectors).filter((s) => C.sectorName[s]),
    trades: list(b.trades).filter((t) => C.tradeName[t]),
    other_trade: null,
    regions: list(b.regions).filter((r) => C.regionName[r]),
    // The old free-text licence field. Licences are now added on the Licences page, one per kind.
    licence_no: req.user.profile ? req.user.profile.licence_no : null,
    tickets: String(b.tickets || '').trim().slice(0, 1000) || null,
    insurer: String(b.insurer || '').trim().slice(0, 100) || null,
    insurance_expiry: isRealDate(b.insurance_expiry) ? b.insurance_expiry : null,
    years_trading: Number.isInteger(Number(b.years_trading)) && b.years_trading !== '' ? Number(b.years_trading) : null,
    bio: String(b.bio || '').trim().slice(0, 1500) || null,
  };

  // Only kept when "Something else" is ticked.
  if (values.trades.includes('other')) values.other_trade = oneLine(b.other_trade, 60) || null;

  let error = null;
  if (!values.name) error = 'Enter your name.';
  else if (!values.business_name) error = 'Enter your business or trading name.';
  else if (values.abn && !validAbn(values.abn)) error = "That ABN doesn't look right. Check it on abr.business.gov.au, or leave it blank for now.";
  else if (!values.sectors.length) error = 'Pick the kinds of work you want to see: residential, commercial or both.';
  else if (!values.trades.length) error = 'Pick at least one trade.';
  else if (values.trades.includes('other') && !values.other_trade) error = 'You ticked "Something else". Tell us what your trade is, e.g. pest control or solar.';
  else if (!values.regions.length) error = "Pick the areas you'll travel to.";
  else if (!values.insurer || !values.insurance_expiry) error = 'We need your public liability insurer and expiry date.';
  else if (hasContactDetails(values.name, values.business_name, values.bio, values.tickets, values.other_trade)) {
    error = 'Take out phone numbers, emails and web links. Customers get your contact details as soon as they pay.';
  }

  // From the last step of get-started: show the problem there, in the same look.
  const fromStart = b.from === 'start' && !req.user.profile;
  if (error && fromStart) {
    const intent = { path: 'tradie', trades: values.trades, sectors: values.sectors, regions: values.regions };
    return res.status(400).render('pages/start-business', startBusinessView(req.user, intent, { ...values, licence_number: licences.cleanNumber(b.licence_number) }, error));
  }
  // Turned down: they have to change something (here, or a licence) before it goes back for checking.
  const before = req.user.profile;
  if (!error && before && before.status === 'rejected' && !changedSince(before, values)) {
    error = "Nothing's changed since we turned this down. Fix what we flagged, then save to send it again. Not sure what's wrong? Ask us below.";
  }
  if (error) return res.status(400).render('pages/profile-edit', { title: 'Business details', values: { ...values, status: before && before.status, reject_reason: before && before.reject_reason }, error, questions: q.myQuestions.all(req.account.ownerId) });

  req.session.intent = null;
  if (fromStart) welcome(req, values.name);
  const recheck = needsRecheck(before, values);
  db.transaction(() => {
    q.updateUser.run(values.name, values.phone || null, req.account.ownerId);
    q.upsertProfile.run({
      ...values,
      sectors: values.sectors.join(','),
      trades: values.trades.join(','),
      regions: values.regions.join(','),
    });
    if (recheck || (before && before.status === 'rejected')) q.recheck.run(req.account.ownerId);
  })();
  // The last get-started step can include a licence (optional there).
  const startKind = C.oneOf(C.licenceName, b.licence_kind);
  if (startKind && licences.cleanNumber(b.licence_number).length >= 3) licences.add(req.account.ownerId, startKind, b.licence_number);
  if (!before || before.status !== 'approved' || recheck) notify.tradieSubmitted(req.account.ownerId);
  else if (values.abn && values.abn !== before.abn) notify.adminAlert(`${values.business_name} added their ABN (${values.abn}). Check it on the ABR and mark it checked on the Tradies page to give them the Verified badge.`);

  flash(
    req,
    'success',
    recheck
      ? "Saved. Because your business, licence, insurance or trades changed, we'll check them again before you quote on new jobs. Usually within one business day."
      : before && before.status === 'approved'
        ? 'Details saved.'
        : "Thanks. We'll check your ABN, licence and insurance, usually within one business day.",
  );
  res.redirect('/dashboard');
});

// ---- Payouts ----

const stripeLimit = require('../ratelimit').perUser('stripe-payouts', 20, 10 * 60 * 1000);
router.get('/dashboard/payouts', requireRole('tradie'), requireCan('payouts'), stripeLimit, async (req, res, next) => {
  const profile = req.user.profile;
  if (!profile) return res.redirect('/dashboard/profile');
  try {
    const ready = await payments.refreshPayoutStatus(req.user, profile);
    if (req.query.done && ready) flash(req, 'success', "Payouts are set up. You'll get paid straight to your bank.");
    if (req.query.done) return res.redirect('/dashboard/payouts');
    res.render('pages/payouts', {
      title: 'Payouts',
      profile,
      ready,
      available: payments.available,
      simulated: payments.simulated,
    });
  } catch (err) {
    next(err);
  }
});

async function startOnboarding(req, res, next) {
  const profile = req.user.profile;
  if (!profile) return res.redirect('/dashboard/profile');
  try {
    res.redirect(303, await payments.onboardingLink(req.user, profile));
  } catch (err) {
    next(err);
  }
}
router.post('/dashboard/payouts/start', requireRole('tradie'), requireCan('payouts'), stripeLimit, startOnboarding);
// Stripe sends people back here if an onboarding link expires.
router.get('/dashboard/payouts/start', requireRole('tradie'), requireCan('payouts'), stripeLimit, startOnboarding);

router.post('/dashboard/payouts/stripe', requireRole('tradie'), requireCan('payouts'), stripeLimit, async (req, res, next) => {
  try {
    const url = await payments.payoutDashboardLink(req.user.profile || {});
    res.redirect(303, url || '/dashboard/payouts');
  } catch (err) {
    next(err);
  }
});

module.exports = router;
