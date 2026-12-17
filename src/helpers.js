const crypto = require('crypto');
const config = require('./config');
const C = require('./constants');

const aud = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });

function money(cents) {
  return aud.format((cents || 0) / 100);
}

// "250", "250.50", "$1,200" -> cents. Returns null when it isn't a sensible amount.
function parseDollars(input) {
  const cleaned = String(input || '').replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const cents = Math.round(parseFloat(cleaned) * 100);
  return cents > 0 && cents <= 100_000_000 ? cents : null;
}

// Optional "Tradebench service fee" the customer pays on top at checkout: a percentage plus a flat
// part (30c, Stripe's flat charge). 0 unless the percentage is switched on.
function customerFeeFor(cents) {
  if (!config.customerFeePercent || !(cents > 0)) return 0;
  return Math.round((cents * config.customerFeePercent) / 100) + config.customerFeeFlatCents;
}

// What Stripe takes on a card payment of this many cents (an estimate: see config.stripePercent).
function stripeCostFor(cents) {
  return Math.ceil((cents * config.stripePercent) / 100) + config.stripeFixedCents;
}

// Our fee on a job, taken from the tradie's payout: a percentage, with an optional minimum. It's
// never less than Stripe's charge for the payment (less whatever the customer's service fee covers),
// so a small job doesn't cost us money. Never more than half the job, so a tiny job can't end up
// mostly fee.
function feeFor(cents) {
  const pct = Math.round((cents * config.feePercent) / 100);
  const customerFee = customerFeeFor(cents);
  const coversStripe = Math.max(0, stripeCostFor(cents + customerFee) - customerFee);
  return Math.min(Math.max(pct, config.minFeeCents, coversStripe), Math.floor(cents / 2));
}

// How the customer's service fee is described: "2% + 30c" (or "2%").
const customerFeeLabel = config.customerFeeFlatCents
  ? `${config.customerFeePercent}% + ${config.customerFeeFlatCents < 100 ? config.customerFeeFlatCents + 'c' : money(config.customerFeeFlatCents)}`
  : `${config.customerFeePercent}%`;

// How the tradie fee is described in copy: "4%" or "4% (minimum $15)".
const feeLabel = config.minFeeCents
  ? `${config.feePercent}% (minimum ${money(config.minFeeCents).replace(/\.00$/, '')})`
  : `${config.feePercent}%`;

// SQLite stores UTC as "YYYY-MM-DD HH:MM:SS".
function toDate(s) {
  return new Date(String(s).replace(' ', 'T') + 'Z');
}

