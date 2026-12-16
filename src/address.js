// Address suggestions for the job form, looked up on our server so the page only ever talks to us.
// With GOOGLE_PLACES_KEY: Google Places Autocomplete (New), limited to Australia.
// Without it: Photon (photon.komoot.io), free OpenStreetMap search, limited to WA. OpenStreetMap
// doesn't know every house number, so the number the customer typed is kept on a street match.
// Answers are cached for a day, and a slow or broken lookup just means no suggestions.

const config = require('./config');

// Western Australia, roughly: west, south, east, north.
const WA_BOX = '112.9,-35.3,129.1,-13.6';
const TIMEOUT_MS = 2500;
const cache = new Map();
const CACHE_MAX = 2000;
const DAY = 24 * 60 * 60 * 1000;

const lookup = {
  // Tests swap this for a stand-in.
  fetch: (...a) => fetch(...a),
};

function remember(key, list) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), list });
  return list;
}

// "12 Walter Rd" -> "12"; "Unit 3/45 Smith St" -> "3/45".
function typedNumber(q) {
  const m = q.match(/^\s*(?:(?:unit|u|apt|shop|lot)\s*)?(\d+[a-z]?(?:\s*[/-]\s*\d+[a-z]?)?)\b/i);
  return m ? m[1].replace(/\s+/g, '') : '';
}

function fromPhoton(features, q) {
  const num = typedNumber(q);
  const out = [];
  for (const f of features) {
    const p = f.properties || {};
    if (p.countrycode && p.countrycode !== 'AU') continue;
    if (p.state && p.state !== 'Western Australia') continue;
    const suburb = p.district || p.locality || p.suburb || (p.city !== 'Perth' ? p.city : '') || p.county || '';
    // They typed a house number: a different number on the same street is a different address.
    if (num && p.housenumber && p.housenumber.toLowerCase() !== num.toLowerCase()) continue;
    // A street itself comes back with its name and no street field.
    const street = p.street || (p.osm_key === 'highway' ? p.name : '');
    let first;
    if (street) first = `${p.housenumber || num} ${street}`.trim();
    else if (p.name && p.name !== suburb) first = p.name;
    else first = '';
    const parts = [first, [suburb, 'WA', p.postcode].filter(Boolean).join(' ')].filter(Boolean);
    if (!suburb && !first) continue;
    const text = parts.join(', ');
    if (!out.includes(text)) out.push(text);
  }
  return out.slice(0, 5);
}

async function photon(q) {
  const url = `https://photon.komoot.io/api/?${new URLSearchParams({ q, limit: '10', lang: 'en', bbox: WA_BOX })}`;
  const res = await lookup.fetch(url, {
    headers: { 'User-Agent': `${config.siteName} address lookup (${config.siteUrl})` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Photon ${res.status}`);
  return fromPhoton((await res.json()).features || [], q);
}

async function google(q, session) {
  const res = await lookup.fetch('https://places.googleapis.com/v1/places:autocomplete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': config.googlePlacesKey },
    body: JSON.stringify({
      input: q,
      includedRegionCodes: ['au'],
      languageCode: 'en-AU',
      // Perth to the Kimberley: prefer WA without ruling anything out.
      locationBias: { rectangle: { low: { latitude: -35.3, longitude: 112.9 }, high: { latitude: -13.6, longitude: 129.1 } } },
      ...(session ? { sessionToken: session } : {}),
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Google Places ${res.status}`);
  const data = await res.json();
  return (data.suggestions || [])
    .map((s) => s.placePrediction?.text?.text)
    .filter(Boolean)
    .map((t) => t.replace(/,\s*Australia$/, ''))
    .slice(0, 5);
}

let warned = 0;
async function suggest(raw, session = '') {
  const q = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (q.length < 4) return [];
  const key = q.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < DAY) return hit.list;
  try {
    return remember(key, config.googlePlacesKey ? await google(q, session) : await photon(q));
  } catch (err) {
    // Don't fill the log if the service is down: once every 10 minutes at most.
    if (Date.now() - warned > 10 * 60 * 1000) {
      warned = Date.now();
      console.warn('Address suggestions failed:', err.message);
    }
    return [];
  }
}

module.exports = { suggest, fromPhoton, typedNumber, lookup, clear: () => cache.clear() };
