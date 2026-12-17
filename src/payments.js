// Money flow ("separate charges and transfers"):
//   1. Customer pays the accepted quote by card. Funds land in the platform's Stripe balance (status: held).
//   2. Customer confirms the job is done. We transfer the quote amount minus our fee to the tradie's
//      connected Stripe account (status: released). The fee stays with the platform. A payment is held
//      for a few days after it's made (longer for a tradie's first jobs) before it can go out, to
//      protect against stolen cards: a sign-off before then is recorded, and the payout goes out
//      automatically when the hold ends (releaseDue, run hourly).
//   3. If something goes wrong before release, an admin can refund the customer. Only the quote
//      amount goes back: the service fee (customer_fee_cents) is kept, since our part of the job was done.
//
// Without STRIPE_SECRET_KEY (local development only) payments are simulated so the flow can be tested.

const config = require('./config');
const db = require('./db');
const { feeFor, customerFeeFor } = require('./helpers');
const notify = require('./notify');

let stripe = config.paymentsEnabled ? require('stripe')(config.stripeSecretKey) : null;
const simulated = !stripe && !config.isProd;

const q = {
  paymentForJob: db.prepare('SELECT * FROM payments WHERE job_id = ?'),
  paymentById: db.prepare('SELECT * FROM payments WHERE id = ?'),
  insertPayment: db.prepare(
    'INSERT INTO payments (job_id, quote_id, amount_cents, fee_cents, customer_fee_cents) VALUES (?, ?, ?, ?, ?)',
  ),
  setSession: db.prepare('UPDATE payments SET stripe_session_id = ? WHERE id = ?'),
  markHeld: db.prepare(`
    UPDATE payments SET status = 'held', paid_at = datetime('now'),
      stripe_payment_intent = ?, stripe_charge_id = ?
    WHERE id = ? AND status = 'pending'`),
  markReleased: db.prepare(`
    UPDATE payments SET status = 'released', released_at = datetime('now'), transfer_id = ?, pending_action = NULL, pending_action_at = NULL
    WHERE id = ? AND status = 'held' AND disputed = 0 AND COALESCE(refunded_cents, 0) = 0`),
  markRefunded: db.prepare(`
    UPDATE payments SET status = 'refunded', refunded_cents = ?, pending_action = NULL, pending_action_at = NULL
    WHERE id = ? AND status = 'held'`),
  startAction: db.prepare(`
    UPDATE payments SET pending_action = ?, pending_action_at = datetime('now') WHERE id = ? AND status = 'held'`),
  clearAction: db.prepare('UPDATE payments SET pending_action = NULL, pending_action_at = NULL WHERE id = ?'),
  // Started long enough ago that Stripe would show it by now if it had gone through.
  actionIsOld: db.prepare("SELECT 1 FROM payments WHERE id = ? AND pending_action_at < datetime('now', '-2 minutes')"),
  jobPaid: db.prepare(`UPDATE jobs SET status = 'paid' WHERE id = ? AND status = 'awarded'`),
  jobCompleted: db.prepare(`UPDATE jobs SET status = 'completed' WHERE id = ? AND status = 'paid'`),
  jobCancelled: db.prepare(`UPDATE jobs SET status = 'cancelled' WHERE id = ?`),
  // Paid jobs a tradie has already been paid out for, to tell a new tradie from an established one.
  releasedFor: db.prepare(`
    SELECT COUNT(*) AS n FROM payments p JOIN quotes qt ON qt.id = p.quote_id WHERE qt.tradie_id = ? AND p.status = 'released'`),
  tradieFor: db.prepare('SELECT qt.tradie_id FROM payments p JOIN quotes qt ON qt.id = p.quote_id WHERE p.id = ?'),
  requestRelease: db.prepare(`
    UPDATE payments SET release_requested_at = datetime('now') WHERE id = ? AND status = 'held' AND release_requested_at IS NULL`),
  waitingRelease: db.prepare(`SELECT * FROM payments WHERE status = 'held' AND release_requested_at IS NOT NULL`),
  profile: db.prepare('SELECT * FROM tradie_profiles WHERE user_id = ?'),
  blockedOnce: db.prepare("INSERT OR IGNORE INTO reminders_sent (kind, ref_id) VALUES ('release_blocked', ?)"),
  setStripeAccount: db.prepare('UPDATE tradie_profiles SET stripe_account_id = ? WHERE user_id = ?'),
  setPayouts: db.prepare('UPDATE tradie_profiles SET payouts_enabled = ? WHERE user_id = ?'),
};

