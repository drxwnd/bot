// Who gets told what, and when. Routes call these after the database change has gone through.
// Each function looks up what it needs, so callers only pass ids.

const db = require('./db');
const config = require('./config');
const C = require('./constants');
const mailer = require('./mailer');
const E = require('./emails');

const q = {
  user: db.prepare('SELECT * FROM users WHERE id = ?'),
  job: db.prepare('SELECT * FROM jobs WHERE id = ?'),
  quote: db.prepare('SELECT * FROM quotes WHERE id = ?'),
  profile: db.prepare('SELECT * FROM tradie_profiles WHERE user_id = ?'),
  payment: db.prepare('SELECT * FROM payments WHERE job_id = ?'),
  liveQuotes: db.prepare("SELECT COUNT(*) AS n FROM quotes WHERE job_id = ? AND status != 'withdrawn'"),
  declined: db.prepare(`
    SELECT u.* FROM quotes q JOIN users u ON u.id = q.tradie_id
    WHERE q.job_id = ? AND q.status = 'declined'`),
  // Approved tradies who cover the job's trade, area and sector, and haven't turned alerts off.
  matching: db.prepare(`
    SELECT u.*, p.pro_until FROM tradie_profiles p JOIN users u ON u.id = p.user_id
    WHERE p.status = 'approved' AND u.email_alerts = 1 AND u.suspended_at IS NULL
      AND (',' || p.trades || ',') LIKE ('%,' || @trade || ',%')
      AND (',' || p.regions || ',') LIKE ('%,' || @region || ',%')
      AND (',' || p.sectors || ',') LIKE ('%,' || @sector || ',%')
    LIMIT 300`),
  admins: db.prepare("SELECT * FROM users WHERE role = 'admin' AND (admin_level IS NULL OR admin_level = 'owner')"),
  setAlerted: db.prepare('UPDATE jobs SET alerted = ? WHERE id = ?'),
  setEarly: db.prepare("UPDATE jobs SET early_until = datetime('now', ?) WHERE id = ?"),
  markAlerted: db.prepare('INSERT OR IGNORE INTO job_alerts (job_id, tradie_id) VALUES (?, ?)'),
  alertedIds: db.prepare('SELECT tradie_id FROM job_alerts WHERE job_id = ?'),
  quotedIds: db.prepare("SELECT tradie_id FROM quotes WHERE job_id = ? AND status != 'withdrawn'"),
  review: db.prepare('SELECT * FROM reviews WHERE id = ?'),
};

const send = (to, kind, msg) => mailer.send({ to: to.email || to, kind, ...msg });

function admins() {
  const list = q.admins.all();
  if (!list.length && config.adminEmail) return [{ email: config.adminEmail }];
  return list;
}

function businessOf(tradieId) {
  const p = q.profile.get(tradieId);
  return p ? p.business_name : q.user.get(tradieId).name;
}

// A job that's "something else" goes to handymen, who take on a bit of everything.
// Emails the matching tradies, then tells the admin how many it reached, so a job nobody will see
// gets a phone call the same day. `newAccount` when the customer signed up with this job.
// Tradies who'd get this job: right trade, area and kind of work, and licensed for it if it needs one.
function matchingFor(job) {
  const trade = job.trade === 'other' ? 'handyman' : job.trade;
  const licences = require('./licences');
  return q.matching.all({ trade, region: job.region, sector: job.sector })
    .filter((t) => t.id !== job.customer_id && licences.canWork(t.id, trade));
}

function alertJob(tradies, job, kind) {
  for (const t of tradies) {
    send(t, kind === 'boosted' ? 'boosted_job' : 'new_job', E.newJob(t, job, kind));
    q.markAlerted.run(job.id, t.id);
  }
}

// A bigger job with Pro members who'd want it goes to them first; everyone else hears when the
// first look ends (jobOpened, from pro.openEarlyJobs).
function jobPosted(jobId, { newAccount = false } = {}) {
  const job = q.job.get(jobId);
  if (!job) return;
  const pro = require('./pro');
  const tradies = matchingFor(job);
  const pros = tradies.filter(pro.isPro);
  if (pros.length && pro.firstLookApplies(job)) {
    q.setEarly.run(`+${config.earlyAccessHours} hours`, job.id);
    alertJob(pros, job, 'first');
  } else {
    alertJob(tradies, job, null);
  }
  q.setAlerted.run(tradies.length, job.id);
  const customer = q.user.get(job.customer_id);
  for (const a of admins()) send(a, 'admin_new_job', E.newJobForAdmin(a, job, customer, tradies.length, newAccount));
  return tradies.length;
}

// `updated` when the tradie changed a quote they'd already sent.
function quoteReceived(quoteId, { updated = false } = {}) {
  const quote = q.quote.get(quoteId);
  const job = q.job.get(quote.job_id);
  const customer = q.user.get(job.customer_id);
  send(customer, 'quote_received', E.quoteReceived(customer, job, quote, businessOf(quote.tradie_id), q.liveQuotes.get(job.id).n, updated));
}

