// Looks up an ABN on the Australian Business Register (ABN Lookup's free JSON web service), for the
// admin's person page: the registered name, whether it's active, GST, state. Needs ABR_GUID (see config).
// Without it this returns null and the page links to the ABR to check by hand. Answers are kept for a day.

const config = require('./config');

const DAY = 24 * 60 * 60 * 1000;
const cache = new Map();

// The service answers in JSONP: cb({...}).
function parse(text) {
  const m = String(text).match(/^\s*[\w$]*\(([\s\S]*)\)\s*;?\s*$/);
  const d = JSON.parse(m ? m[1] : text);
  if (d.Message) return { error: d.Message };
  if (!d.Abn) return { error: 'The ABN register has no record of that ABN.' };
  const names = Array.isArray(d.BusinessName) ? d.BusinessName.filter((n) => typeof n === 'string').slice(0, 6) : [];
  return {
    abn: String(d.Abn),
    status: String(d.AbnStatus || ''),
    active: d.AbnStatus === 'Active',
    since: d.AbnStatusEffectiveFrom || null,
    name: String(d.EntityName || ''),
    type: String(d.EntityTypeName || ''),
    gst: d.Gst || null,
    state: String(d.AddressState || ''),
    postcode: String(d.AddressPostcode || ''),
    businessNames: names,
  };
}

async function lookup(abn) {
  abn = String(abn || '').replace(/\s/g, '');
  if (!config.abrGuid || !/^\d{11}$/.test(abn)) return null;
  const kept = cache.get(abn);
  if (kept && Date.now() - kept.at < DAY) return kept.value;
  let value;
  try {
    const url = `https://abr.business.gov.au/json/AbnDetails.aspx?abn=${abn}&callback=cb&guid=${encodeURIComponent(config.abrGuid)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`ABR ${res.status}`);
    value = parse(await res.text());
  } catch {
    // Not kept, so the next page view tries again.
    return { error: "Couldn't reach the ABN register just now. Use the look-up link instead." };
  }
  if (cache.size > 500) cache.clear();
  cache.set(abn, { at: Date.now(), value });
  return value;
}

module.exports = { lookup, parse };