// ---- Tradie payouts (Stripe Connect Express) ----

// Double-clicking "Set up payouts" sends two requests. Each would make its own Stripe account and the
// last one saved would win, leaving the tradie finishing set-up on an account we don't use.
const onboarding = new Map();
function onboardingLink(user, profile) {
  if (onboarding.has(user.id)) return onboarding.get(user.id);
  const started = doOnboardingLink(user, profile).finally(() => onboarding.delete(user.id));
  onboarding.set(user.id, started);
  return started;
}

async function doOnboardingLink(user, profile) {
  profile = q.profile.get(user.id) || profile;
  if (!stripe) {
    if (!simulated) throw new Error('Payments are not configured');
    q.setStripeAccount.run('acct_simulated_' + user.id, user.id);
    q.setPayouts.run(1, user.id);
    return '/dashboard/payouts?done=1';
  }

  let accountId = profile.stripe_account_id;
  if (!accountId) {
    const account = await stripe.accounts.create({
      type: 'express',
      country: 'AU',
      email: user.email,
      capabilities: { transfers: { requested: true } },
      business_profile: {
        name: profile.business_name,
        product_description: 'Building, repair and maintenance work in Western Australia',
      },
      metadata: { user_id: String(user.id) },
    }, { idempotencyKey: `acct-${user.id}` });
    accountId = account.id;
    q.setStripeAccount.run(accountId, user.id);
  }

  const link = await stripe.accountLinks.create({
    account: accountId,
    type: 'account_onboarding',
    refresh_url: `${config.siteUrl}/dashboard/payouts/start`,
    return_url: `${config.siteUrl}/dashboard/payouts?done=1`,
  });
  return link.url;
}

async function refreshPayoutStatus(user, profile) {
  if (!stripe || !profile.stripe_account_id) return Boolean(profile.payouts_enabled);
  const account = await stripe.accounts.retrieve(profile.stripe_account_id);
  const ready = account.payouts_enabled && account.capabilities?.transfers === 'active';
  q.setPayouts.run(ready ? 1 : 0, user.id);
  return ready;
}

async function payoutDashboardLink(profile) {
  if (!stripe || !profile.stripe_account_id) return null;
  const link = await stripe.accounts.createLoginLink(profile.stripe_account_id);
  return link.url;
}

// ---- Customer payment ----

// A double-clicked Pay button sends two requests at once. Both would find no open checkout page and
// make one each, and the customer could pay twice, so the second waits for the first and gets its page.
const checkingOut = new Map();
function startCheckout(job, quote, customer) {
  if (checkingOut.has(job.id)) return checkingOut.get(job.id);
  const started = doStartCheckout(job, quote, customer).finally(() => checkingOut.delete(job.id));
  checkingOut.set(job.id, started);
  return started;
}

