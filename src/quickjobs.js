// Quick jobs: small, well-defined jobs a tradie can do in an hour or two, like swapping an oven or a tap.
// Each one is a template: it opens the job form already filled in (trade, title, budget, and an example
// in the details box), so posting takes a minute. Quick jobs show up on the jobs board with a "Quick
// job" tag so tradies can fit them in between bigger work. The Quick jobs page has a search over the
// name, description and `words` (other things people call it).
//
// `note` is shown on the form. Keep the licence wording accurate for WA: electrical work needs a
// licensed electrician, plumbing a licensed plumber, gas a licensed gasfitter, and painting over $1,000
// a registered painter.

const { dict } = require('./constants');

const ELECTRICAL = "Electrical work in WA has to be done by a licensed electrician. We check every electrician's licence before they can quote.";
const PLUMBING = "Plumbing work in WA has to be done by a licensed plumber. We check every plumber's licence before they can quote.";
const GAS = 'Gas work in WA has to be done by a licensed gasfitter: say in the details that it\'s gas.';
const PAINTING = 'Painting work over $1,000 in WA has to be done by a registered painter.';

// The groups the page shows, in order.
const GROUPS = [
  { slug: 'kitchen', name: 'Kitchen and appliances' },
  { slug: 'electrical', name: 'Lights and power' },
  { slug: 'plumbing', name: 'Taps, toilets and drains' },
  { slug: 'house', name: 'Around the house' },
  { slug: 'doors', name: 'Doors, locks and security' },
  { slug: 'outside', name: 'Outside' },
  { slug: 'cooling', name: 'Air con and heating' },
];

const job = (fields) => ({ budget: 'under-500', note: null, words: '', ...fields });

