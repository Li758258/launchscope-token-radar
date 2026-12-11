'use strict';
const R = window.RADAR;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = (n) => n >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B'
  : n >= 1e6 ? '$' + (n / 1e6).toFixed(1) + 'M'
  : n >= 1e3 ? '$' + (n / 1e3).toFixed(1) + 'K' : '$' + Math.round(n);
const pct = (n) => n === null ? '—' : (n > 0 ? '+' : '') + n.toFixed(1) + '%';
const pctClass = (n) => n === null || n === 0 ? 'flat' : n > 0 ? 'up' : 'down';

const watch = R.rows.filter((r) => r.watchlist);
const totalImplied = R.rows.reduce((a, r) => a + r.implied_value_usd, 0);
$('meta').innerHTML =
  'Snapshot <strong>' + esc(R.as_of) + '</strong><br>Model ' + esc(R.model_version) +
  ' · watchlist floor ' + money(R.floor_usd);
$('stats').innerHTML = [
  [R.protocol_count, 'protocols in snapshot'],
  [R.watchlist_size, 'watchlist covered'],
  [R.board_size, 'pre-token rows ranked'],
  [money(totalImplied), 'total implied value'],
  [esc(R.rows[0].name), 'rank 1 · ' + money(R.rows[0].implied_value_usd)],
].map(([v, k]) => '<div class="stat"><div class="v">' + v + '</div><div class="k">' + k + '</div></div>').join('');
$('cats').innerHTML = R.categories.slice(0, 12)
  .map((c) => '<span class="cat">' + esc(c.category) + ' <b>' + c.ratio.toFixed(2) + '×</b> · ' + c.peers + ' peers</span>').join('');
$('source').textContent = 'Source: ' + R.source + '. Board: every watchlist protocol plus the largest rankable pre-token protocols below the floor.';

const fill = (id, values) => {
  const el = $(id);
  for (const v of values) {
    const o = document.createElement('option');
    o.value = v; o.textContent = v; el.appendChild(o);
  }
};
fill('cat', [...new Set(R.rows.map((r) => r.category).filter(Boolean))].sort());
fill('chain', [...new Set(R.rows.flatMap((r) => r.chains))].sort());
fill('signal', [...new Set(R.rows.flatMap((r) => r.signals))].sort());

const maxBull = Math.max(...R.rows.map((r) => r.bull_value_usd));
let liveView = false;

function currentRows() {
  const q = $('q').value.trim().toLowerCase();
  const cat = $('cat').value, chain = $('chain').value, signal = $('signal').value;
  let rows = R.rows.filter((r) =>
    (!$('watchOnly').checked || r.watchlist) &&
    (!cat || r.category === cat) &&
    (!chain || r.chains.includes(chain)) &&
    (!signal || r.signals.includes(signal)) &&
    (!q || (r.name + ' ' + r.slug + ' ' + (r.category || '') + ' ' + r.chains.join(' ')).toLowerCase().includes(q)));
  const sort = $('sort').value;
  const by = {
    rank: (a, b) => a.rank - b.rank,
    tvl: (a, b) => b.tvl_usd - a.tvl_usd,
    growth: (a, b) => (b.change_7d ?? -999) - (a.change_7d ?? -999),
    confidence: (a, b) => b.confidence - a.confidence || a.rank - b.rank,
    age: (a, b) => (b.age_days ?? -1) - (a.age_days ?? -1),
  }[sort];
  return rows.sort(by);
}

function render() {
  const rows = currentRows();
  $('count').textContent = 'Showing ' + rows.length + ' of ' + R.board_size + ' ranked pre-token protocols' +
    ($('watchOnly').checked ? ' (watchlist only)' : '') + '. Click a row for its detail and farm plan.';
  $('rows').innerHTML = rows.map((r) => {
    const left = Math.max(0, Math.log10(r.bear_value_usd + 1) / Math.log10(maxBull + 1) * 100);
    const width = Math.max(2, Math.log10(r.bull_value_usd + 1) / Math.log10(maxBull + 1) * 100 - left);
    return '<tr data-slug="' + esc(r.slug) + '">' +
      '<td class="rank">' + r.rank + '</td>' +
      '<td><div class="name">' + esc(r.name) + '</div><div class="slug">' + esc(r.slug) + '</div></td>' +
      '<td>' + esc(r.category || '—') + '</td>' +
      '<td>' + esc(r.chains.slice(0, 3).join(', ')) + (r.chains.length > 3 ? ' +' + (r.chains.length - 3) : '') + '</td>' +
      '<td class="num">' + money(r.tvl_usd) + '</td>' +
      '<td class="num ' + pctClass(r.change_7d) + '">' + pct(r.change_7d) + '</td>' +
      '<td class="num value">' + money(r.implied_value_usd) + '</td>' +
      '<td><span class="range">' + money(r.bear_value_usd) + ' – ' + money(r.bull_value_usd) + '</span>' +
      '<div class="bar"><i style="left:' + left.toFixed(1) + '%;width:' + width.toFixed(1) + '%"></i></div></td>' +
      '<td class="num conf">' + r.confidence + '</td>' +
      '<td>' + r.signals.map((s) => '<span class="chip' + (s === 'Watchlist' ? ' watch' : '') + '">' + esc(s) + '</span>').join('') + '</td></tr>';
  }).join('');
  for (const tr of document.querySelectorAll('#rows tr')) {
    tr.addEventListener('click', () => showDetail(tr.dataset.slug));
  }
}

