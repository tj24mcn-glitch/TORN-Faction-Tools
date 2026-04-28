'use strict';

// ============================================================
// CONSTANTS
// ============================================================
const TORN_API    = 'https://api.torn.com';
const FF_API      = 'https://www.ffscouter.com';

// Approximate item values for consumption tracker ($ each)
const ITEM_VALUES = {
  'Xanax':          750000,
  'LSD':            350000,
  'Ecstasy':        110000,
  'Cannabis':        80000,
  'Shrooms':         60000,
  'Opium':           90000,
  'PCP':             40000,
  'Vicodin':         10000,
  'Energy Drink':     5000,
  'Beer':             1500,
  'Blood Bag A+':    12000,
  'Blood Bag A-':    14000,
  'Blood Bag B+':    13000,
  'Blood Bag B-':    16000,
  'Blood Bag O+':    11000,
  'Blood Bag O-':    18000,
  'Blood Bag AB+':   10000,
  'Blood Bag AB-':   20000,
  'First Aid Kit':   35000,
  'Morphine':        25000,
  'Melatonin':        3000,
};

// ============================================================
// STATE
// ============================================================
const S = {
  apiKey:        localStorage.getItem('tornApiKey') || '',
  userId:        null,
  userName:      null,
  factionId:     null,
  factionName:   null,
  currentRoute:  '',
};

// ============================================================
// RATE LIMITER
// ============================================================
let _rateTimes = [];
const RATE_MAX  = 60;