// The customer closed a job. Everyone who'd quoted hears, including a tradie whose quote was accepted
// but not yet paid for. `quotes` are the quotes as they were just before it closed.
function jobClosed(jobId, quotes) {
  const job = q.job.get(jobId);
  for (const qt of quotes) {
    const tradie = q.user.get(qt.tradie_id);
    if (tradie) send(tradie, 'job_closed', E.jobClosed(tradie, job, qt.status === 'accepted'));
  }
}

function reviewReceived(reviewId) {
  const review = q.review.get(reviewId);
  const job = q.job.get(review.job_id);
  const tradie = q.user.get(review.tradie_id);
  const customer = q.user.get(review.customer_id);
  send(tradie, 'review_received', E.reviewReceived(tradie, job, review, customer.name.split(' ')[0]));
}

function newSignup(userId) {
  const user = q.user.get(userId);
  if (!user || !['customer', 'tradie'].includes(user.role)) return;
  for (const a of admins()) send(a, 'admin_signup', E.newSignup(a, user));
}

function quoteAccepted(quoteId) {
  const quote = q.quote.get(quoteId);
  const job = q.job.get(quote.job_id);
  const tradie = q.user.get(quote.tradie_id);
  send(tradie, 'quote_accepted', E.quoteAccepted(tradie, job, quote));
  for (const t of q.declined.all(job.id)) send(t, 'quote_declined', E.quoteDeclined(t, job));
}

function paymentHeld(jobId) {
  const job = q.job.get(jobId);
  const payment = q.payment.get(jobId);
  const quote = q.quote.get(payment.quote_id);
  const tradie = q.user.get(quote.tradie_id);
  const customer = q.user.get(job.customer_id);
  const business = businessOf(tradie.id);
  send(tradie, 'paid_to_tradie', E.paidToTradie(tradie, job, payment, payment.amount_cents - payment.fee_cents));
  send(customer, 'payment_receipt', E.paymentReceipt(customer, job, payment, business));
}

function paymentReleased(jobId, { askForReview = true } = {}) {
  const job = q.job.get(jobId);
  const payment = q.payment.get(jobId);
  const quote = q.quote.get(payment.quote_id);
  const tradie = q.user.get(quote.tradie_id);
  const customer = q.user.get(job.customer_id);
  send(tradie, 'released', E.releasedToTradie(tradie, job, payment, payment.amount_cents - payment.fee_cents));
  if (askForReview) send(customer, 'review_request', E.reviewRequest(customer, job, businessOf(tradie.id)));
}

// A message in a job conversation: email the other side (the customer, or the tradie business owner).
function newMessage(jobId, tradieId, fromSide, body) {
  const job = q.job.get(jobId);
  const recipient = q.user.get(fromSide === 'tradie' ? job.customer_id : tradieId);
  const fromName = fromSide === 'tradie' ? businessOf(tradieId) : q.user.get(job.customer_id).name;
  send(recipient, 'message', E.newMessage(recipient, job, fromName, body, `${config.siteUrl}/messages/${jobId}/${tradieId}`));
}

// The customer signed the job off during the hold after payment: the payout goes out on `due`.
function releaseRequested(jobId, due) {
  const job = q.job.get(jobId);
  const payment = q.payment.get(jobId);
  const quote = q.quote.get(payment.quote_id);
  const tradie = q.user.get(quote.tradie_id);
  const customer = q.user.get(job.customer_id);
  send(tradie, 'release_requested', E.releaseScheduled(tradie, job, payment, payment.amount_cents - payment.fee_cents, due));
  send(customer, 'review_request', E.reviewRequest(customer, job, businessOf(tradie.id)));
}

function refunded(jobId) {
  const job = q.job.get(jobId);
  const payment = q.payment.get(jobId);
  send(q.user.get(job.customer_id), 'refunded', E.refunded(null, job, payment));
  // The tradie was told "you're good to go" when it was paid, so they need to know it's off.
  const quote = payment && q.quote.get(payment.quote_id);
  const tradie = quote && q.user.get(quote.tradie_id);
  if (tradie) send(tradie, 'refunded_tradie', E.refundedTradie(tradie, job));
}

function tradieReviewed(tradieId, status) {
  const tradie = q.user.get(tradieId);
  const business = businessOf(tradieId);
  if (status === 'approved') send(tradie, 'tradie_approved', E.tradieApproved(tradie, business, q.profile.get(tradieId)));
  else send(tradie, 'tradie_rejected', E.tradieRejected(tradie, business, (q.profile.get(tradieId) || {}).reject_reason || ''));
}

function tradieSubmitted(tradieId) {
  const tradie = q.user.get(tradieId);
  const profile = q.profile.get(tradieId);
  for (const a of admins()) send(a, 'admin_new_tradie', E.newTradieForReview(a, tradie, profile));
}