async function doStartCheckout(job, quote, customer) {
  let payment = q.paymentForJob.get(job.id);
  if (!payment) {
    const info = q.insertPayment.run(
      job.id, quote.id, quote.amount_cents, feeFor(quote.amount_cents), customerFeeFor(quote.amount_cents),
    );
    payment = q.paymentById.get(info.lastInsertRowid);
  }
  if (payment.status !== 'pending') throw new Error('This job has already been paid');

  // Reuse the checkout page already made for this job while it's still open, so two tabs (or two
  // people on the same account) can't end up paying twice. A finished one is confirmed instead.
  if (stripe && payment.stripe_session_id) {
    const existing = await stripe.checkout.sessions.retrieve(payment.stripe_session_id);
    if (existing.status === 'open' && existing.amount_total === payment.amount_cents + payment.customer_fee_cents) return existing.url;
    if (existing.status === 'complete') {
      // A finished page whose payment then failed (a bank debit that bounced) doesn't count: make a
      // new one. One still going through does, so it can't be paid twice.
      const pi = existing.payment_status === 'paid' ? null : await stripe.paymentIntents.retrieve(existing.payment_intent);
      if (!pi || !['requires_payment_method', 'canceled'].includes(pi.status)) {
        await confirmCheckoutSession(existing);
        return `/jobs/${job.id}?paid=1`;
      }
    }
    if (existing.status === 'open') await stripe.checkout.sessions.expire(existing.id);
  }

  if (!stripe) {
    if (!simulated) throw new Error('Payments are not configured');
    markHeld(payment.id, 'pi_simulated', 'ch_simulated');
    return `/jobs/${job.id}?paid=1`;
  }

  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    // Cards only. Bank debits take days to clear and can fail after the page is finished, which the
    // site (and the "pay by card" wording) doesn't allow for.
    allowed_payment_method_types: ['card'],
    customer_email: customer.email,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'aud',
          unit_amount: quote.amount_cents,
          product_data: { name: `Job #${job.id}: ${job.title}`.slice(0, 250) },
        },
      },
      ...(payment.customer_fee_cents
        ? [{
            quantity: 1,
            price_data: {
              currency: 'aud',
              unit_amount: payment.customer_fee_cents,
              product_data: { name: 'Tradebench service fee', description: 'Holding your payment until the job is done, checked tradies, and help if something goes wrong' },
            },
          }]
        : []),
    ],
    payment_intent_data: {
      transfer_group: `job_${job.id}`,
      metadata: { job_id: String(job.id), payment_id: String(payment.id) },
    },
    metadata: { job_id: String(job.id), payment_id: String(payment.id) },
    success_url: `${config.siteUrl}/jobs/${job.id}/paid?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.siteUrl}/jobs/${job.id}`,
  });
  q.setSession.run(session.id, payment.id);
  return session.url;
}

function markHeld(paymentId, paymentIntent, chargeId) {
  const payment = q.paymentById.get(paymentId);
  if (!payment) return false;
  const changed = q.markHeld.run(paymentIntent, chargeId, paymentId).changes > 0;
  if (!changed) return false;
  if (q.jobPaid.run(payment.job_id).changes) {
    notify.paymentHeld(payment.job_id);
  } else {
    // Paid for a job that isn't waiting for payment any more (it was cancelled while the
    // checkout page was open). Send the money straight back and tell the admin.
    // The customer did nothing wrong, so this one goes back in full, fee included.
    refund(q.paymentById.get(paymentId), { full: true }).catch((err) => console.error(`Auto-refund of payment ${paymentId} failed:`, err));
    notify.adminAlert(`Payment ${paymentId} came in for job ${payment.job_id} after it was closed, so it was refunded in full automatically. Check it went through in Stripe.`);
  }
  return true;
}

// Close a checkout page that hasn't been paid yet.
async function expireCheckout(payment) {
  if (!stripe || !payment || payment.status !== 'pending' || !payment.stripe_session_id) return;
  const s = await stripe.checkout.sessions.retrieve(payment.stripe_session_id);
  if (s.status === 'open') await stripe.checkout.sessions.expire(s.id);
}