async function rateWait() {
  const now = Date.now();
  _rateTimes = _rateTimes.filter(t => now - t < 60000);
  if (_rateTimes.length >= RATE_MAX) {
    const delay = 60000 - (now - _rateTimes[0]) + 200;
    await sleep(delay);
    return rateWait();
  }
  _rateTimes.push(Date.now());
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ============================================================
// TORN API FETCH
// ============================================================
async function api(path, params = {}) {
  if (!S.apiKey) throw new Error('No API key set — please enter your 16-character Torn API key in the sidebar.');
  await rateWait();
  const url = new URL(`${TORN_API}${path}`);
  url.searchParams.set('key', S.apiKey);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
  const data = await res.json();
  if (data.error) {
    const msgs = {1:'Key not found',2:'Incorrect key',3:'Wrong type',4:'Wrong fields',5:'Too many requests',
      6:'Incorrect ID',7:'ID range error',8:'IP blocked',9:'API disabled',16:'Insufficient access level'};
    throw new Error(`Torn API (${data.error.code}): ${msgs[data.error.code] || data.error.error}`);
  }
  return data;
}

// ============================================================
// TORN API v2 FETCH
// ============================================================
async function apiV2(path, params = {}) {
  if (!S.apiKey) throw new Error('No API key set — please enter your Torn API key in the sidebar.');
  await rateWait();
  const url = new URL(`${TORN_API}/v2${path}`);
  url.searchParams.set('key', S.apiKey);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
  const data = await res.json();
  if (data.error) throw new Error(`Torn API (${data.error.code}): ${data.error.error}`);
  return data;
}

// Normalise a v2 attack object to the flat structure our code expects
function normAttack(atk) {
  if (!atk) return atk;
  if ('attacker_id' in atk) return atk; // already v1 shape
  const capFirst = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  return {
    timestamp_started: atk.started  || 0,
    timestamp_ended:   atk.ended    || atk.started || 0,
    attacker_id:       atk.attacker?.id,
    attacker_name:     atk.attacker?.name,
    attacker_faction:  atk.attacker?.faction?.id,
    defender_id:       atk.defender?.id,
    defender_name:     atk.defender?.name,
    defender_faction:  atk.defender?.faction?.id,
    result:            capFirst(atk.result || ''),
    respect:           atk.respect_gain ?? atk.respect ?? 0,
    respect_gain:      atk.respect_gain ?? atk.respect ?? 0,
    modifiers:         atk.modifiers || {},
  };
}

// Normalise v2 rankedwars (array or object) to a war-ID-keyed object
function normWars(data) {
  const raw = data.rankedwars || {};
  const list = Array.isArray(raw) ? raw : Object.values(raw);
  const out  = {};
  for (const w of list) {
    // v2 flat shape vs v1 nested shape
    const id  = w.id || w.war?.id || Object.keys(out).length;
    out[id] = {
      war: {
        id:     w.id     || w.war?.id,
        start:  w.start  || w.war?.start,
        end:    w.end    || w.war?.end,
        winner: w.winner || w.war?.winner,
      },
      factions: w.factions || {},
    };
  }
  return out;
}

async function ffApi(factionId) {
  if (!S.apiKey) throw new Error('No API key set.');
  await rateWait();
  const url = `${FF_API}/api.php?tid=${encodeURIComponent(factionId)}&key=${encodeURIComponent(S.apiKey)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FFScouter HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error('FFScouter: ' + (data.error.error || JSON.stringify(data.error)));
  return data;
}

// Paginated faction attacks fetch (v2 API)
async function fetchAttacks(from, to, onProgress) {
  const all    = {};
  const params = { limit: 1000 };
  if (from) params.from = from;
  if (to)   params.to   = to;

  const data  = await apiV2('/faction/attacks', params);
  const batch = Array.isArray(data.attacks) ? data.attacks : Object.values(data.attacks || {});
  batch.forEach(atk => { all[String(atk.id || atk.code)] = normAttack(atk); });
  if (onProgress) onProgress(Object.keys(all).length, 70);

  // Follow pagination links if present
  let nextLink = data._metadata?.links?.next || null;
  let page = 0;
  while (nextLink && page < 15) {
    await rateWait();
    const r    = await fetch(`${nextLink}&key=${encodeURIComponent(S.apiKey)}`);
    const more = await r.json();
    if (more.error || !more.attacks?.length) break;
    more.attacks.forEach(atk => { all[String(atk.id || atk.code)] = normAttack(atk); });
    nextLink = more._metadata?.links?.next || null;
    page++;
    if (onProgress) onProgress(Object.keys(all).length, 70 + page * 3);
  }

  if (onProgress) onProgress(Object.keys(all).length, 100);
  return all;
}

// ============================================================
// FORMATTERS
// ============================================================
function fmt(n, d = 0) {
  if (n === null || n === undefined || isNaN(Number(n))) return '—';
  return Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtMoney(n) {
  if (n === null || n === undefined || isNaN(Number(n))) return '$—';
  n = Number(n);
  if (Math.abs(n) >= 1e9) return '$' + (n/1e9).toFixed(2) + 'B';
  if (Math.abs(n) >= 1e6) return '$' + (n/1e6).toFixed(2) + 'M';
  if (Math.abs(n) >= 1e3) return '$' + (n/1e3).toFixed(1) + 'K';
  return '$' + Math.round(n).toLocaleString();
}
function fmtPct(n, d = 1) {
  if (n === null || n === undefined || isNaN(Number(n))) return '—';
  return Number(n).toFixed(d) + '%';
}
function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleDateString('en-GB', { day:'2-digit', month:'short', year:'numeric' });
}
function fmtDateTime(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString();
}
function fmtTCT(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toUTCString().replace('GMT','TCT');
}
function todayStr()       { return new Date().toISOString().split('T')[0]; }
function daysAgoStr(d)    { const dt = new Date(); dt.setDate(dt.getDate()-d); return dt.toISOString().split('T')[0]; }
function dateToTs(s, end) {
  if (!s) return null;
  const d = new Date(s);
  if (end) d.setHours(23,59,59,999); else d.setHours(0,0,0,0);
  return Math.floor(d.getTime()/1000);
}

// ============================================================
// UI HELPERS
// ============================================================
const $main = () => document.getElementById('app-content');

function setContent(html) { $main().innerHTML = html; }

function spinner(msg = 'Loading…', showProgress = false) {
  return `<div class="loading-spinner">
    <div class="spinner"></div>
    <div class="loading-text">${msg}</div>
    ${showProgress ? `<div class="progress-bar-wrap"><div class="progress-bar" id="pBar" style="width:0%"></div></div>
    <div class="loading-detail" id="pDetail"></div>` : ''}
  </div>`;
}

function updateProgress(pct, detail = '') {
  const b = document.getElementById('pBar');
  const d = document.getElementById('pDetail');
  if (b) b.style.width = pct + '%';
  if (d) d.textContent = detail;
}

function alertHtml(type, msg) {
  const icons = { error:'⚠', success:'✓', warning:'⚠', info:'ℹ' };
  return `<div class="alert alert-${type}">${icons[type] || ''} ${msg}</div>`;
}

function noApiKeyAlert() {
  return alertHtml('warning', 'Enter your Torn API key in the sidebar to use this tool.');
}

// Build a sortable data table
function buildTable(headers, rows, tableId = '') {
  const thead = headers.map((h,i) => {
    const lbl   = typeof h === 'object' ? h.label  : h;
    const tip   = typeof h === 'object' ? (h.tip||'') : '';
    return `<th data-col="${i}" ${tip ? `data-tip="${tip}"` : ''}>${lbl}</th>`;
  }).join('');

  const tbody = rows.length === 0
    ? `<tr class="no-data"><td colspan="${headers.length}">No data available</td></tr>`
    : rows.map(row => '<tr>' + row.map(cell => {
        if (cell !== null && typeof cell === 'object' && 'v' in cell) {
          return `<td class="${cell.cls||''}">${cell.v}</td>`;
        }
        return `<td>${cell ?? '—'}</td>`;
      }).join('') + '</tr>').join('');

  const id = tableId ? `id="${tableId}"` : '';
  return `<div class="table-wrap"><table class="data-table" ${id}>
    <thead><tr>${thead}</tr></thead>
    <tbody>${tbody}</tbody>
  </table></div>`;
}

function makeSortable(el) {
  const table = typeof el === 'string' ? document.getElementById(el) : el;
  if (!table) return;
  let sortCol = -1, sortDir = 1;
  table.querySelectorAll('thead th').forEach((th, col) => {
    th.addEventListener('click', () => {
      sortDir = sortCol === col ? -sortDir : 1;
      sortCol = col;
      table.querySelectorAll('thead th').forEach(h => h.classList.remove('sort-asc','sort-desc'));
      th.classList.add(sortDir === 1 ? 'sort-asc' : 'sort-desc');
      const tbody = table.querySelector('tbody');
      const rows  = Array.from(tbody.querySelectorAll('tr'));
      rows.sort((a, b) => {
        const av = a.cells[col]?.textContent.trim() || '';
        const bv = b.cells[col]?.textContent.trim() || '';
        const an = parseFloat(av.replace(/[$,%]/g,'').replace(/,/g,''));
        const bn = parseFloat(bv.replace(/[$,%]/g,'').replace(/,/g,''));
        if (!isNaN(an) && !isNaN(bn)) return (an-bn)*sortDir;
        return av.localeCompare(bv)*sortDir;
      });
      rows.forEach(r => tbody.appendChild(r));
    });
  });
}

function exportCSV(tableId, filename) {
  const t = document.getElementById(tableId);
  if (!t) return;
  const rows = [];
  const ths  = Array.from(t.querySelectorAll('thead th')).map(h => `"${h.textContent.trim()}"`);
  rows.push(ths.join(','));
  t.querySelectorAll('tbody tr').forEach(tr => {
    const cells = Array.from(tr.querySelectorAll('td')).map(td => `"${td.textContent.trim()}"`);
    rows.push(cells.join(','));
  });
  const blob = new Blob([rows.join('\n')], { type:'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename || 'export.csv';
  a.click();
}

function on(id, ev, fn) {
  const el = document.getElementById(id);
  if (el) el.addEventListener(ev, fn);
}

// ============================================================
// ROUTER
// ============================================================
const routes = {
  '':                    renderHome,
  'home':                renderHome,
  'member-performance':  renderMemberPerformance,
  'consumption-tracker': renderConsumptionTracker,
  'organised-crime-stats': renderOCStats,
  'vault-checker':       renderVaultChecker,
  'war-payout':          renderWarPayout,
  'termed-war':          renderTermedWar,
  'war-dashboard':       renderWarDashboard,
  'faction-battle-stats': renderFactionBattleStats,
  'war-chain-reporter':  renderWarChainReporter,
  'recruitment':         renderRecruitment,
};

function navigate(hash) {
  const route = (hash || '').replace(/^#/, '') || 'home';
  S.currentRoute = route;
  (routes[route] || renderHome)();
  document.querySelectorAll('.nav-link').forEach(a => {
    const r = (a.getAttribute('href') || '').replace(/^#/, '') || 'home';
    a.classList.toggle('active', r === route || (route === '' && r === 'home'));
  });
  $main().scrollTop = 0;
}

// ============================================================
// ==================== HOME PAGE ==========================
// ============================================================
function renderHome() {
  setContent(`<div>
    <h1 class="home-title">TORN Faction Tools</h1>
    <p class="home-subtitle">Select a tool from the cards below or the menu on the left to get started.</p>
    <div class="tool-card-sections">
      <section class="tool-card-category">
        <h2 class="tool-card-category-heading">Faction Members</h2>
        <div class="tool-cards-grid">
          <a href="#member-performance" class="tool-card">
            <h3>Member Performance</h3>
            <p>One table for a custom TCT date range: OC score (with breakdown), war and outside hits, activity hours, last online, and armory consumption cost.</p>
          </a>
          <a href="#consumption-tracker" class="tool-card">
            <h3>Consumption Tracker</h3>
            <p>Track item consumption from your faction armory over a specific date range. See totals, per-member usage, and estimated costs.</p>
          </a>
          <a href="#organised-crime-stats" class="tool-card">
            <h3>Organised Crime Stats</h3>
            <p>Analyse your faction's organised crime performance — success rates by difficulty and detailed player participation stats.</p>
          </a>
          <a href="#vault-checker" class="tool-card">
            <h3>Vault Checker</h3>
            <p>See what's in your faction vault and who has loaned items. Flags players with multiple weapons or armour pieces loaned.</p>
          </a>
        </div>
      </section>

      <section class="tool-card-category">
        <h2 class="tool-card-category-heading">Wars</h2>
        <div class="tool-cards-grid">
          <a href="#war-payout" class="tool-card">
            <h3>War Payout Calculator</h3>
            <p>Calculate detailed war payouts — hit-based or respect-based — with customisable multipliers for assists, retals, overseas, and more.</p>
          </a>
          <a href="#termed-war" class="tool-card">
            <h3>Termed War Calculator</h3>
            <p>Plan termed war duration, target scores, and lead requirements. Includes a cache-swap calculator with real-time market values.</p>
          </a>
          <a href="#war-dashboard" class="tool-card">
            <h3>War Dashboard <span class="tool-card-beta">beta</span></h3>
            <p>Enemy and your team in live tables with FF scores, status, chain boxes, and auto-refresh. Pick an enemy faction or use current ranked war.</p>
          </a>
        </div>
      </section>

      <section class="tool-card-category">
        <h2 class="tool-card-category-heading">Intel</h2>
        <div class="tool-cards-grid">
          <a href="#faction-battle-stats" class="tool-card">
            <h3>Faction Battle Stats</h3>
            <p>Estimate the battle stats of any faction's members based on their Fair Fight (FF) score via FFScouter. Includes sorting and CSV export.</p>
          </a>
          <a href="#war-chain-reporter" class="tool-card">
            <h3>War &amp; Chain Reporter</h3>
            <p>Generate comprehensive war and chain contribution reports for a faction. Aggregate player hits, respect, and activity across multiple wars.</p>
          </a>
          <a href="#recruitment" class="tool-card">
            <h3>Recruitment</h3>
            <p>Find potential recruits from recent ranked wars. Filter by faction rank, winners/losers, and min score; then fetch battle stats.</p>
          </a>
        </div>
      </section>
    </div>
  </div>`);

  // card clicks navigate via hash
  document.querySelectorAll('.tool-card').forEach(card => {
    card.addEventListener('click', e => {
      e.preventDefault();
      window.location.hash = card.getAttribute('href');
    });
  });
}

// ============================================================
// ================= MEMBER PERFORMANCE ====================
// ============================================================
function renderMemberPerformance() {
  setContent(`
    <div class="page-header">
      <h2>Member Performance</h2>
      <p>Combined overview of OC score, war hits, outside hits, activity hours, and armory consumption for a custom date range.</p>
    </div>
    ${noApiKeyAlert().replace('</div>','').replace('class="alert','id="apiWarn" class="alert')}${!S.apiKey ? '' : 'style="display:none"'}</div>
    <div class="form-section">
      <div class="form-row">
        <div class="form-group">
          <label>Start Date</label>
          <input type="date" id="mpStart" value="${daysAgoStr(30)}">
        </div>
        <div class="form-group">
          <label>End Date</label>
          <input type="date" id="mpEnd" value="${todayStr()}">
        </div>
        <div class="form-group" style="justify-content:flex-end">
          <label>&nbsp;</label>
          <button class="btn btn-primary" id="mpFetch">Fetch Data</button>
        </div>
      </div>
    </div>
    <div id="mpResult"></div>
  `);

  on('mpFetch', 'click', fetchMemberPerformance);
}

async function fetchMemberPerformance() {
  if (!S.apiKey) return;
  const from = dateToTs(document.getElementById('mpStart')?.value);
  const to   = dateToTs(document.getElementById('mpEnd')?.value, true);
  if (!from || !to) return;

  document.getElementById('mpResult').innerHTML = spinner('Fetching faction data…', true);

  try {
    updateProgress(10, 'Loading members…');
    const fData = await api('/faction/', { selections: 'basic,members' });
    const members = fData.members || {};
    if (!S.factionId) { S.factionId = fData.ID; S.factionName = fData.name; }

    updateProgress(30, 'Fetching attacks…');
    const attacks = await fetchAttacks(from, to, (n, pct) => updateProgress(30 + pct*0.3, `Loaded ${n} attacks…`));

    updateProgress(65, 'Fetching OC data…');
    const crimeData = await api('/faction/', { selections: 'crimes' });
    const crimes = crimeData.crimes || {};

    updateProgress(80, 'Fetching armory news…');
    let armoryNews = {};
    try {
      const anData = await apiV2('/faction/armorynews');
      const rawNews = anData.armorynews || anData.news || {};
      armoryNews = Array.isArray(rawNews) ? Object.fromEntries(rawNews.map((e,i) => [i, e])) : rawNews;
    } catch(_) {}

    updateProgress(95, 'Calculating…');

    // Build member stats
    const stats = {};
    for (const [id, m] of Object.entries(members)) {
      stats[id] = {
        name:          m.name,
        level:         m.level,
        lastOnline:    m.last_action?.timestamp || 0,
        warHits:       0,
        outsideHits:   0,
        assists:       0,
        ocScore:       0,
        ocParticipated:0,
        consumptionCost:0,
      };
    }

    // Process attacks
    for (const atk of Object.values(attacks)) {
      const aid = String(atk.attacker_id);
      if (!stats[aid]) continue;
      if (atk.result === 'Assist') { stats[aid].assists++; continue; }
      if (!['Attacked','Mugged','Hospitalized','Special'].includes(atk.result)) continue;
      if (atk.attacker_faction === (S.factionId || fData.ID) && atk.defender_faction && atk.defender_faction !== atk.attacker_faction) {
        stats[aid].warHits++;
      } else {
        stats[aid].outsideHits++;
      }
    }

    // Process OC crimes
    for (const crime of Object.values(crimes)) {
      if (!crime.initiated || crime.time_completed < from || crime.time_completed > to) continue;
      for (const pid of Object.keys(crime.participants || {})) {
        if (stats[pid]) {
          stats[pid].ocParticipated++;
          if (crime.success) stats[pid].ocScore += crime.difficulty || 1;
        }
      }
    }

    // Process armory consumption
    for (const ev of Object.values(armoryNews)) {
      if (!ev.timestamp || ev.timestamp < from || ev.timestamp > to) continue;
      if (!ev.member_id) continue;
      const pid = String(ev.member_id);
      if (!stats[pid]) continue;
      const itemName = ev.item || '';
      const price = ITEM_VALUES[itemName] || 0;
      stats[pid].consumptionCost += price;
    }

    updateProgress(100, 'Done');

    const headers = [
      { label:'Member' },
      { label:'Level' },
      { label:'War Hits', tip:'Attacks against enemy faction during faction wars' },
      { label:'Outside Hits', tip:'Attacks outside of faction wars' },
      { label:'Assists', tip:'Assists on attacks made by others' },
      { label:'OC Participated', tip:'Organised crimes completed in range' },
      { label:'OC Score', tip:'Sum of difficulty values for completed OCs' },
      { label:'Consumption Cost', tip:'Estimated value of items used from armory' },
      { label:'Last Online' },
    ];

    const rows = Object.entries(stats).map(([id, s]) => {
      const daysAgo = s.lastOnline ? Math.floor((Date.now()/1000 - s.lastOnline)/86400) : 999;
      const lastCls = daysAgo > 7 ? 'negative' : daysAgo > 3 ? 'warning' : 'positive';
      return [
        { v: `<a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank" rel="noopener">${s.name}</a>`, cls:'' },
        s.level,
        { v: fmt(s.warHits),        cls: s.warHits > 0  ? 'accent'   : 'muted' },
        { v: fmt(s.outsideHits),    cls: '' },
        { v: fmt(s.assists),        cls: '' },
        { v: fmt(s.ocParticipated), cls: '' },
        { v: fmt(s.ocScore),        cls: 'accent' },
        { v: fmtMoney(s.consumptionCost), cls: s.consumptionCost > 0 ? 'warning' : 'muted' },
        { v: s.lastOnline ? fmtDate(s.lastOnline) : '—', cls: lastCls },
      ];
    }).sort((a,b) => b[2].v.replace(/,/g,'') - a[2].v.replace(/,/g,'') || 0);

    const tableHtml = buildTable(headers, rows, 'mpTable');

    document.getElementById('mpResult').innerHTML = `
      <div class="btn-group mb-16">
        <button class="btn btn-secondary btn-sm" onclick="exportCSV('mpTable','member-performance.csv')">Export CSV</button>
      </div>
      ${tableHtml}
    `;
    makeSortable('mpTable');

  } catch (e) {
    document.getElementById('mpResult').innerHTML = alertHtml('error', e.message);
  }
}

