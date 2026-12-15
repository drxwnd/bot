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