// Called from both the webhook and the success redirect, so it must be idempotent.
async function confirmCheckoutSession(sessionOrId) {
  if (!stripe) return false;
  const session =
    typeof sessionOrId === 'string'
      ? await stripe.checkout.sessions.retrieve(sessionOrId)
      : sessionOrId;
  // Pro memberships and boosts have their own records (src/pro.js).
  if (['pro', 'boost'].includes(session.metadata?.kind)) return Boolean(await require('./pro').confirmSession(session));
  if (session.payment_status !== 'paid') return false;

  const paymentId = Number(session.metadata?.payment_id);
  const payment = q.paymentById.get(paymentId);
  if (!payment) return false;
  // Any session we made for this payment counts, as long as it's for the right amount.
  if (session.amount_total !== payment.amount_cents + payment.customer_fee_cents) {
    notify.adminAlert(`Checkout ${session.id} for payment ${paymentId} was for ${session.amount_total} cents, not the expected amount. Check it in Stripe.`);
    return false;
  }

  const pi = await stripe.paymentIntents.retrieve(session.payment_intent, { expand: ['latest_charge'] });
  const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  const chargeId = charge ? charge.id : pi.latest_charge;
  // A refund or dispute can reach us before the payment itself is confirmed (a late webhook retry);
  // those events found no payment then. Go by the charge as it is now.
  if (charge && payment.status === 'pending' && (charge.amount_refunded || 0) >= payment.amount_cents) {
    notify.adminAlert(`Checkout ${session.id} for payment ${paymentId} (job ${payment.job_id}) was paid, but the charge had already been refunded in Stripe, so it wasn't marked paid. Check it in Stripe.`);
    return false;
  }
  if (markHeld(paymentId, pi.id, chargeId)) {
    if (charge && charge.disputed) disputeOpened({ charge: charge.id, payment_intent: pi.id });
    if (charge && charge.amount_refunded > 0) refundedInStripe(charge);
    return true;
  }
  // Read it again: another confirmation may have marked it paid while we waited on Stripe.
  const now = q.paymentById.get(paymentId);
  if (now.stripe_payment_intent && now.stripe_payment_intent !== pi.id) await refundDuplicate(now, pi, session);
  return false;
}

// A second payment for a job that's already paid. It's our side's doing, so all of it goes back,
// service fee included.
async function refundDuplicate(payment, pi, session) {
  await stripe.refunds.create(
    { payment_intent: pi.id, amount: session.amount_total },
    { idempotencyKey: `dup-refund-${pi.id}` },
  );
  notify.adminAlert(`A second payment (${pi.id}) came in for job ${payment.job_id}, which was already paid. It was refunded in full automatically.`);
}

// ---- Release / refund ----

// Only one money action per payment at a time. Release and refund each await Stripe, so without
// this a release and a refund clicked at the same moment could both go through. One server runs
// the site, so an in-memory lock is enough.
const busy = new Set();
async function exclusive(paymentId, fn) {
  if (busy.has(paymentId)) throw new Error('That payment is already being processed. Refresh in a moment.');
  busy.add(paymentId);
  try {
    return await fn();
  } finally {
    busy.delete(paymentId);
  }
}

async function release(payment, tradieProfile) {
  return exclusive(payment.id, () => doRelease(q.paymentById.get(payment.id), tradieProfile));
}

// `full` also gives back the service fee, for refunds that are our side's doing.
async function refund(payment, { full = false } = {}) {
  return exclusive(payment.id, () => doRefund(q.paymentById.get(payment.id), full));
}

// A release or refund is written down before it's sent to Stripe. If Stripe's answer never arrives
// (a timeout, a dropped connection) the money may or may not have moved, so the next release or
// refund of that payment first asks Stripe what happened, instead of doing the opposite on top.
async function transferFor(payment) {
  const list = await stripe.transfers.list({ transfer_group: `job_${payment.job_id}`, limit: 20 });
  return list.data.find((t) => t.metadata?.payment_id === String(payment.id) && !t.reversed) || null;
}

async function refundedSoFar(payment) {
  const list = await stripe.refunds.list({ payment_intent: payment.stripe_payment_intent, limit: 20 });
  return list.data.filter((r) => r.status === 'succeeded' || r.status === 'pending').reduce((sum, r) => sum + r.amount, 0);
}

