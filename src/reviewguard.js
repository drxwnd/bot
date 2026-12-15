// Spotting fake and bot reviews. When a review is written we keep what the browser told us (IP,
// device, screen, time zone, how long the form took) and raise flags for the admin who checks it:
// the same device as the tradie's own login, several reviews from one place, signs of a script.
// Nothing here blocks a review on its own; a person decides. Signals are deleted after 12 months.

const crypto = require('crypto');
const db = require('./db');
const config = require('./config');
const { ipKey } = require('./ratelimit');

const FLAGS = {
  tradie_device: "Same device as a login on the tradie's own account",
  tradie_ip: "Same internet connection (IP) as a login on the tradie's own account",
  team_email: "Reviewer's email belongs to someone on the tradie's account",
  repeat_device: 'Another review of this tradie came from the same device',
  repeat_ip: 'Another review of this tradie came from the same IP',
  repeat_email: 'This email has already reviewed this tradie',
  busy_device: '3 or more reviews from this device in 30 days',
  busy_ip: '3 or more reviews from this IP in 30 days',
  automated: 'The browser reported it was being driven by bot software',
  bot_ua: 'The browser name looks like a bot or script',
  no_js: 'No screen or time zone info, so the form may have been sent by a script',
  fast: 'Filled in faster than a person types',
  overseas_tz: "The device's time zone is outside Australia",
  throwaway_email: 'Throwaway email address',
};
// The ones that on their own mean "almost certainly not genuine".
const SERIOUS = new Set(['tradie_device', 'tradie_ip', 'team_email', 'automated', 'repeat_device', 'repeat_email']);

const BOT_UA = /bot|crawl|spider|slurp|headless|phantom|selenium|puppeteer|playwright|curl|wget|python|httpclient|java\/|go-http|node-fetch|axios|okhttp|postman/i;
const THROWAWAY = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.info', 'sharklasers.com', '10minutemail.com', 'tempmail.com',
  'temp-mail.org', 'yopmail.com', 'trashmail.com', 'getnada.com', 'dispostable.com', 'maildrop.cc', 'fakeinbox.com',
  'throwawaymail.com', 'mintemail.com', 'mohmal.com', 'emailondeck.com', 'tempail.com', 'burnermail.io', 'spamgourmet.com',
]);

const q = {
  accountUsers: db.prepare(`
    SELECT ? AS id UNION SELECT user_id FROM team_members WHERE account_id = ? AND user_id IS NOT NULL`),
  accountEmails: db.prepare(`
    SELECT lower(email) AS email FROM users WHERE id = ? UNION SELECT lower(email) FROM team_members WHERE account_id = ?`),
  userHasIp: db.prepare(`
    SELECT 1 FROM user_devices WHERE ip = ? AND user_id IN (SELECT ? UNION SELECT user_id FROM team_members WHERE account_id = ? AND user_id IS NOT NULL) LIMIT 1`),
  userHasDevice: db.prepare(`
    SELECT 1 FROM user_devices WHERE device_id = ? AND device_id != '' AND user_id IN (SELECT ? UNION SELECT user_id FROM team_members WHERE account_id = ? AND user_id IS NOT NULL) LIMIT 1`),
  sameIpForTradie: db.prepare("SELECT COUNT(*) AS n FROM review_signals WHERE tradie_id = ? AND ip = ?"),
  sameDeviceForTradie: db.prepare("SELECT COUNT(*) AS n FROM review_signals WHERE tradie_id = ? AND device_id = ?"),
  busyIp: db.prepare("SELECT COUNT(*) AS n FROM review_signals WHERE ip = ? AND created_at >= datetime('now', '-30 days')"),
  busyDevice: db.prepare("SELECT COUNT(*) AS n FROM review_signals WHERE device_id = ? AND created_at >= datetime('now', '-30 days')"),
  emailForTradie: db.prepare("SELECT COUNT(*) AS n FROM outside_reviews WHERE tradie_id = ? AND lower(email) = lower(?) AND status != 'rejected'"),
  insert: db.prepare(`
    INSERT OR REPLACE INTO review_signals (kind, review_id, tradie_id, ip, device_id, user_agent, accept_language, platform, screen, timezone, touch, automated, fill_ms, flags)
    VALUES (@kind, @review_id, @tradie_id, @ip, @device_id, @user_agent, @accept_language, @platform, @screen, @timezone, @touch, @automated, @fill_ms, @flags)`),
  get: db.prepare('SELECT * FROM review_signals WHERE kind = ? AND review_id = ?'),
  seen: db.prepare(`
    INSERT INTO user_devices (user_id, ip, device_id, user_agent) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, ip, device_id) DO UPDATE SET last_seen = datetime('now'), user_agent = excluded.user_agent`),
};

// ---- Device id: a random id in a long-lived cookie, so one phone writing many reviews shows up ----

const DEVICE_COOKIE = 'tbd';
const recent = new Map();

