// Ask before submitting forms that can't be undone.
document.addEventListener('submit', function (e) {
  var msg = e.target.getAttribute('data-confirm');
  if (msg && !window.confirm(msg)) e.preventDefault();
});

// Job form: show which suburb will be public as the address is typed, fill in the area tag, and say
// how many checked tradies cover that kind of job there.
(function () {
  var input = document.querySelector('[data-locate]');
  if (!input) return;
  var form = input.form;
  var preview = document.getElementById('locate-preview');
  var region = document.getElementById('region');
  var trade = document.getElementById('trade');
  var autoFilled = !region.value;
  var timer;

  region.addEventListener('change', function () {
    autoFilled = false;
    check();
  });
  trade.addEventListener('change', check);
  form.querySelectorAll('input[name=sector]').forEach(function (r) {
    r.addEventListener('change', check);
  });

  function check() {
    var value = input.value.trim();
    if (value.length < 3) {
      preview.textContent = '';
      return;
    }
    var sector = form.querySelector('input[name=sector]:checked');
    var params = new URLSearchParams({ address: value, trade: trade.value, sector: sector ? sector.value : '' });
    if (!autoFilled && region.value) params.set('region', region.value);
    fetch('/api/locate?' + params.toString())
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (input.value.trim() !== value) return;
        preview.className = 'locate-preview' + (data.ok ? '' : ' is-error');
        if (!data.ok) {
          preview.textContent = data.message;
          return;
        }
        preview.textContent = 'Shown publicly as ';
        var strong = document.createElement('strong');
        strong.textContent = data.suburb;
        preview.appendChild(strong);
        preview.appendChild(document.createTextNode(' · Area: ' + data.regionName));
        if (data.match) {
          var match = document.createElement('span');
          match.className = 'locate-match';
          match.textContent = data.match;
          preview.appendChild(match);
        }
        if (autoFilled) region.value = data.region;
      })
      .catch(function () {});
  }

  input.addEventListener('input', function () {
    clearTimeout(timer);
    timer = setTimeout(check, 350);
  });
  if (input.value) check();
})();

// Team page: copy invite links, and save a role change as soon as it's picked.
document.addEventListener('click', function (e) {
  var btn = e.target.closest('[data-copy-btn]');
  var link = e.target.closest('[data-copy-link]');
  if (!btn && !link) return;
  e.preventDefault();
  var text = btn ? btn.parentNode.querySelector('[data-copy]').value : link.href;
  var done = function () {
    var el = btn || link;
    var old = el.textContent;
    el.textContent = 'Copied';
    setTimeout(function () { el.textContent = old; }, 1500);
  };
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, function () {});
});

document.addEventListener('change', function (e) {
  if (e.target.matches('[data-autosubmit]')) e.target.form.submit();
});

document.addEventListener('click', function (e) {
  if (e.target.closest('[data-print]')) window.print();
});

// Chart tooltips: anything with data-tip shows it on hover or keyboard focus.
(function () {
  var tip = null;
  function show(el) {
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'chart-tip';
      tip.setAttribute('role', 'status');
      document.body.appendChild(tip);
    }
    tip.textContent = el.getAttribute('data-tip');
    var r = el.getBoundingClientRect();
    tip.style.display = 'block';
    var left = r.left + r.width / 2 + window.scrollX - tip.offsetWidth / 2;
    left = Math.max(8, Math.min(left, window.scrollX + document.documentElement.clientWidth - tip.offsetWidth - 8));
    tip.style.left = left + 'px';
    tip.style.top = r.top + window.scrollY - tip.offsetHeight - 8 + 'px';
  }
  function hide() {
    if (tip) tip.style.display = 'none';
  }
  document.addEventListener('mouseover', function (e) {
    var el = e.target.closest && e.target.closest('[data-tip]');
    if (el) show(el);
    else hide();
  });
  document.addEventListener('focusin', function (e) {
    var el = e.target.closest && e.target.closest('[data-tip]');
    if (el) show(el);
  });
  document.addEventListener('focusout', hide);
})();