function showDetail(slug) {
  const r = R.rows.find((x) => x.slug === slug);
  if (!r) return;
  const age = r.age_days === null ? 'unknown' : r.age_days + ' days (' + (r.age_days / 365).toFixed(1) + ' yrs)';
  $('detail').innerHTML =
    '<button class="close" id="closeBtn" type="button">Close</button>' +
    '<div class="slug">Rank #' + r.rank + ' · ' + esc(r.slug) + '</div>' +
    '<h2>' + esc(r.name) + '</h2>' +
    '<div>' + r.signals.map((s) => '<span class="chip' + (s === 'Watchlist' ? ' watch' : '') + '">' + esc(s) + '</span>').join('') + '</div>' +
    '<div class="kv">' +
    '<div><div class="k">Implied value</div><div class="v">' + money(r.implied_value_usd) + '</div></div>' +
    '<div><div class="k">Bear – Bull</div><div class="v">' + money(r.bear_value_usd) + ' – ' + money(r.bull_value_usd) + '</div></div>' +
    '<div><div class="k">TVL</div><div class="v">' + money(r.tvl_usd) + '</div></div>' +
    '<div><div class="k">7-day TVL change</div><div class="v ' + pctClass(r.change_7d) + '">' + pct(r.change_7d) + '</div></div>' +
    '<div><div class="k">Comparable (mcap/TVL)</div><div class="v">' + r.comparable_ratio.toFixed(2) + '× · ' + r.comparable_peers + ' peers</div></div>' +
    '<div><div class="k">Confidence</div><div class="v">' + r.confidence + ' / 100</div></div>' +
    '</div>' +
    '<p class="note">Category: ' + esc(r.category || 'none recorded') + ' · Chains: ' + esc(r.chains.join(', ') || 'none recorded') +
    '<br>Tracked since: ' + esc(r.listed_at || 'not reported') + ' · Age at snapshot: ' + age +
    '<br>Token record in snapshot: none (no market cap, no CoinGecko id, no symbol). That is the radar signal, not a launch promise.</p>' +
    '<h3>Farm plan — concrete steps, cost and time</h3>' +
    '<ol>' + r.farm_steps.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ol>' +
    '<p class="note">Size any position as money you can leave locked. Claim only from links the protocol itself publishes; never pay to claim.</p>';
  $('detail').hidden = false;
  $('closeBtn').addEventListener('click', () => { $('detail').hidden = true; });
}

function renderLive() {
  $('liveRows').innerHTML = R.live.map((r) =>
    '<tr><td class="name">' + esc(r.name) + '</td><td>' + esc(r.category || '—') + '</td>' +
    '<td class="num">' + money(r.tvl_usd) + '</td><td class="num">' + money(r.mcap_usd) + '</td>' +
    '<td class="num value">' + r.ratio.toFixed(2) + '×</td></tr>').join('');
}

for (const id of ['q', 'cat', 'chain', 'signal', 'watchOnly', 'sort']) {
  $(id).addEventListener('input', render);
  $(id).addEventListener('change', render);
}
$('viewBtn').addEventListener('click', () => {
  liveView = !liveView;
  $('boardWrap').hidden = liveView;
  $('liveWrap').hidden = !liveView;
  $('viewBtn').textContent = liveView ? 'Back to ranked board' : 'Live-token comparables';
  if (liveView) renderLive();
});

// Deep links used for the three screenshots: #detail=<slug>, #watchlist, #category=<name>
const hash = new URLSearchParams(location.hash.slice(1));
if (hash.get('watchlist') !== null) $('watchOnly').checked = true;
if (hash.get('category')) $('cat').value = hash.get('category');
if (hash.get('q')) $('q').value = hash.get('q');
render();
if (hash.get('detail')) showDetail(hash.get('detail'));