function readCookie(req, name) {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]{16,64})`));
  return m ? m[1] : null;
}

// Gives every browser a device id, and remembers which IPs and devices logged-in people use
// (written at most once an hour per person, IP and device).
function deviceMiddleware(req, res, next) {
  let id = readCookie(req, DEVICE_COOKIE);
  if (!id && req.method === 'GET' && !req.path.startsWith('/stripe')) {
    id = crypto.randomBytes(16).toString('base64url');
    res.cookie(DEVICE_COOKIE, id, { maxAge: 365 * 24 * 3600 * 1000, httpOnly: true, sameSite: 'lax', secure: config.isProd, path: '/' });
  }
  req.deviceId = id;
  if (req.user) recordDevice(req, req.user.id);
  next();
}

function recordDevice(req, userId, force = false) {
  const ip = ipKey(req.ip);
  const key = `${userId}|${ip}|${req.deviceId || ''}`;
  const last = recent.get(key);
  if (!force && last && Date.now() - last < 3600 * 1000) return;
  recent.set(key, Date.now());
  if (recent.size > 20000) recent.clear();
  try {
    q.seen.run(userId, ip, req.deviceId || '', String(req.get('user-agent') || '').slice(0, 400));
  } catch (err) {
    console.warn('Could not record device:', err.message);
  }
}

// ---- Signals and flags for one review ----

// fillStartedAt: when the form was shown (from the session), to tell how long it took to fill in.
function collect(req, fillStartedAt) {
  const b = req.body || {};
  const str = (v, n) => String(v || '').replace(/"/g, '').trim().slice(0, n) || null;
  return {
    ip: ipKey(req.ip),
    device_id: req.deviceId || null,
    user_agent: str(req.get('user-agent'), 400),
    accept_language: str(req.get('accept-language'), 100),
    platform: str(b.sig_platform || req.get('sec-ch-ua-platform'), 60),
    screen: str(b.sig_screen, 40),
    timezone: str(b.sig_tz, 60),
    touch: b.sig_touch === undefined || b.sig_touch === '' ? null : Number(b.sig_touch) || 0,
    automated: b.sig_auto === '1' ? 1 : 0,
    fill_ms: fillStartedAt ? Math.max(0, Date.now() - Number(fillStartedAt)) : null,
  };
}

function flagsFor(kind, tradieId, s, { email, commentLength = 0 } = {}) {
  const flags = [];
  if (s.device_id && q.userHasDevice.get(s.device_id, tradieId, tradieId)) flags.push('tradie_device');
  if (s.ip && q.userHasIp.get(s.ip, tradieId, tradieId)) flags.push('tradie_ip');
  if (email && q.accountEmails.all(tradieId, tradieId).some((r) => r.email === email.toLowerCase())) flags.push('team_email');
  if (s.device_id && q.sameDeviceForTradie.get(tradieId, s.device_id).n) flags.push('repeat_device');
  if (s.ip && q.sameIpForTradie.get(tradieId, s.ip).n) flags.push('repeat_ip');
  if (kind === 'outside' && email && q.emailForTradie.get(tradieId, email).n > 1) flags.push('repeat_email');
  if (s.device_id && q.busyDevice.get(s.device_id).n >= 2) flags.push('busy_device');
  if (s.ip && q.busyIp.get(s.ip).n >= 2) flags.push('busy_ip');
  if (s.automated) flags.push('automated');
  if (!s.user_agent || BOT_UA.test(s.user_agent)) flags.push('bot_ua');
  if (!s.screen && !s.timezone) flags.push('no_js');
  // About 5 characters a second is quick typing; allow 8 seconds for picking the stars and fields.
  if (s.fill_ms !== null && s.fill_ms < 8000 + (commentLength / 5) * 1000 * 0.5) flags.push('fast');
  if (s.timezone && !/^Australia\//.test(s.timezone)) flags.push('overseas_tz');
  if (email && THROWAWAY.has(email.split('@')[1]?.toLowerCase())) flags.push('throwaway_email');
  return flags;
}

function record(kind, reviewId, tradieId, s, flags) {
  q.insert.run({ ...s, kind, review_id: reviewId, tradie_id: tradieId, flags: JSON.stringify(flags) });
}

// Collect, flag and save in one go. Returns the flags.
function check(req, kind, reviewId, tradieId, opts = {}) {
  const s = collect(req, opts.fillStartedAt);
  const flags = flagsFor(kind, tradieId, s, opts);
  record(kind, reviewId, tradieId, s, flags);
  return flags;
}

function signals(kind, reviewId) {
  const row = q.get.get(kind, reviewId);
  if (!row) return null;
  return { ...row, flags: JSON.parse(row.flags || '[]') };
}

// A short "iPhone · Safari" style name for the admin page.
function deviceName(ua) {
  if (!ua) return 'Unknown';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Other';
  const browser = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Other browser';
  return `${os} · ${browser}`;
}

// Signals and device logs older than 12 months are deleted (privacy page says so).
function prune() {
  db.prepare("DELETE FROM review_signals WHERE created_at < datetime('now', '-12 months')").run();
  db.prepare("DELETE FROM user_devices WHERE last_seen < datetime('now', '-12 months')").run();
}

module.exports = { FLAGS, SERIOUS, deviceMiddleware, recordDevice, collect, flagsFor, record, check, signals, deviceName, prune, DEVICE_COOKIE };
