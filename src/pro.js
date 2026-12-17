// Ways Tradebench earns beyond the fee on each job:
//   Pro: a monthly membership for tradies (Stripe subscription). Pro members get a first look at
//     bigger jobs (config.earlyAccessHours before anyone else can see or quote), are shown first
//     to customers with a "Featured" label, and can be invited by customers to quote.
//   Boost: a one-off payment by a customer. Their job is pinned to the top of the job lists for
//     config.boostDays and every matching tradie who hasn't quoted is alerted again.
// Paid placement is always labelled (Featured / Boosted) so nobody is misled about why it's first.
// Without Stripe (local development and tests) both are simulated.

const config = require('./config');
const db = require('./db');
const notify = require('./notify');

const payments = () => require('./payments');
const stripe = () => payments().stripe;
const simulated = () => !stripe() && !config.isProd;

// Bigger jobs: what Pro members get first.
const BIG_BUDGETS = new Set(['2k-10k', '10k-50k', 'over-50k']);
const isBigJob = (job) => BIG_BUDGETS.has(job.budget) || job.sector === 'mining';

// A day's grace after the paid-up date, so a renewal that takes a few hours to go through doesn't
// switch Pro off in between.
const GRACE = "datetime('now', '-1 day')";
const proSql = (alias = 'p') => `(${alias}.pro_until IS NOT NULL AND ${alias}.pro_until > ${GRACE})`;

const q = {
  profile: db.prepare('SELECT * FROM tradie_profiles WHERE user_id = ?'),
  isPro: db.prepare(`SELECT 1 FROM tradie_profiles p WHERE p.user_id = ? AND ${proSql()}`),
  insert: db.prepare('INSERT INTO purchases (user_id, kind, job_id, amount_cents) VALUES (?, ?, ?, ?)'),
  purchase: db.prepare('SELECT * FROM purchases WHERE id = ?'),
  setSession: db.prepare('UPDATE purchases SET stripe_session_id = ? WHERE id = ?'),
  markPaid: db.prepare("UPDATE purchases SET status = 'paid', paid_at = datetime('now'), stripe_ref = ? WHERE id = ? AND status = 'pending'"),
  setPro: db.prepare('UPDATE tradie_profiles SET pro_until = ?, pro_sub_id = ?, pro_cancelling = ? WHERE user_id = ?'),
  setCancelling: db.prepare('UPDATE tradie_profiles SET pro_cancelling = ? WHERE user_id = ?'),
  endPro: db.prepare('UPDATE tradie_profiles SET pro_sub_id = NULL, pro_cancelling = 0 WHERE user_id = ?'),
  bySub: db.prepare('SELECT * FROM tradie_profiles WHERE pro_sub_id = ?'),
  // Memberships whose paid-up date has come (or is about to): ask Stripe whether they renewed.
  dueSync: db.prepare("SELECT * FROM tradie_profiles WHERE pro_sub_id IS NOT NULL AND pro_sub_id != 'sub_simulated' AND (pro_until IS NULL OR pro_until < datetime('now', '+1 hour'))"),
  boost: db.prepare("UPDATE jobs SET boosted_until = datetime('now', ?), early_until = NULL WHERE id = ?"),
  earlyDone: db.prepare("SELECT id FROM jobs WHERE early_until IS NOT NULL AND early_until <= datetime('now')"),
  clearEarly: db.prepare('UPDATE jobs SET early_until = NULL WHERE id = ? AND early_until IS NOT NULL'),
  invited: db.prepare('SELECT 1 FROM job_alerts WHERE job_id = ? AND tradie_id = ? AND invited = 1'),
  pendingBoost: db.prepare("SELECT * FROM purchases WHERE kind = 'boost' AND job_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1"),
};

const proOn = () => config.proMonthlyCents > 0;
const boostOn = () => config.boostCents > 0;

// Takes a profile row, a user row with pro_until, or a user id.
function isPro(who) {
  if (!proOn() || !who) return false;
  if (typeof who === 'number') return Boolean(q.isPro.get(who));
  if (!who.pro_until) return false;
  return new Date(who.pro_until.replace(' ', 'T') + 'Z').getTime() > Date.now() - 24 * 60 * 60 * 1000;
}