// The Pro first look is over: everyone else who'd get the job hears now.
function jobOpened(jobId) {
  const job = q.job.get(jobId);
  if (!job || job.status !== 'open') return 0;
  const told = new Set(q.alertedIds.all(job.id).map((r) => r.tradie_id));
  const rest = matchingFor(job).filter((t) => !told.has(t.id));
  alertJob(rest, job, null);
  return rest.length;
}

// The customer paid to boost the job: every matching tradie who hasn't quoted hears again.
function jobBoosted(jobId) {
  const job = q.job.get(jobId);
  if (!job || job.status !== 'open') return 0;
  const quoted = new Set(q.quotedIds.all(job.id).map((r) => r.tradie_id));
  const list = matchingFor(job).filter((t) => !quoted.has(t.id));
  alertJob(list, job, 'boosted');
  return list.length;
}

function jobInvite(jobId, tradieId) {
  const job = q.job.get(jobId);
  const tradie = q.user.get(tradieId);
  if (job && tradie) send(tradie, 'job_invite', E.newJob(tradie, job, 'invite'));
}

function licenceAdded(tradieId, kind) {
  const tradie = q.user.get(tradieId);
  const profile = q.profile.get(tradieId);
  const licence = require('./licences').forTradie(tradieId).find((l) => l.kind === kind);
  if (!licence || licence.status !== 'pending') return;
  for (const a of admins()) send(a, 'admin_licence', E.licenceToCheck(a, tradie, profile ? profile.business_name : tradie.name, licence));
}

function licenceDecided(licenceId) {
  const licence = require('./licences').one(licenceId);
  const tradie = licence && q.user.get(licence.user_id);
  if (!tradie) return;
  if (licence.status === 'checked') {
    const trades = Object.entries(C.TRADE_LICENCES).filter(([, kinds]) => kinds.includes(licence.kind)).map(([t]) => C.tradeName[t]);
    send(tradie, 'licence_checked', E.licenceChecked(tradie, licence, trades));
  } else if (licence.status === 'rejected') {
    send(tradie, 'licence_rejected', E.licenceRejected(tradie, licence, licence.note));
  }
}

function disputeOpened(jobId) {
  const job = q.job.get(jobId);
  const payment = q.payment.get(jobId);
  for (const a of admins()) send(a, 'admin_dispute', E.disputeOpened(a, job, payment));
}

// Reviews: the reviewer confirms their email; admins check every review before it goes public.
function reviewConfirm(to, name, business, link) {
  send(to, 'review_confirm', E.reviewConfirm(name, business, link));
}

function reviewToCheck(business, rating, from, flagCount) {
  for (const a of admins()) send(a, 'review_to_check', E.reviewToCheck(a, business, rating, from, flagCount));
}

function outsideReviewApproved(reviewId) {
  const review = db.prepare('SELECT * FROM outside_reviews WHERE id = ?').get(reviewId);
  const tradie = q.user.get(review.tradie_id);
  send(tradie, 'review_received', E.outsideReviewApproved(tradie, review));
}

// A tradie asking why they were turned down. Replies go straight to them.
function supportQuestion(tradie, profile, question) {
  for (const a of admins()) send(a, 'support_question', { ...E.supportQuestion(a, tradie, profile, question), replyTo: tradie.email });
}

// Someone looks to be attacking the site (src/security.js decides when, and how often).
function securityAlert(text) {
  console.warn('Security alert:', text);
  for (const a of admins()) send(a, 'security_alert', E.securityAlert(a, text));
}

function adminAlert(text) {
  console.warn('Admin alert:', text);
  for (const a of admins()) send(a, 'admin_alert', E.adminAlert(a, text));
}

function teamInvite(invite, businessName, link) {
  send(invite.email, 'team_invite', E.teamInvite(invite, businessName, link));
}

function twoStepEmailCode(user, code) {
  send(user, 'twostep_code', E.twoStepEmailCode(user, code));
}

function twoStepOn(user) {
  send(user, 'twostep_on', E.twoStepOn(user));
}

function passwordReset(user, link) {
  send(user, 'password_reset', E.passwordReset(user, link));
}

function verifyEmail(user, link) {
  send(user, 'verify_email', E.verifyEmail(q.user.get(user.id) || user, link));
}

// A notification failing (bad data, a template bug) must never break the request that caused it.
function safe(fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      console.error(`Notification ${fn.name} failed:`, err);
    }
  };
}

module.exports = {
  ...Object.fromEntries(
    Object.entries({
      jobPosted, quoteReceived, jobClosed, reviewReceived, reviewConfirm, reviewToCheck, outsideReviewApproved, newSignup, quoteAccepted, paymentHeld, paymentReleased, releaseRequested, refunded, newMessage,
      tradieReviewed, tradieSubmitted, licenceAdded, jobOpened, jobBoosted, jobInvite, licenceDecided, disputeOpened, teamInvite, passwordReset, verifyEmail, adminAlert, supportQuestion, securityAlert, twoStepEmailCode, twoStepOn,
    }).map(([k, fn]) => [k, safe(fn)]),
  ),
  admins,
  businessOf,
  send,
};