// ============================================================
// ================ CONSUMPTION TRACKER =====================
// ============================================================
function renderConsumptionTracker() {
  setContent(`
    <div class="page-header">
      <h2>Consumption Tracker</h2>
      <p>Track item usage from your faction armory over a date range. Requires Faction API permission.</p>
    </div>
    <div class="form-section">
      <div class="form-row">
        <div class="form-group">
          <label>Start Date</label>
          <input type="date" id="ctStart" value="${daysAgoStr(7)}">
        </div>
        <div class="form-group">
          <label>End Date</label>
          <input type="date" id="ctEnd" value="${todayStr()}">
        </div>
        <div class="form-group" style="justify-content:flex-end">
          <label>&nbsp;</label>
          <button class="btn btn-primary" id="ctFetch">Fetch Data</button>
        </div>
      </div>
    </div>
    <div id="ctResult"></div>
  `);
  on('ctFetch', 'click', fetchConsumption);
}

async function fetchConsumption() {
  if (!S.apiKey) return;
  const from = dateToTs(document.getElementById('ctStart')?.value);
  const to   = dateToTs(document.getElementById('ctEnd')?.value, true);
  if (!from || !to) return;

  document.getElementById('ctResult').innerHTML = spinner('Fetching armory logs…', true);

  try {
    updateProgress(20, 'Loading members…');
    const fData   = await api('/faction/', { selections: 'basic,members' });
    const members = fData.members || {};

    updateProgress(50, 'Loading armory activity…');
    const anData  = await apiV2('/faction/armorynews');
    const rawNews2 = anData.armorynews || anData.news || {};
    const news    = Array.isArray(rawNews2) ? Object.fromEntries(rawNews2.map((e,i) => [i, e])) : rawNews2;

    updateProgress(90, 'Calculating…');

    // {memberId: {name, items: {itemName: count}}}
    const memberStats = {};
    const itemTotals  = {};

    for (const [, ev] of Object.entries(news)) {
      if (!ev.timestamp || ev.timestamp < from || ev.timestamp > to) continue;
      const pid  = String(ev.member_id || '');
      const item = ev.item || ev.title || 'Unknown';
      const qty  = ev.quantity || 1;
      if (!pid || pid === '0') continue;

      if (!memberStats[pid]) {
        const m = members[pid];
        memberStats[pid] = { name: m ? m.name : `Player ${pid}`, items: {}, total: 0 };
      }
      memberStats[pid].items[item] = (memberStats[pid].items[item] || 0) + qty;
      memberStats[pid].total++;

      itemTotals[item] = (itemTotals[item] || 0) + qty;
    }

    updateProgress(100);

    if (!Object.keys(memberStats).length) {
      document.getElementById('ctResult').innerHTML = alertHtml('info', 'No armory activity found for the selected date range. Faction API permission is required.');
      return;
    }

    // Summary table: items
    const itemRows = Object.entries(itemTotals)
      .sort((a,b) => b[1]-a[1])
      .map(([item, count]) => {
        const val = ITEM_VALUES[item] || 0;
        return [
          item,
          { v: fmt(count),          cls: 'accent' },
          { v: fmtMoney(val),       cls: 'muted' },
          { v: fmtMoney(val*count), cls: val > 0 ? 'warning' : 'muted' },
        ];
      });

    // Per-member table
    const memberRows = Object.entries(memberStats)
      .sort((a,b) => b[1].total - a[1].total)
      .map(([id, s]) => {
        const totalCost = Object.entries(s.items).reduce((sum, [item, qty]) => sum + (ITEM_VALUES[item]||0)*qty, 0);
        const itemList = Object.entries(s.items).map(([i,q]) => `${i} ×${q}`).join(', ');
        return [
          { v: `<a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank">${s.name}</a>`, cls:'' },
          { v: fmt(s.total),       cls: 'accent' },
          { v: fmtMoney(totalCost), cls: totalCost > 0 ? 'warning' : 'muted' },
          { v: `<span style="font-size:0.8rem;color:var(--text-secondary)">${itemList}</span>`, cls: '' },
        ];
      });

    document.getElementById('ctResult').innerHTML = `
      <div class="tabs">
        <button class="tab-btn active" data-tab="byItem">By Item</button>
        <button class="tab-btn"        data-tab="byMember">By Member</button>
      </div>
      <div class="tab-content active" id="tab-byItem">
        ${buildTable([{label:'Item'},{label:'Times Used'},{label:'Value Each'},{label:'Total Value'}], itemRows, 'ctItemTable')}
      </div>
      <div class="tab-content" id="tab-byMember">
        <div class="btn-group mb-16">
          <button class="btn btn-secondary btn-sm" onclick="exportCSV('ctMemberTable','consumption-by-member.csv')">Export CSV</button>
        </div>
        ${buildTable([{label:'Member'},{label:'Total Uses'},{label:'Total Cost'},{label:'Items'}], memberRows, 'ctMemberTable')}
      </div>
    `;
    makeSortable('ctItemTable');
    makeSortable('ctMemberTable');
    initTabs();

  } catch(e) {
    document.getElementById('ctResult').innerHTML = alertHtml('error', e.message);
  }
}

// ============================================================
// ================= ORGANISED CRIME STATS ==================
// ============================================================
function renderOCStats() {
  setContent(`
    <div class="page-header">
      <h2>Organised Crime Stats</h2>
      <p>Analyse your faction's organised crime performance and player contributions. Requires Faction API permission.</p>
    </div>
    <div class="form-section">
      <div class="form-row">
        <div class="form-group" style="justify-content:flex-end">
          <label>&nbsp;</label>
          <button class="btn btn-primary" id="ocFetch">Fetch OC Data</button>
        </div>
      </div>
    </div>
    <div id="ocResult"></div>
  `);
  on('ocFetch', 'click', fetchOCStats);
}

async function fetchOCStats() {
  if (!S.apiKey) return;
  document.getElementById('ocResult').innerHTML = spinner('Fetching OC data…', true);
  try {
    updateProgress(20, 'Loading members…');
    const fData   = await api('/faction/', { selections: 'basic,members' });
    const members = fData.members || {};

    updateProgress(60, 'Loading crimes…');
    const cData  = await api('/faction/', { selections: 'crimes' });
    const crimes = cData.crimes || {};

    updateProgress(90, 'Calculating…');

    const memberStats = {};
    for (const [id, m] of Object.entries(members)) {
      memberStats[id] = { name: m.name, level: m.level, participated:0, successes:0, failures:0, totalNNB:0 };
    }

    const byDifficulty = {};

    for (const crime of Object.values(crimes)) {
      if (!crime.initiated) continue;
      const diff    = crime.difficulty || 0;
      const success = !!crime.success;
      const nnb     = crime.money_gain || 0;

      if (!byDifficulty[diff]) byDifficulty[diff] = { difficulty:diff, total:0, successes:0, totalNNB:0 };
      byDifficulty[diff].total++;
      if (success) { byDifficulty[diff].successes++; byDifficulty[diff].totalNNB += nnb; }

      for (const pid of Object.keys(crime.participants || {})) {
        if (!memberStats[pid]) continue;
        memberStats[pid].participated++;
        if (success) { memberStats[pid].successes++; memberStats[pid].totalNNB += nnb; }
        else          memberStats[pid].failures++;
      }
    }

    updateProgress(100);

    const diffRows = Object.values(byDifficulty).sort((a,b)=>a.difficulty-b.difficulty).map(d => [
      { v: `Difficulty ${d.difficulty}`, cls:'' },
      fmt(d.total),
      { v: fmt(d.successes),    cls: 'positive' },
      { v: fmt(d.total - d.successes), cls: 'negative' },
      { v: fmtPct(d.total ? d.successes/d.total*100 : 0), cls: d.total ? (d.successes/d.total > 0.7 ? 'positive':'warning') : 'muted' },
      { v: fmtMoney(d.totalNNB), cls: 'accent' },
    ]);

    const memberRows = Object.entries(memberStats)
      .filter(([,s]) => s.participated > 0)
      .sort((a,b) => b[1].participated - a[1].participated)
      .map(([id, s]) => {
        const rate = s.participated ? s.successes / s.participated * 100 : 0;
        return [
          { v: `<a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank">${s.name}</a>`, cls:'' },
          s.level,
          { v: fmt(s.participated), cls: 'accent' },
          { v: fmt(s.successes),    cls: 'positive' },
          { v: fmt(s.failures),     cls: 'negative' },
          { v: fmtPct(rate), cls: rate > 70 ? 'positive' : rate > 40 ? 'warning' : 'negative' },
          { v: fmtMoney(s.totalNNB), cls: 'accent' },
        ];
      });

    document.getElementById('ocResult').innerHTML = `
      <div class="tabs">
        <button class="tab-btn active" data-tab="ocDiff">By Difficulty</button>
        <button class="tab-btn"        data-tab="ocMember">By Member</button>
      </div>
      <div class="tab-content active" id="tab-ocDiff">
        ${buildTable([{label:'Difficulty'},{label:'Total'},{label:'Successes'},{label:'Failures'},{label:'Success Rate'},{label:'NNB Earned'}], diffRows, 'ocDiffTable')}
      </div>
      <div class="tab-content" id="tab-ocMember">
        <div class="btn-group mb-16">
          <button class="btn btn-secondary btn-sm" onclick="exportCSV('ocMemberTable','oc-stats-members.csv')">Export CSV</button>
        </div>
        ${buildTable([{label:'Member'},{label:'Level'},{label:'Participated'},{label:'Successes'},{label:'Failures'},{label:'Success Rate'},{label:'NNB Earned'}], memberRows, 'ocMemberTable')}
      </div>
    `;
    makeSortable('ocDiffTable');
    makeSortable('ocMemberTable');
    initTabs();

  } catch(e) {
    document.getElementById('ocResult').innerHTML = alertHtml('error', e.message);
  }
}

// ============================================================
// =================== VAULT CHECKER ========================
// ============================================================
function renderVaultChecker() {
  setContent(`
    <div class="page-header">
      <h2>Vault Checker</h2>
      <p>See who has loaned items from your faction vault. Flags players with multiple weapons or armour pieces.</p>
    </div>
    <div class="form-section">
      <div class="form-row">
        <div class="form-group" style="justify-content:flex-end">
          <label>&nbsp;</label>
          <button class="btn btn-primary" id="vcFetch">Fetch Vault</button>
        </div>
      </div>
    </div>
    <div id="vcResult"></div>
  `);
  on('vcFetch', 'click', fetchVault);
}

