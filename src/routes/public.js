const express = require('express');
const db = require('../db');
const C = require('../constants');
const seo = require('../seo');
const config = require('../config');
const { feeLabel } = require('../helpers');
const QRCode = require('qrcode');
const { can } = require('../permissions');
const reviewRoutes = require('./reviews');
const { homeFor } = require('../middleware');

// Profile views, counted per tradie per day. Not counted: the tradie and their team, our staff,
// search engines and other bots, and the browser fetching a page ahead in case it's clicked.
const countView = db.prepare(`
  INSERT INTO profile_views (tradie_id, day, n) VALUES (?, date('now'), 1)
  ON CONFLICT (tradie_id, day) DO UPDATE SET n = n + 1`);
const BOT = /bot|crawl|spider|slurp|facebookexternalhit|preview|monitor|curl|wget|python|node-fetch|headless/i;
function recordView(req, tradieId) {
  if (req.get('sec-purpose') || req.get('purpose') === 'prefetch') return;
  if (BOT.test(req.get('user-agent') || '')) return;
  if (req.user && (req.user.role === 'admin' || (req.account && req.account.ownerId === tradieId))) return;
  countView.run(tradieId);
}

const router = express.Router();

const recentJobs = db.prepare(`
  SELECT id, sector, title, trade, suburb, budget, quick, created_at,
    (SELECT COUNT(*) FROM quotes WHERE job_id = jobs.id AND status != 'withdrawn') AS quote_count
  FROM jobs WHERE status = 'open' ORDER BY created_at DESC LIMIT 5`);

const counts = db.prepare(`
  SELECT
    (SELECT COUNT(*) FROM tradie_profiles WHERE status = 'approved' AND user_id NOT IN (SELECT id FROM users WHERE suspended_at IS NOT NULL)) AS tradies,
    (SELECT COUNT(*) FROM jobs WHERE status = 'open') AS open_jobs`);

router.get('/', (req, res) => {
  // Logged in: the home page is your dashboard (stats, jobs, messages).
  if (req.user) return res.redirect(homeFor(req.user));
  res.render('pages/home', {
    title: null,
    jobs: recentJobs.all(),
    counts: counts.get(),
    jsonld: [seo.organization(), seo.website()],
  });
});

const SECTOR_SEO = {
  housing: {
    title: 'Home repairs, maintenance and renovations in WA',
    description: 'Get quotes from checked tradies for home repairs, maintenance and renovations in Perth and regional WA. Free to post. Your payment is held until the job is done.',
  },
  hotels: {
    title: 'Hotel maintenance and repairs in WA',
    description: 'Hotel, motel and short-stay maintenance in Perth and regional WA. Air con, bathrooms, painting and refurbishments, worked around your guests. Free to post.',
  },
  mining: {
    title: 'Mine site, camp and workshop trades in WA',
    description: 'Tradies for mine sites, camps and workshops in the Pilbara, Goldfields and across WA. List inductions and tickets up front and get quotes from tradies who hold them.',
  },
};

const sectorJobs = db.prepare(`
  SELECT id, sector, title, trade, suburb, budget, created_at,
    (SELECT COUNT(*) FROM quotes WHERE job_id = jobs.id AND status != 'withdrawn') AS quote_count
  FROM jobs WHERE status = 'open' AND sector = ? ORDER BY created_at DESC LIMIT 5`);

for (const sector of C.SECTORS.filter((s) => s.path)) {
  router.get(sector.path, (req, res) => {
    const crumbs = [{ name: 'Home', path: '/' }, { name: sector.name, path: sector.path }];
    res.render(`pages/sector-${sector.slug}`, {
      title: SECTOR_SEO[sector.slug].title,
      description: SECTOR_SEO[sector.slug].description,
      sector,
      jobs: sectorJobs.all(sector.slug),
      breadcrumbs: crumbs,
      jsonld: [
        seo.breadcrumbList(crumbs),
        seo.service({ name: SECTOR_SEO[sector.slug].title, description: SECTOR_SEO[sector.slug].description, path: sector.path }),
      ],
    });
  });
}