const QUICK_JOBS = [
  // ---- Kitchen and appliances ----
  job({ slug: 'oven-swap', group: 'kitchen', name: 'Oven swap or removal', trade: 'electrical',
    blurb: 'Take out an old wall or freestanding oven, put a new one in, and take the old one away.',
    note: `${ELECTRICAL} ${GAS}`, words: 'stove cooker oven install remove dispose old oven wall oven freestanding',
    example: "Swap a 60cm wall oven for a new one I've bought, and take the old one away" }),
  job({ slug: 'cooktop-swap', group: 'kitchen', name: 'Cooktop swap', trade: 'electrical',
    blurb: 'Replace an electric or induction cooktop. Gas cooktops need a gasfitter.',
    note: `${ELECTRICAL} For a gas cooktop, pick Plumbing and say it's gas: gas work needs a licensed gasfitter.`,
    words: 'hob stovetop induction ceramic electric cooktop install', example: 'Replace a 60cm ceramic cooktop with a new induction one' }),
  job({ slug: 'rangehood', group: 'kitchen', name: 'Rangehood install or swap', trade: 'electrical',
    blurb: "Fit a new rangehood, or swap out one that's stopped working.", note: ELECTRICAL,
    words: 'range hood exhaust extractor kitchen fan canopy', example: 'Swap the old rangehood for a new 60cm one (same size and spot)' }),
  job({ slug: 'dishwasher', group: 'kitchen', name: 'Dishwasher install', trade: 'plumbing',
    blurb: 'Connect a new dishwasher to the water and drain, or swap out an old one.',
    note: `${PLUMBING} If it needs a new power point, say so: that part needs an electrician.`,
    words: 'dish washer install connect plumb in', example: 'Swap the old dishwasher for a new one. Power point and taps are already there' }),
  job({ slug: 'washer-taps', group: 'kitchen', name: 'Washing machine taps or hoses', trade: 'plumbing',
    blurb: 'Leaking laundry taps, new hoses, or connecting a new washing machine.', note: PLUMBING,
    words: 'washing machine laundry taps hose leak connect washer', example: 'Laundry taps behind the washing machine are dripping. Replace taps and hoses' }),
  job({ slug: 'fridge-repair', group: 'kitchen', name: 'Fridge or freezer repair', trade: 'appliances',
    blurb: "A fridge that isn't cold, is noisy, or is leaking water.",
    words: 'fridge freezer refrigerator not cold leaking noisy repair', example: 'Fridge stopped getting cold. Freezer still works. About 6 years old' }),
  job({ slug: 'washer-repair', group: 'kitchen', name: 'Washing machine or dryer repair', trade: 'appliances',
    blurb: "A washing machine that won't drain or spin, or a dryer that won't heat.",
    words: 'washing machine dryer repair not draining not spinning error code', example: "Front loader won't drain and shows an error code. Brand and model in the photo" }),
  job({ slug: 'oven-repair', group: 'kitchen', name: 'Oven or cooktop repair', trade: 'appliances',
    blurb: "An oven that won't heat, a broken element or seal, or a cooktop zone that's stopped working.",
    note: 'If it needs rewiring at the wall, say so: that part needs an electrician.',
    words: 'oven not heating element seal thermostat cooktop not working repair stove', example: "Oven won't heat but the light and fan work. Probably the element" }),
  job({ slug: 'sink-swap', group: 'kitchen', name: 'Kitchen sink or waste swap', trade: 'plumbing',
    blurb: 'Replace a sink, fix a leaking waste or trap, or put in a new sink mixer.', note: PLUMBING,
    words: 'kitchen sink trap waste leak under sink replace', example: 'Leak under the kitchen sink from the waste pipe' }),

  // ---- Lights and power ----
  job({ slug: 'light-fan', group: 'electrical', name: 'Light fitting or ceiling fan', trade: 'electrical',
    blurb: 'Swap light fittings, fit a ceiling fan, or replace downlights with LEDs.', note: ELECTRICAL,
    words: 'light lights lighting downlight led pendant ceiling fan install replace', example: 'Replace 6 old halogen downlights with LED ones' }),
  job({ slug: 'power-point', group: 'electrical', name: 'Extra power point', trade: 'electrical',
    blurb: "Add a power point, or move or replace one that's damaged.", note: ELECTRICAL,
    words: 'power point gpo outlet socket plug usb add move', example: 'Add a double power point next to the bed in the main bedroom' }),
  job({ slug: 'smoke-alarm', group: 'electrical', name: 'Smoke alarm replacement', trade: 'electrical',
    blurb: 'Replace expired or chirping hardwired smoke alarms.', note: ELECTRICAL,
    words: 'smoke alarm detector chirping beeping expired rental compliance', example: 'Replace 3 hardwired smoke alarms that are over 10 years old' }),
  job({ slug: 'outdoor-lights', group: 'electrical', name: 'Outdoor or sensor lights', trade: 'electrical',
    blurb: 'Sensor lights, garden lights, or a broken outside light.', note: ELECTRICAL,
    words: 'outdoor light sensor light security light garden lights flood light patio', example: 'Fit two sensor lights over the driveway and the back door' }),
  job({ slug: 'power-fault', group: 'electrical', name: 'Power keeps tripping', trade: 'electrical',
    blurb: 'A safety switch that keeps tripping, or a circuit with no power.', note: ELECTRICAL,
    words: 'tripping safety switch rcd circuit breaker no power fault outage', example: 'The safety switch trips every time it rains. Kitchen and laundry lose power' }),
  job({ slug: 'safety-check', group: 'electrical', name: 'Rental electrical safety check', trade: 'electrical',
    blurb: 'Check RCDs and smoke alarms for a rental, with paperwork.', note: ELECTRICAL,
    words: 'rental safety check rcd test smoke alarm compliance landlord property manager', example: 'RCD and smoke alarm check on a 3x2 rental before new tenants move in' }),
  job({ slug: 'tv-antenna', group: 'electrical', name: 'TV point or antenna fix', trade: 'electrical',
    blurb: 'No TV signal, a new TV point, or moving one.', note: 'New data or TV cabling should be done by a registered cabler or electrician.',
    words: 'tv antenna aerial signal tv point no reception', example: 'No signal on most channels. Antenna is on the roof, single storey' }),

  // ---- Taps, toilets and drains ----
  job({ slug: 'tap-swap', group: 'plumbing', name: 'Tap or mixer swap', trade: 'plumbing',
    blurb: 'Fix a dripping tap or put in a new kitchen, basin or shower mixer.', note: PLUMBING,
    words: 'tap mixer dripping leaking tap washer basin kitchen shower', example: "Replace the kitchen mixer tap with a new one I've bought" }),
  job({ slug: 'toilet', group: 'plumbing', name: 'Toilet repair or swap', trade: 'plumbing',
    blurb: 'A toilet that keeps running, a leaking cistern, or a new toilet suite.', note: PLUMBING,
    words: 'toilet loo cistern running leaking flush button suite replace', example: 'Toilet cistern keeps running after flushing. Fix or replace the inlet valve' }),
  job({ slug: 'blocked-drain', group: 'plumbing', name: 'Blocked drain or toilet', trade: 'plumbing',
    blurb: 'A sink, shower or toilet that drains slowly or not at all.', note: PLUMBING,
    words: 'blocked drain clogged sink shower toilet slow draining gurgling sewer', example: 'Shower and basin draining very slowly. Bubbling in the toilet' }),
  job({ slug: 'shower-head', group: 'plumbing', name: 'Shower head or rail', trade: 'plumbing',
    blurb: 'A new shower head or rail, or a shower that drips.', note: PLUMBING,
    words: 'shower head rose rail handheld dripping water saving', example: 'Replace the shower head and rail with a new set I have' }),
  job({ slug: 'garden-tap', group: 'plumbing', name: 'Garden tap', trade: 'plumbing',
    blurb: 'A leaking garden tap, or a new one added outside.', note: PLUMBING,
    words: 'garden tap outdoor tap hose tap leaking new tap', example: 'Add a garden tap at the back of the house near the laundry' }),
  job({ slug: 'hot-water', group: 'plumbing', name: 'Hot water system repair or swap', trade: 'plumbing', budget: '500-2k',
    blurb: 'No hot water, a leaking unit, or replacing an old system.', note: `${PLUMBING} ${GAS}`,
    words: 'hot water system heater no hot water leaking tank gas electric instant', example: '15-year-old electric hot water system leaking from the bottom. Replace like for like' }),
  job({ slug: 'gas-service', group: 'plumbing', name: 'Gas appliance service', trade: 'plumbing',
    blurb: 'Service a gas heater, cooktop or hot water unit.', note: GAS,
    words: 'gas heater service gas appliance carbon monoxide check', example: 'Service a gas wall heater before winter' }),

  // ---- Around the house ----
  job({ slug: 'tv-mount', group: 'house', name: 'TV wall mount', trade: 'handyman',
    blurb: 'Mount a TV on the wall, with the cables tidied away where possible.',
    note: 'New power points behind the TV need an electrician: say so in the details.',
    words: 'tv mount wall bracket television hang', example: 'Mount a 65 inch TV on a plasterboard wall (I have the bracket)' }),
  job({ slug: 'flatpack', group: 'house', name: 'Flat-pack assembly', trade: 'handyman',
    blurb: 'Put together beds, wardrobes, desks and other flat-pack furniture.',
    words: 'flat pack flatpack ikea furniture assembly bed wardrobe desk', example: 'Assemble a wardrobe and a bed frame (both flat-pack)' }),
  job({ slug: 'hang-it', group: 'house', name: 'Hang shelves, blinds or curtains', trade: 'handyman',
    blurb: 'Shelves, mirrors, curtain rods, blinds and pictures, hung straight and secure.',
    words: 'shelves shelf blinds curtains curtain rod mirror pictures hang mount', example: 'Hang 3 floating shelves and a large mirror' }),
  job({ slug: 'patch-wall', group: 'house', name: 'Patch a hole in a wall', trade: 'plastering',
    blurb: 'Patch and sand holes or cracks in plasterboard, ready for paint.',
    words: 'hole wall plaster plasterboard gyprock crack patch repair', example: 'Patch a fist-sized hole in a plasterboard wall and a few small ones' }),
  job({ slug: 'paint-touchup', group: 'house', name: 'Paint touch-ups', trade: 'painting',
    blurb: 'Touch up scuffs and patches, or repaint a feature wall.', note: PAINTING,
    words: 'paint touch up scuffs marks feature wall repaint', example: 'Touch up scuffs in the hallway and repaint one feature wall' }),
  job({ slug: 'paint-room', group: 'house', name: 'Paint a room', trade: 'painting', budget: '500-2k',
    blurb: 'Walls and ceiling in one room, with prep.', note: PAINTING,
    words: 'paint painting room bedroom walls ceiling painter interior', example: 'Paint walls and ceiling of a 3.5m x 3.5m bedroom, same colours' }),
  job({ slug: 'tile-replace', group: 'house', name: 'Replace a few cracked tiles', trade: 'tiling',
    blurb: 'Swap out a handful of cracked or loose tiles, or regrout a small area.',
    note: 'If you have spare tiles from when it was laid, say so.',
    words: 'tiles cracked loose tile replace regrout grout', example: 'Replace 4 cracked floor tiles in the laundry (I have spares)' }),
  job({ slug: 'reseal-shower', group: 'house', name: 'Reseal a shower or bath', trade: 'tiling',
    blurb: 'Cut out mouldy or peeling silicone and reseal around a shower, bath or vanity.',
    words: 'silicone reseal shower bath mould sealant caulk leak vanity', example: 'Silicone around the shower base is mouldy and peeling. Reseal it' }),
  job({ slug: 'skirting', group: 'house', name: 'Skirting, architraves or trims', trade: 'carpentry',
    blurb: 'Replace or fix damaged skirting boards, door frames and trims.',
    words: 'skirting boards architraves trims door frame carpentry', example: 'Replace 4 metres of water-damaged skirting in the laundry' }),
  job({ slug: 'flyscreens', group: 'house', name: 'Fly screen repair', trade: 'handyman',
    blurb: 'Re-mesh torn fly screens or replace broken ones.',
    words: 'fly screen flyscreen mesh window screen door torn', example: 'Re-mesh 3 window fly screens and the screen door' }),
  job({ slug: 'rubbish', group: 'house', name: 'Rubbish removal', trade: 'other',
    blurb: 'Take away old furniture, appliances or a pile of junk.',
    note: 'Say roughly how much there is and whether it needs carrying out of the house.',
    words: 'rubbish junk removal take away dump tip old furniture appliance clear out', example: 'Take away an old fridge, a couch and about 10 bags of rubbish' }),

  // ---- Doors, locks and security ----
  job({ slug: 'lock-change', group: 'doors', name: 'Lock change', trade: 'locksmith',
    blurb: 'Rekey or change locks after moving in or losing a key.',
    words: 'lock locks rekey change locks new keys deadlock', example: 'Change the front and back door locks after moving in' }),
  job({ slug: 'locked-out', group: 'doors', name: 'Locked out', trade: 'locksmith',
    blurb: 'Locked out of the house, or a key snapped in the lock.',
    note: 'For a lockout, pick "Urgent" when you say when you need it done.',
    words: 'locked out lockout key snapped broken key', example: 'Locked out of the house. Front door has a deadlock' }),
  job({ slug: 'window-locks', group: 'doors', name: 'Window locks or security screens', trade: 'locksmith',
    blurb: 'Fit window locks, or fix or add a security screen door.',
    words: 'window locks security screen door grille', example: 'Fit keyed locks to 6 sliding windows' }),
  job({ slug: 'door-fix', group: 'doors', name: 'Sticking door or broken handle', trade: 'handyman',
    blurb: "Doors that stick or won't latch, and handles or hinges that need replacing.",
    words: 'door sticking latch handle hinge squeaky sliding door', example: 'Two internal doors stick in summer and one handle is loose' }),
  job({ slug: 'door-hang', group: 'doors', name: 'Hang a new door', trade: 'carpentry',
    blurb: 'Fit a new internal door, or swap an old one, with handle and hinges.',
    words: 'new door install internal door hang carpenter', example: "Hang a new internal door I've bought, including handle" }),

  // ---- Outside ----
  job({ slug: 'gutter-clean', group: 'outside', name: 'Gutter clean', trade: 'roofing',
    blurb: 'Clear the gutters and downpipes before the wet season.',
    words: 'gutters gutter clean downpipes leaves blocked', example: 'Clean the gutters on a single-storey house' }),
  job({ slug: 'roof-leak', group: 'outside', name: 'Small roof leak', trade: 'roofing',
    blurb: 'Find and fix a small leak, a cracked tile, or a loose flashing.',
    words: 'roof leak cracked tile flashing ridge capping water stain ceiling', example: 'Water stain on the ceiling after rain. Tiled roof, single storey' }),
  job({ slug: 'retic-fix', group: 'outside', name: 'Reticulation fix', trade: 'landscaping',
    blurb: "Broken sprinklers, a leaking pipe, or a controller that won't run.",
    words: 'reticulation retic sprinklers irrigation controller timer solenoid', example: "Two sprinklers broken and one station won't turn on" }),
  job({ slug: 'garden-tidy', group: 'outside', name: 'Garden tidy-up', trade: 'landscaping',
    blurb: 'Mow, weed, prune and take the green waste away.',
    words: 'garden mow mowing lawn weeding pruning hedge tidy green waste', example: 'Mow front and back, trim the hedges and weed the garden beds' }),
  job({ slug: 'pressure-clean', group: 'outside', name: 'Pressure cleaning', trade: 'other',
    blurb: 'Driveways, paths, patios and walls cleaned with a pressure washer.',
    words: 'pressure clean washing high pressure driveway patio paving', example: 'Pressure clean the driveway and front path, about 60 square metres' }),
  job({ slug: 'gate-fence', group: 'outside', name: 'Gate or fence repair', trade: 'fencing',
    blurb: "A gate that won't close, a broken latch, or a few fence panels or palings.",
    words: 'gate fence latch panels palings colorbond picket', example: "Side gate drags on the ground and the latch doesn't catch" }),
  job({ slug: 'deck-fix', group: 'outside', name: 'Deck boards or deck oiling', trade: 'carpentry',
    blurb: 'Replace a few rotten boards, or sand and oil a small deck.',
    words: 'deck decking boards rotten oil stain sand', example: 'Replace 5 rotten deck boards and re-oil the deck (about 15 square metres)' }),
  job({ slug: 'brick-repair', group: 'outside', name: 'Brick or letterbox repair', trade: 'bricklaying',
    blurb: 'Fix a few loose bricks, a cracked letterbox or a small garden wall.',
    words: 'bricks brick wall letterbox pillar repoint mortar', example: 'Brick letterbox pillar has cracked and leans. Rebuild it' }),

  // ---- Air con and heating ----
  job({ slug: 'aircon-service', group: 'cooling', name: 'Air con service or clean', trade: 'aircon',
    blurb: "Clean and service a split system before summer, or check one that isn't cooling.",
    note: 'Work on the refrigerant side of an air con needs a refrigerant handling licence.',
    words: 'aircon air con air conditioner split system service clean not cooling filter', example: 'Clean and service 2 split systems before summer' }),
  job({ slug: 'aircon-repair', group: 'cooling', name: 'Air con not working', trade: 'aircon',
    blurb: "An air con that's leaking water, showing an error, or not cooling.",
    note: 'Work on the refrigerant side of an air con needs a refrigerant handling licence.',
    words: 'aircon air con repair leaking water error code not cooling not working evaporative ducted', example: 'Split system in the lounge drips water inside and shows an error light' }),
  job({ slug: 'aircon-install', group: 'cooling', name: 'Split system install (unit supplied)', trade: 'aircon', budget: '500-2k',
    blurb: "Install a split system you've already bought, back to back or with a short pipe run.",
    note: 'Install needs a refrigerant handling licence, and the power connection a licensed electrician.',
    words: 'aircon air con split system install installation new unit', example: "Install a 7kW split system I've bought, back to back on an outside wall" }),
];

const quickBySlug = dict(Object.fromEntries(QUICK_JOBS.map((q) => [q.slug, q])));
const quickName = dict(Object.fromEntries(QUICK_JOBS.map((q) => [q.slug, q.name])));

// The ones shown on the homepage, in this order.
const FEATURED = ['oven-swap', 'tap-swap', 'light-fan', 'aircon-service', 'tv-mount', 'blocked-drain', 'lock-change', 'flatpack'];

// The words a search looks through for each template.
function searchText(q, tradeName) {
  return `${q.name} ${q.blurb} ${q.words} ${tradeName}`.toLowerCase();
}

// Templates matching a search. Every word typed must appear at the start of some word in the template,
// so "ove" finds the oven swap and "tap leak" finds the tap swap.
function search(query, tradeNames) {
  const terms = String(query || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).slice(0, 8);
  if (!terms.length) return QUICK_JOBS;
  return QUICK_JOBS.filter((q) => {
    const words = searchText(q, tradeNames[q.trade] || '').split(/[^a-z0-9]+/);
    return terms.every((t) => words.some((w) => w.startsWith(t)));
  });
}

module.exports = { QUICK_JOBS, GROUPS, quickBySlug, quickName, FEATURED, searchText, search };