async function fetchVault() {
  if (!S.apiKey) return;
  document.getElementById('vcResult').innerHTML = spinner('Fetching vault data…', true);
  try {
    updateProgress(25, 'Loading members…');
    const fData = await api('/faction/', { selections: 'basic,members' });
    const members = fData.members || {};

    updateProgress(60, 'Loading armory…');
    const aData  = await api('/faction/', { selections: 'armory' });
    const armory = aData.armory || {};

    updateProgress(90, 'Processing…');

    // Group armory items by who has them loaned
    const loans = {}; // {memberId: [{item, type, qty}]}
    const categories = { weapons:[], armor:[], medical:[], drugs:[], temporary:[], other:[] };

    for (const item of Object.values(armory)) {
      if (!item.loaned_to_id) continue;
      const pid = String(item.loaned_to_id);
      if (!loans[pid]) loans[pid] = [];
      const type = (item.type || '').toLowerCase();
      const cat  = type.includes('weapon') ? 'weapons'
                 : type.includes('armor')  ? 'armor'
                 : type.includes('medical')? 'medical'
                 : type.includes('drug')   ? 'drugs'
                 : type.includes('temp')   ? 'temporary'
                 : 'other';
      loans[pid].push({ name: item.name, type: cat, qty: item.quantity || 1 });
    }

    updateProgress(100);

    const rows = Object.entries(loans)
      .sort((a,b) => b[1].length - a[1].length)
      .map(([pid, items]) => {
        const m = members[pid];
        const name = m ? m.name : `ID ${pid}`;
        const wpCount = items.filter(i => i.type === 'weapons').reduce((s,i) => s+i.qty, 0);
        const arCount = items.filter(i => i.type === 'armor').reduce((s,i) => s+i.qty, 0);
        const hoarder = wpCount > 1 || arCount > 2;
        const itemList = items.map(i => `${i.name}${i.qty > 1 ? ` ×${i.qty}` : ''}`).join(', ');
        return [
          { v: `<a href="https://www.torn.com/profiles.php?XID=${pid}" target="_blank">${name}</a>`, cls:'' },
          { v: fmt(items.length), cls: 'accent' },
          { v: fmt(wpCount), cls: wpCount > 1 ? 'negative hoarder-flag' : '' },
          { v: fmt(arCount), cls: arCount > 2 ? 'negative hoarder-flag' : '' },
          { v: hoarder ? '<span class="hoarder-flag">⚠ Hoarder</span>' : '✓', cls: hoarder ? 'negative' : 'positive' },
          { v: `<span style="font-size:0.8rem;color:var(--text-secondary)">${itemList}</span>`, cls:'' },
        ];
      });

    const totalItems  = Object.values(armory).length;
    const loanedItems = Object.values(armory).filter(i => i.loaned_to_id).length;
    const hoarderCount = rows.filter(r => r[4].cls.includes('negative')).length;

    document.getElementById('vcResult').innerHTML = `
      <div class="stats-grid">
        <div class="stat-card"><div class="stat-value">${fmt(totalItems)}</div><div class="stat-label">Armory Items</div></div>
        <div class="stat-card"><div class="stat-value">${fmt(loanedItems)}</div><div class="stat-label">Items On Loan</div></div>
        <div class="stat-card"><div class="stat-value">${fmt(Object.keys(loans).length)}</div><div class="stat-label">Members With Loans</div></div>
        <div class="stat-card"><div class="stat-value" style="color:var(--error)">${fmt(hoarderCount)}</div><div class="stat-label">Hoarders Flagged</div></div>
      </div>
      <div class="btn-group mb-16">
        <button class="btn btn-secondary btn-sm" onclick="exportCSV('vcTable','vault-loans.csv')">Export CSV</button>
      </div>
      ${buildTable([{label:'Member'},{label:'Loans'},{label:'Weapons'},{label:'Armour'},{label:'Status'},{label:'Items'}], rows, 'vcTable')}
    `;
    makeSortable('vcTable');

  } catch(e) {
    document.getElementById('vcResult').innerHTML = alertHtml('error', e.message);
  }
}

// ============================================================
// ================= WAR PAYOUT CALCULATOR ==================
// ============================================================
let warPayoutState = {
  wars:          null,
  selectedWarId: null,
  attacks:       null,
  factionId:     null,
  enemyId:       null,
  warStart:      null,
  warEnd:        null,
};

function renderWarPayout() {
  setContent(`
    <div class="page-header">
      <h2>War Payout Calculator</h2>
      <p>Calculate hit-based or respect-based payouts for your faction wars.</p>
    </div>
    <div class="form-section" id="warSelectSection">
      <div class="form-row">
        <div class="form-group" style="justify-content:flex-end">
          <label>&nbsp;</label>
          <button class="btn btn-primary" id="loadWarsFetch">Load Recent Wars</button>
        </div>
      </div>
    </div>
    <div id="warSelectResult"></div>
    <div id="warPayoutResult" style="display:none"></div>
  `);
  on('loadWarsFetch', 'click', loadWarsList);
}

async function loadWarsList() {
  if (!S.apiKey) return;
  document.getElementById('warSelectResult').innerHTML = spinner('Loading wars…');
  try {
    const d    = await apiV2('/faction/rankedwars');
    const wars = normWars(d);

    if (!Object.keys(wars).length) {
      document.getElementById('warSelectResult').innerHTML = alertHtml('info', 'No ranked wars found for your faction.');
      return;
    }

    warPayoutState.wars = wars;

    const cardsHtml = Object.entries(wars)
      .sort((a,b) => (b[1].war?.end||b[1].war?.start||0) - (a[1].war?.end||a[1].war?.start||0))
      .slice(0,10)
      .map(([wid, w]) => {
        const war      = w.war || {};
        const factions = w.factions || {};
        const fIds     = Object.keys(factions);
        const ours     = fIds.find(id => factions[id]?.name === (S.factionName || '')) || fIds[0];
        const theirs   = fIds.find(id => id !== ours) || fIds[1] || '';
        const ourScore = factions[ours]?.score || 0;
        const theirScore = factions[theirs]?.score || 0;
        const theirName  = factions[theirs]?.name || `Faction ${theirs}`;
        const started    = fmtDate(war.start);
        const ended      = war.end ? fmtDate(war.end) : 'Ongoing';
        const won = war.end ? ourScore >= theirScore : null;
        const badge = war.end
          ? (won ? '<span class="war-result-badge win">Win</span>' : '<span class="war-result-badge loss">Loss</span>')
          : '<span class="war-result-badge ongoing">Ongoing</span>';
        return `
          <div class="war-card" data-wid="${wid}" data-ours="${ours}" data-theirs="${theirs}" data-start="${war.start||0}" data-end="${war.end||0}">
            <div class="war-card-info">
              <div class="war-card-title">vs ${theirName}</div>
              <div class="war-card-meta">${started}${war.end ? ' — '+ended : ' (ongoing)'}</div>
            </div>
            <div class="war-score-wrap">
              <div class="war-score-block">
                <div class="war-score-val">${fmt(ourScore)}</div>
                <div class="war-score-lbl">Our Score</div>
              </div>
              <div style="color:var(--text-muted)">vs</div>
              <div class="war-score-block">
                <div class="war-score-val">${fmt(theirScore)}</div>
                <div class="war-score-lbl">Their Score</div>
              </div>
            </div>
            ${badge}
          </div>`;
      }).join('');

    document.getElementById('warSelectResult').innerHTML = `
      <p class="mb-16" style="color:var(--text-secondary);font-size:0.88rem">Select a war to calculate payouts:</p>
      <div class="war-cards-list">${cardsHtml}</div>
    `;

    document.querySelectorAll('.war-card').forEach(card => {
      card.addEventListener('click', () => {
        document.querySelectorAll('.war-card').forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
        const wid   = card.dataset.wid;
        warPayoutState.selectedWarId = wid;
        warPayoutState.factionId  = card.dataset.ours;
        warPayoutState.enemyId    = card.dataset.theirs;
        warPayoutState.warStart   = Number(card.dataset.start);
        warPayoutState.warEnd     = Number(card.dataset.end) || Math.floor(Date.now()/1000);
        loadWarAttacks();
      });
    });

  } catch(e) {
    document.getElementById('warSelectResult').innerHTML = alertHtml('error', e.message);
  }
}

async function loadWarAttacks() {
  const pr = document.getElementById('warPayoutResult');
  pr.style.display = 'block';
  pr.innerHTML = spinner('Fetching war attacks…', true);

  try {
    const attacks = await fetchAttacks(
      warPayoutState.warStart,
      warPayoutState.warEnd,
      (n, pct) => updateProgress(pct, `Loaded ${n} attacks…`)
    );
    warPayoutState.attacks = attacks;
    renderPayoutUI();
  } catch(e) {
    document.getElementById('warPayoutResult').innerHTML = alertHtml('error', e.message);
  }
}

