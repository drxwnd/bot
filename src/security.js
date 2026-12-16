// Watching for attacks. Suspicious things (scanner probes, password guessing, forged forms, bad
// Stripe signatures, people poking at pages that aren't theirs) are written down here with the
// address they came from. Each address builds up a score; one that scores high in an hour is
// blocked for an hour, and the admins are emailed. Admins can see it all on /admin/security.
//
// Scores are per hour and per address (an IPv6 home connection counts as one address, see ipKey).
// A normal person who mistypes a password or leaves a form open too long scores a point or two,
// nowhere near a block.

const db = require('./db');
const config = require('./config');
const { ipKey } = require('./ratelimit');

const KINDS = {
  probe: { score: 3, label: 'Looked for files that hackers go after (e.g. /.env, /wp-admin)' },
  injection: { score: 6, label: 'Sent attack code in a link (SQL, script tags, path tricks)' },
  login_failed: { score: 1, label: 'Wrong password' },
  login_throttled: { score: 4, label: 'Kept guessing passwords after being slowed down' },
  admin_login_failed: { score: 4, label: 'Wrong password on an admin account', alert: true },
  twostep_failed: { score: 3, label: 'Wrong two-step code' },
  admin_twostep_failed: { score: 6, label: 'Wrong two-step code on an admin account (they had the password)', alert: true },
  bad_link: { score: 2, label: 'Tried a reset or confirm-email link that does not exist' },
  csrf: { score: 1, label: 'Sent a form without a valid form token (an old form, or a forged one)' },
  rate_limited: { score: 3, label: 'Hit a rate limit' },
  forbidden: { score: 3, label: "Tried to change something that isn't theirs" },
  admin_probe: { score: 4, label: 'Tried to open admin pages without being an admin' },
  webhook_bad_signature: { score: 8, label: 'Sent a fake Stripe payment notice (bad signature)', alert: true },
  blocked: { score: 0, label: 'Blocked for an hour after too many of the above', alert: true },
};

// Hour score that gets an address blocked for an hour.
const BLOCK_AT = Number(process.env.SECURITY_BLOCK_SCORE || 40);
const BLOCK_MINUTES = 60;
// At most one alert email per kind of alert in this many minutes (a count of the rest goes in the next).
const ALERT_GAP_MINUTES = 30;
// Across all addresses: this many points in an hour is a wide attack (many addresses at once).
const WIDE_ATTACK_SCORE = Number(process.env.SECURITY_WIDE_SCORE || 300);