// `fresh`: the transfer was made just now by this release, so we can still take it back.
async function finishRelease(payment, transferId, { fresh = false } = {}) {
  if (q.markReleased.run(transferId, payment.id).changes) {
    q.jobCompleted.run(payment.job_id);
    // A sign-off that waited out the hold already asked the customer for a review.
    notify.paymentReleased(payment.job_id, { askForReview: !payment.release_requested_at });
    return;
  }
  // A refund or card dispute arrived from Stripe while the transfer was going through.
  const now = q.paymentById.get(payment.id);
  if (!now || now.status === 'released' || !stripe || !transferId || String(transferId).endsWith('simulated')) return;
  let reversed = false;
  if (fresh) {
    try {
      await stripe.transfers.createReversal(transferId, {}, { idempotencyKey: `reverse-${transferId}` });
      reversed = true;
    } catch (err) {
      console.error(`Reversing transfer ${transferId} failed:`, err);
    }
  }
  notify.adminAlert(`Payment ${payment.id} (job ${payment.job_id}) was paid out to the tradie (transfer ${transferId}) at the same moment it was ${now.disputed ? 'disputed by the card holder' : 'refunded in Stripe'}. ${reversed ? 'The transfer has been reversed automatically; check it in Stripe.' : 'Reverse the transfer to the tradie in Stripe.'}`);
  throw new Error(`This payment was ${now.disputed ? 'disputed' : 'refunded'} while it was being released, so it wasn't paid out. We've been told and will sort it out.`);
}

// ---- The hold after payment ----

function holdDays(payment) {
  const tradieId = q.tradieFor.get(payment.id).tradie_id;
  const established = q.releasedFor.get(tradieId).n >= config.newTradieJobs;
  return established ? config.releaseHoldDays : Math.max(config.releaseHoldDays, config.newTradieHoldDays);
}

// When this payment can go out to the tradie (a Date).
function releaseDueAt(payment) {
  const paid = new Date(`${String(payment.paid_at).replace(' ', 'T')}Z`);
  return new Date(paid.getTime() + holdDays(payment) * 24 * 60 * 60 * 1000);
}

// The customer has signed off but the hold isn't over: record it. The job counts as signed off (so they
// can review it) and the payout goes out when the hold ends. Returns the due date, or null if there
// was nothing to record.
function requestRelease(payment) {
  if (!q.requestRelease.run(payment.id).changes) return null;
  q.jobCompleted.run(payment.job_id);
  const due = releaseDueAt(payment);
  notify.releaseRequested(payment.job_id, due);
  return due;
}

// Hourly: pay out sign-offs whose hold has ended. Anything that stops one (a dispute, the tradie's
// payouts or approval, a Stripe error) is told to the admin once; the payment stays held.
async function releaseDue(now = new Date()) {
  let released = 0;
  for (const payment of q.waitingRelease.all()) {
    if (releaseDueAt(payment) > now || payment.disputed) continue;
    const tradieId = q.tradieFor.get(payment.id).tradie_id;
    const profile = q.profile.get(tradieId);
    let problem = null;
    if (!profile || profile.status === 'rejected') problem = 'the tradie is no longer approved';
    else if (!profile.stripe_account_id || !profile.payouts_enabled) problem = "the tradie hasn't finished setting up payouts";
    if (!problem) {
      try {
        await release(payment, profile);
        released += 1;
        continue;
      } catch (err) {
        problem = err.message;
      }
    }
    if (q.blockedOnce.run(payment.id).changes) {
      notify.adminAlert(`Payment ${payment.id} (job ${payment.job_id}) was signed off by the customer and its hold is over, but it can't be paid out: ${problem}. It's still held. It'll go out automatically once that's sorted, or release or refund it from /admin.`);
    }
  }
  return released;
}