function ago(s) {
  const mins = Math.round((Date.now() - toDate(s).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hr${hrs === 1 ? '' : 's'} ago`;
  const days = Math.round(hrs / 24);
  if (days < 14) return `${days} day${days === 1 ? '' : 's'} ago`;
  return shortDate(s);
}

function shortDate(s) {
  return toDate(s).toLocaleDateString('en-AU', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Australia/Perth',
  });
}

// The Verified badge: email confirmed, approved, and an ABN we've checked. Takes a profile row
// (with abn, abn_checked and status) and the user's email_verified_at.
const abnVerified = (p, emailVerifiedAt) => Boolean(p && emailVerifiedAt && p.status === 'approved' && p.abn && p.abn_checked === p.abn);

function formatAbn(abn) {
  const d = String(abn || '').replace(/\D/g, '');
  return d.length === 11 ? `${d.slice(0, 2)} ${d.slice(2, 5)} ${d.slice(5, 8)} ${d.slice(8)}` : abn;
}

// Official ABN checksum (ATO algorithm).
function validAbn(abn) {
  const d = String(abn || '').replace(/\s/g, '');
  if (!/^\d{11}$/.test(d)) return false;
  const weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  const digits = d.split('').map(Number);
  digits[0] -= 1;
  return digits.reduce((sum, n, i) => sum + n * weights[i], 0) % 89 === 0;
}

// The last `count` calendar months, oldest first: { key: '2026-10', label: 'Oct', long: 'October 2026' }.
function lastMonths(count = 12) {
  const now = new Date();
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (count - 1 - i), 1));
    return {
      key: d.toISOString().slice(0, 7),
      label: d.toLocaleDateString('en-AU', { month: 'short', timeZone: 'UTC' }),
      long: d.toLocaleDateString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    };
  });
}

// The last `count` days, oldest first, as { key: '2026-12-16', label: '16 Dec', long: 'Wed 16 December' }.
function lastDays(count = 30) {
  const now = new Date();
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (count - 1 - i)));
    return {
      key: d.toISOString().slice(0, 10),
      label: d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' }),
      long: d.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'long', timeZone: 'UTC' }),
    };
  });
}

function list(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === '') return [];
  return [value];
}

// Contact details in text that other people see before a job is paid (quotes, job descriptions, profiles,
// reviews). Phone numbers, emails and the full address are swapped once the customer pays; a number in
// a quote lets both sides arrange the job off the site, so these are refused.
const CONTACT_PATTERNS = [
  // Australian mobiles and landlines, with or without +61, spaces, dots, dashes or brackets.
  /(?:\+\s*61[\s.\-()]*0?|\(?(?<!\d)0[\s.\-]*)[2-478]\)?(?:[\s.\-]*\d){8}(?!\d)/,
  // 1300 and 1800 numbers.
  /(?<!\d)1[38]00(?:[\s.\-]*\d){6}(?!\d)/,
  // Email addresses, including "name @ gmail . com".
  /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i,
  /[a-z0-9._%+-]+\s*@\s*[a-z][a-z0-9-]*\s*\.\s*(?:com|net|org|au|io|co)\b/i,
  // Web links and website names.
  /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|biz|info|io|co|au)(?:\.au)?\b/i,
];
function hasContactDetails(...texts) {
  return texts.some((t) => t && CONTACT_PATTERNS.some((re) => re.test(String(t))));
}

// Single-line text (titles, names): line breaks and tabs become spaces.
function oneLine(value, max) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// A day in Perth time, e.g. "Tue 16 Dec", for payout dates and the like.
function perthDate(date) {
  return new Date(date).toLocaleDateString('en-AU', { timeZone: 'Australia/Perth', weekday: 'short', day: 'numeric', month: 'short' });
}

const STATUS_LABEL = {
  open: 'Taking quotes',
  awarded: 'Quote accepted',
  paid: 'Paid, funds held',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

// Short fingerprint of everything the customer reads in a quote, so accepting checks it's still the
// quote they were looking at, not just the same price.
function quoteVersion(quote) {
  return crypto.createHash('sha256').update(JSON.stringify([quote.amount_cents, quote.message, quote.start_date])).digest('hex').slice(0, 16);
}

// A tradie's trades by name. "Something else" shows what they typed in instead, e.g. "Pest control".
function tradeNames(profile) {
  return String((profile && profile.trades) || '')
    .split(',')
    .filter((t) => C.tradeName[t])
    .map((t) => (t === 'other' ? (profile.other_trade || 'Other trade') : C.tradeName[t]));
}

module.exports = {
  lastDays,
  money,
  parseDollars,
  feeFor,
  customerFeeFor,
  customerFeeLabel,
  stripeCostFor,
  feeLabel,
  ago,
  shortDate,
  abnVerified,
  perthDate,
  formatAbn,
  validAbn,
  list,
  lastMonths,
  hasContactDetails,
  oneLine,
  STATUS_LABEL,
  quoteVersion,
  tradeNames,
  locals: { tradeNames, quoteVersion, money, feeFor, customerFeeFor, feeLabel, customerFeeLabel, customerFeePercent: config.customerFeePercent, proMonthlyCents: config.proMonthlyCents, boostCents: config.boostCents, ago, shortDate, perthDate, formatAbn, abnVerified, STATUS_LABEL, ...C },
};
