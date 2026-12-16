// Sends email through Resend or Postmark (whichever has a key set), using their HTTP APIs.
// Without a key, emails are logged instead, which is what you want locally and in tests.
//
// Every email is written to the emails table first, so there's a record of what went out even if
// the provider is down. Sending never throws: a failed email must not break the page that caused it.

const config = require('./config');
const db = require('./db');

const q = {
  insert: db.prepare('INSERT INTO emails (to_email, kind, subject, body_text) VALUES (?, ?, ?, ?)'),
  done: db.prepare("UPDATE emails SET status = ?, error = ?, sent_at = datetime('now') WHERE id = ?"),
};

const quiet = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
const pending = new Set();

// Outside production, the last few emails are kept in memory with their links intact, for tests
// and local testing. Never in production, where links are only ever in the email itself.
const outbox = [];

// Too many requests (429) and provider outages (5xx) are worth trying again; a bad address isn't.
async function providerError(name, res) {
  const err = new Error(`${name} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  err.retryable = res.status === 429 || res.status >= 500;
  return err;
}

// Alert and reminder emails carry List-Unsubscribe headers, so Gmail, Outlook and Apple Mail show their own
// Unsubscribe button and can turn alerts off in one tap (RFC 8058). Gmail and Yahoo expect these.
function unsubscribeHeaders(message) {
  if (!message.listUnsubscribe) return {};
  return { 'List-Unsubscribe': `<${message.listUnsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}

async function deliver(message) {
  const headers = unsubscribeHeaders(message);
  if (config.resendApiKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.resendApiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: config.emailFrom,
        to: [message.to],
        reply_to: message.replyTo || config.supportEmail,
        subject: message.subject,
        text: message.text,
        html: message.html,
        ...(Object.keys(headers).length ? { headers } : {}),
      }),
    });
    if (!res.ok) throw await providerError('Resend', res);
    return 'sent';
  }
  if (config.postmarkToken) {
    const res = await fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: {
        'x-postmark-server-token': config.postmarkToken,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        From: config.emailFrom,
        To: message.to,
        ReplyTo: message.replyTo || config.supportEmail,
        Subject: message.subject,
        TextBody: message.text,
        HtmlBody: message.html,
        MessageStream: 'outbound',
        ...(Object.keys(headers).length ? { Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })) } : {}),
      }),
    });
    if (!res.ok) throw await providerError('Postmark', res);
    return 'sent';
  }
  if (!quiet) console.log(`[email not sent, no provider] to ${message.to}: ${message.subject}`);
  return 'logged';
}

// message: { to, kind, subject, text, html }
function send(message) {
  if (!message || !message.to) return Promise.resolve();
  // Reset and invite links are live passwords, so they're blanked out in the log.
  const logged = message.text.replace(/\/(reset|invite|verify-email)\/[A-Za-z0-9_-]+/g, '/$1/[link removed]');
  const id = q.insert.run(message.to, message.kind, message.subject, logged).lastInsertRowid;
  if (!config.isProd) {
    outbox.push(message);
    if (outbox.length > 100) outbox.shift();
  }
  return attempt(message, id, 0);
}

// Minutes to wait before each retry. Retries are only timers in memory: they don't hold up
// shutdown, and a restart drops them (the email stays marked failed in the log).
const RETRY_MINUTES = [1, 10, 60];

function attempt(message, id, tries) {
  const p = deliver(message)
    .then((status) => q.done.run(status, null, id))
    .catch((err) => {
      // A network error (fetch throws TypeError) is worth retrying too.
      const retry = (err.retryable ?? err instanceof TypeError) && tries < RETRY_MINUTES.length;
      console.error(`Email ${id} to ${message.to} failed${retry ? ', will retry' : ''}:`, err.message);
      q.done.run('failed', err.message.slice(0, 500), id);
      if (retry) setTimeout(() => attempt(message, id, tries + 1), RETRY_MINUTES[tries] * 60 * 1000).unref();
    })
    .finally(() => pending.delete(p));
  pending.add(p);
  return p;
}

// For tests and shutdown: wait until every email in flight has finished.
function flush() {
  return Promise.all([...pending]);
}

module.exports = { send, flush, outbox };