function finishRefund(payment, amount) {
  if (q.markRefunded.run(amount, payment.id).changes) {
    q.jobCancelled.run(payment.job_id);
    notify.refunded(payment.job_id);
  }
}

// The other action was started and not confirmed. Returns once it's known not to have happened;
// throws if it did happen (after recording it) or if it's too soon to tell.
async function checkOtherAction(payment, wanted) {
  if (!stripe || !payment.pending_action || payment.pending_action === wanted) return;
  if (payment.pending_action === 'release') {
    const transfer = await transferFor(payment);
    if (transfer) {
      await finishRelease(payment, transfer.id);
      throw new Error('This payment has already been paid out to the tradie, so it can no longer be refunded here.');
    }
  } else {
    const back = await refundedSoFar(payment);
    if (back >= payment.amount_cents) {
      finishRefund(payment, back);
      throw new Error('This payment has already been refunded, so it can no longer be released.');
    }
  }
  if (!q.actionIsOld.get(payment.id)) {
    throw new Error(`A ${payment.pending_action} of this payment was started a moment ago and Stripe hasn't confirmed it yet. Try again in a few minutes.`);
  }
  q.clearAction.run(payment.id);
}

function failedAtStripe(payment, action, err) {
  notify.adminAlert(`The ${action} of payment ${payment.id} (job ${payment.job_id}) got an error from Stripe: ${err.message}. It may or may not have gone through. It's blocked from the opposite action until Stripe is checked; trying the ${action} again is safe.`);
}

async function doRelease(payment, tradieProfile) {
  if (payment.status !== 'held') throw new Error('Nothing to release');
  if (payment.disputed) throw new Error('This payment is under a card dispute and cannot be released until that is resolved');
  // Part of it went back to the customer in Stripe. Paying the tradie the full amount on top would
  // come out of the platform's pocket, so it waits for an admin to sort it out.
  if (payment.refunded_cents > 0) throw new Error('Part of this payment was refunded in Stripe, so it cannot be released. An admin needs to sort it out with the customer and tradie.');
  const payout = payment.amount_cents - payment.fee_cents;

  if (!stripe) return finishRelease(payment, 'tr_simulated');
  if (!tradieProfile.stripe_account_id) throw new Error('The tradie has not set up payouts yet');
  await checkOtherAction(payment, 'release');
  // A retry after an unconfirmed release: it may have gone through after all.
  const earlier = payment.pending_action === 'release' && (await transferFor(payment));
  if (earlier) return finishRelease(payment, earlier.id);

  q.startAction.run('release', payment.id);
  let transfer;
  try {
    transfer = await stripe.transfers.create(
      {
        amount: payout,
        currency: 'aud',
        destination: tradieProfile.stripe_account_id,
        transfer_group: `job_${payment.job_id}`,
        source_transaction: payment.stripe_charge_id,
        metadata: { job_id: String(payment.job_id), payment_id: String(payment.id) },
      },
      { idempotencyKey: `release-${payment.id}` },
    );
  } catch (err) {
    failedAtStripe(payment, 'release', err);
    throw err;
  }
  await finishRelease(payment, transfer.id, { fresh: true });
}

async function doRefund(payment, full = false) {
  if (payment.status !== 'held') throw new Error('Only held payments can be refunded');
  const amount = payment.amount_cents + (full ? payment.customer_fee_cents : 0);
  if (!stripe) return finishRefund(payment, amount);
  await checkOtherAction(payment, 'refund');
  // After a part refund in Stripe, or a retry after an unconfirmed one, only the rest is still to go back.
  const already = payment.pending_action === 'refund' ? await refundedSoFar(payment) : payment.refunded_cents || 0;
  const remaining = amount - already;
  if (remaining > 0) {
    q.startAction.run('refund', payment.id);
    try {
      await stripe.refunds.create(
        { payment_intent: payment.stripe_payment_intent, amount: remaining },
        { idempotencyKey: `refund-${payment.id}-${remaining}` },
      );
    } catch (err) {
      failedAtStripe(payment, 'refund', err);
      throw err;
    }
  }
  finishRefund(payment, amount);
}

