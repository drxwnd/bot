// Reviews from customers who didn't book through Tradebench. Each tradie has a private link
// (/review/<code>) to send past customers. The reviewer confirms their email, then an admin checks
// the review, with the warning flags from reviewguard, before it goes on the public profile.

const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const config = require('../config');
const notify = require('../notify');
const guard = require('../reviewguard');
const { hit, ipKey } = require('../ratelimit');
const { hasContactDetails } = require('../helpers');

const router = express.Router();

const WHEN = [
  ['month', 'In the last month'],
  ['quarter', '1 to 3 months ago'],
  ['year', '3 to 12 months ago'],
  ['older', 'Over a year ago'],
];
const whenName = Object.fromEntries(WHEN);

const q = {
  byCode: db.prepare(`
    SELECT u.id, p.business_name, p.logo, p.review_code FROM tradie_profiles p JOIN users u ON u.id = p.user_id
    WHERE p.review_code = ? AND p.status = 'approved' AND u.suspended_at IS NULL`),
  setCode: db.prepare('UPDATE tradie_profiles SET review_code = ? WHERE user_id = ? AND review_code IS NULL'),
  code: db.prepare('SELECT review_code FROM tradie_profiles WHERE user_id = ?'),
  insert: db.prepare(`
    INSERT INTO outside_reviews (tradie_id, name, email, suburb, work, work_when, rating, comment, email_token)
    VALUES (@tradie_id, @name, @email, @suburb, @work, @work_when, @rating, @comment, @email_token)`),
  already: db.prepare("SELECT 1 FROM outside_reviews WHERE tradie_id = ? AND lower(email) = lower(?) AND status != 'rejected'"),
  byToken: db.prepare("SELECT r.*, p.business_name FROM outside_reviews r JOIN tradie_profiles p ON p.user_id = r.tradie_id WHERE r.email_token = ?"),
  confirm: db.prepare("UPDATE outside_reviews SET status = 'pending', email_confirmed_at = datetime('now'), email_token = NULL WHERE id = ? AND status = 'unconfirmed'"),
};

// The tradie's review link, made the first time it's asked for.
// Null until the tradie has saved their business details (there's no profile to attach it to yet).
function reviewCode(tradieId) {
  const row = q.code.get(tradieId);
  if (!row) return null;
  if (row.review_code) return row.review_code;
  q.setCode.run(crypto.randomBytes(6).toString('base64url'), tradieId);
  return q.code.get(tradieId).review_code;
}
const reviewUrl = (tradieId) => {
  const code = reviewCode(tradieId);
  return code ? `${config.siteUrl}/review/${code}` : null;
};

// Is the person looking at this one of the tradie's own team?
const isOwnBusiness = (req, tradieId) => Boolean(req.account && req.account.ownerId === tradieId);

function load(req, res, next) {
  res.locals.robots = 'noindex, nofollow';
  const tradie = q.byCode.get(String(req.params.code));
  if (!tradie) return next('route');
  req.tradie = tradie;
  next();
}

function render(req, res, values = {}, error = null) {
  // When the form was shown, to see how long it took to fill in.
  req.session.reviewFormAt = Date.now();
  res.status(error ? 422 : 200).render('pages/review-outside', {
    title: `Review ${req.tradie.business_name}`,
    tradie: req.tradie,
    own: isOwnBusiness(req, req.tradie.id),
    link: reviewUrl(req.tradie.id),
    values,
    error,
    WHEN,
  });
}

router.get('/review/:code', load, (req, res) => render(req, res));

router.post('/review/:code', load, (req, res) => {
  const tradie = req.tradie;
  if (isOwnBusiness(req, tradie.id)) return res.redirect(`/review/${tradie.review_code}`);
  const b = req.body;
  const values = {
    name: String(b.name || '').trim().slice(0, 60),
    email: String(b.email || '').trim().toLowerCase().slice(0, 200),
    suburb: String(b.suburb || '').trim().slice(0, 60),
    work: String(b.work || '').trim().slice(0, 120),
    work_when: whenName[b.work_when] ? b.work_when : '',
    rating: Number(b.rating),
    comment: String(b.comment || '').trim().slice(0, 2000),
  };

  // Honeypot: a field people never see. Bots fill it in; pretend it worked.
  if (b.website) return res.redirect(`/review/${tradie.review_code}/thanks`);

  let error = null;
  if (values.name.length < 2) error = 'Add your name.';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) error = 'Add an email address we can confirm the review with.';
  else if (values.suburb.length < 2) error = 'Add the suburb or town the work was in.';
  else if (values.work.length < 3) error = 'Say what work they did.';
  else if (!values.work_when) error = 'Pick roughly when the work was done.';
  else if (!Number.isInteger(values.rating) || values.rating < 1 || values.rating > 5) error = 'Pick a star rating.';
  else if (values.comment.length < 20) error = 'Write a sentence or two about how it went (20 characters or more).';
  else if (hasContactDetails(values.comment) || hasContactDetails(values.work)) error = 'Leave phone numbers, emails and web links out of the review. It goes on a public profile.';
  else if (b.honest !== '1') error = 'Tick the box to confirm this is your own honest experience.';
  else if (q.already.get(tradie.id, values.email)) error = "You've already reviewed this business with that email.";
  if (error) return render(req, res, values, error);
  // Five saved reviews a day from one IP (mistakes above don't count).
  if (!hit(`outside-review|${ipKey(req.ip)}`, 5, 24 * 3600 * 1000)) {
    return render(req, res, values, "That's a lot of reviews from one place today. Try again tomorrow.");
  }

  const token = crypto.randomBytes(24).toString('base64url');
  const id = Number(q.insert.run({ ...values, tradie_id: tradie.id, email_token: token }).lastInsertRowid);
  guard.check(req, 'outside', id, tradie.id, { email: values.email, commentLength: values.comment.length, fillStartedAt: req.session.reviewFormAt });
  req.session.reviewFormAt = null;
  notify.reviewConfirm(values.email, values.name.split(' ')[0], tradie.business_name, `${config.siteUrl}/review/confirm/${token}`);
  res.redirect(`/review/${tradie.review_code}/thanks`);
});

router.get('/review/:code/thanks', load, (req, res) =>
  res.render('pages/review-outside-done', { title: 'Check your email', tradie: req.tradie, step: 'email' }),
);

router.get('/review/confirm/:token', (req, res, next) => {
  res.locals.robots = 'noindex, nofollow';
  const review = q.byToken.get(String(req.params.token));
  if (!review) {
    return res.status(404).render('pages/error', { title: 'Link expired', message: "That confirm link has already been used or has expired. If you've confirmed once, there's nothing more to do." });
  }
  // Links last 7 days.
  if (Date.parse(review.created_at + 'Z') < Date.now() - 7 * 24 * 3600 * 1000) {
    return res.status(410).render('pages/error', { title: 'Link expired', message: 'That confirm link has expired. Ask the business for their review link and write it again.' });
  }
  q.confirm.run(review.id);
  const s = guard.signals('outside', review.id);
  notify.reviewToCheck(review.business_name, review.rating, `from ${review.name} (not booked through ${config.siteName})`, s ? s.flags.length : 0);
  res.render('pages/review-outside-done', { title: 'Review confirmed', tradie: { business_name: review.business_name }, step: 'confirmed' });
});

module.exports = router;
module.exports.reviewCode = reviewCode;
module.exports.reviewUrl = reviewUrl;
module.exports.WHEN = WHEN;
module.exports.whenName = whenName;
