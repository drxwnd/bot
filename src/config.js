require('dotenv').config({ quiet: true });

const path = require('path');

const root = path.join(__dirname, '..');

const config = {
  siteName: process.env.SITE_NAME || 'Tradebench',
  siteUrl: (process.env.SITE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  port: Number(process.env.PORT) || 3000,
  isProd: process.env.NODE_ENV === 'production',
  sessionSecret: process.env.SESSION_SECRET || 'dev-only-secret-change-me',

  // Platform fee, taken from the tradie's side when payment is released.
  feePercent: Number(process.env.PLATFORM_FEE_PERCENT || 4),

  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  // Address suggestions on the job form: Google Places when this is set, otherwise Photon
  // (free, OpenStreetMap data, no key). See src/address.js.
  googlePlacesKey: process.env.GOOGLE_PLACES_KEY || '',
  // Stripe signs "connected account" events (tradies' payout accounts) with a second endpoint's secret.
  stripeConnectWebhookSecret: process.env.STRIPE_CONNECT_WEBHOOK_SECRET || '',

  // Smallest fee taken on a job, in cents. Card and payout costs are partly fixed per job, so a
  // pure percentage loses money on small jobs. 0 turns it off.
  minFeeCents: Math.round(Number(process.env.MIN_FEE_DOLLARS || 0) * 100),
  // Largest quote allowed, in cents. In WA, building work over $20,000 generally needs a registered
  // builder, a written contract and (for homes) home indemnity insurance. Capping quotes keeps the
  // platform to smaller jobs until you're set up for that. 0 means no cap.
  maxQuoteCents: Math.round(Number(process.env.MAX_QUOTE_DOLLARS || 0) * 100),
  // Largest quote on a job at a home (houses, units, rentals, short-stays). In WA, home building work
  // of $7,500 or more needs a written contract with the deposit capped at 6.5%, which paying the whole
  // price up front into a held payment may not fit. Kept under that until a lawyer says otherwise.
  // 0 means only maxQuoteCents applies.
  homeMaxQuoteCents: Math.round(Number(process.env.HOME_MAX_QUOTE_DOLLARS ?? 7499) * 100),
  // Smallest quote, in cents. Below this the minimum fee is a big share of the job, and a token quote
  // could be used just to get a customer's contact details.
  minQuoteCents: Math.round(Number(process.env.MIN_QUOTE_DOLLARS || 80) * 100),
  // How long a payment is held after the customer pays before it can go out to the tradie, even once
  // the customer has signed the job off. Protects against stolen cards and chargebacks, which the
  // platform pays for. A tradie's first few paid jobs wait longer. Off locally unless set.
  releaseHoldDays: Number(process.env.RELEASE_HOLD_DAYS ?? (process.env.NODE_ENV === 'production' ? 3 : 0)),
  newTradieHoldDays: Number(process.env.NEW_TRADIE_HOLD_DAYS ?? (process.env.NODE_ENV === 'production' ? 7 : 0)),
  newTradieJobs: Number(process.env.NEW_TRADIE_JOBS || 3),
  // While Stripe is still on test keys, only these people (comma-separated emails) can pay on the
  // live site, so a real customer never meets a test checkout. Everyone else is told payments switch
  // on shortly.
  testPayers: String(process.env.TEST_PAYERS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  // Optional fee added on top for the customer at checkout ("Tradebench service fee": our service of holding the money and checking tradies, the same however they pay, so it isn't a card surcharge). 0 turns it off.
  customerFeePercent: Number(process.env.CUSTOMER_FEE_PERCENT || 0),
  // A flat part of the customer's service fee, in cents, added when that fee is on. Stripe charges a
  // flat 30c on every card payment, so this covers it. CUSTOMER_FEE_FLAT_DOLLARS=0 turns it off.
  customerFeeFlatCents: Math.round(Number(process.env.CUSTOMER_FEE_FLAT_DOLLARS ?? 0.3) * 100),
  // What Stripe charges per card payment (Australian cards: about 1.75% + 30c; some cards cost more).
  // Our fee on a job never falls below this, so a small job can't cost us money.
  stripePercent: Number(process.env.STRIPE_FEE_PERCENT ?? 1.75),
  stripeFixedCents: Math.round(Number(process.env.STRIPE_FEE_FIXED_DOLLARS ?? 0.3) * 100),
  // Tradebench Pro, a monthly membership for tradies (0 turns it off): first look at bigger jobs, shown
  // first to customers (labelled Featured), and customers can invite them to quote.
  proMonthlyCents: Math.round(Number(process.env.PRO_MONTHLY_DOLLARS ?? 49) * 100),
  // The first FOUNDING_TRADIES approved tradies get Pro free for FOUNDING_PRO_DAYS. 0 turns it off.
  foundingTradies: Number(process.env.FOUNDING_TRADIES ?? 20),
  foundingProDays: Number(process.env.FOUNDING_PRO_DAYS ?? 30),
  // How long Pro members have bigger jobs to themselves before everyone else is told about them.
  earlyAccessHours: Number(process.env.EARLY_ACCESS_HOURS ?? 3),
  // Boost: a one-off payment by a customer to pin their job to the top and alert tradies again (0 = off).
  boostCents: Math.round(Number(process.env.BOOST_DOLLARS ?? 19) * 100),
  boostDays: Number(process.env.BOOST_DAYS ?? 7),

  // Email. Set one of these to send for real. Without one, emails are logged (and kept in the
  // emails table) instead of sent.
  emailFrom: process.env.EMAIL_FROM || `${process.env.SITE_NAME || 'Tradebench'} <hello@trade-bench.com>`,
  resendApiKey: process.env.RESEND_API_KEY || '',
  // ABN Lookup web services GUID (free from abr.business.gov.au). With it, the admin's person page checks
  // a tradie's ABN on the Australian Business Register by itself. Without it, there's a link to check by hand.
  abrGuid: process.env.ABR_GUID || '',
  postmarkToken: process.env.POSTMARK_TOKEN || '',

  // Bing Webmaster Tools verification code (the content="..." value from its meta tag option).
  bingVerification: process.env.BING_SITE_VERIFICATION || '',
  // IndexNow key: lets Bing (and others that use IndexNow) hear about new and closed jobs straight away
  // instead of waiting for a crawl. Any 8 to 128 letters, numbers or dashes you make up.
  indexNowKey: process.env.INDEXNOW_KEY || '',

  // Optional Plausible analytics: the domain as set up in Plausible, e.g. trade-bench.com.
  plausibleDomain: process.env.PLAUSIBLE_DOMAIN || '',

  // Your ABN and the legal name it's registered to (for a sole trader, your own name). Shown in the
  // footer, terms, privacy page and emails once set.
  businessAbn: String(process.env.BUSINESS_ABN || '').replace(/\D/g, ''),
  legalName: process.env.LEGAL_NAME || '',

  adminEmail: (process.env.ADMIN_EMAIL || '').toLowerCase(),
  // Admin pages need two-step login turned on. Always on for the live site; ADMIN_TWO_STEP=1 turns it
  // on locally (or in tests).
  requireAdminTwoStep: process.env.NODE_ENV === 'production' || process.env.ADMIN_TWO_STEP === '1',
  supportEmail: process.env.SUPPORT_EMAIL || 'hello@trade-bench.com',

  dataDir: process.env.DATA_DIR || path.join(root, 'data'),
  uploadDir: process.env.UPLOAD_DIR || path.join(root, 'uploads'),
};

// Money settings must be sensible numbers. A typo here would otherwise break every payment.
for (const [name, value, max] of [
  ['PLATFORM_FEE_PERCENT', config.feePercent, 30],
  ['CUSTOMER_FEE_PERCENT', config.customerFeePercent, 10],
  ['CUSTOMER_FEE_FLAT_DOLLARS', config.customerFeeFlatCents / 100, 20],
  ['STRIPE_FEE_PERCENT', config.stripePercent, 10],
  ['STRIPE_FEE_FIXED_DOLLARS', config.stripeFixedCents / 100, 5],
  ['MIN_FEE_DOLLARS', config.minFeeCents / 100, 500],
  ['MAX_QUOTE_DOLLARS', config.maxQuoteCents / 100, 10_000_000],
  ['HOME_MAX_QUOTE_DOLLARS', config.homeMaxQuoteCents / 100, 10_000_000],
  ['MIN_QUOTE_DOLLARS', config.minQuoteCents / 100, 10_000],
  ['RELEASE_HOLD_DAYS', config.releaseHoldDays, 60],
  ['NEW_TRADIE_HOLD_DAYS', config.newTradieHoldDays, 60],
  ['NEW_TRADIE_JOBS', config.newTradieJobs, 100],
  ['PRO_MONTHLY_DOLLARS', config.proMonthlyCents / 100, 1000],
  ['EARLY_ACCESS_HOURS', config.earlyAccessHours, 48],
  ['BOOST_DOLLARS', config.boostCents / 100, 500],
  ['BOOST_DAYS', config.boostDays, 60],
]) {
  if (!Number.isFinite(value) || value < 0 || value > max) {
    throw new Error(`${name} must be a number between 0 and ${max} (it's set to "${value}")`);
  }
}

if (config.indexNowKey && !/^[A-Za-z0-9-]{8,128}$/.test(config.indexNowKey)) {
  throw new Error('INDEXNOW_KEY must be 8 to 128 letters, numbers or dashes');
}

config.paymentsEnabled = Boolean(config.stripeSecretKey);
// Real money: live Stripe keys. Locally and in tests (no keys) payments are simulated and count as live.
config.paymentsLive = config.stripeSecretKey.startsWith('sk_live_') || !config.isProd;
// The largest quote for a job in this sector (0 = no cap).
config.maxQuoteFor = (sector) => {
  const caps = [config.maxQuoteCents, sector === 'housing' ? config.homeMaxQuoteCents : 0].filter((c) => c > 0);
  return caps.length ? Math.min(...caps) : 0;
};
// Whether this customer may pay now (see testPayers).
config.canPay = (user) => config.paymentsLive || Boolean(user && config.testPayers.includes(String(user.email).toLowerCase()));
config.emailEnabled = Boolean(config.resendApiKey || config.postmarkToken);

if (config.isProd) {
  const problems = [];
  if (config.sessionSecret === 'dev-only-secret-change-me' || config.sessionSecret.length < 32) {
    problems.push('SESSION_SECRET must be set to a long random string (32+ characters)');
  }
  if (!/^https:\/\//.test(config.siteUrl)) problems.push('SITE_URL must be the https:// address of the site');
  if (!config.stripeSecretKey) problems.push('STRIPE_SECRET_KEY must be set, or customers cannot pay');
  if (config.stripeSecretKey && !config.stripeWebhookSecret) problems.push('STRIPE_WEBHOOK_SECRET must be set');
  if (!config.adminEmail) problems.push('ADMIN_EMAIL must be set so someone can approve tradies');
  // Without email nobody can reset a forgotten password, and no job alerts or payment notices go out.
  if (!config.emailEnabled) problems.push('RESEND_API_KEY or POSTMARK_TOKEN must be set, or no emails (password resets, job alerts) go out');
  if (problems.length) throw new Error('Not ready for production:\n  - ' + problems.join('\n  - '));
  if (!config.businessAbn) console.warn('Warning: BUSINESS_ABN is not set. Add it once your ABN comes through.');
  if (config.stripeSecretKey.startsWith('sk_test_')) console.warn('Warning: Stripe is in test mode. No real money will move.');
}

module.exports = config;