// Quick jobs: small jobs with a set scope, like an oven swap. Each one opens a prefilled job form.
const quickjobs = require('../quickjobs');
const licences = require('../licences');
const openQuick = db.prepare("SELECT quick, COUNT(*) AS n FROM jobs WHERE status = 'open' AND quick IS NOT NULL GROUP BY quick");
// Tradies (and their staff) get a feed of open quick jobs instead: ones they can take first.
const quickFeed = db.prepare(`
  SELECT j.id, j.sector, j.title, j.trade, j.suburb, j.region, j.budget, j.timing, j.quick, j.description, j.created_at,
    (SELECT COUNT(*) FROM quotes WHERE job_id = j.id AND status != 'withdrawn') AS quote_count,
    (SELECT COUNT(*) FROM job_photos WHERE job_id = j.id) AS photo_count,
    COALESCE(j.boosted_until > datetime('now'), 0) AS boosted, j.early_until,
    EXISTS (SELECT 1 FROM quotes WHERE job_id = j.id AND tradie_id = @uid AND status != 'withdrawn') AS quoted
  FROM jobs j
  WHERE j.status = 'open' AND j.quick IS NOT NULL AND j.customer_id != @uid
  ORDER BY boosted DESC, j.created_at DESC LIMIT 200`);
const tradieProfile = db.prepare('SELECT trades, regions, sectors, status FROM tradie_profiles WHERE user_id = ?');
const inList = (list, v) => String(list || '').split(',').includes(v);

router.get('/quick-jobs', (req, res, next) => {
  if (!req.user || !req.account || req.account.owner.role !== 'tradie' || req.query.menu) return next();
  const uid = req.account.ownerId;
  const profile = tradieProfile.get(uid);
  const canWork = licences.workChecker(uid);
  const jobs = quickFeed.all({ uid });
  const yours = [];
  const others = [];
  for (const j of jobs) {
    const fits = profile && (inList(profile.trades, j.trade) || j.trade === 'other') && inList(profile.regions, j.region) && inList(profile.sectors, j.sector) && canWork(j.trade);
    (fits ? yours : others).push(j);
  }
  res.locals.robots = 'noindex, follow';
  res.render('pages/quick-feed', { title: 'Quick jobs to quote on', profile, yours, others, quickName: quickjobs.quickName });
});

router.get('/quick-jobs', (req, res) => {
  const open = Object.fromEntries(openQuick.all().map((r) => [r.quick, r.n]));
  // ?q= is the search box (without JavaScript it's done here; with it, the page filters as you type).
  const query = String(req.query.q || '').slice(0, 80);
  if (query) res.locals.robots = 'noindex, follow';
  res.render('pages/quick-jobs', {
    query,
    matches: new Set(quickjobs.search(query, C.tradeName).map((q) => q.slug)),
    title: 'Quick jobs: oven swaps, taps, lights and more',
    description: 'Small jobs done fast in Perth and WA: oven and cooktop swaps, taps, toilets, light fittings, TV mounting and more. Post in a minute and get quotes from checked tradies.',
    open,
    openTotal: Object.values(open).reduce((a, b) => a + b, 0),
  });
});

router.get('/how-it-works', (req, res) => {
  res.render('pages/how', {
    title: 'How it works',
    description: 'How to get quotes from checked tradies in WA, accept one, and pay safely. Your money is held until you sign the job off.',
  });
});

router.get('/for-tradies', (req, res) => {
  res.render('pages/tradies', {
    title: 'Find work as a tradie in WA, no lead fees',
    description: `Free for tradies to join and quote on jobs across WA. No lead fees. We take ${feeLabel} only when you win the job and get paid.`,
    jsonld: [seo.faqPage(TRADIE_FAQS)],
    faqs: TRADIE_FAQS,
    foundingLeft: require('../pro').foundingLeft(),
    foundingProDays: config.foundingProDays,
  });
});

router.get('/terms', (req, res) =>
  res.render('pages/terms', { title: 'Terms of use', description: `The terms for using ${config.siteName} as a customer or a tradie: posting jobs, quoting, payments held until sign-off, fees and reviews.` }),
);
router.get('/photo-credits', (req, res) =>
  res.render('pages/photo-credits', { title: 'Photo credits', description: `Who took the photos used on ${config.siteName}, where they came from, and the Creative Commons licence each one is shared under.` }),
);
router.get('/privacy', (req, res) =>
  res.render('pages/privacy', { title: 'Privacy', description: `What personal information ${config.siteName} collects, why we need it, who can see it, and how to get it corrected or deleted.` }),
);

const tradieById = db.prepare(`
  SELECT u.id, u.name, u.created_at, u.email_verified_at, p.*
  FROM users u JOIN tradie_profiles p ON p.user_id = u.id
  WHERE u.id = ? AND p.status = 'approved' AND u.suspended_at IS NULL`);
