// Messages between a customer and a tradie about one job, so questions and arrangements stay on the
// platform (and on record if there's a dispute) instead of moving to phone and text.
//
// A conversation ("thread") is one job + one tradie business: job_id + tradie_id (the tradie account
// owner). The customer side is the job's customer account. Team members act for their account: on the
// tradie side anyone who can quote, on the customer side anyone who can post jobs. Admins can read any
// conversation (for disputes) but don't write in them.
//
// Until the customer has paid that tradie, messages can't carry phone numbers, emails or links, the
// same rule as quotes and job posts, so the job (and our fee) stays on the platform. Once paid, both
// sides already have each other's details, so anything goes.

const db = require('./db');
const { can } = require('./permissions');
const { hasContactDetails } = require('./helpers');

const MAX_LENGTH = 2000;

const q = {
  job: db.prepare('SELECT * FROM jobs WHERE id = ?'),
  profile: db.prepare('SELECT * FROM tradie_profiles WHERE user_id = ?'),
  quoteBy: db.prepare("SELECT * FROM quotes WHERE job_id = ? AND tradie_id = ? AND status != 'withdrawn'"),
  acceptedTradie: db.prepare('SELECT tradie_id FROM quotes WHERE id = ?'),
  thread: db.prepare(`
    SELECT m.*, u.name AS sender_name FROM messages m JOIN users u ON u.id = m.sender_id
    WHERE m.job_id = ? AND m.tradie_id = ? ORDER BY m.id`),
  count: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE job_id = ? AND tradie_id = ?'),
  insert: db.prepare('INSERT INTO messages (job_id, tradie_id, sender_id, from_side, body) VALUES (?, ?, ?, ?, ?)'),
  markRead: db.prepare(`
    UPDATE messages SET read_at = datetime('now') WHERE job_id = ? AND tradie_id = ? AND from_side != ? AND read_at IS NULL`),
  // Unread messages from this side in the thread sent in the last 30 minutes: if there are any, the
  // other side has already been emailed about them, so a new one doesn't send another email.
  recentUnread: db.prepare(`
    SELECT COUNT(*) AS n FROM messages WHERE job_id = ? AND tradie_id = ? AND from_side = ? AND read_at IS NULL
      AND created_at > datetime('now', '-30 minutes')`),
  unreadCustomer: db.prepare(`
    SELECT COUNT(*) AS n FROM messages m JOIN jobs j ON j.id = m.job_id
    WHERE j.customer_id = ? AND m.from_side = 'tradie' AND m.read_at IS NULL`),
  unreadTradie: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE tradie_id = ? AND from_side = 'customer' AND read_at IS NULL"),
  // The inbox: one row per conversation, newest first.
  inboxCustomer: db.prepare(`
    SELECT m.job_id, m.tradie_id, j.title, j.status AS job_status, p.business_name AS other_name,
      MAX(m.id) AS last_id, SUM(m.from_side = 'tradie' AND m.read_at IS NULL) AS unread
    FROM messages m JOIN jobs j ON j.id = m.job_id JOIN tradie_profiles p ON p.user_id = m.tradie_id
    WHERE j.customer_id = ? GROUP BY m.job_id, m.tradie_id ORDER BY last_id DESC LIMIT 200`),
  inboxTradie: db.prepare(`
    SELECT m.job_id, m.tradie_id, j.title, j.status AS job_status, u.name AS other_name, j.suburb,
      MAX(m.id) AS last_id, SUM(m.from_side = 'customer' AND m.read_at IS NULL) AS unread
    FROM messages m JOIN jobs j ON j.id = m.job_id JOIN users u ON u.id = j.customer_id
    WHERE m.tradie_id = ? GROUP BY m.job_id, m.tradie_id ORDER BY last_id DESC LIMIT 200`),
  inboxAdmin: db.prepare(`
    SELECT m.job_id, m.tradie_id, j.title, j.status AS job_status, p.business_name AS other_name,
      MAX(m.id) AS last_id, 0 AS unread
    FROM messages m JOIN jobs j ON j.id = m.job_id JOIN tradie_profiles p ON p.user_id = m.tradie_id
    GROUP BY m.job_id, m.tradie_id ORDER BY last_id DESC LIMIT 200`),
  message: db.prepare('SELECT body, from_side, created_at FROM messages WHERE id = ?'),
};

const today = () => new Date().toISOString().slice(0, 10);