const firstLookApplies = (job) => proOn() && config.earlyAccessHours > 0 && isBigJob(job) && !isBoosted(job);

const isBoosted = (job) => Boolean(job.boosted_until) && new Date(job.boosted_until.replace(' ', 'T') + 'Z').getTime() > Date.now();

// Minutes until a job in its Pro first look opens to this tradie (0 = they can see and quote now).
function firstLookMinutes(job, userId) {
  if (!job.early_until) return 0;
  const left = Math.ceil((new Date(job.early_until.replace(' ', 'T') + 'Z').getTime() - Date.now()) / 60000);
  if (left <= 0 || isPro(userId) || q.invited.get(job.id, userId)) return 0;
  return left;
}

const waitText = (mins) => (!mins ? '' : mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${mins % 60} min`);

// ---- Checkout ----

async function checkout({ user, kind, jobId = null, amount, lineName, lineDescription, recurring, successPath, cancelPath }) {
  const id = Number(q.insert.run(user.id, kind, jobId, amount).lastInsertRowid);
  if (!stripe()) {
    if (!simulated()) throw new Error('Payments are not configured');
    await paid(q.purchase.get(id), { ref: 'simulated', subscriptionId: kind === 'pro' ? 'sub_simulated' : null });
    return successPath;
  }
  const metadata = { kind, purchase_id: String(id), user_id: String(user.id), ...(jobId ? { job_id: String(jobId) } : {}) };
  const session = await stripe().checkout.sessions.create({
    mode: recurring ? 'subscription' : 'payment',
    allowed_payment_method_types: ['card'],
    customer_email: user.email,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'aud',
        unit_amount: amount,
        ...(recurring ? { recurring: { interval: 'month' } } : {}),
        product_data: { name: lineName, description: lineDescription },
      },
    }],
    metadata,
    ...(recurring ? { subscription_data: { metadata } } : { payment_intent_data: { metadata } }),
    success_url: `${config.siteUrl}/pay/done?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.siteUrl}${cancelPath}`,
  });
  q.setSession.run(session.id, id);
  return session.url;
}

function startPro(user) {
  return checkout({
    user, kind: 'pro', amount: config.proMonthlyCents, recurring: true,
    lineName: 'Tradebench Pro',
    lineDescription: 'First look at bigger jobs, shown first to customers, and invites to quote. Monthly, cancel any time.',
    successPath: '/dashboard/pro?joined=1', cancelPath: '/dashboard/pro',
  });
}

function startBoost(user, job) {
  return checkout({
    user, kind: 'boost', jobId: job.id, amount: config.boostCents, recurring: false,
    lineName: `Boost job #${job.id}: ${job.title}`.slice(0, 250),
    lineDescription: `Pinned to the top of the job board for ${config.boostDays} days, and tradies are alerted again.`,
    successPath: `/jobs/${job.id}?boosted=1`, cancelPath: `/jobs/${job.id}`,
  });
}

// Where to send someone once a purchase is paid.
const doneUrl = (p) => (p.kind === 'pro' ? '/dashboard/pro?joined=1' : `/jobs/${p.job_id}?boosted=1`);

// The paid-up date of a subscription. Newer Stripe API versions keep it on the item.
function periodEnd(sub) {
  const secs = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end;
  return secs ? new Date(secs * 1000).toISOString().slice(0, 19).replace('T', ' ') : null;
}

// Both the webhook and the return from checkout call this, so it must be safe to run twice.
async function paid(purchase, { ref, subscriptionId = null, sub = null }) {
  if (!purchase) return false;
  const first = q.markPaid.run(ref, purchase.id).changes > 0;
  if (purchase.kind === 'pro') {
    const until = sub ? periodEnd(sub) : new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
    q.setPro.run(until, subscriptionId, 0, purchase.user_id);
  } else if (first && purchase.kind === 'boost') {
    q.boost.run(`+${config.boostDays} days`, purchase.job_id);
    notify.jobBoosted(purchase.job_id);
  }
  return first;
}