function renderPayoutUI() {
  const pr = document.getElementById('warPayoutResult');
  const attacks = warPayoutState.attacks || {};
  const myFac   = String(warPayoutState.factionId || '');
  const enemyFac= String(warPayoutState.enemyId   || '');

  // Aggregate per attacker
  const members = {};
  for (const atk of Object.values(attacks)) {
    if (String(atk.attacker_faction) !== myFac) continue;
    const aid  = String(atk.attacker_id);
    const name = atk.attacker_name || `ID ${aid}`;
    if (!members[aid]) members[aid] = { name, warHits:0, assists:0, retals:0, overseas:0, lowFF:0, respect:0 };

    const ff     = atk.modifiers?.fair_fight || 1;
    const isWar  = String(atk.defender_faction) === enemyFac;
    const isLowFF= ff < 1.0;

    if (atk.result === 'Assist') { members[aid].assists++; continue; }
    if (!['Attacked','Mugged','Hospitalized','Special'].includes(atk.result)) continue;

    const rawResp  = parseFloat(atk.respect) || parseFloat(atk.respect_gain) || 0;
    const chainMod = atk.modifiers?.chain_bonus || 1;
    const baseResp = chainMod > 1 ? rawResp / chainMod : rawResp;

    if (isWar) {
      if (isLowFF) { members[aid].lowFF++; continue; }
      members[aid].warHits++;
      members[aid].respect += baseResp;
      if (atk.modifiers?.retaliation > 1) members[aid].retals++;
      if (atk.modifiers?.overseas > 1)    members[aid].overseas++;
    }
  }

  const totalWarHits = Object.values(members).reduce((s,m) => s+m.warHits, 0);
  const totalResp    = Object.values(members).reduce((s,m) => s+m.respect, 0);

  pr.innerHTML = `
    <div class="stats-grid mb-16">
      <div class="stat-card"><div class="stat-value">${fmt(Object.keys(members).length)}</div><div class="stat-label">Players</div></div>
      <div class="stat-card"><div class="stat-value">${fmt(totalWarHits)}</div><div class="stat-label">War Hits</div></div>
      <div class="stat-card"><div class="stat-value">${fmt(totalResp,1)}</div><div class="stat-label">Total Respect</div></div>
    </div>

    <div class="tabs">
      <button class="tab-btn active" data-tab="pWar">War Report</button>
      <button class="tab-btn"        data-tab="pHit">Hit-Based Payout</button>
      <button class="tab-btn"        data-tab="pResp">Respect-Based Payout</button>
    </div>

    <!-- WAR REPORT TAB -->
    <div class="tab-content active" id="tab-pWar">
      <div class="btn-group mb-16">
        <button class="btn btn-secondary btn-sm" onclick="exportCSV('wpWarTable','war-report.csv')">Export CSV</button>
      </div>
      ${buildTable(
        [{label:'Member'},{label:'War Hits',tip:'Direct war hits against enemy'},{label:'Assists'},{label:'Retals'},{label:'Overseas'},{label:'Low FF'},{label:'Base Respect'}],
        Object.entries(members).sort((a,b)=>b[1].warHits-a[1].warHits).map(([id,m]) => [
          { v:`<a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank">${m.name}</a>`, cls:'' },
          { v:fmt(m.warHits),  cls: m.warHits  > 0 ? 'accent' : 'muted' },
          { v:fmt(m.assists),  cls: '' },
          { v:fmt(m.retals),   cls: '' },
          { v:fmt(m.overseas), cls: '' },
          { v:fmt(m.lowFF),    cls: m.lowFF > 0 ? 'warning' : 'muted' },
          { v:fmt(m.respect,2),cls: 'accent' },
        ]), 'wpWarTable')}
    </div>

    <!-- HIT-BASED PAYOUT TAB -->
    <div class="tab-content" id="tab-pHit">
      <div class="card">
        <div class="card-title">Payout Settings</div>
        <div class="settings-grid">
          <div class="setting-item">
            <span class="setting-label">Total Payout ($)</span>
            <input class="setting-input" type="number" id="hitTotal" value="1000000000" min="0">
          </div>
          <div class="setting-item">
            <span class="setting-label" data-tip="Multiplier for assists">Assist weight</span>
            <input class="setting-input" type="number" id="hitAssist" value="0.25" min="0" max="1" step="0.05">
          </div>
          <div class="setting-item">
            <span class="setting-label" data-tip="Multiplier for retaliations">Retal weight</span>
            <input class="setting-input" type="number" id="hitRetal" value="0.5" min="0" max="2" step="0.05">
          </div>
          <div class="setting-item">
            <span class="setting-label" data-tip="Multiplier for overseas hits">Overseas weight</span>
            <input class="setting-input" type="number" id="hitOverseas" value="0.25" min="0" max="2" step="0.05">
          </div>
          <div class="setting-item">
            <span class="setting-label" data-tip="Min hits required for payout">Min hits</span>
            <input class="setting-input" type="number" id="hitMinHits" value="0" min="0">
          </div>
        </div>
        <button class="btn btn-primary" id="calcHitBtn">Calculate</button>
      </div>
      <div id="hitPayoutResult"></div>
    </div>

    <!-- RESPECT-BASED PAYOUT TAB -->
    <div class="tab-content" id="tab-pResp">
      <div class="card">
        <div class="card-title">Payout Settings</div>
        <div class="settings-grid">
          <div class="setting-item">
            <span class="setting-label">Total Payout ($)</span>
            <input class="setting-input" type="number" id="respTotal" value="1000000000" min="0">
          </div>
          <div class="setting-item">
            <span class="setting-label" data-tip="Minimum combined hits required">Min hits</span>
            <input class="setting-input" type="number" id="respMinHits" value="0" min="0">
          </div>
          <div class="setting-item">
            <span class="setting-label" data-tip="Include respect from non-war hits">Include outside respect</span>
            <select class="setting-input" id="respOutside" style="width:100%">
              <option value="0">No</option>
              <option value="1">Yes</option>
            </select>
          </div>
        </div>
        <button class="btn btn-primary" id="calcRespBtn">Calculate</button>
      </div>
      <div id="respPayoutResult"></div>
    </div>
  `;

  makeSortable('wpWarTable');
  initTabs();

  on('calcHitBtn', 'click', () => calcHitPayout(members));
  on('calcRespBtn','click', () => calcRespPayout(members));
}

function calcHitPayout(members) {
  const total    = parseFloat(document.getElementById('hitTotal')?.value) || 0;
  const wAssist  = parseFloat(document.getElementById('hitAssist')?.value) || 0;
  const wRetal   = parseFloat(document.getElementById('hitRetal')?.value) || 0;
  const wOverseas= parseFloat(document.getElementById('hitOverseas')?.value) || 0;
  const minHits  = parseInt(document.getElementById('hitMinHits')?.value) || 0;

  const weighted = {};
  let sumWeighted = 0;

  for (const [id, m] of Object.entries(members)) {
    if (m.warHits < minHits) continue;
    const w = m.warHits + m.assists*wAssist + m.retals*wRetal + m.overseas*wOverseas;
    weighted[id] = { name:m.name, warHits:m.warHits, weighted:w };
    sumWeighted += w;
  }

  const rows = Object.entries(weighted)
    .sort((a,b)=>b[1].weighted-a[1].weighted)
    .map(([id,m]) => {
      const share   = sumWeighted > 0 ? m.weighted/sumWeighted : 0;
      const payout  = share * total;
      return [
        { v:`<a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank">${m.name}</a>`, cls:'' },
        { v:fmt(m.warHits),      cls:'accent' },
        { v:fmt(m.weighted,2),   cls:'' },
        { v:fmtPct(share*100,1), cls:'' },
        { v:fmtMoney(payout),    cls:'accent fw-bold' },
      ];
    });

  document.getElementById('hitPayoutResult').innerHTML = `
    <div class="btn-group mb-16">
      <button class="btn btn-secondary btn-sm" onclick="exportCSV('hitPayTable','hit-payout.csv')">Export CSV</button>
    </div>
    ${buildTable([{label:'Member'},{label:'War Hits'},{label:'Weighted Hits'},{label:'Share'},{label:'Payout'}], rows, 'hitPayTable')}
  `;
  makeSortable('hitPayTable');
}

function calcRespPayout(members) {
  const total    = parseFloat(document.getElementById('respTotal')?.value) || 0;
  const minHits  = parseInt(document.getElementById('respMinHits')?.value) || 0;

  let sumResp = 0;
  const eligible = {};

  for (const [id, m] of Object.entries(members)) {
    if (m.warHits < minHits) continue;
    eligible[id] = { name:m.name, resp:m.respect, warHits:m.warHits };
    sumResp += m.respect;
  }

  const rows = Object.entries(eligible)
    .sort((a,b)=>b[1].resp-a[1].resp)
    .map(([id,m]) => {
      const share  = sumResp > 0 ? m.resp/sumResp : 0;
      const payout = share * total;
      return [
        { v:`<a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank">${m.name}</a>`, cls:'' },
        { v:fmt(m.warHits),   cls:'accent' },
        { v:fmt(m.resp,2),    cls:'accent' },
        { v:fmtPct(share*100,1), cls:'' },
        { v:fmtMoney(payout), cls:'accent fw-bold' },
      ];
    });

  document.getElementById('respPayoutResult').innerHTML = `
    <div class="btn-group mb-16">
      <button class="btn btn-secondary btn-sm" onclick="exportCSV('respPayTable','respect-payout.csv')">Export CSV</button>
    </div>
    ${buildTable([{label:'Member'},{label:'War Hits'},{label:'Base Respect'},{label:'Share'},{label:'Payout'}], rows, 'respPayTable')}
  `;
  makeSortable('respPayTable');
}

// ============================================================
// ================= TERMED WAR CALCULATOR ==================
// ============================================================
function renderTermedWar() {
  setContent(`
    <div class="page-header">
      <h2>Termed War Calculator</h2>
      <p>Plan termed war duration, target scores, and lead requirements. Includes a cache-swap calculator.</p>
    </div>

    <div class="tabs">
      <button class="tab-btn active" data-tab="twTimer">War Timer</button>
      <button class="tab-btn"        data-tab="twCache">Cache Swap</button>
    </div>

    <!-- WAR TIMER TAB -->
    <div class="tab-content active" id="tab-twTimer">
      <div class="form-section">
        <div class="form-row">
          <div class="form-group">
            <label>Our Score</label>
            <input type="number" id="twOurScore" value="10000" min="0">
          </div>
          <div class="form-group">
            <label>Enemy Score</label>
            <input type="number" id="twEnemyScore" value="8000" min="0">
          </div>
          <div class="form-group">
            <label>Lead Required (%)</label>
            <input type="number" id="twLeadPct" value="10" min="0" max="100" step="0.1">
          </div>
          <div class="form-group">
            <label>Target Total Score</label>
            <input type="number" id="twTargetTotal" value="20000" min="0">
          </div>
          <div class="form-group" style="justify-content:flex-end">
            <label>&nbsp;</label>
            <button class="btn btn-primary" id="twCalc">Calculate</button>
          </div>
        </div>
      </div>
      <div id="twResult"></div>
    </div>

    <!-- CACHE SWAP TAB -->
    <div class="tab-content" id="tab-twCache">
      <div class="form-section">
        <p style="color:var(--text-secondary);font-size:0.88rem;margin-bottom:16px">
          Enter cache quantities for both factions and the desired split percentage.
          The calculator shows which caches to transfer and any cash top-up needed.
        </p>
        <div class="form-row" style="align-items:flex-start;gap:24px;flex-wrap:wrap">
          <div>
            <p style="font-weight:600;margin-bottom:10px;color:var(--text-secondary)">Our Caches</p>
            <div id="ourCaches"></div>
          </div>
          <div>
            <p style="font-weight:600;margin-bottom:10px;color:var(--text-secondary)">Their Caches</p>
            <div id="theirCaches"></div>
          </div>
          <div style="min-width:200px">
            <p style="font-weight:600;margin-bottom:10px;color:var(--text-secondary)">Split</p>
            <div class="form-group">
              <label>Our Split %</label>
              <input type="number" id="cacheSplitPct" value="50" min="0" max="100">
            </div>
            <button class="btn btn-primary mt-16" id="cacheCalc">Calculate Swap</button>
          </div>
        </div>
      </div>
      <div id="cacheResult"></div>
    </div>
  `);

  initTabs();
  on('twCalc', 'click', calcTermedWar);
  buildCacheInputs();
  on('cacheCalc', 'click', calcCacheSwap);
}

