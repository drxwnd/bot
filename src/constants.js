const TRADES = [
  { slug: 'tiling', name: 'Tiling' },
  { slug: 'plumbing', name: 'Plumbing' },
  { slug: 'electrical', name: 'Electrical' },
  { slug: 'carpentry', name: 'Carpentry' },
  { slug: 'painting', name: 'Painting' },
  { slug: 'roofing', name: 'Roofing & gutters' },
  { slug: 'bricklaying', name: 'Bricklaying' },
  { slug: 'plastering', name: 'Plastering' },
  { slug: 'concreting', name: 'Concreting' },
  { slug: 'landscaping', name: 'Landscaping & reticulation' },
  { slug: 'fencing', name: 'Fencing & gates' },
  { slug: 'aircon', name: 'Air con & heating' },
  { slug: 'handyman', name: 'Handyman' },
  { slug: 'renovation', name: 'Renovation & extensions' },
  { slug: 'locksmith', name: 'Locks & security' },
  { slug: 'appliances', name: 'Appliance repair' },
  { slug: 'welding', name: 'Welding & fabrication' },
  { slug: 'fitting', name: 'Mechanical fitting' },
  { slug: 'scaffolding', name: 'Scaffolding' },
  { slug: 'other', name: 'Something else' },
];

// Kinds of work, in two groups: residential (one kind) and commercial (hotels, mining and any other
// commercial building). The slugs are stored on jobs and profiles, so they never change; the names can.
const SECTOR_GROUPS = [
  { slug: 'residential', name: 'Residential', short: 'Homes, rentals and units' },
  { slug: 'commercial', name: 'Commercial', short: 'Hotels, mine sites, offices, shops and warehouses' },
];

const SECTORS = [
  {
    slug: 'housing',
    group: 'residential',
    name: 'Residential',
    short: 'Homes, rentals and units',
    path: '/housing',
    // What the extra job field is called for this sector, if it has one.
    extraLabel: null,
  },
  {
    slug: 'hotels',
    group: 'commercial',
    name: 'Hotels & accommodation',
    short: 'Hotels, motels, short-stay and serviced apartments',
    path: '/hotels',
    extraLabel: 'Access and timing',
    extraHint: 'When can work happen? e.g. between 10am and 2pm, after checkout, rooms we can block out, guest areas to avoid.',
  },
  {
    slug: 'mining',
    group: 'commercial',
    name: 'Mining & resources',
    short: 'Mine sites, camps, workshops and offices',
    path: '/mining',
    extraLabel: 'Site requirements',
    extraHint: 'Inductions, tickets, medicals, PPE, FIFO or DIDO, and whether flights, meals and accommodation are provided.',
  },
  {
    // Anything commercial that isn't a hotel or a mine, so nobody is stuck choosing the wrong one.
    slug: 'commercial',
    group: 'commercial',
    name: 'Other commercial',
    short: 'Offices, shops, warehouses, schools, clubs and the like',
    path: null,
    extraLabel: 'Access and timing',
    extraHint: 'When can work happen? e.g. after hours or weekends, who lets the tradie in, areas to keep clear.',
  },
];

// Tradies pick the ones they'll travel to.
const REGIONS = [
  { slug: 'cbd', name: 'Perth CBD & inner city', group: 'Perth metro' },
  { slug: 'western', name: 'Western suburbs', group: 'Perth metro' },
  { slug: 'northern', name: 'Northern suburbs', group: 'Perth metro' },
  { slug: 'north-east', name: 'Swan Valley & north-east', group: 'Perth metro' },
  { slug: 'eastern', name: 'Eastern suburbs & hills', group: 'Perth metro' },
  { slug: 'south-east', name: 'South-east', group: 'Perth metro' },
  { slug: 'southern', name: 'Southern suburbs', group: 'Perth metro' },
  { slug: 'fremantle', name: 'Fremantle & surrounds', group: 'Perth metro' },
  { slug: 'peel', name: 'Rockingham, Kwinana & Peel', group: 'Perth metro' },
  { slug: 'south-west', name: 'South West (Bunbury, Margaret River)', group: 'Regional WA' },
  { slug: 'great-southern', name: 'Great Southern (Albany)', group: 'Regional WA' },
  { slug: 'wheatbelt', name: 'Wheatbelt', group: 'Regional WA' },
  { slug: 'mid-west', name: 'Mid West (Geraldton)', group: 'Regional WA' },
  { slug: 'goldfields', name: 'Goldfields-Esperance (Kalgoorlie)', group: 'Regional WA' },
  { slug: 'pilbara', name: 'Pilbara (Karratha, Port Hedland, Newman)', group: 'Regional WA' },
  { slug: 'kimberley', name: 'Kimberley (Broome, Kununurra)', group: 'Regional WA' },
];

