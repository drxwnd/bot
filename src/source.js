// Where people come from, so marketing can be judged by results (sign-ups and jobs), not guesses.
//
// On someone's first page view we note, in their session cookie, the campaign tags on the link they
// followed (utm_source, utm_campaign, or ref), the site that sent them, and the page they landed on.
// That's saved with their account and their jobs. Sign-up forms also ask "How did you hear about us?",
// which catches word of mouth that no link can show.

const { dict, oneOf } = require('./constants');
const config = require('./config');

const HEARD = [
  { slug: 'google', name: 'Google search' },
  { slug: 'social', name: 'Facebook, Instagram or TikTok' },
  { slug: 'friend', name: 'A friend or family member' },
  { slug: 'tradie', name: 'A tradie told me' },
  { slug: 'agent', name: 'A property manager or agency' },
  { slug: 'flyer', name: 'A flyer or sign' },
  { slug: 'other', name: 'Somewhere else' },
];
const heardName = dict(Object.fromEntries(HEARD.map((h) => [h.slug, h.name])));

const clean = (v, max = 60) => String(v || '').replace(/[^\w.\-/ ]+/g, '').trim().slice(0, max);
const ownHost = (() => {
  try {
    return new URL(config.siteUrl).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
})();

// Express middleware: record the first visit's source once per session.
function capture(req, res, next) {
  if (req.method === 'GET' && req.session && !req.session.src && !/\.\w{2,5}$/.test(req.path)) {
    let referrer = '';
    try {
      const host = new URL(req.get('referer') || '').hostname.replace(/^www\./, '');
      if (host && host !== ownHost) referrer = host;
    } catch {
      // No referrer, or not a URL.
    }
    req.session.src = {
      s: clean(req.query.utm_source || req.query.ref),
      c: clean(req.query.utm_campaign),
      r: clean(referrer),
      l: clean(req.path, 80),
    };
  }
  next();
}

// One short label for reports: "flyer / morley-dec", "google.com", or "direct".
function label(req) {
  const src = (req.session && req.session.src) || {};
  if (src.s) return src.c ? `${src.s} / ${src.c}` : src.s;
  if (src.r) return src.r;
  return 'direct';
}

const heardFrom = (value) => oneOf(heardName, value) || null;

module.exports = { HEARD, heardName, capture, label, heardFrom };
