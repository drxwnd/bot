// Password rules, the same for every place a password is chosen: sign-up (the page, the job form and
// the tradie get-started flow), team invites, resets and changing it on the account page.
//
// At least 8 characters, not one of the passwords everyone tries first, not a run like 12345678 or
// aaaaaaaa, not the person's own name or email, and (on the live site) not one that has turned up
// in a known data breach. The page shows a strength meter as you type (public/js/app.js); this is
// the check that counts.

const crypto = require('crypto');
const config = require('./config');

const MIN = 8;
const MAX = 200;

// The most common passwords and the obvious ones for this site. Checked case-insensitively, and also
// with digits and symbols stripped off the end, so "Password123!" counts as "password".
const COMMON = new Set(
  `password passw0rd password1 123456 1234567 12345678 123456789 1234567890 0987654321 qwerty qwertyuiop
  qwerty123 asdfghjk asdfghjkl zxcvbnm 1q2w3e4r 1q2w3e4r5t qazwsx qazwsxedc abc123 abcd1234 abcdefgh
  iloveyou letmein welcome welcome1 monkey dragon football baseball basketball soccer cricket footy
  sunshine princess master shadow superman batman trustno1 starwars whatever freedom hello hello123
  michael jennifer jordan23 charlie thomas daniel matthew joshua andrew jessica ashley hunter ranger
  buster tigger summer winter autumn spring killer pepper ginger cheese chocolate cookie banana orange
  computer internet google facebook instagram samsung iphone secret secret123 changeme default admin
  administrator root login guest test test1234 testing qwer1234 aaaaaa11 zaq12wsx 11111111 00000000
  88888888 99999999 12121212 11223344 147258369 987654321 696969 6969696969 harley mustang corvette
  ferrari porsche holden commodore ford falcon toyota hilux ranger landcruiser
  australia aussie perth perthwa westernaustralia fremantle eagles dockers westcoast
  tradie tradies tradebench trade-bench tradesman plumber electrician carpenter builder sparky chippy
  tiler painter handyman roofer concreter landscaper bricky
  mypassword newpassword yourpassword passwordpassword nopassword`.split(/\s+/).filter(Boolean),
);

const lower = (s) => String(s || '').toLowerCase();

// "Password123!" -> "password", "Summer2026" -> "summer".
const stem = (pw) => lower(pw).replace(/[\d\W_]+$/, '');

// The same character over and over, or a straight run up or down: aaaaaaaa, 12345678, abcdefgh, 98765432.
function isRun(pw) {
  const s = lower(pw);
  if (/^(.)\1+$/.test(s)) return true;
  if (/^(..)\1+$/.test(s) || /^(...)\1+$/.test(s)) return true;
  let up = true;
  let down = true;
  for (let i = 1; i < s.length; i++) {
    const d = s.charCodeAt(i) - s.charCodeAt(i - 1);
    if (d !== 1) up = false;
    if (d !== -1) down = false;
  }
  return up || down;
}

// Words from the person's own details that shouldn't make up most of their password.
function personalWords({ email, name, business } = {}) {
  const words = [];
  const local = lower(email).split('@')[0];
  for (const s of [local, name, business]) {
    const parts = lower(s).split(/[^a-z0-9]+/).filter(Boolean);
    // "Sam Jones" gives "samjones" as well as "jones" ("sam" alone is too short to judge).
    words.push(parts.join(''), ...parts);
  }
  // Longest first, so "samjones" is taken out before "jones".
  return [...new Set(words)].filter((w) => w.length >= 4).sort((a, b) => b.length - a.length);
}

// The first problem with a password, or null if it's fine. Doesn't go online; see `problem`.
function weakness(password, who = {}) {
  const pw = String(password || '');
  if (pw.length < MIN) return `Use at least ${MIN} characters for your password.`;
  if (pw.length > MAX) return `Use ${MAX} characters or fewer for your password.`;
  if (!pw.trim()) return "Your password can't be just spaces.";
  const s = lower(pw);
  if (COMMON.has(s) || COMMON.has(stem(pw)) || isRun(pw)) {
    return "That password is too easy to guess. Try three or four unrelated words, like 'kettle-orbit-gecko-plum'.";
  }
  // Mostly made of their own name or email, e.g. sam.jones@... choosing "samjones1".
  const left = personalWords(who).reduce((rest, w) => rest.split(w).join(''), s);
  if (left.replace(/[\d\W_]/g, '').length < 3 && left.length < s.length) {
    return "Don't build your password from your name or email. Try three or four unrelated words instead.";
  }
  if (lower(who.email) && s === lower(who.email)) return "Don't use your email address as your password.";
  return null;
}

// Whether the password is in the Have I Been Pwned list of passwords from real data breaches. Only
// the first 5 characters of its SHA-1 hash leave the server (k-anonymity), so the password itself is
// never sent. Only on the live site; if the service is slow or down, we let the password through
// rather than stop people signing up.
async function breached(password) {
  if (!config.isProd || process.env.PWNED_CHECK === '0') return false;
  const sha = crypto.createHash('sha1').update(String(password)).digest('hex').toUpperCase();
  const prefix = sha.slice(0, 5);
  const suffix = sha.slice(5);
  try {
    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { 'Add-Padding': 'true', 'User-Agent': 'Tradebench password check' },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return false;
    const body = await res.text();
    return body.split('\n').some((line) => {
      const [hash, count] = line.trim().split(':');
      return hash === suffix && Number(count) > 0;
    });
  } catch {
    return false;
  }
}

const BREACHED = 'That password has turned up in a known data breach, so attackers try it first. Pick a different one, like three or four unrelated words.';

// Everything, including the breach check. Returns the first problem or null.
async function problem(password, who = {}) {
  return weakness(password, who) || ((await breached(password)) ? BREACHED : null);
}

module.exports = { MIN, MAX, weakness, breached, problem, BREACHED };