const REGION_GROUPS = ['Perth metro', 'Regional WA'];

const TIMINGS = [
  { slug: 'urgent', name: 'Urgent, within a few days' },
  { slug: 'two-weeks', name: 'Within two weeks' },
  { slug: 'month', name: 'Within a month' },
  { slug: 'flexible', name: 'Flexible / just getting prices' },
];

const BUDGETS = [
  { slug: 'under-500', name: 'Under $500' },
  { slug: '500-2k', name: '$500 – $2,000' },
  { slug: '2k-10k', name: '$2,000 – $10,000' },
  { slug: '10k-50k', name: '$10,000 – $50,000' },
  { slug: 'over-50k', name: '$50,000+' },
  // The customer has no figure in mind and wants tradies to say what they'd do it for.
  { slug: 'offers', name: 'Open to offers' },
  { slug: 'unsure', name: 'Not sure yet' },
];

// Lookups have no prototype, so "constructor" or "__proto__" from a form never counts as a valid option.
const dict = (obj) => Object.assign(Object.create(null), obj);
const lookup = (list) => dict(Object.fromEntries(list.map((x) => [x.slug, x.name])));

// The value if it's one of the map's own keys, otherwise the fallback. Repeated form fields arrive as
// arrays, which are refused too.
const oneOf = (map, value, fallback = '') => (typeof value === 'string' && Object.hasOwn(map, value) ? value : fallback);

// Licences and registrations WA law needs for some trades. A tradie is only verified for one of these
// trades (sees its jobs, can quote) once we've checked a licence of a listed kind on the register.
//   register: where we check it. 'wa' = WA Online Licence Search, 'arc' = ARC licence check.
//   searchAs: the record type to pick in that search.
const LICENCES = [
  { slug: 'electrical-contractor', name: 'Electrical contractor licence', register: 'wa', searchAs: 'Electrical Contractor' },
  { slug: 'electrical-worker', name: "Electrician's licence", register: 'wa', searchAs: 'Electrical Worker' },
  { slug: 'plumbing-contractor', name: 'Plumbing contractor licence', register: 'wa', searchAs: 'Plumbing Contractor' },
  { slug: 'plumber', name: 'Tradesperson plumber licence', register: 'wa', searchAs: 'Tradesperson Plumber' },
  { slug: 'gasfitting', name: 'Gasfitting permit', register: 'wa', searchAs: 'Gasfitting Permit' },
  { slug: 'painter', name: 'Painter registration', register: 'wa', searchAs: 'Painting Practitioner or Painting Contractor' },
  { slug: 'builder', name: 'Builder registration', register: 'wa', searchAs: 'Building Contractor or Building Practitioner' },
  { slug: 'arc', name: 'ARC refrigerant handling licence', register: 'arc', searchAs: 'ARC licence number' },
  { slug: 'scaffolding', name: 'High risk work licence (scaffolding)', register: 'wa', searchAs: 'High risk work licence' },
];
const licenceName = Object.fromEntries(LICENCES.map((l) => [l.slug, l.name]));
const REGISTERS = {
  wa: { name: 'WA Online Licence Search', url: 'https://ols.demirs.wa.gov.au/search' },
  arc: { name: 'ARC licence check', url: 'https://www.lookforthetick.com.au/licence-check/' },
};
// Trades that need one of these licences (any one of the kinds listed) before a tradie gets their jobs.
const TRADE_LICENCES = {
  electrical: ['electrical-contractor'],
  plumbing: ['plumbing-contractor'],
  aircon: ['arc'],
  painting: ['painter'],
  scaffolding: ['scaffolding'],
};

module.exports = {
  LICENCES,
  licenceName,
  REGISTERS,
  TRADE_LICENCES,
  TRADES,
  SECTORS,
  SECTOR_GROUPS,
  sectorsIn: (group) => SECTORS.filter((s) => s.group === group),
  REGIONS,
  REGION_GROUPS,
  TIMINGS,
  BUDGETS,
  tradeName: lookup(TRADES),
  sectorName: lookup(SECTORS),
  sectorBySlug: dict(Object.fromEntries(SECTORS.map((x) => [x.slug, x]))),
  regionName: lookup(REGIONS),
  timingName: lookup(TIMINGS),
  budgetName: lookup(BUDGETS),
  dict,
  oneOf,
};