// Photo pickers: show previews of the chosen photos before the form is sent.
document.querySelectorAll('input[type=file][data-preview]').forEach(function (input) {
  var box = document.getElementById(input.getAttribute('data-preview'));
  if (!box) return;
  input.addEventListener('change', function () {
    box.innerHTML = '';
    var max = Number(input.getAttribute('data-max') || 6);
    Array.prototype.slice.call(input.files, 0, max).forEach(function (f) {
      var fig = document.createElement('figure');
      var img = document.createElement('img');
      img.alt = '';
      img.src = URL.createObjectURL(f);
      img.onload = function () { URL.revokeObjectURL(img.src); };
      var cap = document.createElement('figcaption');
      cap.textContent = f.name.length > 22 ? f.name.slice(0, 20) + '…' : f.name;
      fig.appendChild(img);
      fig.appendChild(cap);
      box.appendChild(fig);
    });
    if (input.files.length > max) {
      var note = document.createElement('p');
      note.className = 'small muted';
      note.textContent = 'Only the first ' + max + ' will be added.';
      box.appendChild(note);
    }
    var label = input.closest('.drop');
    if (label) label.classList.toggle('has-files', input.files.length > 0);
  });
});

// Quote form: show the tradie what they'll actually receive as they type, using the same fee rule as
// the server (helpers.feeFor): the percentage, at least the minimum, never more than half the job.
(function () {
  var input = document.querySelector('[data-payout]');
  var out = document.getElementById('payout-preview');
  if (!input || !out) return;
  var pct = Number(input.getAttribute('data-fee-percent')) || 0;
  var min = Number(input.getAttribute('data-fee-min')) || 0;
  var aud = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });
  function show() {
    var cleaned = input.value.replace(/[$,\s]/g, '');
    if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) { out.textContent = ''; return; }
    var cents = Math.round(parseFloat(cleaned) * 100);
    var fee = Math.min(Math.max(Math.round((cents * pct) / 100), min), Math.floor(cents / 2));
    out.textContent = 'You\u2019ll receive ' + aud.format((cents - fee) / 100) + ' (our fee ' + aud.format(fee / 100) + ')';
  }
  input.addEventListener('input', show);
  show();
})();

// Quick jobs search: filters the templates as you type, using the same rule as the server
// (quickjobs.search): every word typed must start some word of the template. With no match, offers to
// post what was typed as a job.
(function () {
  var input = document.querySelector('[data-quick-search]');
  if (!input) return;
  var items = Array.prototype.slice.call(document.querySelectorAll('[data-quick-item]'));
  var groups = Array.prototype.slice.call(document.querySelectorAll('[data-quick-group]'));
  var none = document.querySelector('[data-quick-none]');
  var post = document.querySelector('[data-quick-post]');
  var terms = Array.prototype.slice.call(document.querySelectorAll('[data-quick-term]'));
  function filter() {
    var typed = input.value.trim();
    var want = typed.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    var shown = 0;
    items.forEach(function (li) {
      var words = li.getAttribute('data-search').split(/[^a-z0-9]+/);
      var ok = want.every(function (t) { return words.some(function (w) { return w.indexOf(t) === 0; }); });
      li.hidden = !ok;
      if (ok) shown += 1;
    });
    groups.forEach(function (g) { g.hidden = !g.querySelector('[data-quick-item]:not([hidden])'); });
    none.hidden = shown > 0;
    terms.forEach(function (t) { t.textContent = typed; });
    post.href = '/jobs/new?title=' + encodeURIComponent(typed);
  }
  input.addEventListener('input', filter);
  filter();
})();