function calcTermedWar() {
  const ourScore    = parseFloat(document.getElementById('twOurScore')?.value) || 0;
  const enemyScore  = parseFloat(document.getElementById('twEnemyScore')?.value) || 0;
  const leadPct     = parseFloat(document.getElementById('twLeadPct')?.value) || 10;
  const targetTotal = parseFloat(document.getElementById('twTargetTotal')?.value) || 0;

  const lead         = ourScore - enemyScore;
  const leadPctNow   = ourScore > 0 ? lead / ourScore * 100 : 0;
  const hasLead      = lead > 0;
  const leadRequired = ourScore * leadPct / 100;
  const leadSatisfied = lead >= leadRequired;

  // Each hour: losing faction's effective score decreases by 1% of leader score
  // War ends when the lead reaches 0 (or grace 24h starts when leadSatisfied)
  let graceStart     = null;
  let warEnd         = null;
  let hoursToEnd     = null;

  if (hasLead && leadSatisfied) {
    // Grace period: 24 hours from now
    graceStart   = new Date();
    warEnd       = new Date(graceStart.getTime() + 24*60*60*1000);
    hoursToEnd   = 24;
  } else if (hasLead && !leadSatisfied) {
    // How many hits at e.g. 5 respect each to reach lead requirement
    const hitsNeeded = Math.ceil((leadRequired - lead) / 5); // rough estimate
    document.getElementById('twResult').innerHTML = `
      <div class="calculator-section">
        <h3>Current Status</h3>
        <div class="output-row"><span class="output-label">Current Lead</span><span class="output-value">${fmt(lead)}</span></div>
        <div class="output-row"><span class="output-label">Lead Required (${leadPct}%)</span><span class="output-value">${fmt(Math.ceil(leadRequired))}</span></div>
        <div class="output-row"><span class="output-label">Still Needed</span><span class="output-value negative">${fmt(Math.ceil(leadRequired - lead))}</span></div>
        <div class="output-row"><span class="output-label">Est. Hits to Satisfy Lead</span><span class="output-value">${fmt(hitsNeeded)}</span></div>
        <div class="output-row"><span class="output-label">Current Lead %</span><span class="output-value">${fmtPct(leadPctNow)}</span></div>
        <div class="output-row"><span class="output-label">Required Lead %</span><span class="output-value">${fmtPct(leadPct)}</span></div>
      </div>
      ${alertHtml('warning', 'Lead requirement not yet satisfied — continue hitting to trigger the 24h grace period.')}
    `;
    return;
  }

  const ourScoreAtEnd   = hasLead && warEnd ? ourScore : '—';
  const hoursLeft       = hoursToEnd || '—';

  const endStr = warEnd ? warEnd.toUTCString().replace('GMT','TCT') : '—';
  const graceStr = graceStart ? graceStart.toUTCString().replace('GMT','TCT') : '—';

  document.getElementById('twResult').innerHTML = `
    <div class="calculator-section">
      <h3>War Status</h3>
      <div class="output-row"><span class="output-label">Our Score</span><span class="output-value">${fmt(ourScore)}</span></div>
      <div class="output-row"><span class="output-label">Enemy Score</span><span class="output-value">${fmt(enemyScore)}</span></div>
      <div class="output-row"><span class="output-label">Lead</span><span class="output-value ${hasLead ? 'positive':'negative'}">${fmt(lead)}</span></div>
      <div class="output-row"><span class="output-label">Lead %</span><span class="output-value ${leadSatisfied?'positive':'warning'}">${fmtPct(leadPctNow)}</span></div>
    </div>
    <div class="calculator-section">
      <h3>Timing</h3>
      <div class="output-row"><span class="output-label">Lead Satisfied</span><span class="output-value ${leadSatisfied?'positive':'negative'}">${leadSatisfied ? 'Yes — Grace started' : 'No'}</span></div>
      <div class="output-row"><span class="output-label">Grace Start (approx)</span><span class="output-value">${graceStr}</span></div>
      <div class="output-row"><span class="output-label">Estimated War End</span><span class="output-value positive">${endStr}</span></div>
      <div class="output-row"><span class="output-label">Hours Until End</span><span class="output-value">${hoursLeft}</span></div>
    </div>
    ${targetTotal > 0 ? `<div class="calculator-section">
      <h3>Score Planning</h3>
      <div class="output-row"><span class="output-label">Combined Target Total</span><span class="output-value">${fmt(targetTotal)}</span></div>
      <div class="output-row"><span class="output-label">Hits Still Needed (5 resp avg)</span><span class="output-value">${fmt(Math.max(0,Math.ceil((targetTotal - ourScore - enemyScore)/5)))}</span></div>
    </div>` : ''}
  `;
}

const CACHE_TYPES = [
  { key:'small',  label:'Small Cache',  value:null  },
  { key:'medium', label:'Medium Cache', value:null  },
  { key:'large',  label:'Large Cache',  value:null  },
  { key:'armor',  label:'Armor Cache',  value:null  },
  { key:'weapon', label:'Weapon Cache', value:null  },
];
const CACHE_VALUES = { small:200000000, medium:500000000, large:1000000000, armor:750000000, weapon:750000000 };

function buildCacheInputs() {
  ['our','their'].forEach(side => {
    const div = document.getElementById(`${side}Caches`);
    if (!div) return;
    div.innerHTML = CACHE_TYPES.map(c => `
      <div class="form-group mb-8">
        <label>${c.label}</label>
        <input type="number" class="cache-input" data-side="${side}" data-type="${c.key}" value="0" min="0">
      </div>
    `).join('');
  });
}

function calcCacheSwap() {
  const splitPct = (parseFloat(document.getElementById('cacheSplitPct')?.value) || 50) / 100;

  let ourTotal   = 0, theirTotal = 0;
  document.querySelectorAll('.cache-input[data-side="our"]').forEach(inp => {
    ourTotal += (parseInt(inp.value)||0) * (CACHE_VALUES[inp.dataset.type]||0);
  });
  document.querySelectorAll('.cache-input[data-side="their"]').forEach(inp => {
    theirTotal += (parseInt(inp.value)||0) * (CACHE_VALUES[inp.dataset.type]||0);
  });

  const grandTotal   = ourTotal + theirTotal;
  const ourTarget    = grandTotal * splitPct;
  const theirTarget  = grandTotal * (1 - splitPct);
  const ourDiff      = ourTarget - ourTotal;

  document.getElementById('cacheResult').innerHTML = `
    <div class="calculator-section">
      <h3>Cache Values</h3>
      <div class="output-row"><span class="output-label">Our Cache Total</span><span class="output-value">${fmtMoney(ourTotal)}</span></div>
      <div class="output-row"><span class="output-label">Their Cache Total</span><span class="output-value">${fmtMoney(theirTotal)}</span></div>
      <div class="output-row"><span class="output-label">Grand Total</span><span class="output-value">${fmtMoney(grandTotal)}</span></div>
    </div>
    <div class="calculator-section">
      <h3>Split Result (${fmtPct(splitPct*100,0)} / ${fmtPct((1-splitPct)*100,0)})</h3>
      <div class="output-row"><span class="output-label">Our Target</span><span class="output-value">${fmtMoney(ourTarget)}</span></div>
      <div class="output-row"><span class="output-label">Their Target</span><span class="output-value">${fmtMoney(theirTarget)}</span></div>
      <div class="output-row">
        <span class="output-label">${ourDiff >= 0 ? 'They Pay Us' : 'We Pay Them'}</span>
        <span class="output-value ${ourDiff >= 0 ? 'positive':'negative'}">${fmtMoney(Math.abs(ourDiff))}</span>
      </div>
    </div>
    ${alertHtml('info', 'Cache values are approximate (Market prices fluctuate). Adjust for actual market rates when settling.')}
  `;
}

// ============================================================
// =================== WAR DASHBOARD ========================
// ============================================================
let dashboardTimer = null;

function renderWarDashboard() {
  if (dashboardTimer) { clearInterval(dashboardTimer); dashboardTimer = null; }

  setContent(`
    <div class="page-header">
      <h2>War Dashboard <span class="tool-card-beta">beta</span></h2>
      <p>Live view of enemy and friendly faction members during a ranked war. Auto-refreshes every 60 seconds.</p>
    </div>
    <div class="form-section">
      <div class="form-row">
        <div class="form-group">
          <label>Enemy Faction ID (leave blank for current war)</label>
          <input type="number" id="wdEnemyId" placeholder="e.g. 12345">
        </div>
        <div class="form-group" style="justify-content:flex-end">
          <label>&nbsp;</label>
          <button class="btn btn-primary" id="wdFetch">Load Dashboard</button>
          <button class="btn btn-secondary" id="wdStop" style="display:none">Stop Auto-Refresh</button>
        </div>
      </div>
    </div>
    <div id="wdResult"></div>
  `);

  on('wdFetch', 'click', loadDashboard);
  on('wdStop',  'click', () => {
    if (dashboardTimer) { clearInterval(dashboardTimer); dashboardTimer = null; }
    document.getElementById('wdStop').style.display = 'none';
    document.getElementById('wdFetch').textContent = 'Restart';
  });

  window.addEventListener('hashchange', () => {
    if (dashboardTimer) { clearInterval(dashboardTimer); dashboardTimer = null; }
  }, { once: true });
}

async function loadDashboard() {
  if (!S.apiKey) return;
  const result = document.getElementById('wdResult');
  result.innerHTML = spinner('Loading faction data…');

  try {
    let enemyId = document.getElementById('wdEnemyId')?.value?.trim();

    // If no enemy ID, try to find from current war
    if (!enemyId) {
      const wd = await apiV2('/faction/rankedwars');
      const wars = normWars(wd);
      const activeWar = Object.values(wars).find(w => !w.war?.end);
      if (activeWar) {
        const fIds = Object.keys(activeWar.factions || {});
        enemyId = fIds.find(id => String(id) !== String(S.factionId)) || '';
      }
    }

    const [ourData, enemyData] = await Promise.all([
      api('/faction/', { selections: 'basic,members' }),
      enemyId ? api(`/faction/${enemyId}`, { selections: 'basic,members' }) : Promise.resolve({ members:{}, name:'Unknown' }),
    ]);

    renderDashboardTables(ourData, enemyData, enemyId);

    // Auto-refresh
    if (dashboardTimer) clearInterval(dashboardTimer);
    dashboardTimer = setInterval(() => loadDashboard(), 60000);
    document.getElementById('wdStop').style.display = '';
    document.getElementById('wdFetch').textContent  = 'Refresh Now';

  } catch(e) {
    result.innerHTML = alertHtml('error', e.message);
  }
}

function memberStatusDot(m) {
  const st = (m.status?.state || m.last_action?.status || '').toLowerCase();
  if (st.includes('hospital'))  return '<span class="status-dot hospital"></span>';
  if (st.includes('jail'))      return '<span class="status-dot jail"></span>';
  if (st.includes('travel'))    return '<span class="status-dot travel"></span>';
  const mins = m.last_action ? Math.floor((Date.now()/1000 - m.last_action.timestamp)/60) : 9999;
  if (mins <= 5)  return '<span class="status-dot online"></span>';
  if (mins <= 60) return '<span class="status-dot idle"></span>';
  return '<span class="status-dot offline"></span>';
}