db.exec(`CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  ip TEXT NOT NULL,
  method TEXT,
  path TEXT,
  detail TEXT,
  user_id INTEGER,
  score INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec('CREATE INDEX IF NOT EXISTS security_events_time ON security_events (created_at)');
db.exec('CREATE INDEX IF NOT EXISTS security_events_ip ON security_events (ip, created_at)');
db.exec(`CREATE TABLE IF NOT EXISTS blocked_ips (
  ip TEXT PRIMARY KEY,
  reason TEXT,
  until TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

const q = {
  insert: db.prepare('INSERT INTO security_events (kind, ip, method, path, detail, user_id, score) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  hourScore: db.prepare("SELECT COALESCE(SUM(score), 0) AS s FROM security_events WHERE ip = ? AND created_at > datetime('now', '-1 hour')"),
  wideScore: db.prepare("SELECT COALESCE(SUM(score), 0) AS s, COUNT(DISTINCT ip) AS ips FROM security_events WHERE created_at > datetime('now', '-1 hour')"),
  block: db.prepare("INSERT INTO blocked_ips (ip, reason, until) VALUES (?, ?, datetime('now', ?)) ON CONFLICT (ip) DO UPDATE SET reason = excluded.reason, until = excluded.until"),
  isBlocked: db.prepare("SELECT until FROM blocked_ips WHERE ip = ? AND until > datetime('now')"),
  unblock: db.prepare('DELETE FROM blocked_ips WHERE ip = ?'),
  blockedNow: db.prepare("SELECT * FROM blocked_ips WHERE until > datetime('now') ORDER BY created_at DESC"),
  recent: db.prepare('SELECT * FROM security_events ORDER BY id DESC LIMIT ?'),
  topIps: db.prepare(`SELECT ip, SUM(score) AS score, COUNT(*) AS n, GROUP_CONCAT(DISTINCT kind) AS kinds, MAX(created_at) AS last
    FROM security_events WHERE created_at > datetime('now', '-1 day') GROUP BY ip HAVING score > 0 ORDER BY score DESC LIMIT 15`),
  dayCounts: db.prepare(`SELECT kind, COUNT(*) AS n FROM security_events WHERE created_at > datetime('now', '-1 day') GROUP BY kind ORDER BY n DESC`),
  ipEvents: db.prepare("SELECT kind, path, detail, created_at FROM security_events WHERE ip = ? AND created_at > datetime('now', '-1 hour') ORDER BY id DESC LIMIT 8"),
  prune: db.prepare("DELETE FROM security_events WHERE created_at < datetime('now', '-90 days')"),
  pruneBlocks: db.prepare("DELETE FROM blocked_ips WHERE until < datetime('now', '-1 day')"),
  count: db.prepare('SELECT COUNT(*) AS n FROM security_events'),
  trimOldest: db.prepare('DELETE FROM security_events WHERE id IN (SELECT id FROM security_events ORDER BY id LIMIT ?)'),
};

// Keep the table from growing without limit under a flood: past this many rows the oldest go.
const MAX_ROWS = 200_000;
let writes = 0;

const clean = (s, n) => String(s ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, n);

// Emails, at most one per alert kind every ALERT_GAP_MINUTES, with a count of what was held back.
const lastAlert = new Map();
const heldBack = new Map();
function alert(key, text) {
  const now = Date.now();
  const last = lastAlert.get(key) || 0;
  if (now - last < ALERT_GAP_MINUTES * 60 * 1000) {
    heldBack.set(key, (heldBack.get(key) || 0) + 1);
    return;
  }
  const extra = heldBack.get(key) ? ` (Plus ${heldBack.get(key)} more like this since the last email.)` : '';
  lastAlert.set(key, now);
  heldBack.delete(key);
  if (exports.onAlert) return exports.onAlert(key, text + extra);
  require('./notify').securityAlert(text + extra);
}

// Write down something suspicious. `req` gives the address, page and user; `detail` says what.
function record(req, kind, detail = '') {
  const k = KINDS[kind];
  if (!k) throw new Error(`Unknown security event ${kind}`);
  const ip = ipKey(req.ip);
  const path = clean(req.originalUrl || req.path, 200).split('?')[0];
  q.insert.run(kind, ip, clean(req.method, 8), path, clean(detail, 300), (req.user && req.user.id) || null, k.score);
  if (++writes % 500 === 0) {
    const n = q.count.get().n;
    if (n > MAX_ROWS) q.trimOldest.run(n - MAX_ROWS);
  }

  if (k.alert) alert(kind, `${k.label}. Address ${ip}, page ${req.method} ${path}${detail ? `: ${clean(detail, 200)}` : ''}.`);

  // Logged-in admins are never blocked (so you can't lock yourself out of the admin pages).
  if (k.score && !(req.user && req.user.role === 'admin')) {
    const score = q.hourScore.get(ip).s;
    if (score >= BLOCK_AT && !q.isBlocked.get(ip)) {
      q.block.run(ip, `Scored ${score} in an hour`, `+${BLOCK_MINUTES} minutes`);
      const what = q.ipEvents.all(ip).map((e) => `${KINDS[e.kind] ? KINDS[e.kind].label : e.kind} (${e.path})`);
      q.insert.run('blocked', ip, null, null, `score ${score}`, null, 0);
      console.warn(`Security: blocked ${ip} for ${BLOCK_MINUTES} minutes (score ${score})`);
      alert(`blocked|${ip}`, `We blocked address ${ip} for ${BLOCK_MINUTES} minutes. In the last hour it: ${[...new Set(what)].join('; ')}. See ${config.siteUrl}/admin/security`);
    }
  }
  const wide = q.wideScore.get();
  if (wide.s >= WIDE_ATTACK_SCORE) {
    alert('wide', `The site is getting a lot of suspicious traffic: ${wide.s} points from ${wide.ips} addresses in the last hour. That can be a spread-out attack (many addresses at once). See ${config.siteUrl}/admin/security`);
  }
}

// Paths that only scanners and attack tools ask for.
const PROBE = /(^|\/)(\.env|\.git|\.svn|\.hg|\.ds_store|\.aws|\.ssh|\.htaccess|\.htpasswd|wp-admin|wp-login|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|adminer|cgi-bin|server-status|actuator|vendor\/phpunit|boaform|hnap1|owa|autodiscover|solr|jenkins|config\.json|web\.config|backup|dump\.sql|database\.sql|\.sql|id_rsa|etc\/passwd|containers\/json|api\/v1\/pods)/i;
const PROBE_EXT = /\.(php\d?|asp|aspx|jsp|cgi|pl|sh|bak|old|swp|sql|db|sqlite|tar|gz|zip|rar|7z|ini|log|yml|yaml|env)(\/|$)/i;
// Attack strings in a link: SQL injection, script tags, path tricks, template and log4j tricks.
// (Kept narrow so a real search, like "select tiles from Bunnings", never trips it.)
const INJECTION = /(union(\s|\+|%20)+(all(\s|\+|%20)+)?select\b|'\s*(or|and)\s+'?\d+'?\s*=\s*'?\d|sleep\(\d|benchmark\(|waitfor(\s|\+|%20)+delay|<script|%3cscript|javascript:|onerror\s*=|\.\.\/|\.\.%2f|%2e%2e|\$\{jndi|\{\{.*\}\}|\/etc\/passwd|cmd\.exe|;\s*(wget|curl)\s)/i;

function looksLikeProbe(path) {
  return PROBE.test(path) || PROBE_EXT.test(path);
}

function decoded(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// Middleware: refuse blocked addresses, and note attack strings in links.
function guard(req, res, next) {
  const ip = ipKey(req.ip);
  if (q.isBlocked.get(ip) && !(req.user && req.user.role === 'admin')) {
    res.set('Retry-After', String(BLOCK_MINUTES * 60));
    return res.status(429).type('text').send('Too many suspicious requests from your connection. Try again in an hour. If this is a mistake, email ' + config.supportEmail);
  }
  const url = req.originalUrl || '';
  if (INJECTION.test(url) || INJECTION.test(decoded(url))) record(req, 'injection', clean(decoded(url), 200));
  next();
}

function unblock(ip) {
  return q.unblock.run(ip).changes > 0;
}

function overview() {
  return {
    recent: q.recent.all(200).map((e) => ({ ...e, label: KINDS[e.kind] ? KINDS[e.kind].label : e.kind })),
    topIps: q.topIps.all(),
    blocked: q.blockedNow.all(),
    counts: q.dayCounts.all().map((c) => ({ ...c, label: KINDS[c.kind] ? KINDS[c.kind].label : c.kind })),
    blockAt: BLOCK_AT,
  };
}

// A daily tidy-up of old events and expired blocks.
function start() {
  const tidy = () => {
    q.prune.run();
    q.pruneBlocks.run();
  };
  tidy();
  setInterval(tidy, 24 * 60 * 60 * 1000).unref();
}

// For tests: forget which alerts were sent.
function resetAlerts() {
  lastAlert.clear();
  heldBack.clear();
}

exports.KINDS = KINDS;
exports.record = record;
exports.guard = guard;
exports.looksLikeProbe = looksLikeProbe;
exports.unblock = unblock;
exports.overview = overview;
exports.start = start;
exports.resetAlerts = resetAlerts;
exports.onAlert = null;