// Review forms: send what the browser knows (screen, time zone, touch, whether it's automated)
// so fake and bot reviews can be spotted when an admin checks them.
document.querySelectorAll('form[data-signals]').forEach(function (form) {
  function set(name, value) {
    var el = form.querySelector('[name="' + name + '"]');
    if (el) el.value = value;
  }
  try {
    set('sig_screen', screen.width + 'x' + screen.height + '@' + (window.devicePixelRatio || 1));
    set('sig_tz', Intl.DateTimeFormat().resolvedOptions().timeZone || '');
    set('sig_touch', navigator.maxTouchPoints || 0);
    set('sig_platform', (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '');
    set('sig_auto', navigator.webdriver ? '1' : '0');
  } catch (e) {}
});

// Password strength, shown under every "choose a password" box as you type, with a Show button.
// A guide only: the server does the real check (src/passwords.js), including known breached ones.
(function () {
  var COMMON = ('password passw0rd 123456 12345678 123456789 1234567890 qwerty qwertyuiop qwerty123 asdfghjk ' +
    'iloveyou letmein welcome monkey dragon football baseball sunshine princess master shadow superman ' +
    'abc123 abcd1234 trustno1 starwars whatever freedom secret changeme admin login test tradebench ' +
    'tradie plumber electrician builder sparky perth australia summer winter').split(' ');
  var LABELS = ['Too weak', 'Weak', 'Good', 'Strong', 'Very strong'];

  function isRun(s) {
    if (/^(.)\1+$/.test(s) || /^(..)\1+$/.test(s) || /^(...)\1+$/.test(s)) return true;
    var up = true, down = true;
    for (var i = 1; i < s.length; i++) {
      var d = s.charCodeAt(i) - s.charCodeAt(i - 1);
      if (d !== 1) up = false;
      if (d !== -1) down = false;
    }
    return up || down;
  }

  // 0 (too weak) to 4 (very strong), and a tip for the next step up.
  function score(pw, personal) {
    if (pw.length < 8) return { s: 0, tip: (8 - pw.length) + ' more character' + (8 - pw.length === 1 ? '' : 's') + ' to go.' };
    var low = pw.toLowerCase();
    var stem = low.replace(/[\d\W_]+$/, '');
    if (COMMON.indexOf(low) > -1 || COMMON.indexOf(stem) > -1 || isRun(low)) return { s: 0, tip: 'Too easy to guess. Try three or four unrelated words.' };
    for (var i = 0; i < personal.length; i++) {
      if (personal[i].length >= 4 && low.indexOf(personal[i]) > -1) return { s: 0, tip: "Don't build it from your name or email." };
    }
    var kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(function (r) { return r.test(pw); }).length;
    var words = pw.split(/[\s\-_.,]+/).filter(function (w) { return w.length >= 3; }).length;
    var s = 1;
    if (pw.length >= 12 || (pw.length >= 10 && kinds >= 3)) s = 2;
    if (pw.length >= 14 || (pw.length >= 12 && kinds >= 3) || words >= 3) s = 3;
    if (pw.length >= 18 || (words >= 4 && pw.length >= 16)) s = 4;
    var tip = s < 2 ? 'Make it longer: 12 or more characters, or a few unrelated words.' :
      s < 3 ? 'A few more characters would make it strong.' : s < 4 ? 'Hard to guess.' : 'Nice one.';
    return { s: s, tip: tip };
  }

  document.querySelectorAll('input[type=password][autocomplete=new-password]').forEach(function (input) {
    var form = input.form;
    function personal() {
      var out = [];
      ['email', 'name', 'company', 'business_name'].forEach(function (n) {
        var el = form && form.querySelector('[name="' + n + '"]');
        var v = el ? String(el.value || '').toLowerCase() : '';
        if (n === 'email') v = v.split('@')[0];
        var parts = v.split(/[^a-z0-9]+/).filter(Boolean);
        out.push(parts.join(''));
        out = out.concat(parts);
      });
      return out.filter(function (w) { return w.length >= 4; });
    }

    var wrap = document.createElement('div');
    wrap.className = 'pw-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    var toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'pw-show';
    toggle.textContent = 'Show';
    toggle.setAttribute('aria-label', 'Show password');
    wrap.appendChild(toggle);
    toggle.addEventListener('click', function () {
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      toggle.textContent = show ? 'Hide' : 'Show';
      toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      input.focus();
    });

    var meter = document.createElement('div');
    meter.className = 'pw-meter';
    meter.hidden = true;
    meter.innerHTML = '<div class="pw-bars"><i></i><i></i><i></i><i></i></div><p class="pw-say" aria-live="polite"></p>';
    wrap.parentNode.insertBefore(meter, wrap.nextSibling);
    var say = meter.querySelector('.pw-say');

    function update() {
      if (!input.value) { meter.hidden = true; return; }
      var r = score(input.value, personal());
      meter.hidden = false;
      meter.setAttribute('data-score', r.s);
      say.innerHTML = '';
      var b = document.createElement('strong');
      b.textContent = LABELS[r.s] + '. ';
      say.appendChild(b);
      say.appendChild(document.createTextNode(r.tip));
    }
    input.addEventListener('input', update);
    if (form) form.addEventListener('input', function (e) { if (e.target !== input && input.value) update(); });
  });
})();

// "Check your email" step: move on by itself once the link has been opened (on any device).
(function () {
  var box = document.querySelector('[data-verify-poll]');
  if (!box || !window.fetch) return;
  var url = box.getAttribute('data-verify-poll');
  var wait = box.querySelector('.verify-wait');
  var tries = 0;
  function check() {
    if (document.hidden) return setTimeout(check, 3000);
    fetch(url, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.verified) {
          box.classList.add('is-done');
          if (wait) wait.lastChild.textContent = 'Email confirmed. Taking you to the last step…';
          setTimeout(function () { window.location.href = data.next || '/start/business'; }, 900);
          return;
        }
        // Every 4 seconds for 15 minutes, then stop (they can still use the buttons).
        if (++tries < 225) setTimeout(check, 4000);
      })
      .catch(function () { if (++tries < 225) setTimeout(check, 8000); });
  }
  setTimeout(check, 4000);
})();