function renderDashboardTables(ourData, enemyData, enemyId) {
  const result = document.getElementById('wdResult');
  if (!result) return;

  const buildMemberRows = (members) =>
    Object.entries(members)
      .sort((a,b) => (b[1].last_action?.timestamp||0)-(a[1].last_action?.timestamp||0))
      .map(([id, m]) => {
        const mins   = m.last_action ? Math.floor((Date.now()/1000 - m.last_action.timestamp)/60) : 9999;
        const lastAct= mins < 60 ? `${mins}m ago` : mins < 1440 ? `${Math.floor(mins/60)}h ago` : `${Math.floor(mins/1440)}d ago`;
        const statusTxt = m.status?.description || m.status?.state || '—';
        return [
          { v:`${memberStatusDot(m)}<a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank">${m.name}</a>`, cls:'' },
          m.level,
          { v: lastAct, cls: mins <= 5 ? 'positive' : mins <= 60 ? 'warning' : 'muted' },
          { v: statusTxt, cls: statusTxt.toLowerCase().includes('hospital') ? 'negative' : '' },
        ];
      });

  result.innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:16px;font-size:0.82rem;color:var(--text-secondary)">
      <span class="status-dot online"></span>Online (&lt;5m)
      <span class="status-dot idle"></span>Recent (&lt;1h)
      <span class="status-dot offline"></span>Offline
      <span class="status-dot hospital"></span>Hospital
      <span class="status-dot travel"></span>Travelling
      <span class="status-dot jail"></span>Jail
    </div>
    <div class="war-dashboard-grid">
      <div class="card">
        <div class="faction-panel-header">
          <div class="faction-panel-title text-accent">${ourData.name || 'Our Faction'}</div>
          <div style="font-size:0.8rem;color:var(--text-muted)">${Object.keys(ourData.members||{}).length} members</div>
        </div>
        ${buildTable([{label:'Member'},{label:'Level'},{label:'Last Active'},{label:'Status'}],
          buildMemberRows(ourData.members||{}), 'wdOurTable')}
      </div>
      <div class="card">
        <div class="faction-panel-header">
          <div class="faction-panel-title" style="color:var(--error)">${enemyData.name || `Faction ${enemyId}`}</div>
          <div style="font-size:0.8rem;color:var(--text-muted)">${Object.keys(enemyData.members||{}).length} members</div>
        </div>
        ${buildTable([{label:'Member'},{label:'Level'},{label:'Last Active'},{label:'Status'}],
          buildMemberRows(enemyData.members||{}), 'wdEnemyTable')}
      </div>
    </div>
    <p style="color:var(--text-muted);font-size:0.78rem;text-align:right">Last updated: ${new Date().toLocaleTimeString()} — auto-refreshing every 60s</p>
  `;
  makeSortable('wdOurTable');
  makeSortable('wdEnemyTable');
}

// ============================================================
// ================= FACTION BATTLE STATS ===================
// ============================================================
function renderFactionBattleStats() {
  setContent(`
    <div class="page-header">
      <h2>Faction Battle Stats</h2>
      <p>Estimate battle stats for any faction using Fair Fight scores from FFScouter.
         <strong>Your API key must be registered at <a href="https://www.ffscouter.com" target="_blank">ffscouter.com</a></strong>.</p>
    </div>
    <div class="form-section">
      <div class="form-row">
        <div class="form-group">
          <label>Faction ID</label>
          <input type="number" id="fbsFactionId" placeholder="e.g. 12345">
        </div>
        <div class="form-group" style="justify-content:flex-end">
          <label>&nbsp;</label>
          <button class="btn btn-secondary" id="fbsMyFaction">My Faction</button>
          <button class="btn btn-secondary" id="fbsCurrentWar">Current War</button>
          <button class="btn btn-primary"   id="fbsFetch">Fetch Stats</button>
        </div>
      </div>
    </div>
    <div id="fbsResult"></div>
  `);

  on('fbsMyFaction', 'click', async () => {
    if (S.factionId) {
      document.getElementById('fbsFactionId').value = S.factionId;
    } else if (S.apiKey) {
      try {
        const d = await api('/faction/', { selections: 'basic' });
        S.factionId = d.ID; S.factionName = d.name;
        document.getElementById('fbsFactionId').value = d.ID;
      } catch(e) { document.getElementById('fbsResult').innerHTML = alertHtml('error', e.message); }
    }
  });

  on('fbsCurrentWar', 'click', async () => {
    if (!S.apiKey) return;
    try {
      const d    = await apiV2('/faction/rankedwars');
      const wars = normWars(d);
      const live = Object.values(wars).find(w => !w.war?.end);
      if (live) {
        const fIds = Object.keys(live.factions||{});
        const eid  = fIds.find(id => String(id) !== String(S.factionId || ''));
        if (eid) document.getElementById('fbsFactionId').value = eid;
      } else {
        document.getElementById('fbsResult').innerHTML = alertHtml('info', 'No active ranked war found.');
      }
    } catch(e) { document.getElementById('fbsResult').innerHTML = alertHtml('error', e.message); }
  });

  on('fbsFetch', 'click', fetchFactionBattleStats);
}

async function fetchFactionBattleStats() {
  const fid = document.getElementById('fbsFactionId')?.value?.trim();
  if (!fid)      { document.getElementById('fbsResult').innerHTML = alertHtml('warning', 'Enter a faction ID.'); return; }
  if (!S.apiKey) { document.getElementById('fbsResult').innerHTML = noApiKeyAlert(); return; }

  document.getElementById('fbsResult').innerHTML = spinner('Fetching FF scores from FFScouter…');

  try {
    const [fData, ffData] = await Promise.all([
      api(`/faction/${fid}`, { selections: 'basic,members' }),
      ffApi(fid),
    ]);

    const members = fData.members || {};
    const ffScores = ffData.ff_scores || ffData.members || ffData || {};

    const rows = Object.entries(members).map(([id, m]) => {
      const ff = ffScores[id] || ffScores[m.name] || {};
      const ffScore = ff.ff_score || ff.score || null;
      // Rough stat estimation: stats ≈ (FF/1.5)^3 * some_factor
      // Common approximation: total stats ≈ 10^(FF * 1.7) but varies widely
      const estStats = ffScore ? Math.round(Math.pow(10, ffScore * 1.45)) : null;
      return [
        { v:`<a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank">${m.name}</a>`, cls:'' },
        m.level,
        { v: ffScore ? fmt(ffScore,2) : '—', cls: ffScore ? 'accent' : 'muted' },
        { v: estStats ? fmtMoney(estStats) : '—', cls: estStats ? '' : 'muted' },
        { v: ff.last_updated ? fmtDate(ff.last_updated) : '—', cls: 'muted' },
      ];
    }).sort((a,b) => {
      const af = parseFloat(a[2].v) || 0;
      const bf = parseFloat(b[2].v) || 0;
      return bf - af;
    });

    document.getElementById('fbsResult').innerHTML = `
      <div class="mb-16">${alertHtml('info', 'Battle stat estimates are based on Fair Fight scores and are approximations only. Actual stats may differ significantly.')}</div>
      <div class="btn-group mb-16">
        <button class="btn btn-secondary btn-sm" onclick="exportCSV('fbsTable','faction-battle-stats.csv')">Export CSV</button>
      </div>
      ${buildTable(
        [{label:'Member'},{label:'Level'},{label:'FF Score',tip:'Fair Fight score from FFScouter'},{label:'Est. Total Stats',tip:'Rough estimate based on FF score'},{label:'FF Updated'}],
        rows, 'fbsTable')}
    `;
    makeSortable('fbsTable');

  } catch(e) {
    const isCors = e.message.includes('fetch') || e.message.includes('Failed');
    document.getElementById('fbsResult').innerHTML = alertHtml('error',
      isCors
        ? 'Could not reach FFScouter — this may be a CORS or network issue. Ensure your key is registered at ffscouter.com and try again.'
        : e.message);
  }
}

// ============================================================
// ================ WAR & CHAIN REPORTER ====================
// ============================================================
function renderWarChainReporter() {
  setContent(`
    <div class="page-header">
      <h2>War &amp; Chain Reporter</h2>
      <p>Generate contribution reports from a faction's recent ranked wars and chains.</p>
    </div>
    <div class="form-section">
      <div class="form-row">
        <div class="form-group">
          <label>Faction ID (blank = yours)</label>
          <input type="number" id="wcrFactionId" placeholder="e.g. 12345">
        </div>
        <div class="form-group">
          <label>Wars to Include (1–50)</label>
          <input type="number" id="wcrWarCount" value="5" min="1" max="50">
        </div>
        <div class="form-group">
          <label>Start Date (optional)</label>
          <input type="date" id="wcrStart">
        </div>
        <div class="form-group">
          <label>End Date (optional)</label>
          <input type="date" id="wcrEnd" value="${todayStr()}">
        </div>
        <div class="form-group" style="justify-content:flex-end">
          <label>&nbsp;</label>
          <button class="btn btn-primary" id="wcrFetch">Generate Report</button>
        </div>
      </div>
    </div>
    <div id="wcrResult"></div>
  `);
  on('wcrFetch', 'click', fetchWarChainReport);
}

async function fetchWarChainReport() {
  if (!S.apiKey) return;
  const factionIdInput = document.getElementById('wcrFactionId')?.value?.trim();
  const warCount       = parseInt(document.getElementById('wcrWarCount')?.value) || 5;
  const startStr       = document.getElementById('wcrStart')?.value;
  const endStr         = document.getElementById('wcrEnd')?.value;

  document.getElementById('wcrResult').innerHTML = spinner('Loading war data…', true);

  try {
    updateProgress(10, 'Loading faction info…');
    const fPath = factionIdInput ? `/faction/${factionIdInput}` : '/faction/';
    const fData = await api(fPath, { selections: 'basic,members' });
    const members = fData.members || {};
    if (!S.factionId && !factionIdInput) { S.factionId = fData.ID; S.factionName = fData.name; }

    updateProgress(20, 'Loading ranked wars…');
    const wData = await apiV2('/faction/rankedwars');
    const wars  = Object.values(normWars(wData))
      .filter(w => w.war?.end)
      .sort((a,b) => b.war.end - a.war.end)
      .slice(0, warCount);

    if (!wars.length) {
      document.getElementById('wcrResult').innerHTML = alertHtml('info', 'No completed ranked wars found.');
      return;
    }

    // Determine overall time range
    const autoFrom = wars[wars.length-1]?.war?.start || 0;
    const from     = startStr ? dateToTs(startStr) : autoFrom;
    const to       = endStr   ? dateToTs(endStr, true) : Math.floor(Date.now()/1000);

    updateProgress(35, 'Fetching attacks…');
    const attacks = await fetchAttacks(from, to, (n, pct) => updateProgress(35 + pct*0.5, `Loaded ${n} attacks…`));

    updateProgress(90, 'Building report…');

    const myFacId = String(fData.ID || S.factionId || '');

    // Per-member aggregation
    const stats = {};
    for (const [id, m] of Object.entries(members)) {
      stats[id] = { name:m.name, level:m.level, hits:0, assists:0, respect:0, retals:0, overseas:0, lowFF:0 };
    }

    for (const atk of Object.values(attacks)) {
      const aid = String(atk.attacker_id);
      if (String(atk.attacker_faction) !== myFacId) continue;
      if (!stats[aid]) continue;

      if (atk.result === 'Assist') { stats[aid].assists++; continue; }
      if (!['Attacked','Mugged','Hospitalized','Special'].includes(atk.result)) continue;

      const ff   = atk.modifiers?.fair_fight || 1;
      const resp = parseFloat(atk.respect) || parseFloat(atk.respect_gain) || 0;
      const chain= atk.modifiers?.chain_bonus || 1;
      const base = chain > 1 ? resp / chain : resp;

      if (ff < 1.0) { stats[aid].lowFF++; continue; }
      stats[aid].hits++;
      stats[aid].respect += base;
      if (atk.modifiers?.retaliation > 1) stats[aid].retals++;
      if (atk.modifiers?.overseas > 1)    stats[aid].overseas++;
    }

    updateProgress(100);

    const totalHits    = Object.values(stats).reduce((s,m) => s+m.hits, 0);
    const totalAssists = Object.values(stats).reduce((s,m) => s+m.assists, 0);
    const totalResp    = Object.values(stats).reduce((s,m) => s+m.respect, 0);
    const activeCount  = Object.values(stats).filter(m => m.hits > 0 || m.assists > 0).length;

    const rows = Object.entries(stats)
      .sort((a,b) => b[1].hits - a[1].hits)
      .map(([id, m]) => {
        const pctHits = totalHits > 0 ? m.hits/totalHits*100 : 0;
        const active  = m.hits > 0 || m.assists > 0;
        return [
          { v:`<a href="https://www.torn.com/profiles.php?XID=${id}" target="_blank">${m.name}</a>`, cls: active ? '' : 'muted' },
          m.level,
          { v:fmt(m.hits),       cls: m.hits  > 0 ? 'accent' : 'muted' },
          { v:fmt(m.assists),    cls: m.assists > 0 ? '' : 'muted' },
          { v:fmt(m.retals),     cls: '' },
          { v:fmt(m.overseas),   cls: '' },
          { v:fmt(m.lowFF),      cls: m.lowFF > 0 ? 'warning' : 'muted' },
          { v:fmt(m.respect,2),  cls: m.respect > 0 ? 'accent' : 'muted' },
          { v:fmtPct(pctHits,1), cls: '' },
          { v:!active ? '<span style="color:var(--error)">✗ Inactive</span>' : '<span style="color:var(--success)">✓ Active</span>', cls:'' },
        ];
      });

    document.getElementById('wcrResult').innerHTML = `
      <div class="stats-grid">
        <div class="stat-card"><div class="stat-value">${fmt(wars.length)}</div><div class="stat-label">Wars Included</div></div>
        <div class="stat-card"><div class="stat-value">${fmt(totalHits)}</div><div class="stat-label">Total Hits</div></div>
        <div class="stat-card"><div class="stat-value">${fmt(totalAssists)}</div><div class="stat-label">Total Assists</div></div>
        <div class="stat-card"><div class="stat-value">${fmt(totalResp,0)}</div><div class="stat-label">Total Respect</div></div>
        <div class="stat-card"><div class="stat-value">${fmt(activeCount)}</div><div class="stat-label">Active Members</div></div>
        <div class="stat-card"><div class="stat-value" style="color:var(--error)">${fmt(Object.keys(stats).length - activeCount)}</div><div class="stat-label">Inactive</div></div>
      </div>
      <div class="btn-group mb-16">
        <button class="btn btn-secondary btn-sm" onclick="exportCSV('wcrTable','war-chain-report.csv')">Export CSV</button>
      </div>
      ${buildTable(
        [{label:'Member'},{label:'Level'},{label:'Hits'},{label:'Assists'},{label:'Retals'},{label:'Overseas'},{label:'Low FF'},{label:'Respect'},{label:'Hit %'},{label:'Status'}],
        rows, 'wcrTable')}
    `;
    makeSortable('wcrTable');

  } catch(e) {
    document.getElementById('wcrResult').innerHTML = alertHtml('error', e.message);
  }
}

