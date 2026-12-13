// Messages: the inbox, one conversation (a job and a tradie business), and sending. The rules on who
// can write, and what, are in src/messages.js.

const express = require('express');
const messages = require('../messages');
const notify = require('../notify');
const db = require('../db');
const { flash, requireLogin } = require('../middleware');
const { hit } = require('../ratelimit');

const router = express.Router();

const q = {
  profile: db.prepare('SELECT business_name FROM tradie_profiles WHERE user_id = ?'),
  customer: db.prepare('SELECT name, company FROM users WHERE id = ?'),
};

router.get('/messages', requireLogin, (req, res) => {
  res.locals.robots = 'noindex, nofollow';
  res.render('pages/messages', { title: 'Messages', dashNav: 'messages', threads: messages.inbox(req) });
});

// The conversation's job and tradie, and which side the person viewing it is on.
function loadThread(req, res, next) {
  res.locals.robots = 'noindex, nofollow';
  const job = messages.job(Number(req.params.jobId));
  const tradieId = Number(req.params.tradieId);
  const side = messages.sideFor(req, job, tradieId);
  // Not theirs (or no such job): skip this route, so it ends as "page not found".
  if (!job || !side || !q.profile.get(tradieId)) return next('route');
  Object.assign(req, { job, tradieId, side });
  next();
}

router.get('/messages/:jobId/:tradieId', requireLogin, loadThread, (req, res) => {
  const { job, tradieId, side } = req;
  messages.markRead(job.id, tradieId, side);
  const customer = q.customer.get(job.customer_id);
  const here = `/messages/${job.id}/${tradieId}`;
  const draft = req.session.draft && req.session.draft.path === here ? req.session.draft.body : '';
  req.session.draft = null;
  res.render('pages/message-thread', {
    title: `Messages: ${job.title}`,
    dashNav: 'messages',
    job,
    side,
    tradieId,
    business: q.profile.get(tradieId).business_name,
    customerName: customer.company || customer.name,
    items: messages.thread(job.id, tradieId),
    cannotWrite: messages.cannotWrite(side, job, tradieId),
    contactsAllowed: messages.contactsAllowed(job, tradieId),
    maxLength: messages.MAX_LENGTH,
    draft,
  });
});

router.post('/messages/:jobId/:tradieId', requireLogin, loadThread, (req, res) => {
  const { job, tradieId, side } = req;
  const back = `/messages/${job.id}/${tradieId}`;
  // 30 messages in 10 minutes per person is plenty for a real conversation.
  if (!hit(`message|${req.user.id}`, 30, 10 * 60 * 1000)) {
    flash(req, 'error', "That's a lot of messages in a short time. Wait a few minutes, then try again.");
    return res.redirect(back);
  }
  const result = messages.send(req, job, tradieId, side, req.body.body);
  if (result.error) {
    // Keep what they typed so a refused message doesn't have to be written again.
    req.session.draft = { path: back, body: String(req.body.body || '').slice(0, messages.MAX_LENGTH) };
    flash(req, 'error', result.error);
    return res.redirect(back);
  }
  if (result.notify) notify.newMessage(job.id, tradieId, side, String(req.body.body).trim());
  res.redirect(`${back}#m${result.id}`);
});

module.exports = router;