// Which side of this conversation the logged-in person is on: 'customer', 'tradie', 'admin' or null.
function sideFor(req, job, tradieId) {
  if (!req.user || !job) return null;
  if (req.user.role === 'admin') return 'admin';
  if (req.user.role === 'customer' && job.customer_id === req.account.ownerId && can(req, 'post')) return 'customer';
  if (req.user.role === 'tradie' && tradieId === req.account.ownerId && can(req, 'quote')) return 'tradie';
  return null;
}

// The tradie this job went to, or null while it's still taking quotes.
function awardedTradie(job) {
  if (!job.accepted_quote_id) return null;
  const row = q.acceptedTradie.get(job.accepted_quote_id);
  return row ? row.tradie_id : null;
}

// Whether `side` can send a message in this conversation now. Returns null if so, or the reason not.
function cannotWrite(side, job, tradieId) {
  if (side === 'admin') return 'Admins can read conversations but not write in them.';
  if (side !== 'customer' && side !== 'tradie') return 'You can only message about your own jobs.';
  if (job.status === 'cancelled') return 'This job was closed, so the conversation is closed too.';
  const winner = awardedTradie(job);
  if (winner && winner !== tradieId) return 'This job went to another tradie, so this conversation is closed.';
  if (!winner) {
    // Before a quote is accepted, the tradie must be one who could quote on the job.
    const profile = q.profile.get(tradieId);
    const fits = profile && profile.status === 'approved' && (job.trade === 'other' || profile.trades.split(',').includes(job.trade));
    if (!fits) return 'This tradie can no longer quote on the job.';
    if (job.status !== 'open') return 'This job is no longer taking quotes.';
    // A customer can reply to a tradie who's written or quoted, but doesn't start conversations cold.
    if (side === 'customer' && !q.count.get(job.id, tradieId).n && !q.quoteBy.get(job.id, tradieId)) {
      return 'You can message a tradie once they quote or ask you something.';
    }
    if (side === 'tradie' && (!profile.insurance_expiry || profile.insurance_expiry < today())) {
      return 'Your insurance has expired. Update it in your business details to keep messaging customers.';
    }
  }
  return null;
}

// Once that tradie has been paid for the job, both sides have each other's details anyway.
const contactsAllowed = (job, tradieId) => (job.status === 'paid' || job.status === 'completed') && awardedTradie(job) === tradieId;

const NO_CONTACTS = "Keep phone numbers, emails and links out of messages until the job's paid. You'll both get each other's details then.";

// Send a message. Returns { error } or { id, notify } (notify: whether to email the other side).
function send(req, job, tradieId, side, rawBody) {
  const body = String(rawBody || '').replace(/\r\n/g, '\n').trim().slice(0, MAX_LENGTH);
  if (!body) return { error: 'Write a message first.' };
  const reason = cannotWrite(side, job, tradieId);
  if (reason) return { error: reason };
  if (!contactsAllowed(job, tradieId) && hasContactDetails(body)) return { error: NO_CONTACTS };
  const notify = !q.recentUnread.get(job.id, tradieId, side).n;
  const id = Number(q.insert.run(job.id, tradieId, req.user.id, side, body).lastInsertRowid);
  return { id, notify };
}

function thread(jobId, tradieId) {
  return q.thread.all(jobId, tradieId);
}

function markRead(jobId, tradieId, side) {
  if (side === 'customer' || side === 'tradie') q.markRead.run(jobId, tradieId, side);
}

// Unread messages for the logged-in account, for the header.
function unreadFor(req) {
  if (!req.user || !req.account) return 0;
  if (req.user.role === 'customer' && can(req, 'post')) return q.unreadCustomer.get(req.account.ownerId).n;
  if (req.user.role === 'tradie' && can(req, 'quote')) return q.unreadTradie.get(req.account.ownerId).n;
  return 0;
}

function inbox(req) {
  let rows = [];
  if (req.user.role === 'admin') rows = q.inboxAdmin.all();
  else if (req.user.role === 'customer' && can(req, 'post')) rows = q.inboxCustomer.all(req.account.ownerId);
  else if (req.user.role === 'tradie' && can(req, 'quote')) rows = q.inboxTradie.all(req.account.ownerId);
  return rows.map((r) => ({ ...r, last: q.message.get(r.last_id) }));
}

module.exports = { sideFor, cannotWrite, contactsAllowed, send, thread, markRead, unreadFor, inbox, awardedTradie, MAX_LENGTH, job: (id) => q.job.get(id) };