// ============================================================
// ====================== RECRUITMENT =======================
// ============================================================
function renderRecruitment() {
  setContent(`
    <div class="page-header">
      <h2>Recruitment</h2>
      <p>Find potential recruits from recent ranked wars. Filter active players sitting in underperforming factions.</p>
    </div>
    <div class="form-section">
      <div class="form-row">
        <div class="form-group">
          <label>Wars to Search</label>
          <input type="number" id="recWarCount" value="3" min="1" max="20">
        </div>
        <div class="form-group">
          <label>Side</label>
          <select id="recSide">
            <option value="both">Both</option>
            <option value="losers">Losers Only</option>
            <option value="winners">Winners Only</option>
          </select>
        </div>
        <div class="form-group">
          <label>Min Member Hits</label>
          <input type="number" id="recMinHits" value="5" min="0">
        </div>
        <div class="form-group">
          <label>Max Faction Rank (torndown)</label>
          <input type="number" id="recMaxRank" value="50" min="1">
        </div>
        <div class="form-group" style="justify-content:flex-end">
          <label>&nbsp;</label>
          <button class="btn btn-primary" id="recFetch">Search</button>
        </div>
      </div>
    </div>
    <div id="recResult"></div>
  `);
  on('recFetch', 'click', fetchRecruitment);
}

async function fetchRecruitment() {
  if (!S.apiKey) return;
  const warCount = parseInt(document.getElementById('recWarCount')?.value) || 3;
  const side     = document.getElementById('recSide')?.value || 'both';
  const minHits  = parseInt(document.getElementById('recMinHits')?.value) || 0;

  document.getElementById('recResult').innerHTML = spinner('Searching recent ranked wars…', true);

  try {
    updateProgress(10, 'Loading your faction wars…');
    const wData = await apiV2('/faction/rankedwars');
    const wars  = Object.values(normWars(wData))
      .filter(w => w.war?.end)
      .sort((a,b) => b.war.end - a.war.end)
      .slice(0, warCount);

    if (!wars.length) {
      document.getElementById('recResult').innerHTML = alertHtml('info', 'No completed wars found.');
      return;
    }

    // Gather enemy factions from each war
    const myFacId = String(S.factionId || '');
    const enemyFactions = new Set();

    for (const w of wars) {
      const fIds = Object.keys(w.factions || {});
      const oursId = myFacId || fIds[0];
      const enemyId = fIds.find(id => id !== oursId);
      if (!enemyId) continue;

      const wFac = w.factions || {};
      const ourScore   = wFac[oursId]?.score  || 0;
      const enemyScore = wFac[enemyId]?.score || 0;

      const weWon = ourScore > enemyScore;
      if (side === 'losers'  && !weWon) enemyFactions.add(enemyId);
      else if (side === 'winners' && weWon)  enemyFactions.add(enemyId);
      else if (side === 'both') enemyFactions.add(enemyId);
    }

    if (!enemyFactions.size) {
      document.getElementById('recResult').innerHTML = alertHtml('info', 'No enemy factions found matching your filters.');
      return;
    }

    updateProgress(30, `Fetching data from ${enemyFactions.size} factions…`);

    const candidates = [];
    let done = 0;

    for (const eid of enemyFactions) {
      try {
        const eData = await api(`/faction/${eid}`, { selections: 'basic,members' });
        const members = eData.members || {};
        const fName   = eData.name || `Faction ${eid}`;

        for (const [mid, m] of Object.entries(members)) {
          candidates.push({
            id:        mid,
            name:      m.name,
            level:     m.level,
            faction:   fName,
            factionId: eid,
            lastSeen:  m.last_action?.timestamp || 0,
          });
        }
      } catch(_) {}

      done++;
      updateProgress(30 + done/enemyFactions.size*60, `Processed ${done}/${enemyFactions.size} factions…`);
    }

    updateProgress(100, 'Done');

    if (!candidates.length) {
      document.getElementById('recResult').innerHTML = alertHtml('info', 'No candidates found.');
      return;
    }

    // Filter and sort
    const now = Math.floor(Date.now()/1000);
    const filtered = candidates
      .filter(c => {
        const daysSince = c.lastSeen ? (now - c.lastSeen)/86400 : 999;
        return daysSince < 30; // active in last 30 days
      })
      .sort((a,b) => b.lastSeen - a.lastSeen);

    const rows = filtered.map(c => {
      const daysSince = c.lastSeen ? Math.floor((now - c.lastSeen)/86400) : null;
      const activeCls = daysSince === null ? 'muted' : daysSince < 3 ? 'positive' : daysSince < 7 ? '' : 'warning';
      return [
        { v:`<a href="https://www.torn.com/profiles.php?XID=${c.id}" target="_blank">${c.name}</a>`, cls:'' },
        c.level,
        { v:`<a href="https://www.torn.com/factions.php?step=profile&ID=${c.factionId}" target="_blank">${c.faction}</a>`, cls:'muted' },
        { v:daysSince !== null ? `${daysSince}d ago` : '—', cls:activeCls },
        { v:`<a class="btn btn-sm btn-secondary" href="https://www.torn.com/messages.php#/p=compose&XID=${c.id}" target="_blank">Message</a>`, cls:'' },
      ];
    });

    document.getElementById('recResult').innerHTML = `
      <div class="mb-16">${alertHtml('info', `Found ${filtered.length} active players from ${enemyFactions.size} enemy faction(s). Showing members active in the last 30 days.`)}</div>
      <div class="btn-group mb-16">
        <button class="btn btn-secondary btn-sm" onclick="exportCSV('recTable','recruitment.csv')">Export CSV</button>
      </div>
      ${buildTable([{label:'Name'},{label:'Level'},{label:'Faction'},{label:'Last Seen'},{label:'Contact'}], rows, 'recTable')}
    `;
    makeSortable('recTable');

  } catch(e) {
    document.getElementById('recResult').innerHTML = alertHtml('error', e.message);
  }
}

// ============================================================
// TABS HELPER
// ============================================================
function initTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.tab;
      const parent= btn.closest('.tab-content')?.parentElement || btn.parentElement.parentElement;
      parent.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      parent.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      btn.classList.add('active');
      const tc = document.getElementById(`tab-${tabId}`);
      if (tc) tc.classList.add('active');
    });
  });
}

// ============================================================
// INIT
// ============================================================
async function loadUserInfo() {
  if (!S.apiKey || S.apiKey.length < 16) return;
  try {
    const d = await api('/user/', { selections: 'basic,profile' });
    S.userId      = d.player_id;
    S.userName    = d.name;
    S.factionId   = d.faction?.faction_id;
    S.factionName = d.faction?.faction_name;
  } catch(_) {}
}

function saveApiKey(val) {
  S.apiKey = val.trim();
  localStorage.setItem('tornApiKey', S.apiKey);
  const msg = document.getElementById('apiKeySavedMsg');
  if (msg) {
    msg.style.display = 'block';
    setTimeout(() => { msg.style.display = 'none'; }, 3000);
  }
  if (S.apiKey.length >= 16) loadUserInfo();
}

function init() {
  // API key — restore saved value
  const keyInput = document.getElementById('globalApiKey');
  if (keyInput) {
    keyInput.value = S.apiKey;
    if (S.apiKey) {
      const msg = document.getElementById('apiKeySavedMsg');
      if (msg) msg.style.display = 'block';
    }
  }

  // Save button
  on('saveApiKey', 'click', () => {
    const val = document.getElementById('globalApiKey')?.value || '';
    saveApiKey(val);
  });

  // Also save on Enter key inside the input
  keyInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter') saveApiKey(keyInput.value);
  });

  // Nav links
  document.querySelectorAll('.nav-link').forEach(a => {
    a.addEventListener('click', e => {
      e.preventDefault();
      const href = a.getAttribute('href');
      window.location.hash = href;
      document.getElementById('mainNav')?.classList.remove('open');
    });
  });

  // Mobile nav toggle
  const toggle = document.getElementById('mobileNavToggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      document.getElementById('mainNav')?.classList.toggle('open');
    });
  }

  // Close nav when clicking outside on mobile
  document.addEventListener('click', e => {
    const nav = document.getElementById('mainNav');
    if (nav?.classList.contains('open') && !nav.contains(e.target) && !toggle?.contains(e.target)) {
      nav.classList.remove('open');
    }
  });

  // Hash router
  window.addEventListener('hashchange', () => navigate(window.location.hash));

  // Initial route
  navigate(window.location.hash);

  // Preload user info if key exists
  if (S.apiKey.length === 16) loadUserInfo();
}

document.addEventListener('DOMContentLoaded', init);