// ---- Things that happen in Stripe rather than on our site ----

const byCharge = db.prepare('SELECT * FROM payments WHERE stripe_charge_id = ? OR stripe_payment_intent = ?');

function paymentForStripe(chargeId, paymentIntent) {
  return byCharge.get(chargeId || '', paymentIntent || '') || null;
}

function disputeOpened(dispute) {
  const payment = paymentForStripe(dispute.charge, dispute.payment_intent);
  if (!payment) return;
  db.prepare('UPDATE payments SET disputed = 1 WHERE id = ?').run(payment.id);
  notify.disputeOpened(payment.job_id);
}

function disputeClosed(dispute) {
  const payment = paymentForStripe(dispute.charge, dispute.payment_intent);
  if (!payment) return;
  // Won, or an inquiry the bank closed without a chargeback: no money was taken, so it can go out again.
  if (['won', 'warning_closed'].includes(dispute.status)) {
    db.prepare('UPDATE payments SET disputed = 0 WHERE id = ?').run(payment.id);
    notify.adminAlert(`The card ${dispute.status === 'won' ? 'dispute' : 'inquiry'} on payment ${payment.id} (job ${payment.job_id}) closed in our favour (${dispute.status}). Nothing was taken back, and it can be released as normal.`);
  }
  // Lost: the bank has already taken the money back. It stays blocked from release, and if it was
  // already paid out, the tradie's transfer needs reversing in Stripe.
  else notify.adminAlert(`The card dispute on payment ${payment.id} (job ${payment.job_id}) closed as "${dispute.status}". The customer's bank has taken the money back. ${payment.status === 'released' ? 'It was already paid out, so reverse the transfer to the tradie in Stripe.' : "Don't release or refund it; mark the job sorted with the customer and tradie."}`);
}

// A refund made straight from the Stripe dashboard instead of our admin page. Refunds here leave
// the service fee behind, so Stripe doesn't call the charge "refunded": go by the amount instead.
function refundedInStripe(charge) {
  const payment = paymentForStripe(charge.id, charge.payment_intent);
  if (!payment || payment.status !== 'held') return;
  const back = charge.amount_refunded || 0;
  if (back >= payment.amount_cents) {
    finishRefund(payment, back);
  } else if (back > 0) {
    db.prepare("UPDATE payments SET refunded_cents = ? WHERE id = ? AND status = 'held'").run(back, payment.id);
    notify.adminAlert(`${back} cents of payment ${payment.id} (job ${payment.job_id}) was refunded in Stripe, but not the whole quote. It's blocked from release until you sort it out: refund the rest from /admin, or settle it with the customer and tradie in Stripe.`);
  }
}

// Events come from two Stripe endpoints (our account, and tradies' connected accounts), each with its own secret.
function constructWebhookEvent(rawBody, signature) {
  const secrets = [config.stripeWebhookSecret, config.stripeConnectWebhookSecret].filter(Boolean);
  let lastError;
  for (const secret of secrets) {
    try {
      return stripe.webhooks.constructEvent(rawBody, signature, secret);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

module.exports = {
  get stripe() {
    return stripe;
  },
  // Tests swap in a stand-in for Stripe's API.
  useStripe(client) {
    stripe = client;
  },
  simulated,
  available: Boolean(stripe) || simulated,
  onboardingLink,
  refreshPayoutStatus,
  payoutDashboardLink,
  startCheckout,
  confirmCheckoutSession,
  release,
  refund,
  releaseDueAt,
  requestRelease,
  releaseDue,
  constructWebhookEvent,
  expireCheckout,
  disputeOpened,
  disputeClosed,
  refundedInStripe,
  paymentForJob: (jobId) => q.paymentForJob.get(jobId),
};
