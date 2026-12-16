// Licences for the trades that need one (TRADE_LICENCES in constants.js). A tradie adds the licence
// number, we check it on the government register and mark it checked, and only then do they get that
// trade's jobs and can quote on them. Their other trades aren't held up.

const db = require('./db');
const C = require('./constants');

const q = {
  forTradie: db.prepare('SELECT * FROM tradie_licences WHERE user_id = ? ORDER BY created_at'),
  one: db.prepare('SELECT * FROM tradie_licences WHERE id = ?'),
  checkedKinds: db.prepare("SELECT kind FROM tradie_licences WHERE user_id = ? AND status = 'checked'"),
  upsert: db.prepare(`
    INSERT INTO tradie_licences (user_id, kind, number) VALUES (?, ?, ?)
    ON CONFLICT (user_id, kind) DO UPDATE SET number = excluded.number, status = 'pending', note = NULL,
      checked_at = NULL, checked_by = NULL, created_at = datetime('now')
    WHERE tradie_licences.number != excluded.number OR tradie_licences.status = 'rejected'`),
  remove: db.prepare("DELETE FROM tradie_licences WHERE id = ? AND user_id = ? AND status != 'checked'"),
  decide: db.prepare("UPDATE tradie_licences SET status = ?, note = ?, checked_at = datetime('now'), checked_by = ? WHERE id = ?"),
  waiting: db.prepare("SELECT COUNT(*) AS n FROM tradie_licences WHERE status = 'pending'"),
};

// Licence numbers: letters, digits, spaces, dashes and slashes only, upper case.
function cleanNumber(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9 /-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
}

const needsLicence = (trade) => Boolean(C.TRADE_LICENCES[trade]);

// Can this tradie take jobs in this trade? Trades without a licence rule always can.
function canWork(userId, trade, checked = null) {
  const kinds = C.TRADE_LICENCES[trade];
  if (!kinds) return true;
  const have = checked || new Set(q.checkedKinds.all(userId).map((r) => r.kind));
  return kinds.some((k) => have.has(k));
}

// A lookup for one tradie, for filtering many jobs at once.
function workChecker(userId) {
  const have = new Set(q.checkedKinds.all(userId).map((r) => r.kind));
  return (trade) => canWork(userId, trade, have);
}

// For each of the tradie's trades that needs a licence: where it's at.
//   checked: verified for this trade. pending: given, we're checking. rejected: we couldn't confirm it.
//   missing: nothing given yet.
function tradeStatus(userId, trades) {
  const list = q.forTradie.all(userId);
  return (trades || []).filter(needsLicence).map((trade) => {
    const kinds = C.TRADE_LICENCES[trade];
    const mine = list.filter((l) => kinds.includes(l.kind));
    const status = mine.some((l) => l.status === 'checked') ? 'checked'
      : mine.some((l) => l.status === 'pending') ? 'pending'
        : mine.some((l) => l.status === 'rejected') ? 'rejected' : 'missing';
    return { trade, tradeName: C.tradeName[trade], kinds, licenceName: C.licenceName[kinds[0]], status };
  });
}

module.exports = {
  forTradie: (userId) => q.forTradie.all(userId),
  one: (id) => q.one.get(id),
  add: (userId, kind, number) => q.upsert.run(userId, kind, cleanNumber(number)),
  remove: (id, userId) => q.remove.run(id, userId).changes > 0,
  decide: (id, status, note, adminId) => q.decide.run(status, note || null, adminId, id),
  waitingCount: () => q.waiting.get().n,
  cleanNumber,
  needsLicence,
  canWork,
  workChecker,
  tradeStatus,
};