// The "not verified yet" reminder for tradies: slides up a moment after the page opens; the X slides
// it away and hides that reminder for a day (a new reason shows straight away).
(function () {
  var pop = document.querySelector('.verify-pop');
  if (!pop) return;
  var store = 'tb-verify-pop:' + pop.getAttribute('data-key');
  try {
    var hiddenUntil = Number(localStorage.getItem(store) || 0);
    if (hiddenUntil > Date.now()) return;
  } catch (e) {}
  pop.hidden = false;
  setTimeout(function () { pop.classList.add('in'); }, 600);
  pop.querySelector('.verify-pop-close').addEventListener('click', function () {
    try { localStorage.setItem(store, String(Date.now() + 24 * 60 * 60 * 1000)); } catch (e) {}
    pop.classList.remove('in');
    pop.classList.add('out');
    setTimeout(function () { pop.hidden = true; }, 400);
  });
})();

// Job form: guess the type of work from what's typed. It only fills the box while the customer
// hasn't picked one themselves, and says it did, so they can change it.
(function () {
  var select = document.querySelector('[data-trade-guess]');
  var title = document.getElementById('title');
  if (!select || !title) return;
  var details = document.getElementById('description');
  var note = document.getElementById('trade-guess');
  // Most specific first: on a tie the earlier trade wins ("leaking roof" is roofing, not plumbing).
  var WORDS = [
    ['scaffolding', ['scaffold']],
    ['aircon', ['air con', 'aircon', 'air-con', 'air condition', 'split system', 'ducted', 'evaporative', 'reverse cycle', 'a/c', 'cooling', 'heat pump']],
    ['roofing', ['roof', 'gutter', 'downpipe', 'flashing', 'ridge cap', 'whirlybird', 'skylight']],
    ['locksmith', ['lock', 'locksmith', 'deadbolt', 'rekey', 're-key', 'keys', 'security screen', 'security door', 'cctv', 'alarm system']],
    ['appliances', ['appliance', 'washing machine', 'washer', 'dryer', 'fridge', 'freezer', 'microwave', 'dishwasher']],
    ['welding', ['weld', 'fabricat', 'steel', 'handrail', 'balustrade', 'railing', 'metal work', 'metalwork']],
    ['fitting', ['fitter', 'mechanical', 'conveyor', 'gearbox', 'hydraulic', 'machinery', 'shutdown']],
    ['electrical', ['electric', 'sparky', 'power point', 'powerpoint', 'gpo', 'switchboard', 'fuse', 'rcd', 'safety switch', 'light', 'downlight', 'ceiling fan', 'exhaust fan', 'wiring', 'rewire', 'smoke alarm', 'smoke detector', 'ev charger', 'solar', 'oven', 'cooktop', 'rangehood', 'tripping', 'no power']],
    ['plumbing', ['plumb', 'leak', 'tap', 'mixer', 'sink', 'toilet', 'cistern', 'drain', 'blocked', 'blockage', 'pipe', 'hot water', 'basin', 'sewer', 'septic', 'gas fitt', 'gas leak', 'water pressure', 'pool pump', 'bore pump', 'pool']],
    ['tiling', ['tile', 'tiling', 'tiler', 'grout', 'splashback', 'waterproof']],
    ['plastering', ['plaster', 'gyprock', 'cornice', 'render', 'hole in the wall', 'hole in wall', 'ceiling crack', 'cracked ceiling', 'sagging ceiling']],
    ['painting', ['paint', 'repaint', 'stain', 'varnish', 'wallpaper']],
    ['bricklaying', ['brick', 'block wall', 'limestone wall', 'repoint', 'mortar']],
    ['concreting', ['concrete', 'slab', 'driveway', 'exposed aggregate', 'footpath', 'kerb']],
    ['fencing', ['fence', 'fencing', 'gate', 'picket', 'colorbond']],
    ['landscaping', ['landscap', 'garden', 'lawn', 'turf', 'reticulation', 'retic', 'sprinkler', 'irrigation', 'tree', 'hedge', 'mulch', 'weed', 'paving', 'pavers', 'retaining wall']],
    ['carpentry', ['carpent', 'door', 'deck', 'timber', 'cabinet', 'cupboard', 'wardrobe', 'skirting', 'architrave', 'pergola', 'stairs', 'joinery', 'shelving']],
    ['renovation', ['renovat', 'reno', 'extension', 'remodel', 'knock down', 'wall removal', 'remove a wall']],
    ['handyman', ['handyman', 'odd job', 'flat pack', 'flatpack', 'assemble', 'mount a tv', 'tv mount', 'mount tv', 'curtain', 'blinds', 'hang ', 'small repairs']],
  ].map(function (row) {
    return [row[0], row[1].map(function (w) {
      return new RegExp('(^|[^a-z])' + w.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/ /g, '\\s*'), 'i');
    })];
  });

  function guess() {
    var t = title.value, d = details ? details.value : '';
    var best = null, top = 0;
    WORDS.forEach(function (row) {
      var score = 0;
      row[1].forEach(function (re) {
        if (re.test(t)) score += 3;
        else if (re.test(d)) score += 1;
      });
      if (score > top) { top = score; best = row[0]; }
    });
    return best;
  }

  // A trade already picked (a quick job, or the form coming back with a problem) is the customer's.
  var picked = Boolean(select.value);
  var auto = false;
  var timer;

  function say(slug) {
    if (!note) return;
    if (!slug) { note.hidden = true; return; }
    var name = select.options[select.selectedIndex].text;
    note.textContent = '';
    note.appendChild(document.createTextNode('We picked '));
    var b = document.createElement('strong');
    b.textContent = name;
    note.appendChild(b);
    note.appendChild(document.createTextNode(' from what you typed. Not right? Choose another above.'));
    note.hidden = false;
    note.classList.remove('pop');
    void note.offsetWidth;
    note.classList.add('pop');
  }

  function update() {
    if (picked) return;
    var slug = guess();
    if (slug && slug !== select.value) {
      select.value = slug;
      auto = true;
      select.classList.remove('just-filled');
      void select.offsetWidth;
      select.classList.add('just-filled');
      select.dispatchEvent(new Event('change'));
      say(slug);
    } else if (!slug && auto) {
      select.value = '';
      auto = false;
      select.dispatchEvent(new Event('change'));
      say(null);
    }
  }

  select.addEventListener('change', function (e) {
    if (!e.isTrusted) return;
    picked = Boolean(select.value);
    auto = false;
    say(null);
  });
  [title, details].forEach(function (el) {
    if (!el) return;
    el.addEventListener('input', function () {
      clearTimeout(timer);
      timer = setTimeout(update, 300);
    });
  });
  if (title.value && !picked) update();
})();