// Approved reviews only: of Tradebench jobs, and of outside work (sent from the tradie's review link).
const reviewsFor = db.prepare(`
  SELECT 0 AS outside, r.rating, r.comment, r.created_at, r.reply, u.name AS customer_name, j.title, j.suburb, NULL AS work_when
  FROM reviews r JOIN users u ON u.id = r.customer_id JOIN jobs j ON j.id = r.job_id
  WHERE r.tradie_id = @id AND r.status = 'approved'
  UNION ALL
  SELECT 1, o.rating, o.comment, COALESCE(o.moderated_at, o.created_at), o.reply, o.name, o.work, o.suburb, o.work_when
  FROM outside_reviews o WHERE o.tradie_id = @id AND o.status = 'approved'
  ORDER BY 4 DESC`);
const completedCount = db.prepare(`
  SELECT COUNT(*) AS n FROM jobs j JOIN quotes q ON q.id = j.accepted_quote_id
  WHERE q.tradie_id = ? AND j.status = 'completed'`);

router.get('/tradies/:id', async (req, res, next) => {
  const tradie = tradieById.get(Number(req.params.id));
  if (!tradie) return next();
  const reviews = reviewsFor.all({ id: tradie.id });
  recordView(req, tradie.id);
  const verifiedLicences = require('../licences').forTradie(tradie.id).filter((l) => l.status === 'checked');
  // The tradie (or their team) looking at their own profile gets their review link to send out.
  let reviewLink = null;
  if (req.account && req.account.ownerId === tradie.id && can(req, 'profile')) {
    const link = reviewRoutes.reviewUrl(tradie.id);
    reviewLink = { link, qr: await QRCode.toString(link, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#1c1b18', light: '#0000' } }) };
  }
  const photos = db.prepare('SELECT filename, caption FROM tradie_photos WHERE user_id = ? ORDER BY id DESC LIMIT 24').all(tradie.id);
  const avg = reviews.length ? reviews.reduce((s, r) => s + r.rating, 0) / reviews.length : null;
  const trades = tradie.trades.split(',').map((s) => C.tradeName[s]).filter(Boolean);
  const areas = tradie.regions.split(',').map((s) => C.regionName[s]).filter(Boolean);
  const business = {
    '@context': 'https://schema.org',
    '@type': 'HomeAndConstructionBusiness',
    name: tradie.business_name,
    url: seo.url(`/tradies/${tradie.id}`),
    description: tradie.bio || `${trades.join(', ')} in ${areas.join(', ')}.`,
    areaServed: areas.map((name) => ({ '@type': 'AdministrativeArea', name })),
    knowsAbout: trades,
  };
  if (tradie.logo) business.logo = seo.url(`/uploads/${tradie.logo}`);
  if (tradie.logo || photos.length) business.image = [tradie.logo, ...photos.map((p) => p.filename)].filter(Boolean).slice(0, 6).map((f) => seo.url(`/uploads/${f}`));
  if (reviews.length) {
    business.aggregateRating = { '@type': 'AggregateRating', ratingValue: avg.toFixed(1), reviewCount: reviews.length, bestRating: 5, worstRating: 1 };
    business.review = reviews.slice(0, 5).map((r) => ({
      '@type': 'Review',
      reviewRating: { '@type': 'Rating', ratingValue: r.rating, bestRating: 5 },
      author: { '@type': 'Person', name: r.customer_name.split(' ')[0] },
      datePublished: r.created_at.slice(0, 10),
      reviewBody: r.comment || undefined,
    }));
  }
  res.render('pages/tradie-profile', {
    verifiedLicences,
    proMember: require('../pro').isPro(tradie.id),
    photos,
    title: `${tradie.business_name}: ${trades[0]}${trades.length > 1 ? ' and more' : ''}`,
    description: seo.truncate(`${tradie.business_name}, ${trades.join(', ').toLowerCase()} covering ${areas.slice(0, 3).join(', ')}. ${avg ? `Rated ${avg.toFixed(1)} from ${reviews.length} reviews. ` : ''}${tradie.abn && tradie.abn_checked === tradie.abn ? 'ABN and insurance checked.' : 'Insurance checked.'}`),
    jsonld: [business],
    tradie,
    reviews,
    reviewLink,
    avg,
    completed: completedCount.get(tradie.id).n,
  });
});

const TRADIE_FAQS = [
  ["What if the customer won't sign off a finished job?", "Email us with the job number. We'll talk to both of you, look at photos of the finished work, and release the payment if it was done as quoted."],
  ['What if the job turns out bigger than the quote?', "Talk to the customer first. Extra work can go up as a separate job so it's paid and held the same way."],
  [`Is the ${config.feePercent}% plus GST?`, `No. It's ${feeLabel} of the quote, all in, taken out before the payout.`],
  ['Can I deal with the customer directly next time?', "For 12 months after we introduce you, please keep jobs with that customer on the site. That's what lets us skip charging for leads."],
];

module.exports = router;