// A finished Stripe checkout page for a Pro membership or a boost. Returns the purchase, or null if
// the session isn't one of ours (or isn't paid).
async function confirmSession(session) {
  const purchase = q.purchase.get(Number(session.metadata?.purchase_id));
  if (!purchase || purchase.stripe_session_id !== session.id) return null;
  if (session.payment_status !== 'paid' && session.status !== 'complete') return null;
  if (purchase.kind === 'pro') {
    if (!session.subscription) return null;
    const sub = typeof session.subscription === 'string' ? await stripe().subscriptions.retrieve(session.subscription) : session.subscription;
    if (!['active', 'trialing'].includes(sub.status)) return null;
    await paid(purchase, { ref: sub.id, subscriptionId: sub.id, sub });
  } else {
    if (session.payment_status !== 'paid' || session.amount_total !== purchase.amount_cents) {
      notify.adminAlert(`Boost checkout ${session.id} for purchase ${purchase.id} wasn't the expected amount. Check it in Stripe.`);
      return null;
    }
    await paid(purchase, { ref: session.payment_intent });
  }
  return purchase;
}

// ---- Membership upkeep ----

function applySubscription(sub) {
  const profile = q.bySub.get(sub.id);
  if (!profile) return;
  if (['active', 'trialing', 'past_due'].includes(sub.status)) {
    // past_due: Stripe is retrying the card. Keep the paid-up date; Pro ends after the grace day if it never goes through.
    const until = sub.status === 'past_due' ? profile.pro_until : periodEnd(sub);
    q.setPro.run(until, sub.id, sub.cancel_at_period_end ? 1 : 0, profile.user_id);
  } else {
    q.endPro.run(profile.user_id);
  }
}

// Hourly: memberships due to renew, checked with Stripe (works without extra webhook events).
async function syncSubscriptions() {
  if (!stripe()) return 0;
  let n = 0;
  for (const p of q.dueSync.all()) {
    try {
      applySubscription(await stripe().subscriptions.retrieve(p.pro_sub_id));
      n++;
    } catch (err) {
      console.error(`Checking Pro membership for tradie ${p.user_id} failed:`, err.message);
    }
  }
  return n;
}

async function setCancel(userId, cancel) {
  const p = q.profile.get(userId);
  if (!p || !p.pro_sub_id) return false;
  if (p.pro_sub_id !== 'sub_simulated') await stripe().subscriptions.update(p.pro_sub_id, { cancel_at_period_end: cancel });
  q.setCancelling.run(cancel ? 1 : 0, userId);
  if (p.pro_sub_id === 'sub_simulated' && cancel) q.endPro.run(userId);
  return true;
}

// Every few minutes: bigger jobs whose Pro first look is over go out to everyone else.
function openEarlyJobs() {
  let n = 0;
  for (const { id } of q.earlyDone.all()) {
    if (q.clearEarly.run(id).changes) n += notify.jobOpened(id) || 0;
  }
  return n;
}

function start() {
  const tick = () => {
    try {
      openEarlyJobs();
    } catch (err) {
      console.error('Opening first-look jobs failed:', err);
    }
  };
  const every = setInterval(tick, 5 * 60 * 1000);
  every.unref();
}

// The first few approved tradies get Pro free for a while, to give early tradies a reason to join.
// Given once, on approval, and only if they don't already have Pro running.
const founding = {
  used: db.prepare('SELECT COUNT(*) AS n FROM tradie_profiles WHERE founding_pro_at IS NOT NULL'),
  give: db.prepare(`UPDATE tradie_profiles SET founding_pro_at = datetime('now'),
    pro_until = datetime('now', '+' || ? || ' days') WHERE user_id = ? AND founding_pro_at IS NULL
    AND (pro_until IS NULL OR pro_until < datetime('now'))`),
};
const foundingLeft = () => Math.max(0, config.foundingTradies - founding.used.get().n);
function foundingPerk(userId) {
  if (!config.foundingProDays || foundingLeft() <= 0) return false;
  return founding.give.run(config.foundingProDays, userId).changes > 0;
}

module.exports = {
  foundingLeft,
  foundingPerk,
  proSql,
  isPro,
  isBigJob,
  isBoosted,
  firstLookApplies,
  firstLookMinutes,
  waitText,
  proOn,
  boostOn,
  startPro,
  startBoost,
  confirmSession,
  applySubscription,
  syncSubscriptions,
  setCancel,
  openEarlyJobs,
  doneUrl,
  start,
  purchase: (id) => q.purchase.get(id),
  pendingBoost: (jobId) => q.pendingBoost.get(jobId),
};