// Job form: address suggestions as the customer types, from our server (src/address.js).
// Arrow keys and Enter pick one; Escape or clicking away closes the list.
(function () {
  var input = document.querySelector('[data-suggest]');
  var list = document.getElementById('address-list');
  if (!input || !list) return;
  input.setAttribute('autocomplete', 'off');
  var newSession = function () {
    return window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now();
  };
  var session = newSession();
  var items = [];
  var active = -1;
  var timer;
  var lastAsked = '';
  var skipNext = false;

  function close() {
    list.hidden = true;
    list.classList.remove('open');
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
  }

  function show(suggestions) {
    items = suggestions;
    list.textContent = '';
    if (!items.length || document.activeElement !== input) return close();
    items.forEach(function (text, i) {
      var li = document.createElement('li');
      li.id = 'address-opt-' + i;
      li.setAttribute('role', 'option');
      li.style.animationDelay = (i * 0.03) + 's';
      var comma = text.indexOf(',');
      var main = document.createElement('strong');
      main.textContent = comma > 0 ? text.slice(0, comma) : text;
      li.appendChild(main);
      if (comma > 0) {
        var rest = document.createElement('span');
        rest.textContent = text.slice(comma + 1).trim();
        li.appendChild(rest);
      }
      li.addEventListener('mousedown', function (e) {
        e.preventDefault();
        pick(i);
      });
      list.appendChild(li);
    });
    list.hidden = false;
    void list.offsetWidth;
    list.classList.add('open');
    input.setAttribute('aria-expanded', 'true');
    setActive(-1);
  }

  function setActive(i) {
    active = i;
    Array.prototype.forEach.call(list.children, function (li, n) {
      li.setAttribute('aria-selected', n === i ? 'true' : 'false');
    });
    if (i >= 0) input.setAttribute('aria-activedescendant', 'address-opt-' + i);
    else input.removeAttribute('aria-activedescendant');
  }

  function pick(i) {
    input.value = items[i];
    close();
    session = newSession();
    skipNext = true;
    // Lets the suburb and area check run on the picked address.
    input.dispatchEvent(new Event('input'));
  }

  function ask() {
    var q = input.value.trim();
    if (q.length < 4) return close();
    if (q === lastAsked) return;
    lastAsked = q;
    fetch('/api/address?' + new URLSearchParams({ q: q, s: session }).toString())
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (input.value.trim() === q) show(data.suggestions || []);
      })
      .catch(function () {});
  }

  input.addEventListener('input', function () {
    if (skipNext) { skipNext = false; return; }
    clearTimeout(timer);
    timer = setTimeout(ask, 250);
  });
  input.addEventListener('keydown', function (e) {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((active + 1) % items.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(active <= 0 ? items.length - 1 : active - 1);
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault();
      pick(active);
    } else if (e.key === 'Escape') {
      close();
    }
  });
  input.addEventListener('blur', function () {
    setTimeout(close, 120);
  });
})();
