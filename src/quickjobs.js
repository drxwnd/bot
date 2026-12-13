// Quick jobs: small, well-defined jobs a tradie can do in an hour or two, like swapping an oven or a tap.
// Each one opens the job form already filled in (trade, title, budget), so posting takes a minute, and
// shows up on the jobs board with a "Quick job" tag so tradies can fit them in between bigger work.
//
// `note` is shown on the form. Keep the licence wording accurate for WA: electrical work needs a
// licensed electrician, plumbing a licensed plumber, and gas a licensed gasfitter.

const { dict } = require('./constants');

const ELECTRICAL = "Electrical work in WA has to be done by a licensed electrician. We check every electrician's licence before they can quote.";
const PLUMBING = "Plumbing work in WA has to be done by a licensed plumber. We check every plumber's licence before they can quote.";

const QUICK_JOBS = [
  {
    slug: 'oven-swap',
    name: 'Oven swap or removal',
    trade: 'electrical',
    blurb: 'Take out an old wall or freestanding oven, put a new one in, and take the old one away.',
    note: `${ELECTRICAL} Gas ovens need a licensed gasfitter: say so in the details.`,
    example: 'Swap a 60cm wall oven for a new one I\'ve bought, and take the old one away',
  },
  {
    slug: 'cooktop-swap',
    name: 'Cooktop swap',
    trade: 'electrical',
    blurb: 'Replace an electric or induction cooktop. Gas cooktops need a gasfitter.',
    note: `${ELECTRICAL} For a gas cooktop, pick Plumbing and say it's gas: gas work needs a licensed gasfitter.`,
    example: 'Replace a 60cm ceramic cooktop with a new induction one',
  },
  {
    slug: 'rangehood',
    name: 'Rangehood install or swap',
    trade: 'electrical',
    blurb: 'Fit a new rangehood, or swap out one that\'s stopped working.',
    note: ELECTRICAL,
    example: 'Swap the old rangehood for a new 60cm one (same size and spot)',
  },
  {
    slug: 'light-fan',
    name: 'Light fitting or ceiling fan',
    trade: 'electrical',
    blurb: 'Swap light fittings, fit a ceiling fan, or replace downlights with LEDs.',
    note: ELECTRICAL,
    example: 'Replace 6 old halogen downlights with LED ones',
  },
  {
    slug: 'power-point',
    name: 'Extra power point',
    trade: 'electrical',
    blurb: 'Add a power point, or move or replace one that\'s damaged.',
    note: ELECTRICAL,
    example: 'Add a double power point next to the bed in the main bedroom',
  },
  {
    slug: 'smoke-alarm',
    name: 'Smoke alarm replacement',
    trade: 'electrical',
    blurb: 'Replace expired or chirping hardwired smoke alarms.',
    note: ELECTRICAL,
    example: 'Replace 3 hardwired smoke alarms that are over 10 years old',
  },
  {
    slug: 'tap-swap',
    name: 'Tap or mixer swap',
    trade: 'plumbing',
    blurb: 'Fix a dripping tap or put in a new kitchen, basin or shower mixer.',
    note: PLUMBING,
    example: 'Replace the kitchen mixer tap with a new one I\'ve bought',
  },
  {
    slug: 'toilet',
    name: 'Toilet repair or swap',
    trade: 'plumbing',
    blurb: 'A toilet that keeps running, a leaking cistern, or a new toilet suite.',
    note: PLUMBING,
    example: 'Toilet cistern keeps running after flushing. Fix or replace the inlet valve',
  },
  {
    slug: 'dishwasher',
    name: 'Dishwasher install',
    trade: 'plumbing',
    blurb: 'Connect a new dishwasher to the water and drain, or swap out an old one.',
    note: `${PLUMBING} If it needs a new power point, say so: that part needs an electrician.`,
    example: 'Swap the old dishwasher for a new one. Power point and taps are already there',
  },
  {
    slug: 'aircon-service',
    name: 'Air con service or clean',
    trade: 'aircon',
    blurb: 'Clean and service a split system before summer, or check one that isn\'t cooling.',
    note: 'Work on the refrigerant side of an air con needs a refrigerant handling licence.',
    example: 'Clean and service 2 split systems before summer',
  },
  {
    slug: 'lock-change',
    name: 'Lock change',
    trade: 'locksmith',
    blurb: 'Rekey or change locks after moving in or losing a key.',
    note: null,
    example: 'Change the front and back door locks after moving in',
  },
  {
    slug: 'tv-mount',
    name: 'TV wall mount',
    trade: 'handyman',
    blurb: 'Mount a TV on the wall, with the cables tidied away where possible.',
    note: 'New power points behind the TV need an electrician: say so in the details.',
    example: 'Mount a 65 inch TV on a plasterboard wall (I have the bracket)',
  },
  {
    slug: 'flatpack',
    name: 'Flat-pack assembly',
    trade: 'handyman',
    blurb: 'Put together beds, wardrobes, desks and other flat-pack furniture.',
    note: null,
    example: 'Assemble a wardrobe and a bed frame (both flat-pack)',
  },
  {
    slug: 'hang-it',
    name: 'Hang shelves, blinds or curtains',
    trade: 'handyman',
    blurb: 'Shelves, mirrors, curtain rods, blinds and pictures, hung straight and secure.',
    note: null,
    example: 'Hang 3 floating shelves and a large mirror',
  },
  {
    slug: 'door-fix',
    name: 'Sticking door or broken handle',
    trade: 'handyman',
    blurb: 'Doors that stick or won\'t latch, and handles or hinges that need replacing.',
    note: null,
    example: 'Two internal doors stick in summer and one handle is loose',
  },
  {
    slug: 'gutter-clean',
    name: 'Gutter clean',
    trade: 'roofing',
    blurb: 'Clear the gutters and downpipes before the wet season.',
    note: null,
    example: 'Clean the gutters on a single-storey house',
  },
  {
    slug: 'retic-fix',
    name: 'Reticulation fix',
    trade: 'landscaping',
    blurb: 'Broken sprinklers, a leaking pipe, or a controller that won\'t run.',
    note: null,
    example: 'Two sprinklers broken and one station won\'t turn on',
  },
  {
    slug: 'patch-wall',
    name: 'Patch a hole in a wall',
    trade: 'plastering',
    blurb: 'Patch and sand holes or cracks in plasterboard, ready for paint.',
    note: null,
    example: 'Patch a fist-sized hole in a plasterboard wall and a few small ones',
  },
  {
    slug: 'tile-replace',
    name: 'Replace a few cracked tiles',
    trade: 'tiling',
    blurb: 'Swap out a handful of cracked or loose tiles, or regrout a small area.',
    note: 'If you have spare tiles from when it was laid, say so.',
    example: 'Replace 4 cracked floor tiles in the laundry (I have spares)',
  },
  {
    slug: 'gate-fence',
    name: 'Gate or fence repair',
    trade: 'fencing',
    blurb: 'A gate that won\'t close, a broken latch, or a few fence panels or palings.',
    note: null,
    example: 'Side gate drags on the ground and the latch doesn\'t catch',
  },
];

const quickBySlug = dict(Object.fromEntries(QUICK_JOBS.map((q) => [q.slug, q])));
const quickName = dict(Object.fromEntries(QUICK_JOBS.map((q) => [q.slug, q.name])));

// The ones shown on the homepage, in this order.
const FEATURED = ['oven-swap', 'tap-swap', 'light-fan', 'aircon-service', 'tv-mount', 'lock-change', 'toilet', 'flatpack'];

module.exports = { QUICK_JOBS, quickBySlug, quickName, FEATURED };
