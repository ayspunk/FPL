/* ══════════════════════════════════════════════════════════════════
   FPL Dashboard — app.js  v3.0
   Sumber data utama: FPL API (semua 9 endpoint)
   Fallback: Google Sheets (untuk data pre-computed dari Excel)
   ══════════════════════════════════════════════════════════════════ */

// ═══════════════════════════════════════════════════════
// 1. CONFIG
// ═══════════════════════════════════════════════════════
const CFG = {
  // ── Owner constants (never change these) ──
  OWNER_TEAM_ID: 2414649,
  OWNER_LEAGUES: [611927, 24873, 2150310],

  // ── Runtime state — populated from localStorage on init ──
  leagues:      [],    // empty default; owner & guest both set via localStorage/onboarding
  myTeamId:     null,
  myTeamName:   '',
  minMinutes:   450,
  maxPerTeam:   3,
  budgetCap:    100,   // batas total harga 15 pemain (XI + bench) untuk rekomendasi; 0 = tanpa batas
  sheetsUrl:    '',
  githubOwner:  'ayspunk',  // GitHub username (owner repo)
  githubRepo:   'FPL',      // Nama repo GitHub Pages
  githubToken:  '',         // GitHub PAT scope 'contents:write' (isi oleh admin)
  selectedLeagueIdx: 0,
  // GitHub Pages JSON (same-origin, no CORS needed!)
  // Set to '' to disable, or auto-detect from window.location
  githubDataUrl: '',
  FPL: 'https://fantasy.premierleague.com/api/',
  // Cloudflare Worker milik sendiri. Isi setelah deploy (lihat worker/README.md),
  // mis. 'https://fpl-proxy.<subdomain>.workers.dev'. Kalau terisi otomatis jadi proxy #1.
  workerUrl: 'https://fpl-proxy.ahmad-yusuf-s.workers.dev',
  PROXIES: [
    // r.jina.ai: satu-satunya proxy publik yang terverifikasi jalan (2026-09-07),
    // termasuk preflight CORS. Header di bawah wajib - tanpa itu responsnya markdown.
    { name: 'r.jina.ai',    url: u => `https://r.jina.ai/${u}`, headers: { 'x-respond-with': 'text' } },
    // codetabs, corsproxy.io, allorigins, cors.sh dibuang 2026-09-07: keempatnya
    // gagal bahkan terhadap example.com (layanannya yang mati, bukan ditolak FPL),
    // dan tiga di antaranya gagal lewat timeout ~19 dtk - bukan asuransi gratis,
    // tapi pajak waktu di setiap jalur kegagalan.
  ],
  GW_WEIGHTS: {
    'fdr_short':       { GK:.30, DEF:.25, MID:.25, FWD:.30 },
    'home':            { GK:.10, DEF:.08, MID:.08, FWD:.10 },
    'ppg':             { GK:.25, DEF:.25, MID:.25, FWD:.20 },
    'xgi':             { GK:.00, DEF:.10, MID:.17, FWD:.20 },
    'xgc':             { GK:.00, DEF:.17, MID:.10, FWD:.00 },
    'saves':           { GK:.20, DEF:.00, MID:.00, FWD:.00 },
    'dgw_blank':       { GK:.15, DEF:.15, MID:.15, FWD:.20 },
  },
  SCOUT_WEIGHTS: {
    'fdr_short':       {GK:.12,DEF:.12,MID:.12,FWD:.12},
    'home':            {GK:.08,DEF:.04,MID:.04,FWD:.04},
    'form':            {GK:.12,DEF:.08,MID:.12,FWD:.12},
    'ppg':             {GK:.17,DEF:.13,MID:.08,FWD:.08},
    'xgi':             {GK:.00,DEF:.08,MID:.08,FWD:.17},
    'xgc':             {GK:.00,DEF:.13,MID:.08,FWD:.00},
    'saves':           {GK:.13,DEF:.00,MID:.00,FWD:.00},
    'ict_index':       {GK:.00,DEF:.04,MID:.08,FWD:.08},
    'value_form':      {GK:.02,DEF:.02,MID:.02,FWD:.02},
    'net_transfers':   {GK:.06,DEF:.06,MID:.06,FWD:.06},
    'yellow_cards':    {GK:.05,DEF:.05,MID:.05,FWD:.05},
    'dgw_blank':       {GK:.15,DEF:.15,MID:.15,FWD:.15},
    'ep_next':         {GK:.10,DEF:.10,MID:.12,FWD:.11},
  },
};

function isOwner() { return CFG.myTeamId === CFG.OWNER_TEAM_ID; }

async function fetchAndSetLeagues(teamId) {
  if (!teamId) return [];
  try {
    // Force fresh — cache mungkin tidak punya leagues field (proxy strip response lama)
    const entryPath = 'entry/' + teamId + '/';
    Cache.invalidate(CFG.FPL + entryPath);
    const info = await Fetch.fpl(entryPath, true);

    console.log('[Leagues] entry response keys:', info ? Object.keys(info) : 'null');
    console.log('[Leagues] Has leagues?', !!info?.leagues, '| Has classic?', !!info?.leagues?.classic);
    if (info?.leagues?.classic) {
      console.log('[Leagues] classic count:', info.leagues.classic.length,
        info.leagues.classic.map(l => `${l.name}(${l.id})`));
    }

    if (!info?.leagues?.classic) {
      console.warn('[Leagues] entry/{id}/ tidak return leagues.classic');
      return [];
    }

    const leagues = info.leagues.classic
      .filter(l => {
        if (!l.name || !l.id) return false;
        const n = l.name.toLowerCase();
        if (n.includes('overall') || n.includes('gameweek')) return false;
        if (l.id <= 100) return false;
        return true;
      })
      .map(l => ({ name: l.name, id: l.id }));

    console.log('[Leagues] Auto-detected:', leagues.length, leagues.map(l => l.name));
    CFG.leagues = leagues;
    CFG.selectedLeagueIdx = 0;
    return leagues;
  } catch(e) {
    console.warn('[Leagues] Auto-detect error:', e);
    return [];
  }
}

const MANAGER_COLORS = [
  '#00e676','#448aff','#ffd740','#ff5252','#ce93d8',
  '#80cbc4','#ffcc80','#90caf9','#a5d6a7','#ef9a9a',
  '#ffe082','#b39ddb','#80deea','#f48fb1','#c5e1a5',
  '#ffab40','#84ffff','#ea80fc','#ff8a65','#b0bec5',
];

// ═══════════════════════════════════════════════════════
// CRITERIA CATALOG — all available scoring criteria
// type: 'per90'=per 90min normalized, 'direct'=raw normalized, 'computed'=pre-computed, 'inverse_per90'/'inverse_direct'=lower is better
// posAuto: suggested default weights per position {GK,DEF,MID,FWD} — user can override
// ═══════════════════════════════════════════════════════
const CRITERIA = [
  // ── Computed (fixture-based) ──
  {key:'fdr_short',    label:'FDR Jangka Pendek',   group:'Fixture', type:'computed', field:null, tip:'Skor FDR lawan di GW target saja. Rendah = lawan mudah.'},
  {key:'fdr_multi',    label:'FDR Multi-GW',         group:'Fixture', type:'computed', field:null, tip:'Rata-rata FDR lawan untuk N GW ke depan (diatur via slider Horizon).'},
  {key:'home',         label:'Home Advantage',       group:'Fixture', type:'computed', field:null, tip:'Bermain di kandang (10) atau tandang (5).'},
  {key:'dgw_blank',    label:'DGW / Blank',          group:'Fixture', type:'computed', field:null, tip:'Double GW (5–10 tergantung kesulitan lawan) atau Blank GW (-10). Normal = 0. DGW dengan lawan mudah = skor lebih tinggi.'},
  // ── Performance ──
  {key:'total_points', label:'Total Points',         group:'Performance', type:'direct',  field:'total_points', tip:'Akumulasi poin sepanjang musim.'},
  {key:'round_points', label:'Round Points',         group:'Performance', type:'direct',  field:'event_points', tip:'Poin yang didapat di GW terakhir.'},
  {key:'ppg',          label:'Points Per Game',      group:'Performance', type:'direct',  field:'points_per_game', tip:'Rata-rata poin per pertandingan musim ini.'},
  {key:'form',         label:'Form',                 group:'Performance', type:'direct',  field:'form', tip:'Rata-rata poin dari 5 GW terakhir.'},
  {key:'ep_next',      label:'Expected Points',      group:'Performance', type:'direct',  field:'ep_next', tip:'Prediksi poin FPL untuk GW berikutnya.'},
  {key:'bonus',        label:'Bonus',                group:'Performance', type:'per90',   field:'bonus', tip:'Bonus poin per 90 menit bermain.'},
  {key:'bps',          label:'Bonus Pts System',     group:'Performance', type:'per90',   field:'bps', tip:'Skor sistem BPS per 90 menit. Menentukan bonus 1-3.'},
  // ── Attacking ──
  {key:'goals_scored', label:'Goals Scored',         group:'Attacking',   type:'per90',   field:'goals_scored', tip:'Gol per 90 menit bermain.'},
  {key:'assists',      label:'Assists',              group:'Attacking',   type:'per90',   field:'assists', tip:'Assist per 90 menit bermain.'},
  {key:'xg',           label:'xG (Total)',           group:'Attacking',   type:'per90',   field:'expected_goals', tip:'Expected Goals per 90 menit. Peluang gol dari posisi tembakan.'},
  {key:'xa',           label:'xA (Total)',           group:'Attacking',   type:'per90',   field:'expected_assists', tip:'Expected Assists per 90 menit. Peluang assist dari umpan.'},
  {key:'xgi',          label:'xGI (Total)',          group:'Attacking',   type:'per90',   field:'expected_goal_involvements', tip:'Expected Goal Involvements per 90. xG + xA gabungan.'},
  // ── Defending ──
  {key:'clean_sheets', label:'Clean Sheets',         group:'Defending',   type:'per90',   field:'clean_sheets', tip:'Clean sheet per 90 menit. Utama untuk GK/DEF.'},
  {key:'goals_conceded',label:'Goals Conceded',      group:'Defending',   type:'inverse_per90', field:'goals_conceded', tip:'Gol kebobolan per 90. Inverse: sedikit kebobolan = skor tinggi.'},
  {key:'xgc',          label:'xGC (Total)',          group:'Defending',   type:'inverse_per90', field:'expected_goals_conceded', tip:'Expected Goals Conceded per 90. Inverse: sedikit = skor tinggi.'},
  {key:'own_goals',    label:'Own Goals',            group:'Defending',   type:'inverse_per90', field:'own_goals', tip:'Gol bunuh diri per 90. Inverse: nol = skor tinggi.'},
  {key:'penalties_saved',label:'Penalties Saved',    group:'Defending',   type:'per90',   field:'penalties_saved', tip:'Penalti yang diselamatkan per 90 menit. Khusus GK.'},
  {key:'saves',        label:'Saves',                group:'Defending',   type:'per90',   field:'saves', tip:'Jumlah penyelamatan per 90 menit. Utama untuk GK.'},
  // ── Creativity & Threat ──
  {key:'influence',    label:'Influence',            group:'ICT',         type:'direct',  field:'influence', tip:'Skor pengaruh terhadap hasil pertandingan. Bagian dari ICT.'},
  {key:'creativity',   label:'Creativity',           group:'ICT',         type:'direct',  field:'creativity', tip:'Skor kreativitas menciptakan peluang. Bagian dari ICT.'},
  {key:'threat',       label:'Threat',               group:'ICT',         type:'direct',  field:'threat', tip:'Skor ancaman mencetak gol. Bagian dari ICT.'},
  {key:'ict_index',    label:'ICT Index',            group:'ICT',         type:'direct',  field:'ict_index', tip:'Influence + Creativity + Threat gabungan dari FPL.'},
  // ── Discipline ──
  {key:'yellow_cards', label:'Yellow Cards',         group:'Discipline',  type:'inverse_per90', field:'yellow_cards', tip:'Kartu kuning per 90. Inverse: sedikit = skor tinggi. Risiko suspensi.'},
  {key:'red_cards',    label:'Red Cards',            group:'Discipline',  type:'inverse_per90', field:'red_cards', tip:'Kartu merah per 90. Inverse: nol = skor tinggi.'},
  {key:'penalties_missed',label:'Penalties Missed',  group:'Discipline',  type:'inverse_per90', field:'penalties_missed', tip:'Penalti gagal per 90. Inverse: nol = skor tinggi.'},
  // ── Value & Ownership ──
  {key:'price',        label:'Price',                group:'Value',       type:'inverse_direct', field:'now_cost', transform: v=>v/10, tip:'Harga pemain. Inverse: murah = skor tinggi (value pick).'},
  {key:'value_form',   label:'Value (Form)',         group:'Value',       type:'direct',  field:'value_form', tip:'Rasio form/harga. Tinggi = value bagus berdasarkan performa terkini.'},
  {key:'value_season', label:'Value (Season)',       group:'Value',       type:'direct',  field:'value_season', tip:'Rasio total poin/harga musim ini.'},
  {key:'tsb',          label:'Selected By %',        group:'Value',       type:'direct',  field:'selected_by_percent', tip:'Persentase manajer FPL yang memilih pemain ini.'},
  // ── Transfers ──
  {key:'transfers_in', label:'Transfers In (round)', group:'Transfers',   type:'direct',  field:'transfers_in_event', tip:'Jumlah transfer masuk GW ini. Indikator popularitas.'},
  {key:'transfers_out',label:'Transfers Out (round)',group:'Transfers',   type:'inverse_direct', field:'transfers_out_event', tip:'Jumlah transfer keluar GW ini. Inverse: sedikit keluar = stabil.'},
  {key:'net_transfers',label:'Net Transfers (round)',group:'Transfers',   type:'direct',  field:null, compute: p => (+p.transfers_in_event||0) - (+p.transfers_out_event||0), tip:'Selisih transfer in - out. Positif = banyak diminati.'},
  {key:'cost_change',  label:'Price Change (round)', group:'Transfers',   type:'direct',  field:'cost_change_event', tip:'Perubahan harga GW ini. Positif = naik harga.'},
  // ── Minutes ──
  {key:'minutes',      label:'Minutes Played',       group:'Other',       type:'direct',  field:'minutes', tip:'Total menit bermain musim ini. Indikator keamanan menit.'},
  {key:'starts',       label:'Starts',               group:'Other',       type:'direct',  field:'starts', tip:'Jumlah start (dimainkan dari awal) musim ini.'},
];

const CRITERIA_MAP = {};
CRITERIA.forEach(c => { CRITERIA_MAP[c.key] = c; });

// ═══════════════════════════════════════════════════════
// 2. STORE
// ═══════════════════════════════════════════════════════
const Store = {
  // Players & formations
  players:       [],
  scoredPlayers: [],
  formations:    [],
  selectedForm:  0,
  posFilter:     'ALL',
  searchQuery:   '',
  subtab:        {},
  eplResGW:      null,   // GW dipilih di EPL › Hasil per GW

  // FPL raw data
  bootstrap:     null,   // bootstrap-static
  fixtures:      null,   // fixtures
  liveEvent:     null,   // event/{GW}/live  (current GW live stats)
  leagueData:    null,   // leagues-classic/{ID}/standings
  managerInfos:  {},     // {entryId: entry data}        ← entry/{TID}/
  managerHistory:{},     // {entryId: history data}       ← entry/{TID}/history
  managerTransfers:{},   // {entryId: transfers}          ← entry/{TID}/transfers
  leaguePicks:     {},   // {entryId: picks}              ← entry/{TID}/event/{GW}/picks
  playerFixtures:{},     // {elementId: element-summary}  ← element-summary/{EID}/
  myManagerInfo: null,   // entry/{myTeamId}/
  myPicks:       null,   // entry/{TID}/event/{GW}/picks
  myTransfers:   null,   // entry/{TID}/transfers

  // Sheets (fallback / pre-computed)
  sheetsData:    null,
  setForgetData: null,  // Transfer impact data from transfer-impact.json
  // Transfer Planner: pilihan pengguna, data tim, dan hasil hitungan terakhir
  _pl: { n: 5, ft: null, maxHits: 0, minGain: 1, locked: [], chips: {}, done: [], bank: null, show: 0, data: null, key: null, res: null },
  _ts: { outs: [], ins: [], ft: null },  // Transfer simulation state
  _liveAllData: null,  // All past GW live data from live-all.json
  _weightsHistory: null, // Per-GW adaptive weights from weights-history.json
  _snapshotsData: null, // Per-GW player stat snapshots from snapshots.json

  // State
  currentGW:     null,
  targetGW:      0,     // 0 = auto (next GW), otherwise user-selected GW
  fdrHorizon:    3,     // number of GWs ahead for FDR multi-GW (1-8)
  seasonPlannerType: 'def', // 'def' | 'atk' | 'ovr'
  optimizeLookback: 5, // GWs to look back for optimizer (bila rentang belum dipilih)
  optimizeRange: null, // [GW awal, GW akhir] pilihan timeline Lookback; null = N GW terakhir
  dataSource:    null,   // 'fpl' | 'sheets' | null
  gwWeights:     JSON.parse(JSON.stringify(CFG.GW_WEIGHTS)),
  scoreModel:    'xpts',  // 'xpts' = model xPts (data/xpts.json) | 'weights' = bobot kriteria manual
  _xpts:         null,    // prediksi GW depan: {gws:[..], players:{id:{xp:[..],xm,p60,b}}}
  _xptsHist:     null,    // prediksi GW lampau (walk-forward): {gw:{id:xp}}
  activeGW:      null,    // active criteria keys for lineup (loaded from localStorage)
  activeScout:   null,    // active criteria keys for scout
  scoutWeights:  null,   // initialized in UI.loadSettings
  chartInstances:{},
  loadProgress:  { done:0, total:0 },
};

// ═══════════════════════════════════════════════════════
// 3. CACHE
// TTL: STATIC 6j | LEAGUE 30m | LIVE 5m | SHEETS 15m
// Storage: localStorage dengan auto-evict saat penuh
// ═══════════════════════════════════════════════════════
const Cache = {
  TTL:    { STATIC: 6*3600e3, LEAGUE: 30*60e3, LIVE: 5*60e3, SHEETS: 15*60e3 },
  PREFIX: 'fplDash_v2_',
  LEGACY_PREFIX: 'fplDash_v1_',

  // Hash 53-bit (cyrb53) atas URL PENUH.
  //
  // Versi lama: btoa(url).slice(0,48). 48 karakter base64 hanya mewakili 36 byte
  // pertama input, sedangkan CFG.FPL sendiri sudah 38 byte — pemotongannya jatuh
  // SEBELUM path dimulai. Akibatnya setiap endpoint FPL (entry/, history/,
  // transfers/, event/{gw}/picks/, leagues-classic/) berbagi satu key localStorage
  // dan saling menimpa: managerPicks() bisa mengembalikan payload history, lalu
  // buildMySquad() menghasilkan 0 pemain dan tab My FPL nyangkut di "sedang dimuat".
  _hash(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  },

  _k(url) { return this.PREFIX + this._hash(url); },

  // Buang entri v1 yang isinya tercampur akibat tabrakan key di atas.
  purgeLegacy() {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(this.LEGACY_PREFIX)) keys.push(k);
    }
    keys.forEach(k => { try { localStorage.removeItem(k); } catch {} });
    if (keys.length) console.log(`[Cache] Purge ${keys.length} entri v1 (key bertabrakan)`);
  },

  get(url) {
    try {
      const raw = localStorage.getItem(this._k(url));
      if (!raw) return null;
      const item = JSON.parse(raw);
      if (Date.now() - item.ts > item.ttl) { localStorage.removeItem(this._k(url)); return null; }
      return { data: item.data, ageMs: Date.now() - item.ts };
    } catch { return null; }
  },

  set(url, data, ttl = Cache.TTL.STATIC) {
    const val = JSON.stringify({ data, ts: Date.now(), ttl });
    try { localStorage.setItem(this._k(url), val); }
    catch { this._evict(); try { localStorage.setItem(this._k(url), val); } catch {} }
  },

  invalidate(url) { try { localStorage.removeItem(this._k(url)); } catch {} },

  _evict() {
    const entries = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(this.PREFIX)) continue;
      try { entries.push({ k, ts: JSON.parse(localStorage.getItem(k)).ts }); } catch {}
    }
    entries.sort((a,b)=>a.ts-b.ts).slice(0, Math.ceil(entries.length/2))
           .forEach(e => localStorage.removeItem(e.k));
  },

  clear(match = '') {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(this.PREFIX + match)) keys.push(k);
    }
    keys.forEach(k => localStorage.removeItem(k));
    return keys.length;
  },

  stats() {
    let count = 0, bytes = 0, expired = 0;
    const now = Date.now();
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(this.PREFIX)) continue;
      count++; bytes += (localStorage.getItem(k)||'').length * 2;
      try { const item = JSON.parse(localStorage.getItem(k)); if (now-item.ts>item.ttl) expired++; } catch {}
    }
    return { count, kb: Math.round(bytes/1024), expired };
  },

  ageLabel(ms) {
    if (!ms) return '-';
    if (ms < 60e3)   return Math.round(ms/1e3) + 'd lalu';
    if (ms < 3600e3) return Math.round(ms/60e3) + 'm lalu';
    return (ms/3600e3).toFixed(1) + 'j lalu';
  },

  endpointTTL(path) {
    if (path.includes('bootstrap-static') || path.includes('fixtures')) return Cache.TTL.STATIC;
    if (path.includes('/live') || path.includes('/picks'))               return Cache.TTL.LIVE;
    return Cache.TTL.LEAGUE;
  },
};

// ═══════════════════════════════════════════════════════
// 4. FETCH LAYER  (semua request melalui Cache)
// ═══════════════════════════════════════════════════════
const Fetch = {
  _lastWorkingProxy: null, // nama proxy yang terakhir berhasil
  _requestCount: 0,
  _cooldown: {},           // nama proxy -> kapan (ms) boleh dicoba lagi
  COOLDOWN_MS: 2 * 60 * 1000,

  // Worker sendiri (kalau dikonfigurasi) selalu dicoba duluan.
  proxyList() {
    if (!CFG.workerUrl) return CFG.PROXIES;
    let base = CFG.workerUrl;
    while (base.endsWith('/')) base = base.slice(0, -1);
    return [{ name: 'worker', url: u => `${base}/?url=${encodeURIComponent(u)}` }, ...CFG.PROXIES];
  },

  async _net(url, timeout = 6000) {
    const errors = [];
    this._requestCount++;

    // Tidak ada percobaan fetch langsung: FPL API tidak pernah mengirim header
    // Access-Control-Allow-Origin, jadi browser dijamin memblokirnya. Di jaringan
    // yang memblokir premierleague.com ia bahkan gagal lewat timeout, bukan error
    // cepat - membuang detik di setiap request termasuk saat proxy sehat.
    const all = this.proxyList();
    const now = Date.now();

    // Lewati proxy yang baru saja gagal. Kalau semuanya sedang cooldown, reset:
    // lebih baik menunggu sekali lagi daripada tidak punya jalur sama sekali.
    let list = all.filter(px => !(this._cooldown[px.name] > now));
    if (!list.length) { this._cooldown = {}; list = all; }

    // Yang terakhir berhasil dicoba duluan.
    const order = [
      ...list.filter(px => px.name === this._lastWorkingProxy),
      ...list.filter(px => px.name !== this._lastWorkingProxy),
    ];

    for (const px of order) {
      const label = px.name;
      try {
        const r = await fetch(px.url(url), { signal: AbortSignal.timeout(timeout), headers: px.headers || {} });
        if (r.ok) {
          const text = await r.text();
          try {
            let data = JSON.parse(text);
            // Unwrap common proxy wrappers
            if (data && data.contents && typeof data.contents === 'string') {
              try { data = JSON.parse(data.contents); } catch {}
            } else if (data && data.contents && typeof data.contents === 'object') {
              data = data.contents;
            }
            this._lastWorkingProxy = label;
            delete this._cooldown[label];
            return data;
          } catch {
            errors.push(`${label}: invalid JSON`);
          }
        } else {
          errors.push(`${label}: HTTP ${r.status}`);
        }
      } catch (e) {
        errors.push(`${label}: ${e.name||e.message}`);
      }
      // Gagal - istirahatkan supaya request berikutnya tidak menunggu timeout lagi.
      this._cooldown[label] = Date.now() + this.COOLDOWN_MS;
    }

    console.warn(`[FPL] ✗ Semua proxy gagal untuk ${url.split('/').slice(-3).join('/')}:`, errors.join(', '));
    Store._lastFetchErrors = errors;
    return null;
  },

  async fpl(path, forceFresh = false) {
    const url = CFG.FPL + path;
    const ttl = Cache.endpointTTL(path);
    if (!forceFresh) {
      const hit = Cache.get(url);
      if (hit) {
        Store.cacheHits = (Store.cacheHits||0) + 1;
        return hit.data;
      }
    }
    Store.cacheMisses = (Store.cacheMisses||0) + 1;
    const data = await this._net(url);
    if (data) Cache.set(url, data, ttl);
    return data;
  },

  // Seberapa agresif boleh menembak proxy saat memuat liga (~89 request sekali
  // muat). Worker sendiri tidak punya rate limit, nge-cache di edge 90 detik,
  // kuotanya 100k/hari, dan latensinya terukur ~107ms — aman diparalelkan.
  // Proxy publik beda cerita: r.jina.ai balas HTTP 429 bahkan pada 2 request
  // paralel, jadi kalau jalurnya jatuh ke sana, tetap pelan-pelan.
  batchOpts() {
    return this._lastWorkingProxy === 'worker'
      ? { concurrency: 8, delayMs: 0 }
      : { concurrency: 2, delayMs: 500 };
  },

  async batch(tasks, concurrency = 5, delayMs = 0) {
    const results = new Array(tasks.length).fill(null);
    let idx = 0;
    const run = async () => {
      while (idx < tasks.length) {
        const i = idx++;
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
        try { results[i] = await tasks[i](); } catch {}
        Store.loadProgress.done++;
        UI.updateProgress();
      }
    };
    await Promise.all(Array.from({ length: concurrency }, run));
    return results;
  },

  async sheets(url) {
    if (!url) return null;
    const hit = Cache.get(url);
    if (hit) return hit.data;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) {
        console.warn(`[Sheets] HTTP ${r.status} for ${url.slice(0,60)}…`);
        return null;
      }
      const text = await r.text();

      // Try JSON first (Apps Script Web App)
      try {
        const d = JSON.parse(text);
        console.log(`[Sheets] ✓ JSON parsed OK`);
        Cache.set(url, d, Cache.TTL.SHEETS);
        return d;
      } catch {}

      // Try CSV parsing (Google Sheets gviz/tq?tqx=out:csv)
      if (text.includes(',') && (text.includes('\n') || text.includes('\r'))) {
        console.log(`[Sheets] Attempting CSV parse…`);
        const parsed = this._parseCSV(text);
        if (parsed?.length) {
          const d = { players: parsed, meta: { gw: Store.currentGW || '?' } };
          console.log(`[Sheets] ✓ CSV parsed: ${parsed.length} rows`);
          Cache.set(url, d, Cache.TTL.SHEETS);
          return d;
        }
      }

      console.warn(`[Sheets] Could not parse response (not JSON, not valid CSV). First 200 chars:`, text.slice(0,200));
      return null;
    } catch (e) {
      console.warn(`[Sheets] Fetch error:`, e.message);
      return null;
    }
  },

  // Simple CSV parser for Google Sheets export
  _parseCSV(text) {
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) return null;

    // Parse header
    const headers = this._csvSplitRow(lines[0]);
    const rows = [];
    for (let i = 1; i < lines.length; i++) {
      const vals = this._csvSplitRow(lines[i]);
      if (vals.length < 2) continue;
      const obj = {};
      headers.forEach((h, j) => {
        let v = vals[j] ?? '';
        // Auto-convert numbers
        if (v !== '' && !isNaN(v)) v = +v;
        obj[h.trim()] = v;
      });
      rows.push(obj);
    }
    return rows;
  },

  _csvSplitRow(line) {
    const result = [];
    let current = '', inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i+1] === '"') { current += '"'; i++; }
        else if (ch === '"') { inQuotes = false; }
        else { current += ch; }
      } else {
        if (ch === '"') { inQuotes = true; }
        else if (ch === ',') { result.push(current); current = ''; }
        else { current += ch; }
      }
    }
    result.push(current);
    return result;
  },

  bootstrap()          { return this.fpl('bootstrap-static/'); },
  fixtures()           { return this.fpl('fixtures/'); },
  liveEvent(gw)        { return this.fpl('event/' + gw + '/live/'); },
  leagueStandings(lid, page=1) {
    return this.fpl('leagues-classic/' + lid + '/standings/?page_standings=' + page);
  },
  managerInfo(tid)     { return this.fpl('entry/' + tid + '/'); },
  managerHistory(tid)  { return this.fpl('entry/' + tid + '/history/'); },
  managerTransfers(tid){ return this.fpl('entry/' + tid + '/transfers/'); },
  managerPicks(tid,gw) { return this.fpl('entry/' + tid + '/event/' + gw + '/picks/'); },
  playerSummary(eid)   { return this.fpl('element-summary/' + eid + '/'); },

  // force-fresh (bypass cache untuk data live)
  forceBootstrap()  { return this.fpl('bootstrap-static/', true); },
  forceLive(gw)     { return this.fpl('event/' + gw + '/live/', true); },

  // GitHub Pages JSON (same-origin, no CORS proxy needed)
  async githubJSON(filename) {
    const base = CFG.githubDataUrl || this._detectGithubBase();
    if (!base) return null;
    const url = base + filename;
    // League data files: always bust cache (CDN may be stale)
    const volatile = ['league-picks','league-standings','history','transfers','live'].some(k => filename.includes(k));
    // _ghBust diisi setelah update data dipicu dari PWA: lewati cache lokal dan
    // CDN GitHub Pages (max-age 10 menit) supaya data yang baru di-commit langsung terbaca.
    const bust = this._ghBust;
    if (!volatile && !bust) {
      const hit = Cache.get(url);
      if (hit) return hit.data;
    }
    try {
      const fetchUrl = volatile ? `${url}?_=${Date.now()}` : bust ? `${url}?_=${bust}` : url;
      const r = await fetch(fetchUrl, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
      if (!r.ok) return null;
      const data = await r.json();
      if (!volatile) Cache.set(url, data, Cache.TTL.LIVE);
      console.log(`[GitHub] ✓ ${filename}${volatile?' (fresh)':''}`);
      return data;
    } catch(e) {
      console.log(`[GitHub] ✗ ${filename}: ${e.message}`);
      return null;
    }
  },

  _detectGithubBase() {
    // Auto-detect if running on GitHub Pages
    if (typeof window !== 'undefined' && window.location) {
      const loc = window.location;
      if (loc.hostname.includes('github.io')) {
        const pathParts = loc.pathname.split('/').filter(Boolean);
        const repoName = pathParts[0] || '';
        return `${loc.origin}/${repoName}/data/`;
      }
      // Local development: try relative path
      if (loc.hostname === 'localhost' || loc.hostname === '127.0.0.1' || loc.protocol === 'file:') {
        return './data/';
      }
    }
    return null;
  },
};

// ═══════════════════════════════════════════════════════
// 4. PROCESS — DATA TRANSFORMATION
// ═══════════════════════════════════════════════════════
const Process = {

  // ── Team strength model (shared) ───────────────────────
  // FPL's own strength fields are unreliable: strength_attack_*/strength_defence_*
  // stay 0 for every team for much of the season, and strength_overall_* is a
  // pre-season rating that ignores actual results (a bottom-3 side can still be
  // rated "average"). So strength is computed from real results: goals scored /
  // conceded per game, split home/away, relative to the league average. Each team
  // is shrunk toward a prior (FPL's split atk/def when populated, else overall) by
  // K pseudo-games, so early-season values don't swing on 1–2 matches.
  // Ratios: 1.00 = league average; atk higher = scores more, def higher = concedes less.
  // Keep in sync with teamStrength() in scripts/fetch-fpl.js.
  teamStrength(teams, fixtures) {
    const K = 4;
    const done = (fixtures||[]).filter(f => f.finished && f.team_h_score!=null && f.team_a_score!=null);
    const s = {};
    teams.forEach(t => { s[t.id] = {hp:0,hgf:0,hga:0,ap:0,agf:0,aga:0}; });
    done.forEach(f => {
      const h=s[f.team_h], a=s[f.team_a]; if(!h||!a) return;
      h.hp++; h.hgf+=f.team_h_score; h.hga+=f.team_a_score;
      a.ap++; a.agf+=f.team_a_score; a.aga+=f.team_h_score;
    });
    const avgH = done.length ? done.reduce((x,f)=>x+f.team_h_score,0)/done.length : 1.5;
    const avgA = done.length ? done.reduce((x,f)=>x+f.team_a_score,0)/done.length : 1.2;
    const mean = a => a.reduce((x,y)=>x+y,0)/a.length;
    const degenerate = arr => new Set(arr).size <= 1;
    const splitOk = !degenerate(teams.flatMap(t=>[t.strength_attack_home,t.strength_attack_away]))
                 && !degenerate(teams.flatMap(t=>[t.strength_defence_home,t.strength_defence_away]));
    const prior = (key) => { const m = mean(teams.map(t=>t[key]||0)) || 1; return t => (t[key]||m)/m; };
    const pAH = prior(splitOk?'strength_attack_home':'strength_overall_home');
    const pAA = prior(splitOk?'strength_attack_away':'strength_overall_away');
    const pDH = prior(splitOk?'strength_defence_home':'strength_overall_home');
    const pDA = prior(splitOk?'strength_defence_away':'strength_overall_away');
    const out = {};
    teams.forEach(t => {
      const x = s[t.id];
      const atkH = (x.hgf + K*avgH*pAH(t)) / (x.hp+K) / avgH;
      const atkA = (x.agf + K*avgA*pAA(t)) / (x.ap+K) / avgA;
      const defH = avgA / ((x.hga + K*avgA/pDH(t)) / (x.hp+K));
      const defA = avgH / ((x.aga + K*avgH/pDA(t)) / (x.ap+K));
      out[t.id] = {atkH, atkA, defH, defA, ovr:(atkH+atkA+defH+defA)/4, played:x.hp+x.ap};
    });
    return out;
  },

  // ── FDR helper (shared) ────────────────────────────────
  // FDR 1–5 from the results-based strength model above (log ratio, z-scored over
  // all teams' home+away values). DEF and ATK now differ: DEF = opponent's attack,
  // ATK = opponent's defence; OVR = their average.
  fdrCalc(bs, fixtures = Store.fixtures) {
    const st = this.teamStrength(bs.teams, fixtures);
    const vals = Object.values(st);
    const atkArr = vals.flatMap(v => [Math.log(v.atkH), Math.log(v.atkA)]);
    const defArr = vals.flatMap(v => [Math.log(v.defH), Math.log(v.defA)]);
    // z-score: league average = 3, ±2σ = 1 / 5 (clamped)
    const ms = arr => { const m = arr.reduce((x,y)=>x+y,0)/arr.length;
      return [m, Math.sqrt(arr.reduce((x,y)=>x+(y-m)**2,0)/arr.length)]; };
    const [mnA,mxA] = ms(atkArr), [mnD,mxD] = ms(defArr);
    const nFDR  = (v,m,sd) => sd ? Math.min(5, Math.max(1, 3+(v-m)/sd)) : 3;
    // the opponent plays away when I'm home, and vice versa
    const atkOf = (opp,isHome) => Math.log(isHome ? st[opp.id].atkA : st[opp.id].atkH);
    const defOf = (opp,isHome) => Math.log(isHome ? st[opp.id].defA : st[opp.id].defH);
    return {
      strength: st,
      // difficulty for MY defenders (clean sheet chance) — driven by opponent's attack
      fdrDef: (opp, isHome, dp=2) => opp && st[opp.id] ? +nFDR(atkOf(opp,isHome), mnA, mxA).toFixed(dp) : 3,
      // difficulty for MY attackers (goal threat) — driven by opponent's defence
      fdrAtk: (opp, isHome, dp=2) => opp && st[opp.id] ? +nFDR(defOf(opp,isHome), mnD, mxD).toFixed(dp) : 3,
    };
  },

  // ── Bootstrap → Players ───────────────────────────────
  fromBootstrap(bs, fixtures, liveData) {
    Store._liveSrcGW = liveData?._gw || Store.currentGW;
    const gwEv = bs.events.find(e => e.is_current) || bs.events.find(e => e.is_next);
    const gw   = gwEv?.id || 1;

    const teamMap = {};
    bs.teams.forEach(t => { teamMap[t.id] = t; });

    // FDR normalization (falls back to overall strength early-season, see fdrCalc)
    const fc = this.fdrCalc(bs, fixtures);

    // Build next fixture map per team (detect DGW, normal, blank)
    const teamFix = {};
    // For past GWs: include all fixtures. For future: only unfinished.
    const allFixRaw = (fixtures||[]).sort((a,b)=>a.event-b.event);

    // Determine target GW
    let targetGW;
    if (Store.targetGW > 0) {
      // User-selected GW
      targetGW = Store.targetGW;
    } else {
      // Auto: next GW from bootstrap
      const nextEvt = bs.events.find(e => e.is_next) || bs.events.find(e => e.is_current);
      const recoGW = nextEvt?.is_next ? nextEvt.id : gw + 1;
      const gwFixtures = allFixRaw.filter(f => f.event === recoGW);
      targetGW = gwFixtures.length > 0 ? recoGW : (nextEvt ? nextEvt.id : gw + 1);
    }

    const gwAllFix = allFixRaw.filter(f => f.event === targetGW);
    const isPastGW = targetGW <= gw;
    console.log(`[FPL] Fixture target: GW${targetGW} (current=${gw}, manual=${Store.targetGW>0}, past=${isPastGW}, fixtures=${gwAllFix.length})`);

    bs.teams.forEach(t => {
      const gwFixes = gwAllFix.filter(f => f.team_h === t.id || f.team_a === t.id);
      const fixtureCount = gwFixes.length;

      if (fixtureCount === 0) {
        // Blank GW — no fixture for this team
        teamFix[t.id] = {
          opp: 'BLANK', oppFull: 'No fixture',
          isHome: false, fdrAtk: 3, fdrDef: 3,
          isDGW: false, isBlank: true, fixtureCount: 0,
          event: targetGW,
        };
        return;
      }

      // Build per-fixture details (all fixtures in this GW for this team)
      const fixDetails = gwFixes.map(f => {
        const isH = f.team_h === t.id;
        const oppId = isH ? f.team_a : f.team_h;
        const opp = teamMap[oppId];
        if (!opp) return null;
        return {
          opp: opp.short_name, oppFull: opp.name,
          isHome: isH,
          fdrDef: fc.fdrDef(opp, isH),
          fdrAtk: fc.fdrAtk(opp, isH),
        };
      }).filter(Boolean);
      if (!fixDetails.length) return;

      // For DGW: average FDR across all fixtures (easier combined = lower avg)
      const avgFdrDef = +(fixDetails.reduce((s,d)=>s+d.fdrDef,0)/fixDetails.length).toFixed(2);
      const avgFdrAtk = +(fixDetails.reduce((s,d)=>s+d.fdrAtk,0)/fixDetails.length).toFixed(2);

      // Primary fixture info (first fixture for display), but FDR uses average
      const primary = fixDetails[0];
      teamFix[t.id] = {
        opp: primary.opp, oppFull: primary.oppFull,
        isHome: primary.isHome,
        fdrAtk: avgFdrAtk, fdrDef: avgFdrDef,
        isDGW: fixtureCount > 1,
        isBlank: false,
        fixtureCount,
        event: targetGW,
        fixtures: fixDetails, // all fixture details for DGW display
      };
    });
    const blankTeams = Object.entries(teamFix).filter(([_,f])=>f.isBlank).map(([id,_])=>teamMap[+id]?.short_name||id);
    const dgwTeams = Object.entries(teamFix).filter(([_,f])=>f.isDGW).map(([id,_])=>teamMap[+id]?.short_name||id);
    console.log(`[FPL] Team fixtures: ${blankTeams.length} blank [${blankTeams.join(',')}], ${dgwTeams.length} DGW [${dgwTeams.join(',')}], ${Object.values(teamFix).filter(f=>!f.isBlank&&!f.isDGW).length} normal`);

    // ── Multi-GW FDR (average over N upcoming GWs) ──
    const horizon = Store.fdrHorizon || 3;
    const futureGWs = [...new Set(allFixRaw.filter(f => f.event >= targetGW).map(f=>f.event))].sort((a,b)=>a-b).slice(0, horizon);
    const teamFdrMulti = {};
    bs.teams.forEach(t => {
      const fdrVals = { def:[], atk:[] };
      futureGWs.forEach(gwN => {
        const gwF = allFixRaw.filter(f => f.event === gwN && (f.team_h === t.id || f.team_a === t.id));
        gwF.forEach(f => {
          const isH = f.team_h === t.id;
          const opp = teamMap[isH ? f.team_a : f.team_h];
          if (!opp) return;
          fdrVals.def.push(fc.fdrDef(opp, isH));
          fdrVals.atk.push(fc.fdrAtk(opp, isH));
        });
        // Blank GW — excluded from avg (consistent with FDR table avg)
      });
      const avgD = fdrVals.def.length ? +(fdrVals.def.reduce((s,v)=>s+v,0)/fdrVals.def.length).toFixed(2) : 3;
      const avgA = fdrVals.atk.length ? +(fdrVals.atk.reduce((s,v)=>s+v,0)/fdrVals.atk.length).toFixed(2) : 3;
      teamFdrMulti[t.id] = { avgDef: avgD, avgAtk: avgA, horizon, gwRange: futureGWs };
    });

    // Live stats map (if available)
    const liveMap = {};
    if (liveData?.elements) {
      liveData.elements.forEach(e => { liveMap[e.id] = e.stats; });
    }

    // Position map
    const posMap = {1:'GK', 2:'DEF', 3:'MID', 4:'FWD'};

    // Filter available players
    const avail = bs.elements.filter(p =>
      p.status === 'a' || (p.status === 'd' && (p.chance_of_playing_next_round||0) >= 75)
    );

    // Compute normalization maxima (from all available players)
    const maxPPG   = Math.max(...avail.map(p=>+p.points_per_game||0), 1);
    const maxXGI   = Math.max(...avail.map(p=>+p.expected_goal_involvements||0), 1);
    const maxSaves = Math.max(...avail.filter(p=>p.element_type===1).map(p=>+p.saves||0), 1);
    const xgcPMs   = avail.filter(p=>[1,2,3].includes(p.element_type)&&p.minutes>=90)
                          .map(p=>(+p.expected_goals_conceded||0)/(p.minutes/90));
    const maxXGC   = Math.max(...xgcPMs, 0.01);

    const norm = (v, mx) => Math.min(10, +((v/mx)*10).toFixed(2));

    const rawResult = { gw, targetGW, players: avail.map(p => {
      const pos   = posMap[p.element_type] || 'FWD';
      const team  = teamMap[p.team];
      const fix   = teamFix[p.team] || { opp:'?', isHome:false, fdrAtk:3, fdrDef:3, isDGW:false, isBlank:false, fixtureCount:1 };
      const price = p.now_cost / 10;

      const fdrR   = (pos==='GK'||pos==='DEF') ? fix.fdrDef : fix.fdrAtk;
      const sFDR   = +Math.max(0,(5-fdrR)/4*10).toFixed(2);
      const sHome  = fix.isHome ? 10 : 5;
      const sPPG   = norm(+p.points_per_game||0, maxPPG);
      const sXGI   = norm(+p.expected_goal_involvements||0, maxXGI);
      // DGW/Blank score: scaled by fixture count and difficulty
      // DGW: base bonus proportional to extra fixtures × FDR quality
      // fixtureCount=2 with easy FDR → high score; fixtureCount=2 with hard FDR → moderate score
      // Blank: -10 penalty (no match at all)
      // Normal: 0
      let sDGW = 0;
      if (fix.isBlank) {
        sDGW = -10;
      } else if (fix.isDGW && fix.fixtureCount > 1) {
        // Base: fixture multiplier (2 fixtures = 2x opportunity)
        // Scale by how easy the average FDR is: (5 - avgFDR)/4 maps 1→1.0, 5→0.0
        const avgFDR = fdrR; // already averaged for DGW in teamFix
        const easeBonus = Math.max(0, (5 - avgFDR) / 4); // 0..1
        // DGW score: 5 (base DGW bonus) + 5 scaled by ease → range 5..10
        sDGW = +(5 + 5 * easeBonus).toFixed(2);
      }
      const xgcPM  = p.minutes >= 90
                     ? +(+p.expected_goals_conceded/(p.minutes/90)).toFixed(3)
                     : null;
      const sXGC   = (['DEF','MID','GK'].includes(pos) && xgcPM!==null)
                     ? +Math.max(0,(1-xgcPM/maxXGC)*10).toFixed(2) : 0;
      const sSaves = pos==='GK' ? norm(+p.saves||0, maxSaves) : 0;

      // Live stats (if available)
      const live = liveMap[p.id] || {};

      return {
        id: p.id,
        Player:   p.web_name,
        Team:     team?.short_name || '?',
        TeamFull: team?.name || '?',
        TeamKey:  team?.short_name || String(p.team),
        TeamCode: team?.code || 0,
        Position: pos,
        Price:    price,
        status:   p.status,
        doubt:    p.status === 'd',
        avail:    p.chance_of_playing_next_round,
        minutes:  p.minutes || 0,
        PPG:      +p.points_per_game || 0,
        Form:     +p.form || 0,
        TP:       +p.total_points || 0,
        EP:       +p.ep_next || 0,
        TSB:      +p.selected_by_percent || 0,
        xGI:      +p.expected_goal_involvements || 0,
        xGC:      +p.expected_goals_conceded || 0,
        xGCpm:    xgcPM,
        Saves:    +p.saves || 0,
        ICT:      +p.ict_index || 0,
        TIn:      +p.transfers_in_event || 0,
        TOut:     +p.transfers_out_event || 0,
        YC:       +p.yellow_cards || 0,
        // Fixture
        FDR_next: fdrR,
        isHome:   fix.isHome,
        opponent: fix.opp,
        oppFull:  fix.oppFull || '?',
        isDGW:    fix.isDGW,
        isBlank:  fix.isBlank || false,
        fixtureCount: fix.fixtureCount ?? 1,
        // Multi-GW FDR
        fdrMulti: teamFdrMulti[p.team] || {avgDef:3,avgAtk:3},
        // Scores (legacy + dynamic)
        score_fdr_short: sFDR,
        score_home:      sHome,
        score_ppg:       sPPG,
        score_xgi:       sXGI,
        score_xgc:       sXGC,
        score_saves:     sSaves,
        score_dgw:       sDGW,
        // All criteria scores (computed below)
        scores: {},
        _raw: p, // keep raw FPL data ref for dynamic scoring
        // Live
        livePoints: live.total_points ?? null,
        liveMinutes: live.minutes ?? null,
        liveBonus:  live.bonus ?? 0,
        GWScore:    0,
      };
    })};

    // ── Compute all criteria scores for every player ──
    const result = { gw, targetGW, players: [] };
    result.players = rawResult.players;
    Process._computeAllScores(result.players);
    return result;
  },

  // ── Keadaan sebelum GW lampau (dipakai Backtest Mode & Backtest Report) ──
  // Statistik pemain diganti snapshot GW-1, dan hasil laga mulai GW itu disembunyikan
  // supaya FDR tidak memakai skor yang saat itu belum ada. Field tanpa riwayat dinolkan,
  // bukan dibiarkan berisi angka hari ini: nilainya jadi sama untuk semua pemain.
  SNAP_FIELDS: {
    points_per_game:'ppg', form:'form', total_points:'tp', minutes:'mn', expected_goal_involvements:'xgi',
    expected_goals_conceded:'xgc', saves:'sv', ict_index:'ict', yellow_cards:'yc', goals_scored:'gl',
    assists:'as', clean_sheets:'cs', bonus:'bn',
  },
  // Kriteria berbobot yang tidak punya riwayat, jadi tidak ikut diuji.
  untestedCriteria(weights) {
    const known = new Set([...Object.keys(this.SNAP_FIELDS), 'event_points', 'now_cost', 'value_form', 'value_season']);
    return Object.keys(weights).filter(k => {
      const c = CRITERIA_MAP[k];
      return c && c.type !== 'computed' && !known.has(c.field) && Object.values(weights[k]).some(v => v > 0);
    });
  },
  historicalInputs(bs, fixtures, gw, snap, prevLive) {
    const prevPts = {};
    (prevLive || []).forEach(e => { prevPts[e.id] = e.tp; });
    const noHist = [...new Set(CRITERIA.map(c => c.field).filter(Boolean)), 'transfers_in_event', 'transfers_out_event'];
    const elements = bs.elements.map(el => {
      const s = snap[el.id] || {};
      // Status cedera saat itu tidak tersimpan, jadi semua pemain dianggap tersedia.
      const e = { ...el, status: 'a', chance_of_playing_next_round: null };
      noHist.forEach(f => { e[f] = 0; });
      Object.entries(this.SNAP_FIELDS).forEach(([f, k]) => { e[f] = s[k] || 0; });
      e.event_points = prevPts[el.id] || 0;
      e.now_cost     = s.pr || el.now_cost;
      e.value_form   = +(e.form / (e.now_cost / 10)).toFixed(1);
      e.value_season = +(e.total_points / (e.now_cost / 10)).toFixed(1);
      return e;
    });
    const fx = (fixtures || []).map(f => f.event && f.event < gw ? f
      : { ...f, finished: false, finished_provisional: false, team_h_score: null, team_a_score: null });
    return { bs: { ...bs, elements }, fixtures: fx };
  },

  // Uji satu GW lampau dengan mesin skor & pemilih formasi yang sama dengan GW Recommendation.
  // scoreOf: fungsi pemain → skor (bobot manual atau xPts).
  backtestGW(gw, scoreOf) {
    const snap = Store._snapshotsData?.[gw - 1], live = Store._liveAllData?.[gw];
    if (!snap || !live?.length) return null;
    const h = this.historicalInputs(Store.bootstrap, Store.fixtures, gw, snap, Store._liveAllData[gw - 1]);
    const keep = { targetGW: Store.targetGW, _liveSrcGW: Store._liveSrcGW };
    let players;
    try {
      Store.targetGW = gw;
      players = this.fromBootstrap(h.bs, h.fixtures, null).players;
    } finally { Object.assign(Store, keep); }
    players.forEach(p => { p.GWScore = scoreOf(p); });
    const minMin = this.minMinutesFilter(players);
    const pool   = players.filter(p => p.minutes >= minMin);
    const act = {};
    live.forEach(e => { act[e.id] = e; });

    const rated = pool.filter(p => !p.isBlank && act[p.id]);
    if (rated.length < 20) return null;
    // Nilai seri (banyak pemain berpoin sama) diberi peringkat rata-rata.
    const ranks = vals => {
      const o = vals.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]), r = [];
      for (let i = 0; i < o.length;) {
        let j = i; while (j < o.length && o[j][0] === o[i][0]) j++;
        for (let q = i; q < j; q++) r[o[q][1]] = (i + j + 1) / 2;
        i = j;
      }
      return r;
    };
    const n = rated.length, mid = (n + 1) / 2;
    const rP = ranks(rated.map(p => p.GWScore)), rA = ranks(rated.map(p => act[p.id].tp));
    let num = 0, dP = 0, dA = 0;
    rP.forEach((v, i) => { num += (v-mid)*(rA[i]-mid); dP += (v-mid)**2; dA += (rA[i]-mid)**2; });

    const top = f => new Set([...rated].sort((a, b) => f(b) - f(a)).slice(0, 11).map(p => p.id));
    const tA = top(p => act[p.id].tp), tP = top(p => p.GWScore);

    const fm  = this.rankFormations(this.buildAllFormations(pool))[0];
    const pts = p => act[p?.id]?.tp || 0;
    const cap = act[fm.cap?.id]?.mn > 0 ? fm.cap : fm.vc;
    return {
      gw, n, spearman: dP && dA ? +(num / Math.sqrt(dP * dA)).toFixed(3) : 0,
      overlap: [...tP].filter(id => tA.has(id)).length,
      formation: fm.name, xiPts: fm.all.reduce((s, p) => s + pts(p), 0) + pts(cap),
      meanA: +(rated.reduce((s, p) => s + act[p.id].tp, 0) / n).toFixed(1),
      avgFpl: Store.bootstrap.events.find(e => e.id === gw)?.average_entry_score || null,
    };
  },

  // ── Snapshot-based correlation engine (no data leakage) ──────────────
  // Uses snaps[GW-1] (performance) + fixtures[GW] (fixture info) as features
  // vs liveAll[GW] as actuals. Returns { overallCorr, suggested, gwsUsed,
  // eligibleCount, snapKeys, fixKeys } or null if data unavailable.
  _snapCorrelations(lookback) {
    const snaps   = Store._snapshotsData;
    const liveAll = Store._liveAllData;
    if (!snaps || !liveAll) return null;

    // ── Performance criteria from snapshot fields ─────────────────────────
    // Excludes: round_points (= target GW points → pure leakage),
    //           ep_next / tsb / transfers (not stored historically).
    const SNAP_DEFS = {
      ppg:          { ex: s => s.ppg  || 0,                                         type: 'direct'        },
      form:         { ex: s => s.form || 0,                                         type: 'direct'        },
      total_points: { ex: s => s.tp   || 0,                                         type: 'direct'        },
      minutes:      { ex: s => s.mn   || 0,                                         type: 'direct'        },
      ict_index:    { ex: s => s.ict  || 0,                                         type: 'direct'        },
      price:        { ex: s => (s.pr  || 0) / 10,                                   type: 'inverse_direct'},
      value_form:   { ex: s => s.pr > 0 ? (s.form||0)/((s.pr||100)/10) : 0,        type: 'direct'        },
      value_season: { ex: s => s.pr > 0 ? (s.tp  ||0)/((s.pr||100)/10) : 0,        type: 'direct'        },
      xgi:          { ex: s => s.mn>=45 ? (s.xgi||0)/Math.max(s.mn,1)*90 : null,   type: 'per90'         },
      xgc:          { ex: s => s.mn>=45 ? (s.xgc||0)/Math.max(s.mn,1)*90 : null,   type: 'inverse_per90' },
      saves:        { ex: s => s.mn>=45 ? (s.sv ||0)/Math.max(s.mn,1)*90 : null,   type: 'per90'         },
      bonus:        { ex: s => s.mn>=45 ? (s.bn ||0)/Math.max(s.mn,1)*90 : null,   type: 'per90'         },
      goals_scored: { ex: s => s.mn>=45 ? (s.gl ||0)/Math.max(s.mn,1)*90 : null,   type: 'per90'         },
      assists:      { ex: s => s.mn>=45 ? (s.as ||0)/Math.max(s.mn,1)*90 : null,   type: 'per90'         },
      clean_sheets: { ex: s => s.mn>=45 ? (s.cs ||0)/Math.max(s.mn,1)*90 : null,   type: 'per90'         },
      yellow_cards: { ex: s => s.mn>=45 ? (s.yc ||0)/Math.max(s.mn,1)*90 : null,   type: 'inverse_per90' },
    };
    const snapKeys = Object.keys(SNAP_DEFS);

    // ── Fixture criteria from Store.fixtures (genuine pre-GW info) ────────
    // team_h_difficulty / team_a_difficulty are announced before the GW → no leakage.
    // fixKeys are computed per-player inside the per-GW loop via gwTeamFix[gw][teamId].
    const fixKeys  = ['fdr_short', 'home', 'dgw_blank'];
    const allOptKeys = [...snapKeys, ...fixKeys];

    // Pre-build historical fixture map: gwTeamFix[gw][teamId] = { fdrScore, homeScore, dgwScore }
    const gwTeamFix = {};
    (Store.fixtures || []).forEach(f => {
      if (!f.event) return;
      const gw = f.event;
      if (!gwTeamFix[gw]) gwTeamFix[gw] = {};
      const addTeam = (teamId, fdr, isHome) => {
        if (!gwTeamFix[gw][teamId]) gwTeamFix[gw][teamId] = { fixts: [] };
        gwTeamFix[gw][teamId].fixts.push({ fdr, isHome });
      };
      addTeam(f.team_h, f.team_h_difficulty || 3, true);
      addTeam(f.team_a, f.team_a_difficulty || 3, false);
    });
    // Convert raw fixture lists to 0-10 scores (same formula as fromBootstrap)
    const gwTeamScores = {};
    Object.entries(gwTeamFix).forEach(([gw, teams]) => {
      gwTeamScores[+gw] = {};
      Object.entries(teams).forEach(([teamId, data]) => {
        const fixts  = data.fixts;
        const count  = fixts.length;
        if (!count) return;
        const avgFdr = fixts.reduce((s,f) => s + f.fdr, 0) / count;
        const isHome = fixts[0].isHome;
        const fdrScore  = +Math.max(0, (5 - avgFdr) / 4 * 10).toFixed(2);
        const homeScore = isHome ? 10 : 5;
        let dgwScore = 0;
        if (count > 1) {
          const ease = Math.max(0, (5 - avgFdr) / 4);
          dgwScore = +(5 + 5 * ease).toFixed(2);
        }
        gwTeamScores[+gw][+teamId] = { fdrScore, homeScore, dgwScore };
      });
    });

    const posArr = ['GK','DEF','MID','FWD'];
    const posMap = {1:'GK',2:'DEF',3:'MID',4:'FWD'};

    // Find GWs with both snap[GW-1] and liveAll[GW]
    const validGWs = Object.keys(liveAll).map(Number)
      .filter(gw => snaps[gw-1] && liveAll[gw]?.length)
      .sort((a,b) => a-b);
    if (!validGWs.length) return null;

    // Split lookback strategy:
    // - Fixture criteria (fdr_short, home, dgw_blank): full season — DGW/BGW events are rare,
    //   a short window may contain zero DGW GWs → zero variance → Pearson r undefined.
    // - Snapshot/performance criteria: user's lookback window — captures current form.
    const rg          = Store.optimizeRange;
    const inRange     = rg ? validGWs.filter(g => g >= rg[0] && g <= rg[1]) : [];
    const gwsToUse    = inRange.length ? inRange : validGWs.slice(-Math.max(1, lookback)); // window for perf criteria
    const recentGWSet = new Set(gwsToUse);                      // O(1) lookup

    // Accumulators: sum of Pearson r across GWs
    const corrSum    = {};  allOptKeys.forEach(k => { corrSum[k] = 0; });
    const corrCnt    = {};  allOptKeys.forEach(k => { corrCnt[k] = 0; });
    const corrSumPos = {};  posArr.forEach(pos => { corrSumPos[pos] = {}; allOptKeys.forEach(k => { corrSumPos[pos][k] = 0; }); });
    const corrCntPos = {};  posArr.forEach(pos => { corrCntPos[pos] = {}; allOptKeys.forEach(k => { corrCntPos[pos][k] = 0; }); });
    let totalEligible = 0;

    // Loop ALL valid GWs (full season) so fixture criteria always get full data.
    // Snap/performance criteria only accumulate when gw is in the recent window.
    validGWs.forEach(gw => {
      const inWindow = recentGWSet.has(gw);
      const snap    = snaps[gw - 1];
      const live    = liveAll[gw];
      const liveMap = {};
      live.forEach(e => { liveMap[e.id] = e.tp; });
      const teamFix = gwTeamScores[gw] || {};

      const players = Object.entries(snap)
        .filter(([id, s]) => s.mn >= 90 && liveMap[+id] != null)
        .map(([id, s]) => ({ id: +id, pos: posMap[s.pos] || '?', s, actual: liveMap[+id] }));
      if (players.length < 10) return;

      // Max values for normalization (snapshot criteria only, recomputed per GW)
      const maxV = {};
      snapKeys.forEach(key => {
        const vals = players.map(p => { const v = SNAP_DEFS[key].ex(p.s); return v != null ? Math.abs(v) : 0; });
        maxV[key] = Math.max(...vals, 0.001);
      });

      // Score each player for both snap and fixture criteria
      players.forEach(p => {
        p.scores = {};
        snapKeys.forEach(key => {
          const raw = SNAP_DEFS[key].ex(p.s);
          const t   = SNAP_DEFS[key].type;
          let sc = 0;
          if (raw == null)                sc = t === 'inverse_per90' ? 5 : 0;
          else if (t === 'direct')        sc = Math.min(10, (raw / maxV[key]) * 10);
          else if (t === 'inverse_direct')sc = Math.max(0, (1 - raw / maxV[key]) * 10);
          else if (t === 'per90')         sc = Math.min(10, (raw / maxV[key]) * 10);
          else if (t === 'inverse_per90') sc = Math.max(0, (1 - raw / maxV[key]) * 10);
          p.scores[key] = +sc.toFixed(2);
        });
        const fix = teamFix[p.s.tm] || { fdrScore: 5, homeScore: 5, dgwScore: 0 };
        p.scores.fdr_short = fix.fdrScore;
        p.scores.home      = fix.homeScore;
        p.scores.dgw_blank = fix.dgwScore;
      });

      if (inWindow) totalEligible += players.length;

      // Pearson r — overall
      const actual = players.map(p => p.actual);
      const meanA  = actual.reduce((s,v)=>s+v,0)/actual.length;

      // fixKeys: accumulate always (full season); snapKeys: only in recent window
      const keysThisGW = inWindow ? allOptKeys : fixKeys;
      keysThisGW.forEach(key => {
        const sc = players.map(p => p.scores[key]);
        const ms = sc.reduce((s,v)=>s+v,0)/sc.length;
        let num=0,dA=0,dB=0;
        for (let i=0;i<players.length;i++) { const ds=sc[i]-ms,dp=actual[i]-meanA; num+=ds*dp; dA+=ds*ds; dB+=dp*dp; }
        if (dA>0&&dB>0) { corrSum[key] += num/Math.sqrt(dA*dB); corrCnt[key]++; }
      });

      // Pearson r — per-position
      posArr.forEach(pos => {
        const pp = players.filter(p => p.pos === pos);
        if (pp.length < 3) return;
        const pa = pp.map(p => p.actual);
        const pm = pa.reduce((s,v)=>s+v,0)/pa.length;
        keysThisGW.forEach(key => {
          const sc = pp.map(p => p.scores[key]);
          const ms = sc.reduce((s,v)=>s+v,0)/sc.length;
          let n=0,dA=0,dB=0;
          for (let i=0;i<pp.length;i++) { const ds=sc[i]-ms,dp=pa[i]-pm; n+=ds*dp; dA+=ds*ds; dB+=dp*dp; }
          if (dA>0&&dB>0) { corrSumPos[pos][key] += Math.max(0, n/Math.sqrt(dA*dB)); corrCntPos[pos][key]++; }
        });
      });
    });

    // Average correlations across GWs
    const overallCorr = {};
    allOptKeys.forEach(key => {
      overallCorr[key] = corrCnt[key] > 0 ? +(corrSum[key]/corrCnt[key]).toFixed(4) : 0;
    });

    // Derive suggested weights per position
    const allCriteriaKeys = CRITERIA.map(c => c.key);
    const suggested = {};
    allCriteriaKeys.forEach(key => { suggested[key] = {GK:0,DEF:0,MID:0,FWD:0}; });

    posArr.forEach(pos => {
      const corrs = {};
      allOptKeys.forEach(key => {
        corrs[key] = corrCntPos[pos][key] > 0 ? corrSumPos[pos][key]/corrCntPos[pos][key] : 0;
      });
      const total = Object.values(corrs).reduce((s,v)=>s+v,0);
      if (total > 0) {
        const raw = {};
        allOptKeys.forEach(key => { raw[key] = corrs[key] / total; });
        const adj = Process._roundWeightsTo100(raw);
        allOptKeys.forEach(key => { suggested[key][pos] = adj[key]; });
      }
    });

    return { overallCorr, suggested, corrCnt,
             gwsUsed: gwsToUse, gwsFixUsed: validGWs,
             eligibleCount: totalEligible, snapKeys, fixKeys, allOptKeys };
  },

  // ── Largest Remainder Method: ensure integer %s sum to exactly 100 ──
  _roundWeightsTo100(rawWeights) {
    // rawWeights = {key: decimalValue} where sum ≈ 1.0
    const keys = Object.keys(rawWeights);
    const pcts = keys.map(k => rawWeights[k] * 100);
    const floors = pcts.map(v => Math.floor(v));
    const remainders = pcts.map((v,i) => ({ i, r: v - floors[i] }));
    let deficit = 100 - floors.reduce((s,v) => s+v, 0);
    // Sort by largest remainder, distribute +1 to each
    remainders.sort((a,b) => b.r - a.r);
    for (let j = 0; j < deficit && j < remainders.length; j++) {
      floors[remainders[j].i]++;
    }
    const result = {};
    keys.forEach((k,i) => { result[k] = floors[i] / 100; });
    return result;
  },

  // ── Bulk score computation for all criteria ──
  _computeAllScores(players) {
    if (!players.length) return;
    const minMins = 45; // minimum minutes for per90

    // Compute max values for normalization
    const maxVals = {};
    CRITERIA.forEach(c => {
      if (c.type === 'computed') return; // already computed
      let vals;
      if (c.type === 'per90' || c.type === 'inverse_per90') {
        vals = players.filter(p => (p._raw?.minutes||0) >= minMins).map(p => {
          const raw = c.compute ? c.compute(p._raw) : (c.transform ? c.transform(+(p._raw?.[c.field]||0)) : +(p._raw?.[c.field]||0));
          return Math.abs(raw) / Math.max(p._raw.minutes||1, 1) * 90;
        });
      } else {
        vals = players.map(p => {
          const raw = c.compute ? c.compute(p._raw) : (c.transform ? c.transform(+(p._raw?.[c.field]||0)) : +(p._raw?.[c.field]||0));
          return Math.abs(raw);
        });
      }
      maxVals[c.key] = Math.max(...vals, 0.001);
    });

    // Score each player
    players.forEach(p => {
      const raw = p._raw;
      if (!raw) return;
      const mins = raw.minutes || 0;

      // Computed scores (already in player obj)
      p.scores.fdr_short = p.score_fdr_short || 0;
      p.scores.home      = p.score_home || 0;
      p.scores.dgw_blank = p.score_dgw || 0;
      // Multi-GW FDR: convert to 0-10 score (low FDR = high score)
      const fdrM = p.fdrMulti || {};
      const fdrMultiR = (['GK','DEF'].includes(p.Position)) ? (fdrM.avgDef||3) : (fdrM.avgAtk||3);
      p.scores.fdr_multi = +Math.max(0, (5 - fdrMultiR) / 4 * 10).toFixed(2);

      CRITERIA.forEach(c => {
        if (c.type === 'computed') return;
        const rawVal = c.compute ? c.compute(raw) : (c.transform ? c.transform(+(raw[c.field]||0)) : +(raw[c.field]||0));

        let score = 0;
        if (c.type === 'per90') {
          if (mins >= minMins) {
            const per90 = rawVal / Math.max(mins, 1) * 90;
            score = Math.min(10, (per90 / maxVals[c.key]) * 10);
          }
        } else if (c.type === 'inverse_per90') {
          if (mins >= minMins) {
            const per90 = rawVal / Math.max(mins, 1) * 90;
            score = Math.max(0, (1 - per90 / maxVals[c.key]) * 10);
          } else {
            score = 5; // neutral if not enough minutes
          }
        } else if (c.type === 'direct') {
          score = Math.min(10, (rawVal / maxVals[c.key]) * 10);
        } else if (c.type === 'inverse_direct') {
          score = Math.max(0, (1 - rawVal / maxVals[c.key]) * 10);
        }

        p.scores[c.key] = +score.toFixed(2);
      });

      // Clean up raw ref (save memory)
      delete p._raw;
    });
  },

  // ── Bootstrap → Teams (EPL table proxy) ──────────────
  teamsFromBootstrap(bs) {
    return bs.teams.map(t => ({
      pos:0, club:t.name, short:t.short_name, strength:t.strength,
      strengthAtk: Math.round((t.strength_attack_home+t.strength_attack_away)/2),
      strengthDef: Math.round((t.strength_defence_home+t.strength_defence_away)/2),
    })).sort((a,b) => b.strength - a.strength);
  },

  // ── EPL Standings computed from finished fixtures ──
  eplFromFixtures(bs, fixtures) {
    if (!bs || !fixtures) return [];
    const teamMap = {};
    const playerMap = {};
    // Strength = results-based model index (100 = league average), see teamStrength()
    const st = this.teamStrength(bs.teams, fixtures);
    const strengthOf = t => st[t.id] ? Math.round(st[t.id].ovr*100) : null;
    bs.teams.forEach(t => { teamMap[t.id] = { id:t.id, club:t.name, short:t.short_name, strength:strengthOf(t), p:0,w:0,d:0,l:0,gf:0,ga:0,gd:0,pts:0,results:[],matchDetails:[] }; });
    bs.elements.forEach(p => { playerMap[p.id] = p.web_name; });
    const finished = fixtures.filter(f => f.finished && f.team_h_score != null);
    finished.sort((a,b) => a.event - b.event);
    finished.forEach(f => {
      const h = teamMap[f.team_h], a = teamMap[f.team_a];
      if (!h || !a) return;
      const hg = f.team_h_score, ag = f.team_a_score;
      h.p++; a.p++; h.gf += hg; h.ga += ag; a.gf += ag; a.ga += hg;

      // Extract goals/assists from fixture stats
      let hGoals=[], aGoals=[], hAssists=[], aAssists=[];
      if (f.stats) {
        const gs = f.stats.find(s => s.identifier === 'goals_scored');
        const as = f.stats.find(s => s.identifier === 'assists');
        if (gs) {
          hGoals = (gs.h||[]).map(g => playerMap[g.element]||'?');
          aGoals = (gs.a||[]).map(g => playerMap[g.element]||'?');
        }
        if (as) {
          hAssists = (as.h||[]).map(g => playerMap[g.element]||'?');
          aAssists = (as.a||[]).map(g => playerMap[g.element]||'?');
        }
      }

      const matchInfo = {
        gw: f.event, hScore: hg, aScore: ag,
        hTeam: h.short, aTeam: a.short,
        hGoals, aGoals, hAssists, aAssists,
      };

      if (hg > ag)      { h.w++; a.l++; h.pts+=3; h.results.push('W'); a.results.push('L'); }
      else if (hg < ag) { a.w++; h.l++; a.pts+=3; h.results.push('L'); a.results.push('W'); }
      else              { h.d++; a.d++; h.pts+=1; a.pts+=1; h.results.push('D'); a.results.push('D'); }

      // Store match details for tooltip
      const hIsHome = true;
      h.matchDetails.push({ ...matchInfo, isHome: true, opp: a.short, result: h.results[h.results.length-1],
        myGoals: hGoals, myAssists: hAssists, oppGoals: aGoals, oppAssists: aAssists });
      a.matchDetails.push({ ...matchInfo, isHome: false, opp: h.short, result: a.results[a.results.length-1],
        myGoals: aGoals, myAssists: aAssists, oppGoals: hGoals, oppAssists: hAssists });
    });
    return Object.values(teamMap).map(t => {
      t.gd = t.gf - t.ga;
      t.form = t.results.slice(-5).join('');
      t.formDetails = t.matchDetails.slice(-5); // Last 5 matches with full details
      return t;
    }).sort((a,b) => b.pts - a.pts || b.gd - a.gd || b.gf - a.gf);
  },

  // ── League Standings → Managers list ─────────────────
  processLeague(standing) {
    if (!standing?.standings?.results) return [];
    return standing.standings.results.map(e => ({
      entryId:    e.entry,
      entryName:  e.entry_name,
      playerName: e.player_name,
      rank:       e.rank,
      lastRank:   e.last_rank,
      total:      e.total,
      eventTotal: e.event_total,
    }));
  },

  // ── Manager History → Overall Ranking array per GW ───────────
  buildRankingMatrix(managers, histories) {
    const allGWs = new Set();
    const entryEvents = {};
    for (const [key, val] of Object.entries(histories)) {
      let events = [];
      if (val && val.current && Array.isArray(val.current)) events = val.current;
      else if (Array.isArray(val)) events = val;
      entryEvents[key] = events;
      events.forEach(e => {
        const ev = Number(e.event || 0);
        if (ev > 0) allGWs.add(ev);
      });
    }
    const gwLabels = [...allGWs].sort((a,b) => a - b);
    console.log(`[Matrix-Overall] GWs: ${gwLabels.length}`);

    const series = managers.map(m => {
      const hist = entryEvents[m.entryId] || entryEvents[String(m.entryId)] || [];
      const rankMap = {};
      hist.forEach(e => { rankMap[Number(e.event)] = Number(e.overall_rank); });
      return {
        name:    m.entryName,
        playerName: m.playerName || '',
        entryId: m.entryId,
        isMe:    m.entryName.toLowerCase().includes(CFG.myTeamName.toLowerCase()),
        ranks:   gwLabels.map(gw => rankMap[gw] ?? null),
        totalPts:m.total,
        eventPts:m.eventTotal,
      };
    });

    return { gwLabels, series };
  },

  // ── Manager History → League Ranking (position in league, not overall) ──
  buildLeagueRankMatrix(managers, histories) {
    const allGWs = new Set();

    // Extract events from all history entries (handle any format)
    const entryEvents = {}; // {entryId: [{event, points, ...}]}
    for (const [key, val] of Object.entries(histories)) {
      let events = [];
      if (val && val.current && Array.isArray(val.current)) {
        events = val.current;
      } else if (Array.isArray(val)) {
        events = val;
      }
      entryEvents[key] = events;
      events.forEach(e => {
        const ev = Number(e.event || e.Event || 0);
        if (ev > 0) allGWs.add(ev);
      });
    }

    const gwLabels = [...allGWs].sort((a,b) => a - b);
    console.log(`[Matrix-League] Entries: ${Object.keys(entryEvents).length}, GWs: ${gwLabels.length}, sample keys: ${Object.keys(entryEvents).slice(0,3)}`);

    if (!gwLabels.length) {
      // Debug: show what we actually received
      const firstKey = Object.keys(histories)[0];
      if (firstKey) {
        const v = histories[firstKey];
        const c = v?.current;
        const actualKeys = v ? Object.keys(v) : [];
        console.warn('[Matrix-League] 0 GWs! First entry key:', firstKey);
        console.warn('[Matrix-League] Object keys:', actualKeys);
        console.warn('[Matrix-League] Object type:', typeof v, 'isArray:', Array.isArray(v));
        console.warn('[Matrix-League] Raw JSON (first 300):', JSON.stringify(v).slice(0, 300));
        console.warn('[Matrix-League] .current:', c, '.current type:', typeof c);
        if (actualKeys.length && !c) {
          // Try first key as potential data
          const firstVal = v[actualKeys[0]];
          console.warn('[Matrix-League] v[firstKey]:', typeof firstVal, Array.isArray(firstVal) ? 'array len=' + firstVal.length : '');
        }
      }
    }

    // Manajer tanpa history (gagal dimuat) jangan dihitung 0 poin — itu bikin garis
    // palsu yang flat di dasar dan menggeser peringkat manajer lain. Keluarkan dari
    // grafik dan laporkan namanya.
    const hasHist = m => (entryEvents[m.entryId] || entryEvents[String(m.entryId)] || []).length > 0;
    const missing = managers.filter(m => !hasHist(m)).map(m => m.entryName);
    managers = managers.filter(hasHist);

    // Poin kumulatif per GW per manajer.
    // Pakai total_points dari history (kumulatif resmi FPL) demi akurasi.
    const ptsByGW = {};
    managers.forEach(m => {
      const hist = entryEvents[m.entryId] || entryEvents[String(m.entryId)] || [];
      gwLabels.forEach(gw => {
        const ev = hist.find(e => Number(e.event) === gw);
        if (!ptsByGW[gw]) ptsByGW[gw] = {};
        ptsByGW[gw][m.entryId] = Number(ev?.total_points) || 0;
      });
    });

    // Transfer kumulatif per GW per manajer (tidak termasuk GW pakai wildcard/
    // free hit) - dipakai sebagai pemecah seri, harus sama persis dengan
    // pemecah seri di leagueRekap supaya peringkat di grafik konsisten dengan
    // peringkat di rekap.
    const transByGW = {};
    managers.forEach(m => {
      const hist = entryEvents[m.entryId] || entryEvents[String(m.entryId)] || [];
      const h = histories[m.entryId] || histories[String(m.entryId)];
      const chips = h?.chips || [];
      const chipGWs = new Set(chips.filter(c => {
        const n = (c.name||'').toLowerCase().replace(/[_ ]/g,'');
        return n.includes('wildcard') || n.includes('freehit');
      }).map(c => Number(c.event)));
      let cum = 0;
      gwLabels.forEach(gw => {
        const ev = hist.find(e => Number(e.event) === gw);
        if (ev && !chipGWs.has(gw)) cum += Number(ev.event_transfers) || 0;
        if (!transByGW[gw]) transByGW[gw] = {};
        transByGW[gw][m.entryId] = cum;
      });
    });

    // Peringkat: total poin lebih tinggi menang, seri dipecah dengan jumlah
    // transfer lebih sedikit - sama seperti peringkat di rekap liga (lihat
    // leagueRekap) supaya grafik dan rekap tidak pernah berbeda posisi.
    //
    // Tiap manajer juga diberi lane unik sebagai posisi vertikal di bump
    // chart supaya garis tidak saling menumpuk saat masih seri di kedua
    // kriteria itu. Label tetap menampilkan peringkat sebenarnya.
    const ids = managers.map(m => m.entryId);
    const rankByGW = {}, laneByGW = {};
    let prevLane = {};
    gwLabels.forEach(gw => {
      const pts = ptsByGW[gw] || {};
      const trans = transByGW[gw] || {};
      const better = (o, id) => (pts[o] ?? 0) > (pts[id] ?? 0)
        || ((pts[o] ?? 0) === (pts[id] ?? 0) && (trans[o] ?? 0) < (trans[id] ?? 0));
      const rank = {};
      ids.forEach(id => {
        rank[id] = ids.filter(o => o !== id && better(o, id)).length + 1;
      });
      // Lane unik: peringkat dulu, lalu posisi GW sebelumnya supaya garis tidak
      // menyeberang tanpa alasan, lalu entryId sebagai penentu terakhir.
      const lane = {};
      ids.slice()
        .sort((a, b) => rank[a] - rank[b]
                     || (prevLane[a] ?? 0) - (prevLane[b] ?? 0)
                     || Number(a) - Number(b))
        .forEach((id, i) => { lane[id] = i + 1; });
      rankByGW[gw] = rank;
      laneByGW[gw] = lane;
      prevLane = lane;
    });

    const series = managers.map(m => ({
      name:    m.entryName,
      playerName: m.playerName || '',
      entryId: m.entryId,
      isMe:    m.entryName.toLowerCase().includes(CFG.myTeamName.toLowerCase()),
      ranks:   gwLabels.map(gw => rankByGW[gw]?.[m.entryId] ?? null),
      lanes:   gwLabels.map(gw => laneByGW[gw]?.[m.entryId] ?? null),
      totalPts: m.total,
      eventPts: m.eventTotal,
    }));

    return { gwLabels, series, missing };
  },

  // ── Transfer heatmap data ─────────────────────────────
  buildTransferMatrix(managers, transfers) {
    if (!transfers || typeof transfers !== 'object') return { gwLabels:[], managers, rows:[] };

    const allGWs = new Set();
    for (const [key, val] of Object.entries(transfers)) {
      if (Array.isArray(val)) {
        val.forEach(t => {
          const ev = Number(t?.event || 0);
          if (ev > 0) allGWs.add(ev);
        });
      }
    }
    // Semua GW yang sudah dimulai tetap punya baris walau tanpa transfer. GW1 tidak pernah
    // punya transfer, tetapi chip (BB/TC) sudah bisa dipakai.
    for (let g = 1; g <= (Number(Store.currentGW) || 0); g++) allGWs.add(g);
    const gwLabels = [...allGWs].sort((a,b) => a - b);

    const rows = gwLabels.map(gw => {
      const row = { gw };
      managers.forEach(m => {
        const arr = transfers[m.entryId] || transfers[String(m.entryId)];
        const trs = Array.isArray(arr) ? arr.filter(t => Number(t.event) === gw) : [];

        // Check chips from history
        const h = Store.managerHistory[m.entryId] || Store.managerHistory[String(m.entryId)];
        const chips = Array.isArray(h?.chips) ? h.chips : [];
        const chipThisGW = chips.find(c => Number(c.event) === gw);

        row[m.entryId] = {
          count: trs.length,
          chip:  chipThisGW?.name || null,
        };
      });
      return row;
    });

    return { gwLabels, managers, rows };
  },

  // ── My Picks → Squad ─────────────────────────────────
  buildMySquad(picks, bootstrap) {
    if (!picks?.picks || !bootstrap) return [];
    const elMap = {};
    bootstrap.elements.forEach(e => { elMap[e.id] = e; });
    const teamMap = {};
    bootstrap.teams.forEach(t => { teamMap[t.id] = t; });
    const posMap = {1:'GK',2:'DEF',3:'MID',4:'FWD'};

    return picks.picks.map(pick => {
      const el   = elMap[pick.element] || {};
      const team = teamMap[el.team] || {};
      const pos  = posMap[el.element_type] || '?';
      const role = pick.is_captain ? 'Captain'
                 : pick.is_vice_captain ? 'Vice Captain'
                 : pick.position <= 11 ? 'Starting XI' : 'Bench';
      // Find GWScore from scored players
      const scored = (Store.players || []).find(p=>p.id===pick.element);
      return {
        id:         pick.element,
        squad_role: role,
        Position:   pos,
        Player:     el.web_name || '?',
        Team:       team.short_name || '?',
        TeamCode:   team.code || 0,
        Price:      (el.now_cost||0)/10,
        sellPrice:  (pick.selling_price||el.now_cost||0)/10,
        purchasePrice: (pick.purchase_price||el.now_cost||0)/10,
        status:     el.status || 'a',
        multiplier: pick.multiplier,
        is_captain: pick.is_captain,
        is_vice_captain: pick.is_vice_captain,
        PPG:        +el.points_per_game || 0,
        Form:       +el.form || 0,
        xGI:        +el.expected_goal_involvements || 0,
        FDR_next:   scored?.FDR_next || null,
        ScoutScore: scored?.GWScore || 0,
        GWScore:    scored?.GWScore || 0,
        livePoints: scored?.livePoints ?? null,
        liveMinutes: scored?.liveMinutes ?? null,
        scores:     scored?.scores || {},
      };
    });
  },

  // ── GW Score calculation (dynamic — uses criteria catalog) ──
  calcGWScore(p, weights) {
    if (!p.scores) return 0;
    let total = 0;
    for (const key of Object.keys(weights)) {
      const crit = CRITERIA_MAP[key];
      if (!crit) {
        // Legacy named weight → map to criteria key
        const legacyMap = {
          'FDR Jangka Pendek':'fdr_short', 'FDR Jangka Menengah':'fdr_short',
          'Home Advantage':'home', 'Points Per Game':'ppg', 'xGI':'xgi',
          'xGC (Defensive)':'xgc', 'Saves (GK)':'saves', 'DGW / Blank':'dgw_blank',
          'Form 3 GW':'form', 'ICT Index':'ict_index', 'Value (pts/£)':'value_form',
          'Transfer Momentum':'net_transfers', 'Suspension Risk':'yellow_cards',
        };
        const mapped = legacyMap[key];
        if (mapped && p.scores[mapped] !== undefined) {
          total += (p.scores[mapped] || 0) * (weights[key]?.[p.Position] || 0);
        }
        continue;
      }
      total += (p.scores[key] || 0) * (weights[key]?.[p.Position] || 0);
    }
    return +total.toFixed(2);
  },

  // Prediksi xPts untuk satu GW → fungsi (pemain → poin), atau null bila datanya tidak ada.
  // Data yang hanya memuat sebagian pemain (mis. awal musim) dianggap tidak ada.
  xptsFor(gw) {
    const enough = m => m && Object.keys(m).length >= 200;
    if (gw > 0 && gw <= Store.currentGW) {
      const m = Store._xptsHist?.[gw];
      return enough(m) ? p => m[p.id] || 0 : null;
    }
    const x = Store._xpts, i = x?.gws ? x.gws.indexOf(gw) : -1;
    return i >= 0 && enough(x.players) ? p => x.players[p.id]?.xp[i] || 0 : null;
  },
  targetGWNum() {
    return Store.targetGW || Store.bootstrap?.events?.find(e => e.is_next)?.id || Store.currentGW + 1;
  },

  applyScores(players) {
    const xp = Store.scoreModel === 'xpts' ? this.xptsFor(this.targetGWNum()) : null;
    Store.usingXpts = !!xp;
    // In backtest mode with adaptive weights: use those instead of manual weights
    let weights = Store.gwWeights;
    if (!xp && Store._backtestAdaptiveWeights && Store.targetGW > 0 && Store.targetGW <= Store.currentGW) {
      weights = Process._transposeAdaptiveWeights(Store._backtestAdaptiveWeights);
      Store._activeBacktestWeights = weights; // Store for display
    } else {
      Store._activeBacktestWeights = null;
    }
    players.forEach(p => { p.GWScore = xp ? xp(p) : +Process.calcGWScore(p, weights); });
    // Skor skuad harus selalu dari GW & model yang sama dengan daftar kandidat.
    if (Store.mySquadData?.length) {
      const by = new Map(players.map(p => [p.id, p.GWScore]));
      Store.mySquadData.forEach(p => { p.GWScore = p.ScoutScore = by.get(p.id) || 0; });
    }
    Store.scoredPlayers = players.filter(p => p.minutes >= this.minMinutesFilter(players));
    Store.formations    = this.rankFormations(this.buildAllFormations(Store.scoredPlayers));
  },

  // Ambang menit efektif. CFG.minMinutes (450 = 5 laga penuh) tidak bisa dicapai
  // siapa pun sebelum ~GW5 — di awal musim ambang itu membuang SELURUH pemain,
  // scoredPlayers kosong, dan semua tab turunannya (Line-up, Scout, Best XV, dst)
  // ikut mati. Jadi ambang dipotong ke separuh menit pemain paling sering main,
  // sehingga selalu ada kandidat berapa pun GW-nya.
  minMinutesFilter(players) {
    const setting = +document.getElementById('min-minutes')?.value || CFG.minMinutes;
    const maxMin  = players.reduce((m, p) => Math.max(m, p.minutes || 0), 0);
    return Math.min(setting, Math.round(maxMin * 0.5));
  },

  // Transpose {GK:{ppg:0.3,...},DEF:{...}} → {ppg:{GK:0.3,...},form:{...}}
  _transposeAdaptiveWeights(adaptW) {
    const result = {};
    const positions = Object.keys(adaptW); // ['GK','DEF','MID','FWD']
    positions.forEach(pos => {
      const posWeights = adaptW[pos];
      if (!posWeights) return;
      Object.entries(posWeights).forEach(([key, val]) => {
        if (!result[key]) result[key] = {GK:0,DEF:0,MID:0,FWD:0};
        result[key][pos] = val;
      });
    });
    return result;
  },

  // ── Formation builders ────────────────────────────────
  sortPos:  (pl, pos) => pl.filter(p=>p.Position===pos).sort((a,b)=>b.GWScore-a.GWScore),

  pickN(candidates, n, selected) {
    const maxPT = +document.getElementById('max-per-team')?.value || CFG.maxPerTeam;
    const picked = [], all = [...selected];
    for (const c of candidates) {
      if (picked.length >= n) break;
      const cnt = all.filter(p=>p.TeamKey===c.TeamKey).length;
      if (cnt >= maxPT) continue;
      picked.push(c); all.push(c);
    }
    return picked;
  },

  buildLineup(pl, nD, nM, nF) {
    // Exclude blank GW players from lineup (mandatory — they can't score)
    const eligible = pl.filter(p => !p.isBlank);
    const GK  = this.sortPos(eligible,'GK'),  DEF = this.sortPos(eligible,'DEF'),
          MID = this.sortPos(eligible,'MID'), FWD = this.sortPos(eligible,'FWD');
    const gkP  = this.pickN(GK,  1, []);
    const defP = this.pickN(DEF, nD, gkP);
    const midP = this.pickN(MID, nM, [...gkP,...defP]);
    const fwdP = this.pickN(FWD, nF, [...gkP,...defP,...midP]);
    let all  = [...gkP,...defP,...midP,...fwdP];

    // Bench: 1 GK + 3 best outfield not in starting XI
    const xiIds = new Set(all.map(p=>p.id));
    const maxPT = +document.getElementById('max-per-team')?.value || CFG.maxPerTeam;
    const teamCount = {};
    all.forEach(p => { teamCount[p.TeamKey] = (teamCount[p.TeamKey]||0) + 1; });

    const benchGK = GK.filter(p => !xiIds.has(p.id))[0] || null;
    if (benchGK) teamCount[benchGK.TeamKey] = (teamCount[benchGK.TeamKey]||0) + 1;

    const outfieldPool = [...DEF,...MID,...FWD]
      .filter(p => !xiIds.has(p.id) && p.id !== benchGK?.id)
      .sort((a,b) => b.GWScore - a.GWScore);
    const benchOut = [];
    for (const p of outfieldPool) {
      if (benchOut.length >= 3) break;
      const tc = teamCount[p.TeamKey] || 0;
      if (tc >= maxPT) continue;
      benchOut.push(p);
      teamCount[p.TeamKey] = tc + 1;
    }
    let bench = [benchGK, ...benchOut].filter(Boolean);

    // Batas budget 15 pemain: tukar pemain dengan kehilangan skor terkecil per £ yang dihemat
    const cap$ = CFG.budgetCap || 0;
    if (cap$ > 0) {
      const sq = [...all, ...bench];
      const cost = () => sq.reduce((s,p)=>s+(p.Price||0),0);
      const inXI = new Set(all.map(p=>p.id));
      for (let it = 0; it < 80 && cost() > cap$ + 1e-9; it++) {
        const tc = {}; sq.forEach(p => { tc[p.TeamKey] = (tc[p.TeamKey]||0) + 1; });
        let best = null;
        sq.forEach((cur, idx) => {
          eligible.forEach(c => {
            if (c.Position !== cur.Position || (c.Price||0) >= (cur.Price||0)) return;
            if (sq.some(x => x.id === c.id)) return;
            if (c.TeamKey !== cur.TeamKey && (tc[c.TeamKey]||0) >= maxPT) return;
            const save = cur.Price - c.Price, loss = (cur.GWScore||0) - (c.GWScore||0);
            const ratio = loss / save;
            if (!best || ratio < best.ratio) best = { idx, c, ratio };
          });
        });
        if (!best) break;
        const old = sq[best.idx];
        if (inXI.has(old.id)) { inXI.delete(old.id); inXI.add(best.c.id); }
        sq[best.idx] = best.c;
      }
      const xiSet = new Set(inXI);
      const fitted = sq.filter(p => xiSet.has(p.id));
      const pick = pos => fitted.filter(p=>p.Position===pos).sort((a,b)=>b.GWScore-a.GWScore);
      gkP.splice(0, gkP.length, ...pick('GK'));
      defP.splice(0, defP.length, ...pick('DEF'));
      midP.splice(0, midP.length, ...pick('MID'));
      fwdP.splice(0, fwdP.length, ...pick('FWD'));
      all = [...gkP,...defP,...midP,...fwdP];
      bench = sq.filter(p => !xiSet.has(p.id));
    }

    const total= +all.reduce((s,p)=>s+(p.GWScore||0),0).toFixed(2);
    // DGW players get a 1.5× bonus for captaincy: they play twice so expected pts are ~double
    const capSortScore = p => (p.GWScore || 0) * (p.isDGW && !Store.usingXpts ? 1.5 : 1);
    const field= [...defP,...midP,...fwdP].sort((a,b)=>capSortScore(b)-capSortScore(a));
    const cap  = field[0]||null;
    const vc   = field[1]||null;

    // Actual points calculation
    const hasLive     = all.some(p => p.livePoints != null);
    const totalActual = all.reduce((s,p) => s + (p.livePoints ?? 0), 0);
    const capBonus    = cap && cap.livePoints != null ? cap.livePoints : 0;
    const totalWithCap= totalActual + capBonus;

    // Budget calculation (XI + bench)
    const xiPrice    = +all.reduce((s,p) => s + (p.Price||0), 0).toFixed(1);
    const benchPrice = +bench.reduce((s,p) => s + (p.Price||0), 0).toFixed(1);
    const totalPrice = +(xiPrice + benchPrice).toFixed(1);

    return { gk:gkP[0]||null, def:defP, mid:midP, fwd:fwdP,
             cap, vc, total, all, bench, totalPrice, xiPrice, benchPrice,
             hasLive, totalActual, totalWithCap, capBonus };
  },

  buildAllFormations(pl) {
    return [[3,4,3],[3,5,2],[4,3,3],[4,4,2],[4,5,1],[5,2,3],[5,3,2],[5,4,1]]
      .map(([d,m,f]) => ({ name:`${d}-${m}-${f}`, d,m,f, ...this.buildLineup(pl,d,m,f) }));
  },

  rankFormations(fms) {
    const sorted = [...fms].sort((a,b)=>b.total-a.total);
    return sorted.map((f, idx) => ({ ...f, rank: idx + 1 }));
  },

  // ── Knapsack Squad Optimizer — 15 players within budget ──
  knapsackSquad(players, budget, maxPerTeam = 3) {
    // Requirements: 2 GK, 5 DEF, 5 MID, 3 FWD = 15 total
    const SLOTS = {GK:2, DEF:5, MID:5, FWD:3};
    const eligible = players.filter(p => !p.isBlank && p.Price > 0 && p.minutes >= 90);

    // Sort by value ratio (GWScore / Price) for each position
    const byPos = {};
    ['GK','DEF','MID','FWD'].forEach(pos => {
      byPos[pos] = eligible.filter(p => p.Position === pos)
        .sort((a,b) => (b.GWScore/b.Price) - (a.GWScore/a.Price));
    });

    // Greedy fill: pick best value players per position
    const squad = [];
    const teamCount = {};

    const canAdd = (p) => {
      const tc = teamCount[p.TeamKey] || 0;
      return tc < maxPerTeam && !squad.some(s => s.id === p.id);
    };

    // Phase 1: Fill minimum requirements with best value
    ['GK','DEF','MID','FWD'].forEach(pos => {
      const n = SLOTS[pos];
      const candidates = byPos[pos];
      let picked = 0;
      for (const p of candidates) {
        if (picked >= n) break;
        if (!canAdd(p)) continue;
        squad.push(p);
        teamCount[p.TeamKey] = (teamCount[p.TeamKey]||0) + 1;
        picked++;
      }
    });

    if (squad.length < 15) return null; // Not enough players

    // Phase 2: Check budget and swap expensive → cheaper if over
    let totalCost = squad.reduce((s,p) => s + p.Price, 0);
    let iterations = 0;
    while (totalCost > budget && iterations < 50) {
      iterations++;
      // Find most expensive player with lowest GWScore/Price ratio
      const worstVal = [...squad].sort((a,b) => (a.GWScore/a.Price) - (b.GWScore/b.Price));
      let swapped = false;
      for (const worst of worstVal) {
        const pos = worst.Position;
        // Find cheaper replacement
        const cheaper = byPos[pos].filter(p =>
          !squad.some(s => s.id === p.id) &&
          p.Price < worst.Price &&
          ((teamCount[p.TeamKey]||0) < maxPerTeam || p.TeamKey === worst.TeamKey)
        );
        if (cheaper.length) {
          const repl = cheaper[0];
          const idx = squad.findIndex(s => s.id === worst.id);
          squad[idx] = repl;
          teamCount[worst.TeamKey]--;
          teamCount[repl.TeamKey] = (teamCount[repl.TeamKey]||0) + 1;
          totalCost = squad.reduce((s,p) => s + p.Price, 0);
          swapped = true;
          break;
        }
      }
      if (!swapped) break; // No more swaps possible
    }

    // Phase 3: Try to improve score within remaining budget
    const remaining = budget - totalCost;
    if (remaining > 0) {
      for (let i = 0; i < squad.length; i++) {
        const cur = squad[i];
        const upgrades = byPos[cur.Position].filter(p =>
          !squad.some(s => s.id === p.id) &&
          p.GWScore > cur.GWScore &&
          p.Price <= cur.Price + remaining &&
          ((teamCount[p.TeamKey]||0) < maxPerTeam || p.TeamKey === cur.TeamKey)
        );
        if (upgrades.length) {
          const best = upgrades[0]; // Already sorted by value
          teamCount[cur.TeamKey]--;
          teamCount[best.TeamKey] = (teamCount[best.TeamKey]||0) + 1;
          squad[i] = best;
          totalCost = squad.reduce((s,p) => s + p.Price, 0);
        }
      }
    }

    // Phase 4: Find best formation from the 15 players
    const starters = this._bestXIFromSquad(squad);
    totalCost = squad.reduce((s,p) => s + p.Price, 0);
    const totalScore = squad.reduce((s,p) => s + p.GWScore, 0);

    return {
      squad,
      starters: starters.xi,
      bench: starters.bench,
      formation: starters.formation,
      cap: starters.cap,
      vc: starters.vc,
      totalPrice: +totalCost.toFixed(1),
      totalScore: +totalScore.toFixed(2),
      xiScore: +starters.xiScore.toFixed(2),
      budget,
      remaining: +(budget - totalCost).toFixed(1),
    };
  },

  _bestXIFromSquad(squad) {
    // Try all valid formations and pick best
    const formations = [[3,4,3],[3,5,2],[4,3,3],[4,4,2],[4,5,1],[5,2,3],[5,3,2],[5,4,1]];
    const byPos = {};
    ['GK','DEF','MID','FWD'].forEach(pos => {
      byPos[pos] = squad.filter(p => p.Position === pos).sort((a,b) => b.GWScore - a.GWScore);
    });

    let bestXI = null, bestScore = -1, bestForm = '';

    for (const [nD,nM,nF] of formations) {
      if (byPos.DEF.length < nD || byPos.MID.length < nM || byPos.FWD.length < nF) continue;
      const xi = [
        byPos.GK[0],
        ...byPos.DEF.slice(0, nD),
        ...byPos.MID.slice(0, nM),
        ...byPos.FWD.slice(0, nF),
      ];
      const score = xi.reduce((s,p) => s + p.GWScore, 0);
      if (score > bestScore) {
        bestScore = score;
        bestXI = xi;
        bestForm = `${nD}-${nM}-${nF}`;
      }
    }

    if (!bestXI) bestXI = squad.slice(0, 11);
    const bench = squad.filter(p => !bestXI.includes(p)).sort((a,b) => b.GWScore - a.GWScore);
    const field = bestXI.filter(p => p.Position !== 'GK').sort((a,b) => b.GWScore - a.GWScore);

    return {
      xi: bestXI,
      bench,
      formation: bestForm,
      cap: field[0] || null,
      vc: field[1] || null,
      xiScore: bestScore,
    };
  },

  // ══════════════════════════════════════════════════════
  // LP SQUAD OPTIMIZER — Lagrangian Relaxation + Swap Search
  // Replaces greedy knapsack. Uses historical data as extra features.
  // ══════════════════════════════════════════════════════

  // Build per-player historical features from live-all.json (last N GWs)
  _computeHistoricalFeatures(players, lookback = 10) {
    const liveAll = Store._liveAllData;
    if (!liveAll) return {};
    const tgt = Store.targetGW;
    const isPast = tgt > 0 && tgt <= Store.currentGW;   // GW lampau: jangan intip hasilnya
    const gwList = Object.keys(liveAll).map(Number).filter(g => !isPast || g < tgt).sort((a, b) => a - b);
    const recentGWs = gwList.slice(-Math.max(2, lookback));
    const features = {};
    players.forEach(p => {
      const pts = [];
      recentGWs.forEach(gw => {
        const entry = (liveAll[gw] || []).find(e => e.id === p.id);
        if (entry != null) pts.push(entry.tp);
      });
      if (pts.length < 2) {
        features[p.id] = { avgPts: 0, stdDev: 0, consistency: 0.5, volatility: 0.5, trend: 0, gamesPlayed: pts.length };
        return;
      }
      const avg = pts.reduce((s, v) => s + v, 0) / pts.length;
      const variance = pts.reduce((s, v) => s + (v - avg) ** 2, 0) / pts.length;
      const std = Math.sqrt(variance);
      const cv = avg > 0 ? std / avg : 1;
      // Trend: slope via simple linear regression over recent GWs
      const n = pts.length;
      const xMean = (n - 1) / 2;
      let num = 0, den = 0;
      pts.forEach((v, i) => { num += (i - xMean) * (v - avg); den += (i - xMean) ** 2; });
      const slope = den > 0 ? num / den : 0;
      features[p.id] = {
        avgPts:      +avg.toFixed(2),
        stdDev:      +std.toFixed(2),
        consistency: +Math.max(0, Math.min(1, 1 - cv)).toFixed(3),
        volatility:  +Math.min(1, cv).toFixed(3),
        trend:       +slope.toFixed(3),
        gamesPlayed: pts.length,
        ptsHistory:  pts,
      };
    });
    return features;
  },

  // Solve position-constrained selection for a given Lagrange multiplier λ
  _solveForLambda(byPos, SLOTS, maxPerTeam, λ) {
    const squad = [], teamCount = {};
    for (const pos of ['GK', 'DEF', 'MID', 'FWD']) {
      const adjusted = byPos[pos]
        .map(p => ({ ...p, _adj: p._lpScore - λ * p.Price }))
        .sort((a, b) => b._adj - a._adj);
      let picked = 0;
      for (const p of adjusted) {
        if (picked >= SLOTS[pos]) break;
        if ((teamCount[p.TeamKey] || 0) >= maxPerTeam) continue;
        squad.push(p);
        teamCount[p.TeamKey] = (teamCount[p.TeamKey] || 0) + 1;
        picked++;
      }
    }
    return squad;
  },

  // Lagrangian relaxation: binary-search λ so that total squad cost ≤ budget
  _lagrangianSquad(players, budget, maxPerTeam, SLOTS) {
    const byPos = {};
    ['GK', 'DEF', 'MID', 'FWD'].forEach(pos => {
      byPos[pos] = players.filter(p => p.Position === pos);
    });

    // λ = 0: no price penalty (may be over budget); λ large: very cheap squad
    const squadAt = λ => this._solveForLambda(byPos, SLOTS, maxPerTeam, λ);
    const cost = sq => sq.reduce((s, p) => s + p.Price, 0);

    // Check if unconstrained solution is already feasible
    const sq0 = squadAt(0);
    if (sq0.length === 15 && cost(sq0) <= budget) return sq0;

    // Binary search on λ ∈ [0, 5]
    let lo = 0, hi = 5, bestSquad = null;
    for (let iter = 0; iter < 64; iter++) {
      const mid = (lo + hi) / 2;
      const sq = squadAt(mid);
      if (sq.length < 15) { lo = mid; continue; }
      if (cost(sq) <= budget) { bestSquad = sq; hi = mid; }
      else lo = mid;
    }

    // Fallback: if binary search found nothing feasible, force budget by swapping
    if (!bestSquad) {
      bestSquad = squadAt(hi);
      let c = cost(bestSquad);
      let iters = 0;
      while (c > budget && iters++ < 60) {
        bestSquad.sort((a, b) => a._lpScore / a.Price - b._lpScore / b.Price);
        const worst = bestSquad[0];
        const cheaper = byPos[worst.Position].find(p =>
          !bestSquad.some(s => s.id === p.id) && p.Price < worst.Price
        );
        if (!cheaper) break;
        bestSquad[0] = cheaper;
        c = cost(bestSquad);
      }
    }
    return bestSquad;
  },

  // Local swap search: improve total lpScore within budget, one swap at a time
  _swapSearch(squad, allPlayers, budget, maxPerTeam) {
    let sq = [...squad];
    const byPos = {};
    ['GK', 'DEF', 'MID', 'FWD'].forEach(pos => {
      byPos[pos] = allPlayers.filter(p => p.Position === pos);
    });
    let improved = true, iters = 0;
    while (improved && iters++ < 30) {
      improved = false;
      const sqCost = sq.reduce((s, p) => s + p.Price, 0);
      for (let i = 0; i < sq.length; i++) {
        const out = sq[i];
        const teamCount = {};
        sq.filter((_, j) => j !== i).forEach(p => { teamCount[p.TeamKey] = (teamCount[p.TeamKey] || 0) + 1; });
        const remaining = budget - sqCost + out.Price;
        const best = byPos[out.Position]
          .filter(p =>
            !sq.some(s => s.id === p.id) &&
            p._lpScore > out._lpScore &&
            p.Price <= remaining &&
            (teamCount[p.TeamKey] || 0) < maxPerTeam
          )
          .sort((a, b) => b._lpScore - a._lpScore)[0];
        if (best) {
          sq = [...sq]; sq[i] = best;
          improved = true;
          break;
        }
      }
    }
    return sq;
  },

  // Main LP entry point — called instead of knapsackSquad from lineupKnapsack
  lpSquad(players, budget, maxPerTeam = 3) {
    const SLOTS = { GK: 2, DEF: 5, MID: 5, FWD: 3 };
    const eligible = players.filter(p => !p.isBlank && p.Price > 0 && p.minutes >= 90);
    if (eligible.length < 15) return null;

    // Historical features from live-all.json
    const histFeatures = this._computeHistoricalFeatures(eligible, 10);

    // Normalise historical avgPts to 0–10 scale for mixing with GWScore
    const maxAvg = Math.max(...eligible.map(p => histFeatures[p.id]?.avgPts || 0), 0.001);

    // Composite LP objective per player (all weights sum to 1.0)
    eligible.forEach(p => {
      const h = histFeatures[p.id] || { avgPts: 0, consistency: 0.5, trend: 0 };
      const normAvg   = (h.avgPts / maxAvg) * 10;
      const normTrend = Math.min(10, Math.max(-10, h.trend)) / 10; // –1..+1
      p._lpScore =
        p.GWScore  * 0.55 +   // current form & fixture
        normAvg    * 0.30 +   // historical scoring rate
        h.consistency * 2.0 + // consistency bonus (already 0-1, scale to ~0-2)
        normTrend  * 0.5;     // improving trend
    });

    // Lagrangian relaxation to find budget-feasible squad
    const lagSq = this._lagrangianSquad(eligible, budget, maxPerTeam, SLOTS);
    if (!lagSq || lagSq.length < 15) return null;

    // Local swap search for further improvement
    const squad = this._swapSearch(lagSq, eligible, budget, maxPerTeam);

    // Best XI + formation
    const starters = this._bestXIFromSquad(squad);
    const totalCost = squad.reduce((s, p) => s + p.Price, 0);
    const totalScore = squad.reduce((s, p) => s + p.GWScore, 0);

    return {
      squad,
      starters: starters.xi,
      bench: starters.bench,
      formation: starters.formation,
      cap: starters.cap,
      vc: starters.vc,
      totalPrice:   +totalCost.toFixed(1),
      totalScore:   +totalScore.toFixed(2),
      xiScore:      +starters.xiScore.toFixed(2),
      budget,
      remaining:    +(budget - totalCost).toFixed(1),
      histFeatures,
      lpObjective:  +squad.reduce((s, p) => s + (p._lpScore || 0), 0).toFixed(2),
    };
  },
};

// ═══════════════════════════════════════════════════════
// 5. NAVIGATION
// ═══════════════════════════════════════════════════════
const SUBTABS = {
  lineup:  [{k:'gwrec',l:'GW Recommendation'},{k:'gweval',l:'Evaluasi Poin'},{k:'xpts',l:'📈 xPts'},{k:'gwscoring',l:'GW Scoring'},{k:'wlineup',l:'WLineUp'},{k:'optimize',l:'⚡ Optimize'},{k:'knapsack',l:'🎒 Best XV'},{k:'backtest',l:'📊 Backtest Report'}],
  scout:   [{k:'sscoring', l:'Scout Scoring'},{k:'srec',l:'Scout Recommendation'},{k:'swt',l:'Scout Weights'},{k:'soptimize',l:'⚡ Optimize'},{k:'price',l:'💰 Price Change'},{k:'diff',l:'🔮 Differentials'},{k:'captain',l:'👑 Captain Sim'}],
  fdr:     [{k:'fdr-ovr',l:'OVR Matrix'},{k:'fdr-def',l:'DEF Matrix'},{k:'fdr-atk',l:'ATK Matrix'},{k:'dgwplan',l:'⚡ DGW/BGW'},{k:'season',l:'📅 Season Planner'},{k:'fdrinfo',l:'Team Strength'}],
  epl:     [{k:'table',l:'Klasemen'},{k:'results',l:'⚽ Hasil per GW'}],
  league:  [{k:'rekap',    l:'Rekap'},             {k:'charts',   l:'Grafik'},   {k:'transfer',l:'Transfer & Chips'},{k:'h2h',l:'⚔ Head-to-Head'}],
  other:   [{k:'mysquad',l:'My Squad'},{k:'myformation',l:'My Formation'},{k:'transfersim',l:'🔄 Transfer Sim'},{k:'planner',l:'🗓 Transfer Planner'},{k:'chiprec',l:'Chip Recommendation'},{k:'setforget',l:'📊 Transfer Impact'}],
  settings:[],
};

const Nav = {
  current: 'lineup',
  LS_KEY: 'fplDashNav',

  init() {
    document.querySelectorAll('.tab').forEach(t => {
      t.addEventListener('click', () => this.goTab(t.dataset.tab));
    });
    Object.keys(SUBTABS).forEach(k => { Store.subtab[k] = SUBTABS[k][0]?.k || null; });
    this.restore();
  },

  // Simpan posisi terakhir supaya refresh (atau PWA yang dibuka ulang) tidak
  // melempar balik ke tab default.
  save() {
    try {
      localStorage.setItem(this.LS_KEY, JSON.stringify({ tab: this.current, subtab: Store.subtab }));
    } catch {}
  },

  restore() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(this.LS_KEY) || 'null'); } catch {}

    // Subtab tersimpan hanya dipakai kalau masih terdaftar di SUBTABS. Kalau
    // versi baru mengubah/menghapus subtab, yang lama diabaikan supaya tidak
    // mendarat di panel kosong.
    if (saved && saved.subtab) {
      Object.entries(saved.subtab).forEach(([tab, key]) => {
        if ((SUBTABS[tab] || []).some(x => x.k === key)) Store.subtab[tab] = key;
      });
    }

    // Begitu juga tab-nya: harus benar-benar ada di DOM.
    const tabOk = saved && saved.tab && document.querySelector('.tab[data-tab="' + saved.tab + '"]');
    this.goTab(tabOk ? saved.tab : 'lineup');
  },

  // Evaluasi Poin memindahkan target ke GW berjalan. Begitu ditinggalkan, kembalikan ke
  // Auto supaya tab saran (Scout, Transfer, Captain, dst) tidak memakai data historis.
  _leaveEval(tab) {
    if (!Store._evalAuto || (tab === 'lineup' && Store.subtab.lineup === 'gweval')) return;
    Store._evalAuto = false;
    UI.changeTargetGW(0);
  },

  goTab(tab) {
    this.current = tab;
    this._leaveEval(tab);
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab===tab));
    document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id===`panel-${tab}`));
    this.renderSubtabs(tab);
    Render.panel(tab, Store.subtab[tab]);
    this.save();
  },

  renderSubtabs(tab) {
    const bar  = document.getElementById('subtab-bar');
    const subs = SUBTABS[tab] || [];
    if (!subs.length) { bar.innerHTML=''; bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    bar.innerHTML = subs.map(s =>
      `<div class="subtab ${Store.subtab[tab]===s.k?'active':''}"
            onclick="Nav.goSubtab('${tab}','${s.k}')">${s.l}</div>`
    ).join('');
  },

  goSubtab(tab, key) {
    Store.subtab[tab] = key;
    this._leaveEval(tab);
    this.renderSubtabs(tab);
    Render.panel(tab, key);
    this.save();
  },
};

// ═══════════════════════════════════════════════════════
// 6. HELPERS
// ═══════════════════════════════════════════════════════
const H = {
  // ── Poin pemain per GW: "0" vs "-" ──
  // Main (menit > 0) → angka, termasuk 0. Tidak main padahal semua laga timnya
  // di GW itu sudah selesai (atau tim blank) → "-". Laga belum mulai/masih
  // berjalan dan ia belum masuk → '' (kosong). Tanpa data menit → angka (perilaku lama).
  _elById(id) {
    const bs = Store.bootstrap;
    if (!bs?.elements) return null;
    if (H._elMapSrc !== bs) { H._elMapSrc = bs; H._elMap = new Map(bs.elements.map(e => [e.id, e])); }
    return H._elMap.get(+id) || null;
  },
  // GW milik data live yang sedang dipakai (lihat UI.changeTargetGW).
  // Dicatat oleh Process.fromBootstrap: data live dari live-all membawa _gw, selain itu GW berjalan.
  liveGW: () => Store._liveSrcGW || Store.currentGW,
  gwState(id, minutes, gw = H.liveGW()) {
    if (minutes > 0) return 'played';
    const el = H._elById(id);
    if (!el || !gw) return 'played';
    const fx = (Store.fixtures || []).filter(f => f.event === gw && (f.team_h === el.team || f.team_a === el.team));
    return fx.every(f => f.finished || f.finished_provisional) ? 'dnp' : 'pending';
  },
  gwPts(id, pts, minutes, mult = 1, gw) {
    if (pts == null) return null;
    if (minutes == null) return pts * mult;
    const st = H.gwState(id, minutes, gw);
    return st === 'played' ? pts * mult : st === 'dnp' ? '-' : '';
  },
  // Riwayat per GW (tanpa id pemain): 0 menit di GW lampau → "-"; GW berjalan
  // atau sesudahnya → '' karena laganya bisa belum dimainkan. Poin ≠ 0 selalu tampil.
  histPts: (gw, pts, mins) => (mins > 0 || pts) ? pts : (gw >= Store.currentGW ? '' : '-'),
  // Tooltip jam kickoff untuk pemain yang laganya belum selesai.
  gwKickoff(id, gw = H.liveGW()) {
    const el = H._elById(id);
    if (!el) return '';
    const f = (Store.fixtures || []).find(f => f.event === gw && !(f.finished || f.finished_provisional) && (f.team_h === el.team || f.team_a === el.team));
    if (!f?.kickoff_time) return '';
    return f.started ? 'Laga sedang berjalan' : 'Kickoff ' + new Date(f.kickoff_time).toLocaleString('id-ID', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  },
  loader: (msg='Memuat…') =>
    `<div class="loader-wrap"><div class="spinner"></div><div class="loader-text">${msg}</div></div>`,
  error:  msg => `<div class="error-box">⚠ ${msg}</div>`,
  info:   msg => `<div class="info-box">ℹ ${msg}</div>`,

  // Skor GW: xPts berskala poin (jarang di atas 6), bobot manual berskala 0-10.
  gwClass: s => !Store.usingXpts ? H.scoreClass(s) : +s>=4.5?'s-hi':+s>=3?'s-mid':+s>=1?'s-lo':'s-null',
  modelBadge() {
    const gw = Process.targetGWNum();
    const txt = Store.usingXpts ? `📈 Skor = <b>xPts GW${gw}</b> (perkiraan poin FPL)`
      : Store.scoreModel === 'xpts' ? `⚠ xPts belum tersedia untuk GW${gw}, memakai <b>bobot kriteria</b>`
      : '⚖ Skor = <b>bobot kriteria</b> (skala 0-10)';
    const other = Store.scoreModel === 'xpts' ? 'weights' : 'xpts';
    return `<div class="info-box" style="margin-bottom:10px;font-size:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <span>${txt}</span>
      <button class="btn btn-sm btn-secondary" onclick="UI.setScoreModel('${other}')">Ganti ke ${other === 'xpts' ? 'xPts' : 'bobot'}</button>
    </div>`;
  },
  scoreClass: s => +s>=6?'s-hi':+s>=4?'s-mid':+s>=1?'s-lo':'s-null',
  scoreColor: s => Store.usingXpts ? (+s>=4.5?'var(--green)':+s>=3?'var(--gold)':'var(--orange)') : +s>=6?'var(--green)':+s>=4?'var(--gold)':'var(--orange)',

  gwTargetBanner() {
    if (!Store.targetGW || Store.targetGW <= 0) return '';
    const gw = Store.targetGW;
    const cur = Store.currentGW || 0;
    if (gw <= cur) {
      const hasSnap = !!Store._snapshotsData?.[gw-1];
      const hasAdaptW = !!Store._activeBacktestWeights;
      let statusParts = [];
      if (hasSnap) statusParts.push(`<span style="color:var(--green)">✓ Data historis GW${gw-1}</span>`);
      else if (gw === 1) statusParts.push('<span style="color:var(--red)">⚠ Belum ada data sebelum GW1</span>, skor memakai statistik saat ini');
      else statusParts.push(`<span style="color:var(--red)">⚠ Snapshot belum ada</span> — run GitHub Actions`);
      if (hasAdaptW) statusParts.push(`<span style="color:var(--green)">✓ Adaptive weights</span>`);
      return `<div class="info-box" style="background:rgba(255,145,0,.08);border-color:rgba(255,145,0,.3);color:var(--orange);margin-bottom:14px">
        🔍 <b>Backtest Mode — GW${gw}</b> · ${statusParts.join(' · ')}
      </div>`;
    }
    return `<div class="info-box" style="background:rgba(206,147,216,.08);border-color:rgba(206,147,216,.3);color:var(--purple);margin-bottom:14px">
      🔮 <b>Preview Mode — GW${gw}</b> · Fixture GW${gw} (belum dimainkan). Gunakan untuk perencanaan transfer.
    </div>`;
  },

  _pctLabel(pctile) {
    const top = (100 - pctile).toFixed(1);
    const beat = pctile.toFixed(1);
    let emoji, label, color;
    if (pctile >= 95) { emoji='🏆'; label='Luar Biasa'; color='var(--gold)'; }
    else if (pctile >= 85) { emoji='🥇'; label='Sangat Bagus'; color='var(--green)'; }
    else if (pctile >= 70) { emoji='🥈'; label='Bagus'; color='var(--green)'; }
    else if (pctile >= 50) { emoji='🥉'; label='Di Atas Rata-rata'; color='var(--text)'; }
    else if (pctile >= 30) { emoji='📊'; label='Di Bawah Rata-rata'; color='var(--orange)'; }
    else { emoji='⚠'; label='Rendah'; color='var(--red)'; }
    return { top, beat, emoji, label, color };
  },

  ptsClass:   p => p==null||p===''||p==='-'?'dim':+p>=8?'pts-great':+p>=5?'pts-good':+p>=2?'pts-ok':'pts-bad',

  fdrClass(v) {
    if (!v||v<=0) return 'fdr-none';
    if (v<2)   return 'fdr-1';
    if (v<2.5) return 'fdr-2';
    if (v<3)   return 'fdr-3';
    if (v<3.5) return 'fdr-4';
    return 'fdr-5';
  },

  // Escape teks dari data eksternal sebelum disisipkan ke innerHTML
  esc: v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),

  // Nama pemain yang bisa diklik → PlayerModal (lihat delegated listener di Modal.init).
  // Tanpa id (mis. baris kosong) cukup render teks biasa.
  pLink(p, label) {
    const txt = label ?? p?.Player ?? '';
    if (!p || p.id == null) return txt;
    return `<span class="pl-link" data-pid="${p.id}">${txt}</span>`;
  },

  // Tag tim; bila singkatan dikenal di bootstrap, bisa diklik → TeamModal.
  teamTag(t) {
    const known = t && Store.bootstrap?.teams?.some(x => x.short_name === t);
    return known
      ? `<span class="team-tag tm-link" data-team="${H.esc(t)}">${H.esc(t)}</span>`
      : `<span class="team-tag">${t||'?'}</span>`;
  },
  // Foto pemain untuk chip di Pitch: foto PL → foto PL lama → jersey → kotak warna tim.
  pitchPhoto(p, badge = '') {
    const el = Store.bootstrap?.elements?.find(e => e.id === p.id);
    const code = p.TeamCode || Store.players?.find(sp => sp.id === p.id)?.TeamCode || 0;
    const isGK = p.Position === 'GK';
    const shirt = code ? `https://fantasy.premierleague.com/dist/img/shirts/standard/shirt_${code}${isGK ? '_1' : ''}-110.webp` : '';
    const urls = [];
    if (el?.code) urls.push(
      `https://resources.premierleague.com/premierleague25/photos/players/110x140/${el.code}.png`,
      `https://resources.premierleague.com/premierleague/photos/players/110x140/p${el.code}.png`);
    if (shirt) urls.push(shirt);
    const first = urls.shift() || '';
    const isShirt = first.includes('/shirts/');
    const team = H.esc(p.Team || 'default');
    return `<div class="pc-photo${isShirt ? ' is-shirt' : ''}">
      ${first ? `<img src="${first}" data-fb="${urls.join('|')}" alt="" loading="lazy" referrerpolicy="no-referrer"${isShirt ? ' class="pm-img-shirt"' : ''} onerror="PlayerModal._imgErr(this)">` : ''}
      <div class="p-shirt sh-${team}" style="${first ? 'display:none' : ''}">${team}</div>
      ${badge}
    </div>`;
  },
  posPill:  p => `<span class="pos-pill pos-${p}">${p}</span>`,
  numFmt:   (v,d=2) => v==null||v===''?'–':(+v).toFixed(d),
  pct:      v => v==null?'–':`${(+v).toFixed(1)}%`,

  chipEmoji(name) {
    if (!name) return null;
    const n = name.toLowerCase();
    if (n.includes('wildcard'))   return '🃏 WC';
    if (n.includes('freehit') || n.includes('free_hit')) return '🎯 FH';
    if (n.includes('bboost') || n.includes('bench_boost')) return '💺 BB';
    if (n.includes('3xc') || n.includes('triple_captain')) return '👑 TC';
    return name;
  },

  relRankColor(rank, total) {
    const pct = rank/total;
    if (pct<=0.1)  return 'var(--gold)';
    if (pct<=0.25) return 'var(--green)';
    if (pct<=0.5)  return 'var(--blue)';
    if (pct<=0.75) return 'var(--text2)';
    return 'var(--red)';
  },
};

// ═══════════════════════════════════════════════════════
// 6b. MODAL (generik) + PLAYER MODAL
// ═══════════════════════════════════════════════════════
// Modal: bottom sheet di mobile, dialog di tengah di desktop.
// Dipakai PlayerModal sekarang; popup tim (Phase 3) cukup memanggil Modal.open(html).
const Modal = {
  _root: null,
  _isOpen: false,
  _hasHist: false,     // true bila kita sudah push history state {fplModal:true}
  _depth: 0,           // jumlah level popup di history (pemain di dalam tim peserta = 2, dst.)
  _lastFocus: null,

  _ensure() {
    if (this._root) return this._root;
    const r = document.createElement('div');
    r.className = 'pm-root';
    r.innerHTML = `
      <div class="pm-backdrop"></div>
      <div class="pm-panel" role="dialog" aria-modal="true">
        <div class="pm-handle"></div>
        <button class="pm-back" type="button" aria-label="Kembali" hidden>‹ Kembali</button>
        <button class="pm-close" type="button" aria-label="Tutup">✕</button>
        <div class="pm-body"></div>
      </div>`;
    r.querySelector('.pm-backdrop').addEventListener('click', () => this.close());
    r.querySelector('.pm-close').addEventListener('click', () => this.close());
    r.querySelector('.pm-back').addEventListener('click', () => this.back());
    document.body.appendChild(r);
    this._root = r;
    return r;
  },

  // Listener global — dipasang sekali.
  init() {
    if (this._inited) return;
    this._inited = true;
    // Capture phase: klik nama pemain tidak boleh ikut memicu onclick baris
    // (mis. baris kandidat Transfer Sim) — stopPropagation di sini mencegahnya.
    document.addEventListener('click', e => {
      const t = e.target;
      if (!t || !t.closest) return;
      // Klik di dalam modal juga berlaku: isi modal diganti (tanpa push history baru).
      const pEl = t.closest('[data-pid]');
      if (pEl) {
        const id = +pEl.dataset.pid;
        if (id) {
          e.stopPropagation();
          e.preventDefault();
          PlayerModal.open(id);
        }
        return;
      }
      const mEl = t.closest('[data-entry]');
      if (mEl && +mEl.dataset.entry) {
        // Tanpa stopPropagation: onclick bawaan (mis. sorot kolom heatmap Transfer) tetap jalan.
        ManagerModal.open(+mEl.dataset.entry);
        return;
      }
      const tEl = t.closest('[data-team]');
      if (tEl && tEl.dataset.team) {
        e.stopPropagation();
        e.preventDefault();
        TeamModal.open(tEl.dataset.team);
      }
    }, true);
    window.addEventListener('hashchange', () => this.handleHash(false));
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && this._isOpen) { e.preventDefault(); this.close(); }
    });
    window.addEventListener('popstate', () => {
      if (!this._isOpen) return;
      const st = history.state;
      if (st && st.fplModal) {
        // Back/Forward antar level popup: tampilkan isi sesuai hash entri itu.
        this._depth = st.d || 1;
        this.handleHash(false);
        this._syncBack();
        return;
      }
      // State teratas bukan milik kita: tutup modal.
      this._hasHist = false;
      this._teardown();
    });
  },

  // hash (mis. '#player/60') ikut dipasang di URL: pushState saat pertama dibuka,
  // replaceState bila modal sudah terbuka (ganti isi), sehingga satu Back = tutup.
  open(html, hash) {
    const r = this._ensure();
    r.querySelector('.pm-body').innerHTML = html;
    r.querySelector('.pm-panel').scrollTop = 0;
    r.querySelector('.pm-body').scrollTop = 0;
    const url = hash ? location.pathname + location.search + hash : undefined;
    if (!this._isOpen) {
      this._isOpen = true;
      this._lastFocus = document.activeElement;
      document.body.classList.add('pm-lock');
      // Paksa reflow supaya transisi jalan
      void r.offsetWidth;
      r.classList.add('open');
      try {
        if (history.state && history.state.fplModal && hash && location.hash === hash) {
          this._hasHist = true;   // masuk lewat Forward ke entri modal yang sama: jangan push lagi
          this._depth = history.state.d || 1;
        } else {
          history.pushState({ fplModal: true, d: 1 }, '', url);
          this._hasHist = true;
          this._depth = 1;
        }
      } catch { this._hasHist = false; this._depth = 0; }
      r.querySelector('.pm-close').focus({ preventScroll: true });
    } else if (hash && this._hasHist && hash !== location.hash) {
      // Popup baru dari dalam popup (mis. pemain di skuad peserta): level baru di history,
      // supaya Back (tombol ‹ atau Back HP) kembali satu level, bukan langsung menutup.
      try {
        history.pushState({ fplModal: true, d: this._depth + 1 }, '', url);
        this._depth++;
      } catch {}
    }
    this._syncBack();
  },

  _syncBack() {
    const b = this._root && this._root.querySelector('.pm-back');
    if (b) b.hidden = !(this._hasHist && this._depth > 1);
  },

  back() {
    if (this._hasHist && this._depth > 1) history.back();
    else this.close();
  },

  // Buka modal dari location.hash (#player/ID atau #team/SHORT).
  // initial=true (load halaman): hash dibersihkan dulu dari entri awal supaya Back menutup modal.
  handleHash(initial) {
    const m = /^#(player|team|manager)\/([A-Za-z0-9_-]+)$/.exec(location.hash || '');
    if (!m || !Store.bootstrap) return;
    if (initial) { try { history.replaceState(history.state, '', location.pathname + location.search); } catch {} }
    if (m[1] === 'player') PlayerModal.open(+m[2]);
    else if (m[1] === 'manager') ManagerModal.open(+m[2]);
    else TeamModal.open(m[2]);
  },

  // Salin / bagikan link; feedback inline di tombol.
  async copyLink(btn, hash) {
    const url = location.origin + location.pathname + hash;
    const old = btn.dataset.l || btn.textContent;
    btn.dataset.l = old;
    const done = txt => { btn.textContent = txt; clearTimeout(btn._t); btn._t = setTimeout(() => { btn.textContent = old; }, 1800); };
    const touch = window.matchMedia && matchMedia('(pointer:coarse)').matches;
    try {
      if (touch && navigator.share) { await navigator.share({ url }); done('Dibagikan ✓'); return; }
    } catch (e) { if (e && e.name === 'AbortError') return; }
    try { await navigator.clipboard.writeText(url); done('Tersalin ✓'); }
    catch {
      try { if (navigator.share) { await navigator.share({ url }); done('Dibagikan ✓'); return; } } catch {}
      done('Gagal menyalin');
    }
  },

  isOpen() { return this._isOpen; },
  body()   { return this._root ? this._root.querySelector('.pm-body') : null; },

  close() {
    if (!this._isOpen) return;
    if (this._hasHist && history.state && history.state.fplModal) {
      // Mundur melewati semua level popup sekaligus; popstate handler yang menutup.
      history.go(-(history.state.d || this._depth || 1));
      return;
    }
    this._hasHist = false;
    this._teardown();
  },

  _teardown() {
    if (!this._isOpen) return;
    this._isOpen = false;
    this._depth = 0;
    this._root.classList.remove('open');
    document.body.classList.remove('pm-lock');
    const f = this._lastFocus;
    this._lastFocus = null;
    if (f && f.focus) { try { f.focus({ preventScroll: true }); } catch {} }
    PlayerModal._cur = null;
    ManagerModal._cur = null;
    ManagerModal._pending = null;
  },
};

const PlayerModal = {
  _cur: null,
  _histPromise: null,
  POS: ['', 'GK', 'DEF', 'MID', 'FWD'],

  _el(id)  { return Store.bootstrap?.elements?.find(e => e.id === id) || null; },
  _team(i) { return Store.bootstrap?.teams?.find(t => t.id === i) || null; },
  _short(i){ return this._team(i)?.short_name || '?'; },

  async open(id) {
    id = +id;
    const el = this._el(id);
    if (!el) { Modal.open(H.info('Data pemain belum dimuat.')); return; }
    this._cur = id;
    const scored = (Store.scoredPlayers || []).find(p => p.id === id)
                || (Store.players || []).find(p => p.id === id) || null;
    Modal.open(this._html(el, scored), '#player/' + id);
    // Bagian async: form chart
    let data = null;
    try { data = await this._history(id); } catch (e) { console.log('[PlayerModal] history', e.message); }
    if (this._cur !== id || !Modal.isOpen()) return;
    const box = document.getElementById('pm-form');
    if (box) box.innerHTML = this._formHtml(data);
    const pb = document.getElementById('pm-price');
    if (pb) {
      const h = this._priceHtml(data, el);
      if (h) pb.innerHTML = h;
      else { pb.previousElementSibling?.remove(); pb.remove(); }   // tanpa field value → sembunyikan
    }
  },

  // ── Riwayat harga & transfer ──
  _fmtK(v) {
    const a = Math.abs(v), s = v > 0 ? '+' : v < 0 ? '−' : '';
    if (a >= 1e6) return s + (a / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return s + (a / 1e3).toFixed(1) + 'k';
    return s + a;
  },

  _priceHtml(data, el) {
    const rows = (data?.rows || []).filter(r => r.value != null);
    if (!rows.length) return '';
    // Satu titik per GW (DGW: baris terakhir); transfer dijumlah
    const by = new Map();
    rows.slice().sort((a, b) => a.round - b.round).forEach(r => {
      const g = by.get(r.round) || { round: r.round, v: 0, bal: 0, hasBal: false };
      g.v = r.value / 10;
      if (r.transfers_balance != null) { g.bal += +r.transfers_balance || 0; g.hasBal = true; }
      by.set(r.round, g);
    });
    const pts = [...by.values()];
    const now = (el.now_cost || 0) / 10;
    const start = (el.now_cost - (el.cost_change_start || 0)) / 10;
    const diff = now - start;
    const dH = Math.abs(diff) < 0.001 ? '<span class="dim">tetap</span>'
      : `<span class="${diff > 0 ? 's-hi' : 's-lo'}">${diff > 0 ? '▲' : '▼'}£${Math.abs(diff).toFixed(1)}</span>`;
    // Step chart SVG
    const W = 300, Ht = 64, pad = 6;
    const vals = [start, ...pts.map(p => p.v), now];
    const mn = Math.min(...vals), mx = Math.max(...vals);
    const span = (mx - mn) || 0.2;
    const lo = mn - span * 0.15, hi = mx + span * 0.15;
    const X = i => pad + (pts.length > 1 ? i / (pts.length - 1) : 0.5) * (W - pad * 2);
    const Y = v => pad + (1 - (v - lo) / (hi - lo)) * (Ht - pad * 2);
    let d = '';
    pts.forEach((p, i) => {
      d += i === 0 ? `${X(i).toFixed(1)},${Y(p.v).toFixed(1)}` : ` ${X(i).toFixed(1)},${Y(pts[i - 1].v).toFixed(1)} ${X(i).toFixed(1)},${Y(p.v).toFixed(1)}`;
    });
    const svg = `<svg class="pm-price-svg" viewBox="0 0 ${W} ${Ht}" preserveAspectRatio="none" role="img" aria-label="Harga per GW">
      <polyline points="${d}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
    const tr = pts.filter(p => p.hasBal).slice(-5).map(p =>
      `<div class="pm-tr-col"><div class="pm-bar-gw">GW${p.round}</div><div class="mono ${p.bal > 0 ? 's-hi' : p.bal < 0 ? 's-lo' : 'dim'}">${this._fmtK(p.bal)}</div></div>`).join('');
    return `<div class="pm-price-top"><span>£${start.toFixed(1)} → <b>£${now.toFixed(1)}</b> ${dH}</span>
        <span class="dim" style="font-size:11px">GW${pts[0].round}–${pts[pts.length - 1].round}</span></div>
      <div class="pm-price-chart">${svg}<div class="pm-price-ax"><span>£${mn.toFixed(1)}</span><span>£${mx.toFixed(1)}</span></div></div>
      ${tr ? `<div class="pm-stat-l" style="margin-top:8px">Transfer bersih 5 GW terakhir</div><div class="pm-tr">${tr}</div>` : ''}`;
  },

  // ── Foto dengan rantai fallback ──
  _imgErr(img) {
    const list = (img.dataset.fb || '').split('|').filter(Boolean);
    if (list.length) {
      const next = list.shift();
      img.dataset.fb = list.join('|');
      img.classList.toggle('pm-img-shirt', next.includes('/shirts/'));
      img.parentElement?.classList.toggle('is-shirt', next.includes('/shirts/'));
      img.src = next;
      return;
    }
    img.style.display = 'none';
    const fb = img.nextElementSibling;
    if (fb) fb.style.display = 'flex';
  },

  _photoHtml(el, team) {
    const isGK = el.element_type === 1;
    const code = team?.code || 0;
    const urls = [
      `https://resources.premierleague.com/premierleague/photos/players/110x140/p${el.code}.png`,
    ];
    if (code) urls.push(`https://fantasy.premierleague.com/dist/img/shirts/standard/shirt_${code}${isGK ? '_1' : ''}-110.webp`);
    const first = `https://resources.premierleague.com/premierleague25/photos/players/110x140/${el.code}.png`;
    const ini = H.esc(((el.first_name || '')[0] || '') + ((el.second_name || el.web_name || '')[0] || ''));
    return `<div class="pm-photo">
      <img src="${first}" data-fb="${urls.join('|')}" alt="" referrerpolicy="no-referrer" onerror="PlayerModal._imgErr(this)">
      <div class="p-shirt sh-${H.esc(team?.short_name || 'default')}" style="display:none">${ini}</div>
    </div>`;
  },

  // ── Konten sinkron ──
  _html(el, scored) {
    const team = this._team(el.team);
    const pos  = this.POS[el.element_type] || '?';
    const full = H.esc(`${el.first_name || ''} ${el.second_name || ''}`.trim());
    const cc   = +el.cost_change_event || 0;
    const ccH  = cc ? ` <span class="${cc > 0 ? 's-hi' : 's-lo'}" style="font-size:12px">${cc > 0 ? '▲' : '▼'}£${Math.abs(cc / 10).toFixed(1)}</span>` : '';

    // Status / berita
    let news = '';
    if (el.status !== 'a' || el.news) {
      const ch = el.chance_of_playing_next_round;
      let cls = 'pm-news-red';
      if (ch != null) cls = ch >= 75 ? 'pm-news-gold' : ch > 50 ? 'pm-news-orange' : ch === 50 ? 'pm-news-orange' : 'pm-news-red';
      else if (el.status === 'd' || el.status === 'a') cls = 'pm-news-gold';
      const chTxt = ch != null ? ` <b>(${ch}% kemungkinan main)</b>` : '';
      news = `<div class="pm-news ${cls}">⚠ ${H.esc(el.news || 'Status: ' + el.status)}${chTxt}</div>`;
    }

    // Skuad saya
    const mine = Store.myPicks?.picks?.find(x => x.element === el.id);
    const mineH = mine
      ? `<span class="pm-mine">✓ Di skuad saya${mine.is_captain ? ' · C' : mine.is_vice_captain ? ' · VC' : ''}</span>` : '';

    const n  = (v, d = 2) => H.numFmt(v, d);
    const box = (l, v, sub) => `<div class="pm-stat"><div class="pm-stat-v">${v}</div><div class="pm-stat-l">${l}</div>${sub ? `<div class="pm-stat-s">${sub}</div>` : ''}</div>`;
    const stats = [
      box('Poin', el.total_points ?? '–'),
      box('PPG', n(el.points_per_game, 1)),
      box('Form', n(el.form, 1)),
      box('Menit', el.minutes ?? '–', `${el.starts ?? 0} mulai`),
      box('Gol', el.goals_scored ?? 0),
      box('Assist', el.assists ?? 0),
      box('Clean Sheet', el.clean_sheets ?? 0),
      box('Bonus', el.bonus ?? 0, `BPS ${el.bps ?? 0}`),
    ];
    if (pos === 'GK') {
      stats.push(box('Saves', el.saves ?? 0), box('xGC/90', n(el.expected_goals_conceded_per_90)));
    } else {
      stats.push(box('xG/90', n(el.expected_goals_per_90)), box('xA/90', n(el.expected_assists_per_90)));
    }
    stats.push(box('xGI/90', n(el.expected_goal_involvements_per_90)));
    if (pos === 'DEF') stats.push(box('xGC/90', n(el.expected_goals_conceded_per_90)));
    if (pos !== 'GK')  stats.push(box('DefCon/90', n(el.defensive_contribution_per_90)));
    stats.push(box('Kartu', `<span style="color:var(--gold)">${el.yellow_cards ?? 0}</span>/<span style="color:var(--red)">${el.red_cards ?? 0}</span>`, 'kuning/merah'));

    // Model aplikasi
    let model = '';
    if (scored) {
      const opp = scored.isBlank ? '<span style="color:var(--red)">⛔ Blank GW</span>'
        : `${scored.isHome ? '🏠' : '✈'} ${H.esc(scored.opponent || '?')}${scored.isDGW ? ' <span style="color:var(--blue)">(DGW)</span>' : ''}`;
      model = `<div class="pm-sec-title">Model Aplikasi</div>
        <div class="pm-model">
          <div><span class="pm-stat-l">GWScore</span><div class="mono ${H.gwClass(scored.GWScore)}" style="font-size:22px;font-weight:800">${n(scored.GWScore)}</div></div>
          <div><span class="pm-stat-l">Lawan berikut</span><div style="font-size:14px;font-weight:600">${opp}</div></div>
          <div><span class="pm-stat-l">FDR</span><div><span class="pm-fdr ${H.fdrClass(scored.FDR_next)}">${n(scored.FDR_next, 1)}</span></div></div>
        </div>`;
    }

    return `
      <div class="pm-head">
        ${this._photoHtml(el, team)}
        <div class="pm-info">
          <div class="pm-name">${H.esc(el.web_name)}</div>
          <div class="pm-fullname dim">${full}</div>
          <div class="pm-chips">
            ${H.posPill(pos)} ${H.teamTag(team?.short_name)}
            <span class="dim tm-link" style="font-size:12px" ${team ? `data-team="${H.esc(team.short_name)}"` : ''}>${H.esc(team?.name || '')}</span>
          </div>
          <div class="pm-price">£${((el.now_cost || 0) / 10).toFixed(1)}${ccH}
            <span class="dim" style="font-size:12px;margin-left:8px">TSB ${H.pct(el.selected_by_percent)}</span></div>
          ${mineH}
        </div>
      </div>
      ${news}
      <div class="pm-sec-title">Statistik Musim</div>
      <div class="pm-stats">${stats.join('')}</div>
      ${model}
      <div class="pm-sec-title">Form (8 GW terakhir)</div>
      <div id="pm-form">${H.loader('Memuat riwayat…')}</div>
      <div class="pm-sec-title">Harga &amp; Transfer</div>
      <div id="pm-price" class="dim" style="font-size:12px">Memuat…</div>
      <div class="pm-sec-title">Jadwal</div>
      ${this._fixturesHtml(el)}
      ${this._leagueHtml(el)}
      <div class="pm-actions">
        <button class="btn btn-secondary" type="button" onclick="PlayerModal.toTransferSim(${el.id})">🔄 Coba di Transfer Sim</button>
        <button class="btn btn-secondary" type="button" onclick="PlayerModal.compare(${el.id})">⚖ Bandingkan</button>
        <button class="btn btn-secondary" type="button" onclick="Modal.copyLink(this,'#player/${el.id}')">🔗 Salin link</button>
      </div>`;
  },

  _fixturesHtml(el) {
    const fx = Store.fixtures;
    if (!Array.isArray(fx) || !fx.length) return '<div class="dim" style="font-size:12px">Jadwal belum dimuat.</div>';
    const evs = Store.bootstrap?.events || [];
    const nextGW = evs.find(e => e.is_next)?.id ?? ((Store.currentGW || 0) + 1);
    const cells = [];
    for (let gw = nextGW; gw < nextGW + 5 && gw <= 38; gw++) {
      const list = fx.filter(f => f.event === gw && (f.team_h === el.team || f.team_a === el.team));
      let inner;
      if (!list.length) inner = '<span class="pm-fx pm-fx-blank">–</span>';
      else inner = list.map(f => {
        const home = f.team_h === el.team;
        const opp  = this._short(home ? f.team_a : f.team_h);
        const d    = (home ? f.team_h_difficulty : f.team_a_difficulty) || 3;
        return `<span class="pm-fx fdx-${d}" title="FDR ${d}">${H.esc(opp)} <small>${home ? 'H' : 'A'}</small></span>`;
      }).join('');
      cells.push(`<div class="pm-fx-col"><div class="pm-fx-gw">GW${gw}</div>${inner}</div>`);
    }
    return `<div class="pm-fixtures">${cells.join('')}</div>`;
  },

  _leagueHtml(el) {
    const uniq = new Set(Object.values(Store.leaguePicks || {}).filter(Boolean));
    const total = uniq.size;
    if (!total) return '';
    let owned = 0, caps = 0;
    uniq.forEach(pk => {
      const arr = pk.picks || [];
      if (arr.some(x => x.element === el.id)) owned++;
      if (arr.some(x => x.element === el.id && x.is_captain)) caps++;
    });
    return `<div class="pm-sec-title">Liga Mini</div>
      <div class="pm-league">Dimiliki <b>${owned}</b> dari <b>${total}</b> manajer liga (${(owned / total * 100).toFixed(0)}%) · Kapten oleh <b>${caps}</b></div>`;
  },

  // ── Riwayat poin (async, 3 lapis fallback) ──
  async _history(id) {
    // a) element-summary (cache in-memory dulu)
    let sum = Store.playerFixtures[id];
    if (!sum) {
      try {
        const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000));
        sum = await Promise.race([Fetch.playerSummary(id), timeout]);
        if (sum && sum.history) Store.playerFixtures[id] = sum;
      } catch (e) { console.log('[PlayerModal] element-summary gagal:', e.message); sum = null; }
    }
    if (sum?.history?.length) return { rows: sum.history, src: 'api' };

    // b) data/elem-hist.json (besar → dimuat sekali, tanpa Cache localStorage)
    const eh = await this._loadElemHist();
    const hr = eh && (eh[id] || eh[String(id)]);
    if (hr?.length) return { rows: hr, src: 'hist' };

    // c) live-all.json: hanya tp & mn
    const la = Store._liveAllData;
    if (la) {
      const rows = [];
      Object.keys(la).map(Number).sort((a, b) => a - b).forEach(gw => {
        const e = (la[gw] || []).find(x => x.id === id);
        if (e) rows.push({ round: gw, total_points: e.tp, minutes: e.mn, bonus: e.bn });
      });
      if (rows.length) return { rows, src: 'live' };
    }
    return null;
  },

  _loadElemHist() {
    if (Store._elemHist) return Promise.resolve(Store._elemHist);
    if (this._histPromise) return this._histPromise;
    this._histPromise = (async () => {
      const base = CFG.githubDataUrl || Fetch._detectGithubBase();
      if (!base) return null;
      try {
        const r = await fetch(base + 'elem-hist.json', { signal: AbortSignal.timeout(25000) });
        if (!r.ok) return null;
        const d = await r.json();
        Store._elemHist = d;
        return d;
      } catch (e) {
        console.log('[PlayerModal] elem-hist gagal:', e.message);
        return null;
      }
    })().finally(() => { if (!Store._elemHist) this._histPromise = null; });
    return this._histPromise;
  },

  _formHtml(data) {
    if (!data?.rows?.length) return '<div class="dim" style="font-size:12px">Riwayat pertandingan belum tersedia.</div>';
    // Gabungkan baris per GW (DGW = beberapa baris dalam satu round)
    const by = new Map();
    data.rows.forEach(r => {
      const g = by.get(r.round) || { round: r.round, pts: 0, mins: 0, g: 0, a: 0, cs: 0, bn: 0, dc: 0, opps: [], hasX: false };
      g.pts  += +r.total_points || 0;
      g.mins += +r.minutes || 0;
      g.g    += +r.goals_scored || 0;
      g.a    += +r.assists || 0;
      g.cs   += +r.clean_sheets || 0;
      g.bn   += +r.bonus || 0;
      g.dc   += +r.defensive_contribution || 0;
      if (r.opponent_team != null) {
        const sc = (r.team_h_score != null && r.team_a_score != null) ? `${r.team_h_score}-${r.team_a_score}` : '–';
        g.opps.push({ s: this._short(r.opponent_team), h: !!r.was_home, sc });
        g.hasX = true;
      }
      by.set(r.round, g);
    });
    const last = [...by.values()].sort((a, b) => a.round - b.round).slice(-8);
    const maxP = Math.max(6, ...last.map(g => g.pts));
    const full = data.src !== 'live';
    const bars = last.map(g => {
      const h = Math.max(3, Math.round(Math.max(0, g.pts) / maxP * 64));
      const opp = g.opps.length ? g.opps.map(o => `${H.esc(o.s)}${o.h ? 'H' : 'A'}`).join('+') : '';
      return `<div class="pm-bar-col">
        <div class="pm-bar-val ${H.ptsClass(H.histPts(g.round, g.pts, g.mins))}">${H.histPts(g.round, g.pts, g.mins)}</div>
        <div class="pm-bar-track"><div class="pm-bar ${H.ptsClass(g.pts)}" style="height:${h}px"></div></div>
        <div class="pm-bar-gw">${g.round}</div>
        <div class="pm-bar-opp">${opp || '&nbsp;'}</div>
        <div class="pm-bar-min ${g.mins ? '' : 'zero'}">${g.mins}'</div>
      </div>`;
    }).join('');
    const dash = v => (v === 0 || v) ? v : '–';
    const trs = [...last].reverse().map(g => `<tr>
      <td class="c">${g.round}</td>
      <td>${g.opps.length ? g.opps.map(o => `${H.esc(o.s)} <span class="dim">${o.h ? 'H' : 'A'}</span>`).join(' + ') : '–'}</td>
      <td class="c mono">${g.opps.length ? g.opps.map(o => o.sc).join(' · ') : '–'}</td>
      <td class="mono r">${g.mins}</td>
      <td class="mono r">${full ? g.g : '–'}</td><td class="mono r">${full ? g.a : '–'}</td>
      <td class="mono r">${full ? g.cs : '–'}</td><td class="mono r">${dash(g.bn)}</td>
      <td class="mono r">${full ? g.dc : '–'}</td>
      <td class="mono r ${H.ptsClass(g.pts)}" style="font-weight:700">${g.pts}</td>
    </tr>`).join('');
    const srcTxt = { api: 'FPL API', hist: 'snapshot GitHub (elem-hist)', live: 'live-all (hanya poin & menit)' }[data.src];
    return `<div class="pm-bars">${bars}</div>
      <div class="pm-table-wrap"><table class="pm-table">
        <thead><tr><th class="c">GW</th><th>Lawan</th><th class="c">Skor</th><th class="r">Mnt</th><th class="r">G</th><th class="r">A</th><th class="r">CS</th><th class="r">B</th><th class="r">DC</th><th class="r">Poin</th></tr></thead>
        <tbody>${trs}</tbody></table></div>
      <div class="dim" style="font-size:10px;margin-top:4px">Sumber: ${srcTxt}</div>`;
  },

  // ── Bandingkan 2 pemain ──
  _norm: s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(),

  _nextFxChips(el, n = 3) {
    const fx = Store.fixtures;
    if (!Array.isArray(fx) || !fx.length) return '–';
    const evs = Store.bootstrap?.events || [];
    const nextGW = evs.find(e => e.is_next)?.id ?? ((Store.currentGW || 0) + 1);
    const out = [];
    for (let gw = nextGW; gw < nextGW + n && gw <= 38; gw++) {
      const list = fx.filter(f => f.event === gw && (f.team_h === el.team || f.team_a === el.team));
      if (!list.length) { out.push('<span class="pm-fx pm-fx-blank">–</span>'); continue; }
      list.forEach(f => {
        const home = f.team_h === el.team;
        const d = (home ? f.team_h_difficulty : f.team_a_difficulty) || 3;
        out.push(`<span class="pm-fx fdx-${d}">${H.esc(this._short(home ? f.team_a : f.team_h))}<small>${home ? 'H' : 'A'}</small></span>`);
      });
    }
    return `<div class="cmp-fx">${out.join('')}</div>`;
  },

  _cmpItem(a, e) {
    const t = this._short(e.team);
    return `<div class="cmp-item" onclick="PlayerModal.compareWith(${a},${e.id})">
      <span>${H.posPill(this.POS[e.element_type])} <b>${H.esc(e.web_name)}</b> <span class="dim">${H.esc(t)}</span></span>
      <span class="mono dim">£${(e.now_cost / 10).toFixed(1)} · ${e.total_points}p</span></div>`;
  },

  _cmpList(a, q) {
    const els = Store.bootstrap?.elements || [];
    const qq = this._norm(q).trim();
    if (!qq) return '<div class="dim" style="font-size:12px">Ketik nama pemain untuk mencari.</div>';
    const res = els.filter(e => e.id !== a && e.status !== 'u' &&
      this._norm(`${e.web_name} ${e.first_name} ${e.second_name}`).includes(qq))
      .sort((x, y) => y.total_points - x.total_points).slice(0, 8);
    return res.length ? res.map(e => this._cmpItem(a, e)).join('') : '<div class="dim" style="font-size:12px">Tidak ditemukan.</div>';
  },

  _cmpSearch(a, v) {
    const box = document.getElementById('cmp-list');
    if (box) box.innerHTML = this._cmpList(a, v);
  },

  compare(a) {
    a = +a;
    const el = this._el(a);
    if (!el) return;
    this._cur = null;
    Modal.open(this._cmpPickerHtml(el), '#player/' + a);
    const inp = document.getElementById('cmp-q');
    if (inp) { try { inp.focus({ preventScroll: true }); } catch {} }
  },

  _cmpPickerHtml(el) {
    const els = Store.bootstrap?.elements || [];
    const picks = Store.myPicks?.picks || [];
    const mine = picks.map(p => els.find(e => e.id === p.element))
      .filter(e => e && e.id !== el.id && e.element_type === el.element_type);
    const chips = mine.length
      ? `<div class="pm-sec-title">Dari skuad saya (${this.POS[el.element_type]})</div>
         <div class="cmp-chips">${mine.map(e => `<button type="button" class="cmp-chip" onclick="PlayerModal.compareWith(${el.id},${e.id})">${H.esc(e.web_name)}</button>`).join('')}</div>` : '';
    return `<div class="pm-sec-title" style="margin-top:0">Bandingkan ${H.esc(el.web_name)} dengan…</div>
      <input id="cmp-q" class="cmp-input" type="search" placeholder="Cari nama pemain…" autocomplete="off"
        oninput="PlayerModal._cmpSearch(${el.id},this.value)">
      <div id="cmp-list" class="cmp-list">${this._cmpList(el.id, '')}</div>
      ${chips}
      <div class="pm-actions"><button class="btn btn-secondary" type="button" onclick="PlayerModal.open(${el.id})">← Kembali ke ${H.esc(el.web_name)}</button></div>`;
  },

  async compareWith(a, b) {
    a = +a; b = +b;
    const ea = this._el(a), eb = this._el(b);
    if (!ea || !eb) return;
    this._cur = null;
    const tok = this._cmpTok = (this._cmpTok || 0) + 1;
    Modal.open(this._cmpHtml(ea, eb), '#player/' + a);
    const fill = async (id, boxId) => {
      let d = null;
      try { d = await this._history(id); } catch {}
      if (this._cmpTok !== tok || !Modal.isOpen()) return;
      const box = document.getElementById(boxId);
      if (box) box.innerHTML = this._lastPtsHtml(d);
    };
    await Promise.all([fill(a, 'cmp-last-a'), fill(b, 'cmp-last-b')]);
  },

  _lastPtsHtml(data) {
    if (!data?.rows?.length) return '–';
    const by = new Map();
    data.rows.forEach(r => {
      const g = by.get(r.round) || { pts: 0, mins: 0 };
      g.pts += +r.total_points || 0; g.mins += +r.minutes || 0;
      by.set(r.round, g);
    });
    const last = [...by.entries()].sort((x, y) => x[0] - y[0]).slice(-5);
    return `<div class="cmp-last">${last.map(([gw, g]) => { const v = H.histPts(gw, g.pts, g.mins); return `<span class="mono ${H.ptsClass(v)}">${v}</span>`; }).join('')}</div>`;
  },

  _cmpHtml(ea, eb) {
    const sc = id => (Store.scoredPlayers || []).find(p => p.id === id) || (Store.players || []).find(p => p.id === id);
    const n = v => +v || 0;
    const fx = (v, d = 2) => H.numFmt(v, d);
    const isDG = e => e.element_type <= 2;
    const rows = [
      { l: 'Harga', f: e => '£' + (e.now_cost / 10).toFixed(1) },
      { l: 'TSB', f: e => H.pct(e.selected_by_percent) },
      { l: 'Poin', v: e => n(e.total_points), d: 0, hi: 1 },
      { l: 'PPG', v: e => n(e.points_per_game), d: 1, hi: 1 },
      { l: 'Form', v: e => n(e.form), d: 1, hi: 1 },
      { l: 'Menit', v: e => n(e.minutes), d: 0, hi: 1 },
      { l: 'Gol', v: e => n(e.goals_scored), d: 0, hi: 1 },
      { l: 'Assist', v: e => n(e.assists), d: 0, hi: 1 },
      { l: 'CS', v: e => n(e.clean_sheets), d: 0, hi: 1 },
      { l: 'Bonus', v: e => n(e.bonus), d: 0, hi: 1 },
      { l: 'xG/90', v: e => n(e.expected_goals_per_90), hi: 1 },
      { l: 'xA/90', v: e => n(e.expected_assists_per_90), hi: 1 },
      { l: 'xGI/90', v: e => n(e.expected_goal_involvements_per_90), hi: 1 },
      { l: 'DefCon/90', v: e => n(e.defensive_contribution_per_90), hi: 1 },
      { l: 'xGC/90', v: e => n(e.expected_goals_conceded_per_90), lo: 1, only: isDG },
      { l: 'GWScore', v: e => { const s = sc(e.id); return s ? n(s.GWScore) : null; }, hi: 1 },
    ];
    const cell = (r, e, other) => {
      if (r.only && !r.only(e)) return '–';
      if (r.f) return r.f(e);
      const v = r.v(e);
      if (v == null) return '–';
      return fx(v, r.d ?? 2);
    };
    const trs = rows.map(r => {
      let ca = '', cb = '';
      if (r.v && (!r.only || (r.only(ea) && r.only(eb)))) {
        const va = r.v(ea), vb = r.v(eb);
        if (va != null && vb != null && Math.abs(va - vb) > 1e-9) {
          const aWins = r.lo ? va < vb : va > vb;
          if (aWins) ca = ' cmp-best'; else cb = ' cmp-best';
        }
      }
      return `<tr><td class="mono${ca}">${cell(r, ea)}</td><td class="cmp-l">${r.l}</td><td class="mono${cb}">${cell(r, eb)}</td></tr>`;
    }).join('');
    const head = e => {
      const t = this._team(e.team);
      return `<div class="cmp-ph">${this._photoHtml(e, t)}</div>
        <div class="cmp-nm"><span class="pl-link" data-pid="${e.id}">${H.esc(e.web_name)}</span></div>
        <div>${H.posPill(this.POS[e.element_type])} ${H.teamTag(t?.short_name)}</div>`;
    };
    return `<div class="pm-sec-title" style="margin-top:0">Perbandingan</div>
      <table class="cmp-table">
        <thead><tr><th>${head(ea)}</th><th></th><th>${head(eb)}</th></tr></thead>
        <tbody>${trs}
          <tr><td>${this._nextFxChips(ea)}</td><td class="cmp-l">3 laga</td><td>${this._nextFxChips(eb)}</td></tr>
          <tr><td id="cmp-last-a"><span class="dim">…</span></td><td class="cmp-l">5 GW</td><td id="cmp-last-b"><span class="dim">…</span></td></tr>
        </tbody></table>
      <div class="pm-actions">
        <button class="btn btn-secondary" type="button" onclick="PlayerModal.compare(${ea.id})">↔ Ganti pemain B</button>
        <button class="btn btn-secondary" type="button" onclick="PlayerModal.open(${ea.id})">← Kembali ke ${H.esc(ea.web_name)}</button>
      </div>`;
  },

  toTransferSim(id) {
    Modal.close();
    Store.subtab['other'] = 'transfersim';
    Nav.goTab('other');
  },
};
// ═══════════════════════════════════════════════════════
// 6c. TEAM MODAL
// ═══════════════════════════════════════════════════════
const TeamModal = {
  POS: ['', 'GK', 'DEF', 'MID', 'FWD'],

  _find(k) {
    const ts = Store.bootstrap?.teams || [];
    return typeof k === 'number' || /^\d+$/.test(String(k))
      ? ts.find(t => t.id === +k) || null
      : ts.find(t => t.short_name === String(k).toUpperCase()) || null;
  },

  open(k) {
    const team = this._find(k);
    if (!team) { Modal.open(H.info('Data tim belum dimuat.')); return; }
    PlayerModal._cur = null;
    Modal.open(this._html(team), '#team/' + team.short_name);
  },

  _badgeErr(img) {
    if (!img.dataset.fb) { img.dataset.fb = '1'; img.src = img.dataset.alt; return; }
    img.style.display = 'none';
    const fb = img.nextElementSibling;
    if (fb) fb.style.display = 'flex';
  },

  _badgeHtml(team) {
    const s = H.esc(team.short_name);
    return `<div class="pm-photo tm-badge">
      <img src="https://resources.premierleague.com/premierleague25/badges-alt/${team.code}.svg"
        data-alt="https://resources.premierleague.com/premierleague/badges/70/t${team.code}.png"
        alt="" referrerpolicy="no-referrer" onerror="TeamModal._badgeErr(this)">
      <div class="p-shirt sh-${s}" style="display:none">${s}</div>
    </div>`;
  },

  _res: r => `<span class="tm-res tm-${r.toLowerCase()}">${r}</span>`,

  _html(team) {
    const bs = Store.bootstrap, fixtures = Store.fixtures || [];
    const short = H.esc(team.short_name);
    const tm = id => bs.teams.find(t => t.id === id);

    // Klasemen
    let table = [];
    try { table = Process.eplFromFixtures(bs, fixtures); } catch {}
    const idx = table.findIndex(r => r.id === team.id);
    const row = idx >= 0 ? table[idx] : null;
    const formChips = row && row.form ? row.form.split('').map(this._res).join('') : '<span class="dim">–</span>';
    const stat = row
      ? `<div class="tm-stats">
          <div class="pm-stat"><div class="pm-stat-v">${idx + 1}</div><div class="pm-stat-l">Posisi</div></div>
          <div class="pm-stat"><div class="pm-stat-v">${row.pts}</div><div class="pm-stat-l">Poin</div></div>
          <div class="pm-stat"><div class="pm-stat-v">${row.w}-${row.d}-${row.l}</div><div class="pm-stat-l">W-D-L</div></div>
          <div class="pm-stat"><div class="pm-stat-v">${row.gf}-${row.ga}</div><div class="pm-stat-l">GF-GA (${row.gd > 0 ? '+' : ''}${row.gd})</div></div>
        </div>` : '';

    // Jadwal 6 GW ke depan + FDR model aplikasi
    let fc = null;
    try { fc = Process.fdrCalc(bs, fixtures); } catch {}
    const evs = bs.events || [];
    const nextGW = evs.find(e => e.is_next)?.id ?? ((Store.currentGW || 0) + 1);
    const cols = [];
    for (let gw = nextGW; gw < nextGW + 6 && gw <= 38; gw++) {
      const list = fixtures.filter(f => f.event === gw && (f.team_h === team.id || f.team_a === team.id));
      let inner;
      if (!list.length) inner = '<span class="pm-fx pm-fx-blank">–</span>';
      else inner = list.map(f => {
        const home = f.team_h === team.id;
        const opp = tm(home ? f.team_a : f.team_h);
        const d = (home ? f.team_h_difficulty : f.team_a_difficulty) || 3;
        let sub = '';
        if (fc && opp) {
          const a = fc.fdrAtk(opp, home, 1), df = fc.fdrDef(opp, home, 1);
          sub = `<span class="tm-fdr ${H.fdrClass(a)}" title="Serang">${a.toFixed(1)}</span><span class="tm-fdr ${H.fdrClass(df)}" title="Bertahan">${df.toFixed(1)}</span>`;
        }
        return `<div class="tm-fx"><span class="pm-fx fdx-${d} tm-link" ${opp ? `data-team="${H.esc(opp.short_name)}"` : ''}>${H.esc(opp?.short_name || '?')} <small>${home ? 'H' : 'A'}</small></span>${sub}</div>`;
      }).join('');
      cols.push(`<div class="pm-fx-col"><div class="pm-fx-gw">GW${gw}</div>${inner}</div>`);
    }
    const fxHtml = `<div class="tm-fx-wrap">
        <div class="pm-fixtures">${cols.join('')}</div></div>
      <div class="dim" style="font-size:10px;margin-top:4px">Chip warna = FDR resmi FPL · dua angka kecil = FDR model aplikasi (atas: Serang, bawah: Bertahan)</div>`;

    // Hasil 5 terakhir
    const done = fixtures.filter(f => f.finished && f.team_h_score != null && (f.team_h === team.id || f.team_a === team.id))
      .sort((a, b) => (a.event - b.event) || String(a.kickoff_time || '').localeCompare(String(b.kickoff_time || ''))).slice(-5).reverse();
    const resHtml = done.length ? `<div class="pm-table-wrap"><table class="pm-table"><tbody>${done.map(f => {
      const home = f.team_h === team.id;
      const my = home ? f.team_h_score : f.team_a_score, op = home ? f.team_a_score : f.team_h_score;
      const r = my > op ? 'W' : my < op ? 'L' : 'D';
      const o = tm(home ? f.team_a : f.team_h);
      return `<tr><td class="c dim">GW${f.event}</td><td>${this._res(r)}</td>
        <td><span class="tm-link" ${o ? `data-team="${H.esc(o.short_name)}"` : ''}>${H.esc(o?.name || '?')}</span> <span class="dim">${home ? 'H' : 'A'}</span></td>
        <td class="mono r"><b>${my}-${op}</b></td></tr>`;
    }).join('')}</tbody></table></div>` : '<div class="dim" style="font-size:12px">Belum ada laga selesai.</div>';

    // Pemain kunci
    const mine = (bs.elements || []).filter(e => e.team === team.id && e.status !== 'u');
    const key = mine.slice().sort((a, b) => b.total_points - a.total_points).slice(0, 6);
    const keyHtml = key.length ? `<div class="pm-table-wrap"><table class="pm-table">
      <thead><tr><th>Pemain</th><th class="c">Pos</th><th class="r">£</th><th class="r">Poin</th><th class="r">Form</th><th class="r">xGI/90</th><th class="r">TSB</th></tr></thead>
      <tbody>${key.map(e => `<tr>
        <td><span class="pl-link" data-pid="${e.id}">${H.esc(e.web_name)}</span></td>
        <td class="c">${H.posPill(this.POS[e.element_type])}</td>
        <td class="mono r">${(e.now_cost / 10).toFixed(1)}</td>
        <td class="mono r"><b>${e.total_points}</b></td>
        <td class="mono r">${H.numFmt(e.form, 1)}</td>
        <td class="mono r">${H.numFmt(e.expected_goal_involvements_per_90)}</td>
        <td class="mono r">${H.pct(e.selected_by_percent)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="dim" style="font-size:12px">Tidak ada data pemain.</div>';

    // Skuad saya
    let squad = '';
    const picks = Store.myPicks?.picks;
    if (picks && picks.length) {
      const mp = picks.map(p => mine.find(e => e.id === p.element) || (bs.elements || []).find(e => e.id === p.element && e.team === team.id)).filter(Boolean);
      const left = Math.max(0, 3 - mp.length);
      squad = `<div class="pm-sec-title">Skuad Saya</div>
        <div class="pm-league">${mp.length
          ? mp.map(e => `<span class="pl-link" data-pid="${e.id}">${H.esc(e.web_name)}</span> ${H.posPill(this.POS[e.element_type])}`).join(' &nbsp; ')
          : '<span class="dim">Belum ada pemain dari tim ini.</span>'}
          <div style="margin-top:6px">Sisa kuota: <b>${left}/3</b></div></div>`;
    }

    return `
      <div class="pm-head">
        ${this._badgeHtml(team)}
        <div class="pm-info">
          <div class="pm-name">${H.esc(team.name)}</div>
          <div class="pm-fullname dim">${short}</div>
          <div class="tm-form">${formChips}</div>
        </div>
      </div>
      ${stat}
      <div class="pm-sec-title">Jadwal 6 GW ke Depan</div>
      ${fxHtml}
      <div class="pm-sec-title">Hasil 5 Terakhir</div>
      ${resHtml}
      <div class="pm-sec-title">Pemain Kunci</div>
      ${keyHtml}
      ${squad}
      <div class="pm-actions">
        <button class="btn btn-secondary" type="button" onclick="TeamModal.toFdr()">🔍 Lihat di FDR</button>
        <button class="btn btn-secondary" type="button" onclick="Modal.copyLink(this,'#team/${short}')">🔗 Salin link</button>
      </div>`;
  },

  toFdr() {
    Modal.close();
    Nav.goTab('fdr');
  },
};

// Popup tim peserta liga (manajer) — dibuka dari nama tim di tab League (data-entry).
const ManagerModal = {
  POS: ['', 'GK', 'DEF', 'MID', 'FWD'],
  _cur: null,       // entryId yang sedang tampil
  _pending: null,   // entryId dari hash #manager/ID sebelum data liga selesai dimuat

  _hist(id) {
    const h = Store.managerHistory[id] || Store.managerHistory[String(id)];
    return { events: h?.current || (Array.isArray(h) ? h : []), chips: h?.chips || [] };
  },

  // Urutan liga sama dengan Rekap: total poin (history) → transfer non-WC/FH lebih sedikit.
  _table() {
    const base = Store.leagueData ? Process.processLeague(Store.leagueData) : (Store.leagueManagers || []);
    const rows = base.map(e => {
      const { events, chips } = this._hist(e.entryId);
      const wcfh = new Set(chips.filter(c => /wildcard|freehit|free_hit/i.test(c.name || '')).map(c => +c.event));
      const last = events.reduce((a, b) => (+b.event > +(a?.event || 0) ? b : a), null);
      const trans = events.reduce((s, ev) => s + (wcfh.has(+ev.event) ? 0 : (+ev.event_transfers || 0)), 0);
      return { ...e, total: last?.total_points != null ? +last.total_points : (e.total || 0), _trans: trans };
    });
    const hasHist = Object.keys(Store.managerHistory || {}).length > 0;
    if (hasHist) rows.sort((a, b) => (b.total - a.total) || (a._trans - b._trans));
    rows.forEach((r, i) => { r._pos = hasHist ? i + 1 : r.rank; });
    return rows;
  },

  open(id) {
    id = +id;
    if (!id) return;
    const table = this._table();
    const me = table.find(r => +r.entryId === id);
    PlayerModal._cur = null;
    if (!me) {
      this._pending = id;
      this._cur = null;
      Modal.open(H.info(Store.leagueData ? 'Manajer tidak ada di liga yang dipilih.' : 'Data liga sedang dimuat…'), '#manager/' + id);
      return;
    }
    this._pending = null;
    this._cur = id;
    Modal.open(this._html(me, table), '#manager/' + id);
  },

  // Dipanggil setelah data liga (history/picks/transfer) masuk: perbarui isi bila sedang tampil.
  refresh() {
    if (!Modal.isOpen()) { this._pending = null; return; }
    const id = this._pending || this._cur;
    if (id && (location.hash === '#manager/' + id)) this.open(id);
  },

  _chipNm: n => H.chipEmoji(n) || n,

  _pitch(pk) {
    const bs = Store.bootstrap;
    const live = {};
    if (Store.liveEvent?.elements && (!Store.currentGW || pk.entry_history?.event === Store.currentGW))
      Store.liveEvent.elements.forEach(e => { live[e.id] = e.stats; });
    const gwOf = pk.entry_history?.event || Store.currentGW;
    const chip = (pick) => {
      const el = bs.elements.find(e => e.id === pick.element);
      if (!el) return '';
      const team = bs.teams.find(t => t.id === el.team);
      const p = { id: el.id, Position: this.POS[el.element_type], Team: team?.short_name || '', TeamCode: team?.code || 0 };
      const badge = pick.is_captain ? '<div class="p-cap-badge cap-badge">C</div>' : pick.is_vice_captain ? '<div class="p-cap-badge vc-badge">V</div>' : '';
      const st = live[el.id];
      const pts = H.gwPts(el.id, st?.total_points, st?.minutes, pick.multiplier || 1, gwOf);
      const ptsHtml = pts == null || pts === '' ? '' : `<div class="p-chip-pts ${H.ptsClass(pts)}">${pts}</div>`;
      const d = el.status && el.status !== 'a' ? ' doubt' : '';
      return `<div class="player-chip${pick.is_captain ? ' is-cap' : pick.is_vice_captain ? ' is-vc' : ''}${d}" data-pid="${el.id}" title="${H.esc(el.web_name)} (${H.esc(p.Team)}) · £${(el.now_cost / 10).toFixed(1)}">
        ${H.pitchPhoto(p, badge)}
        <div class="pc-plate">
          <div class="p-chip-name">${H.esc(el.web_name)}</div>
          <div class="pc-meta"><span class="p-chip-fixture">${H.esc(p.Team)} · £${(el.now_cost / 10).toFixed(1)}</span></div>
        </div>
        ${ptsHtml}
      </div>`;
    };
    const picks = pk.picks.slice().sort((a, b) => a.position - b.position);
    const xi = picks.filter(p => p.position <= 11), bench = picks.filter(p => p.position > 11);
    const row = t => xi.filter(p => p.element_type === t).map(chip).join('');
    return `<div class="pitch mm-pitch">
        <div class="pitch-inner">
          <div class="pitch-row">${row(4)}</div>
          <div class="pitch-row">${row(3)}</div>
          <div class="pitch-row">${row(2)}</div>
          <div class="pitch-row">${row(1)}</div>
          <div class="pitch-row pitch-bench">${bench.map(chip).join('')}</div>
        </div>
      </div>`;
  },

  _html(m, table) {
    const bs = Store.bootstrap;
    const id = +m.entryId;
    const { events, chips } = this._hist(id);
    const evs = events.slice().sort((a, b) => a.event - b.event);
    const last = evs[evs.length - 1];
    const leader = table[0];
    const gap = leader && +leader.entryId !== id ? m.total - leader.total : null;
    const isMe = CFG.myTeamName && m.entryName.toLowerCase().includes(CFG.myTeamName.toLowerCase());

    // Rata-rata poin liga per GW (untuk kolom "vs Liga")
    const avg = {};
    table.forEach(r => this._hist(r.entryId).events.forEach(ev => {
      const k = +ev.event; (avg[k] = avg[k] || []).push((+ev.points || 0) - (+ev.event_transfers_cost || 0));
    }));
    const avgOf = gw => avg[gw]?.length ? avg[gw].reduce((s, v) => s + v, 0) / avg[gw].length : null;

    const hits = evs.reduce((s, ev) => s + (+ev.event_transfers_cost || 0), 0);
    const benchPts = evs.reduce((s, ev) => s + (+ev.points_on_bench || 0), 0);
    const best = evs.length ? evs.reduce((a, b) => (+b.points > +a.points ? b : a)) : null;

    const stat = (v, l, s = '') => `<div class="pm-stat"><div class="pm-stat-v">${v}</div><div class="pm-stat-l">${l}</div>${s ? `<div class="pm-stat-s">${s}</div>` : ''}</div>`;
    const stats = `<div class="pm-stats">
        ${stat('#' + m._pos, 'Posisi Liga', `dari ${table.length}`)}
        ${stat(m.total, 'Total Poin', gap != null ? `${gap} dari #1` : 'pemimpin')}
        ${stat(m.eventTotal ?? last?.points ?? '–', 'Poin GW', last ? 'GW' + last.event : '')}
        ${stat(last?.overall_rank ? (+last.overall_rank).toLocaleString('id-ID') : '–', 'Overall Rank')}
        ${stat(last?.value ? '£' + (last.value / 10).toFixed(1) : '–', 'Nilai Tim', last?.bank != null ? `bank £${(last.bank / 10).toFixed(1)}` : '')}
        ${stat(m._trans ?? '–', 'Transfer', hits ? `hit −${hits}` : 'tanpa hit')}
        ${stat(benchPts, 'Poin Bangku', 'total musim')}
        ${stat(best ? best.points : '–', 'GW Terbaik', best ? 'GW' + best.event : '')}
      </div>`;

    // Chip
    const chipHtml = chips.length
      ? chips.slice().sort((a, b) => a.event - b.event).map(c => `<span class="mm-chip">${this._chipNm(c.name)} <b>GW${c.event}</b></span>`).join('')
      : '<span class="dim">Belum memakai chip.</span>';

    // Skuad GW terakhir
    const pk = Store.leaguePicks[id] || Store.leaguePicks[String(id)];
    let squad = '<div class="dim" style="font-size:12px">Skuad belum dimuat.</div>';
    if (pk?.picks?.length && bs?.elements) {
      const gw = pk.entry_history?.event;
      const ac = pk.active_chip ? ` · chip aktif: <b>${this._chipNm(pk.active_chip)}</b>` : '';
      let overlap = '';
      const mine = Store.myPicks?.picks;
      if (mine?.length && !isMe) {
        const set = new Set(mine.map(p => p.element));
        const same = pk.picks.filter(p => set.has(p.element)).length;
        overlap = ` · sama dengan skuad saya: <b>${same}/15</b>`;
      }
      squad = `<div class="dim" style="font-size:11px;margin-bottom:6px">${gw ? 'GW' + gw : ''}${pk.entry_history?.points != null ? ` · ${pk.entry_history.points} poin` : ''}${ac}${overlap}</div>${this._pitch(pk)}`;
    }

    // Riwayat 8 GW terakhir
    const recent = evs.slice(-8).reverse();
    const histHtml = recent.length ? `<div class="pm-table-wrap"><table class="pm-table">
      <thead><tr><th>GW</th><th class="r">Poin</th><th class="r">vs Liga</th><th class="r">Total</th><th class="r">Pos</th><th class="r">OR</th><th class="r">TF</th><th class="r">Bangku</th></tr></thead>
      <tbody>${recent.map(ev => {
        const net = (+ev.points || 0) - (+ev.event_transfers_cost || 0);
        const a = avgOf(+ev.event);
        const dv = a == null ? null : net - a;
        const pos = this._posAt(table, id, +ev.event);
        const chipUsed = chips.find(c => +c.event === +ev.event);
        return `<tr>
          <td class="dim">GW${ev.event}${chipUsed ? ' <span title="' + H.esc(chipUsed.name) + '">' + this._chipNm(chipUsed.name).split(' ')[0] + '</span>' : ''}</td>
          <td class="mono r"><b>${ev.points}</b>${+ev.event_transfers_cost ? ` <span style="color:var(--red)">−${ev.event_transfers_cost}</span>` : ''}</td>
          <td class="mono r" style="color:${dv == null ? 'var(--text3)' : dv >= 0 ? 'var(--green)' : 'var(--red)'}">${dv == null ? '–' : (dv >= 0 ? '+' : '') + dv.toFixed(1)}</td>
          <td class="mono r">${ev.total_points}</td>
          <td class="mono r">${pos ? '#' + pos : '–'}</td>
          <td class="mono r dim">${ev.overall_rank ? (+ev.overall_rank).toLocaleString('id-ID') : '–'}</td>
          <td class="mono r">${ev.event_transfers ?? 0}</td>
          <td class="mono r dim">${ev.points_on_bench ?? 0}</td></tr>`;
      }).join('')}</tbody></table></div>
      <div class="dim" style="font-size:10px;margin-top:4px">vs Liga = poin bersih (setelah hit) dikurangi rata-rata peserta liga di GW itu · Pos = posisi di liga setelah GW itu</div>`
      : '<div class="dim" style="font-size:12px">Riwayat belum dimuat.</div>';

    // Transfer terakhir
    const tr = (Store.managerTransfers[id] || Store.managerTransfers[String(id)] || []).slice()
      .sort((a, b) => (b.event - a.event) || String(b.time || '').localeCompare(String(a.time || ''))).slice(0, 8);
    const nm = eid => { const e = bs?.elements?.find(x => x.id === eid); return e ? `<span class="pl-link" data-pid="${e.id}">${H.esc(e.web_name)}</span>` : '#' + eid; };
    const trHtml = tr.length ? `<div class="pm-table-wrap"><table class="pm-table">
      <thead><tr><th>GW</th><th>Keluar</th><th></th><th>Masuk</th></tr></thead>
      <tbody>${tr.map(t => `<tr><td class="dim">GW${t.event}</td>
        <td style="color:var(--red)">${nm(t.element_out)} <span class="dim mono">£${(t.element_out_cost / 10).toFixed(1)}</span></td>
        <td class="dim">→</td>
        <td style="color:var(--green)">${nm(t.element_in)} <span class="dim mono">£${(t.element_in_cost / 10).toFixed(1)}</span></td></tr>`).join('')}</tbody></table></div>`
      : '<div class="dim" style="font-size:12px">Belum ada data transfer.</div>';

    const gwLink = last ? `event/${last.event}` : 'history';
    return `
      <div class="pm-head">
        <div class="mm-rank${m._pos <= 3 ? ' r' + m._pos : ''}"><small>Posisi</small>#${m._pos}</div>
        <div class="pm-info">
          <div class="pm-name">${H.esc(m.entryName)}${isMe ? ' <span class="pm-mine">Tim saya</span>' : ''}</div>
          <div class="pm-fullname dim">${H.esc(m.playerName || '')}${m.playerName ? ' · ' : ''}ID ${id}</div>
          <div class="pm-chips">${chipHtml}</div>
        </div>
      </div>
      ${stats}
      <div class="pm-sec-title">Skuad</div>
      ${squad}
      <div class="pm-sec-title">Riwayat 8 GW Terakhir</div>
      ${histHtml}
      <div class="pm-sec-title">Transfer Terakhir</div>
      ${trHtml}
      <div class="pm-actions">
        <a class="btn btn-secondary" href="https://fantasy.premierleague.com/entry/${id}/${gwLink}" target="_blank" rel="noopener">↗ Buka di FPL</a>
        <button class="btn btn-secondary" type="button" onclick="Modal.copyLink(this,'#manager/${id}')">🔗 Salin link</button>
      </div>`;
  },

  // Posisi manajer di liga setelah GW tertentu (memakai leagueMatrix bila ada).
  _posAt(table, id, gw) {
    const mx = Store.leagueMatrix;
    if (mx?.gwLabels?.length) {
      const i = mx.gwLabels.indexOf(gw);
      const s = mx.series?.find(x => +x.entryId === id);
      if (i >= 0 && s?.ranks?.[i] != null) return s.ranks[i];
    }
    return null;
  },
};

Modal.init();

// ═══════════════════════════════════════════════════════
// 7. RENDERERS
// ═══════════════════════════════════════════════════════
const Render = {
  panel(tab, subtab) {
    const el = document.getElementById(`content-${tab}`);
    if (!el) return;
    const map = {
      lineup:  { gwrec:this.lineupRec, gweval:this.lineupEval, xpts:this.lineupXpts, gwscoring:this.lineupScoring, wlineup:this.lineupWLineup, optimize:this.lineupOptimize, knapsack:this.lineupKnapsack, backtest:this.backtestReport },
      scout:   { sscoring:this.scoutScoring, srec:this.scoutRec, swt:this.scoutWeight, soptimize:this.scoutOptimize, price:this.pricePredictor, diff:this.differentialFinder, captain:this.captainSimulator },
      fdr:     { 'fdr-def':()=>this.fdrMatrix('def'), 'fdr-atk':()=>this.fdrMatrix('atk'),
                 'fdr-ovr':()=>this.fdrMatrix('ovr'), fdrinfo:this.fdrInfo, season:this.seasonPlanner, dgwplan:this.dgwPlanner },
      epl:     { table:this.epl, results:this.eplResults },
      league:  { rekap:this.leagueRekap, charts:this.leagueCharts, transfer:this.leagueTransfer, h2h:this.headToHead },
      other:   { mysquad:this.otherSquad, myformation:this.myFormation, transfersim:this.transferSim, planner:this.transferPlanner, chiprec:this.otherChip, setforget:this.setAndForget },
      settings:{ null:this.settings },
    };
    if (!Store.players.length && tab!=='settings') {
      el.innerHTML = H.loader('Menunggu data FPL…'); return;
    }
    const fn = map[tab]?.[subtab||'null'];
    let html = fn ? fn.call(this) : H.info('Pilih sub-tab');
    // Show ID notification if not set (except settings page)
    if (!CFG.myTeamId && tab !== 'settings') {
      html = `<div class="id-banner" onclick="Nav.goTab('settings')">
        <span class="id-banner-icon">👤</span>
        <div><b>FPL Team ID belum dimasukkan.</b> Beberapa fitur (My Squad, Transfer Analysis, Liga) membutuhkan Team ID Anda.
        <span class="id-banner-link">Klik di sini untuk ke Settings →</span></div>
      </div>` + html;
    }
    el.innerHTML = html;
    if (tab==='league'&&subtab==='charts') setTimeout(()=>Charts.buildAll(),50);
    // Post-render hooks
    if (tab==='lineup'&&subtab==='wlineup') setTimeout(()=>UI.updateWeightTotals('gwt'),10);
    if (tab==='scout'&&subtab==='swt') setTimeout(()=>UI.updateWeightTotals('scwt'),10);
    if (tab==='settings') setTimeout(()=>{
      UI.updateCacheStats();UI.renderCacheEndpointList();
      // Auto-lookup team name if ID is set but name not yet detected
      if (CFG.myTeamId && !Store.myManagerInfo?.name) UI.lookupTeamId(CFG.myTeamId);
    },10);
  },

  // ── WLineUp ────────────────────────────────────────────
  lineupWLineup() {
    let html = H.modelBadge() + (Store.usingXpts ? H.info('Bobot di bawah baru berpengaruh bila model skor diganti ke bobot.') : '') + this._criteriaWeightPanel('gw', Store.gwWeights, 'GW Scoring Weights — WLineUp',
      'Edit bobot kemudian klik <b>Apply</b>. Tambahkan kriteria dari katalog di bawah.');

    // Show adaptive weights comparison when in backtest mode
    const gw = Store.targetGW;
    const isPast = gw > 0 && gw <= Store.currentGW;
    const adaptW = Store._activeBacktestWeights;

    if (isPast && adaptW) {
      const pos = ['GK','DEF','MID','FWD'];
      const adaptKeys = Object.keys(adaptW).filter(k => pos.some(p => (adaptW[k]?.[p]||0) > 0.005));

      const compRows = adaptKeys.map(key => {
        const cr = CRITERIA_MAP[key];
        const label = cr?.label || key;
        const userW = Store.gwWeights[key];
        const cells = pos.map(p => {
          const aVal = ((adaptW[key]?.[p]||0)*100).toFixed(0);
          const uVal = userW ? ((userW[p]||0)*100).toFixed(0) : '–';
          const diff = userW ? +aVal - +uVal : 0;
          const cls = diff > 5 ? 's-hi' : diff < -5 ? 's-lo' : '';
          return `<td class="mono c">${uVal}</td><td class="mono c ${cls}" style="font-weight:700">${aVal}</td>`;
        }).join('');
        return `<tr><td>${label}</td>${cells}</tr>`;
      }).join('');

      const compHead = pos.map(p =>
        `<th class="c" style="font-size:9px">Anda</th><th class="c" style="font-size:9px;color:var(--green)">${p}</th>`
      ).join('');

      html += `
        <div class="section-title" style="margin-top:24px">📊 Perbandingan Bobot — GW${gw} Adaptive vs Manual</div>
        <div class="info-box">
          <b>Mode Backtest aktif.</b> Rekomendasi GW${gw} saat ini menggunakan <b style="color:var(--green)">adaptive weights</b> (dihitung dari korelasi hasil GW${gw-1}).
          <br>Kolom hijau = bobot adaptive yang digunakan. Kolom putih = bobot manual Anda.
        </div>
        <div class="table-wrap" style="max-width:800px">
          <table class="weight-table">
            <thead>
              <tr><th rowspan="2">Kriteria</th>${pos.map(p => `<th colspan="2" class="c" style="border-bottom:1px solid var(--border2)">${p}</th>`).join('')}</tr>
              <tr>${pos.map(() => '<th class="c" style="font-size:9px">Manual</th><th class="c" style="font-size:9px;color:var(--green)">Adapt</th>').join('')}</tr>
            </thead>
            <tbody>${compRows}</tbody>
          </table>
        </div>
        <div class="btn-row">
          <button class="btn btn-primary" onclick="UI.applyAdaptiveAsManual()">✓ Salin Adaptive → Manual</button>
          <button class="btn btn-secondary" onclick="Store.targetGW=0;UI.changeTargetGW(0)">↩ Kembali ke GW Aktif</button>
        </div>`;
    }

    return html;
  },

  // ── LP Best XV ─────────────────────────────────────────
  lineupKnapsack() {
    if (!Store.scoredPlayers?.length) return H.error('Data belum siap.');

    const mi = Store.myManagerInfo;
    const bank = mi?.last_deadline_bank ? mi.last_deadline_bank / 10 : 0;
    const teamValue = mi?.last_deadline_total_value ? mi.last_deadline_total_value / 10 : 100;
    const totalBudget = teamValue + bank;
    const maxPT = +document.getElementById('max-per-team')?.value || CFG.maxPerTeam;

    const result = Process.lpSquad(Store.scoredPlayers, totalBudget, maxPT);
    if (!result) return H.error('Tidak dapat menemukan squad optimal. Pastikan cukup pemain eligible.');

    const { squad, starters, bench, formation, cap, vc, totalPrice, totalScore, xiScore, remaining, histFeatures, lpObjective } = result;
    const hasHist = histFeatures && Object.keys(histFeatures).length > 0;

    const playerRow = (p, i, isBench) => {
      const h = hasHist ? (histFeatures[p.id] || {}) : {};
      const isCap = !isBench && cap && p.id === cap.id;
      const isVC  = !isBench && vc  && p.id === vc.id;
      const badge = isCap ? ' <span class="cap-tag">⭐ C</span>' : isVC ? ' <span class="cap-tag" style="color:var(--blue)">🌟 V</span>' : '';
      const trendStr = h.trend != null ? (h.trend > 0.1 ? `<span style="color:var(--green)">▲${h.trend.toFixed(1)}</span>` : h.trend < -0.1 ? `<span style="color:var(--red)">▼${Math.abs(h.trend).toFixed(1)}</span>` : '<span class="dim">–</span>') : '<span class="dim">–</span>';
      const consStr  = h.consistency != null ? `${(h.consistency * 100).toFixed(0)}%` : '–';
      const avgStr   = h.avgPts != null ? h.avgPts.toFixed(1) : '–';
      const lpStr    = p._lpScore != null ? p._lpScore.toFixed(2) : '–';
      const opacity  = isBench ? 'opacity:0.6;' : '';
      // Fixture cell — same style as GW scoring table
      const fixCell  = p.isBlank
        ? `<td class="c"><span style="color:var(--red);font-weight:700">⛔</span> <span style="font-size:11px;color:var(--red)">BGW</span></td>`
        : p.isDGW
          ? `<td class="c"><span style="color:var(--blue);font-weight:700">2️⃣</span> <span style="font-size:11px">${p.isHome?'🏠':'✈'} ${p.opponent||'?'}</span>${p.fixtureCount>2?` <span class="dim" style="font-size:10px">(+${p.fixtureCount-1})</span>`:''}</td>`
          : `<td class="c dim" style="font-size:11px">${p.isHome?'🏠':'✈'} ${p.opponent||'?'}</td>`;
      return `<tr style="${opacity}" class="${isCap ? 'row-cap' : ''}">
        <td class="dim">${isBench ? `B${i+1}` : i+1}</td>
        <td>${H.posPill(p.Position)}</td>
        <td style="font-weight:${isCap?800:600}">${H.pLink(p)}${badge}${p.doubt?' <span class="doubt-tag">⚠</span>':''}</td>
        <td>${H.teamTag(p.Team)}</td>
        <td class="mono r ${H.gwClass(p.GWScore)}">${p.GWScore.toFixed(2)}</td>
        <td class="mono r" style="color:var(--blue)">${lpStr}</td>
        <td class="mono dim r">${avgStr}</td>
        <td class="mono dim r">${consStr}</td>
        <td class="mono dim r">${trendStr}</td>
        ${fixCell}
        <td class="mono dim r">£${p.Price.toFixed(1)}</td>
      </tr>`;
    };

    const xiRows    = starters.map((p, i) => playerRow(p, i, false)).join('');
    const benchRows = bench.map((p, i) => playerRow(p, i, true)).join('');

    const teamDist = {};
    squad.forEach(p => { teamDist[p.Team] = (teamDist[p.Team]||0) + 1; });
    const teamTags = Object.entries(teamDist).sort((a,b) => b[1]-a[1])
      .map(([t,n]) => `<span class="team-tag" style="${n>=3?'border-color:var(--orange)':''}">${t} ×${n}</span>`).join(' ');

    // LP feature weights info box
    const lpInfoHtml = `
      <div class="section-title" style="margin-top:16px">📐 LP Objective — Bobot Parameter</div>
      ${H.info(`Skor LP = <b>GWScore × 0.55</b> (form + fixture) + <b>Hist Avg Pts × 0.30</b> (rata-rata histori, 10 GW) + <b>Konsistensi × 2.0</b> (1−CV) + <b>Tren × 0.5</b> (regresi linear pts per GW).
        Sumber data: <code>live-all.json</code> (${hasHist ? Object.keys(histFeatures).length : 0} pemain dengan histori).
        LP menggunakan Lagrangian Relaxation + local swap search (bukan greedy).`)}`;

    // Historical feature correlation mini-table (all 15 squad players)
    let corrHtml = '';
    if (hasHist) {
      const squadWithHist = squad.filter(p => histFeatures[p.id]?.gamesPlayed >= 3);
      if (squadWithHist.length >= 5) {
        const avgPtsVals  = squadWithHist.map(p => histFeatures[p.id].avgPts);
        const consVals    = squadWithHist.map(p => histFeatures[p.id].consistency);
        const trendVals   = squadWithHist.map(p => histFeatures[p.id].trend);
        const gwScores    = squadWithHist.map(p => p.GWScore);
        const lpScores    = squadWithHist.map(p => p._lpScore || 0);
        const pearson = (x, y) => {
          const n = x.length, mx = x.reduce((s,v)=>s+v,0)/n, my = y.reduce((s,v)=>s+v,0)/n;
          let num=0,da=0,db=0;
          for (let i=0;i<n;i++){const dx=x[i]-mx,dy=y[i]-my;num+=dx*dy;da+=dx*dx;db+=dy*dy;}
          return da>0&&db>0 ? +(num/Math.sqrt(da*db)).toFixed(3) : 0;
        };
        const rBar = (r) => {
          const pct = Math.abs(r) * 100;
          const col = r > 0.3 ? 'var(--green)' : r < -0.3 ? 'var(--red)' : 'var(--text3)';
          return `<div style="display:flex;align-items:center;gap:6px">
            <div style="width:${pct.toFixed(0)}px;height:6px;background:${col};border-radius:3px;max-width:80px"></div>
            <span style="color:${col}">${r > 0 ? '+' : ''}${r}</span></div>`;
        };
        const features = [
          { label: 'GWScore (bobot 55%)', vals: gwScores },
          { label: 'Hist Avg Pts (bobot 30%)', vals: avgPtsVals },
          { label: 'Konsistensi (bobot 20%)', vals: consVals },
          { label: 'Tren Pts/GW (bobot 5%)', vals: trendVals },
        ];
        corrHtml = `
          <div class="section-title" style="margin-top:16px">📊 Korelasi Antar-Parameter dalam Squad Terpilih</div>
          <div class="table-wrap"><table>
            <thead><tr><th>Parameter</th><th class="r">r vs LP Score</th><th class="r">r vs GWScore</th></tr></thead>
            <tbody>
              ${features.map(f => {
                const r1 = pearson(f.vals, lpScores);
                const r2 = pearson(f.vals, gwScores);
                return `<tr><td>${f.label}</td><td>${rBar(r1)}</td><td>${rBar(r2)}</td></tr>`;
              }).join('')}
            </tbody>
          </table></div>`;
      }
    }

    // Transfer comparison
    let compHtml = '';
    if (Store.mySquadData?.length) {
      const myIds  = new Set(Store.mySquadData.map(p => p.id));
      const optIds = new Set(squad.map(p => p.id));
      const kept = [...myIds].filter(id => optIds.has(id)).length;
      const transfersOut = Store.mySquadData.filter(p => !optIds.has(p.id));
      const transfersIn  = squad.filter(p => !myIds.has(p.id));
      compHtml = `
        <div class="section-title" style="margin-top:20px">🔄 Transfer yang Diperlukan (dari skuad Anda saat ini)</div>
        <div class="stat-strip">
          <div class="stat-box"><div class="stat-label">Pemain Tetap</div><div class="stat-val">${kept}/15</div></div>
          <div class="stat-box"><div class="stat-label">Transfer Out</div><div class="stat-val" style="color:var(--red)">${transfersOut.length}</div></div>
          <div class="stat-box"><div class="stat-label">Transfer In</div><div class="stat-val" style="color:var(--green)">${transfersIn.length}</div></div>
        </div>
        ${transfersIn.length ? `<div class="table-wrap" style="margin-top:8px"><table>
          <thead><tr><th>In</th><th>Pos</th><th>Tim</th><th class="r">GWScore</th><th class="r">LP Score</th><th class="r">Hist Avg</th><th class="c">Fixture</th><th class="r">£</th>
            <th style="padding:0 4px">←</th>
            <th>Out</th><th>Pos</th><th>Tim</th><th class="r">GWScore</th><th class="r">£</th></tr></thead>
          <tbody>${transfersIn.map((pIn, i) => {
            const pOut = transfersOut[i] || {};
            const hIn  = histFeatures?.[pIn.id] || {};
            const fixIn = pIn.isBlank
              ? `<span style="color:var(--red)">⛔BGW</span>`
              : pIn.isDGW
                ? `<span style="color:var(--blue)">2️⃣</span> ${pIn.isHome?'🏠':'✈'}${pIn.opponent||'?'}`
                : `${pIn.isHome?'🏠':'✈'} ${pIn.opponent||'?'}`;
            return `<tr>
              <td style="color:var(--green);font-weight:600">${H.pLink(pIn)}</td><td>${H.posPill(pIn.Position)}</td><td>${H.teamTag(pIn.Team)}</td>
              <td class="mono r">${pIn.GWScore.toFixed(2)}</td>
              <td class="mono r" style="color:var(--blue)">${pIn._lpScore?.toFixed(2)||'–'}</td>
              <td class="mono dim r">${hIn.avgPts?.toFixed(1)||'–'}</td>
              <td class="c" style="font-size:11px">${fixIn}</td>
              <td class="mono dim r">£${pIn.Price.toFixed(1)}</td>
              <td class="c dim">↔</td>
              <td style="color:var(--red)">${pOut.Player?H.pLink(pOut):'–'}</td><td>${pOut.Position?H.posPill(pOut.Position):''}</td><td>${pOut.Team?H.teamTag(pOut.Team):''}</td>
              <td class="mono dim r">${pOut.GWScore!=null?pOut.GWScore.toFixed(2):'–'}</td><td class="mono dim r">${pOut.Price?'£'+pOut.Price.toFixed(1):'–'}</td>
            </tr>`;
          }).join('')}</tbody></table></div>` : ''}`;
    }

    return `
      ${H.gwTargetBanner()}
      <div class="section-title">🎒 Best XV — LP Squad Optimizer</div>
      ${H.info(`Menemukan 15 pemain optimal (2 GK, 5 DEF, 5 MID, 3 FWD) menggunakan <b>Lagrangian Relaxation + Swap Search</b>.
        Budget: <b>£${totalBudget.toFixed(1)}</b> (Team Value £${teamValue.toFixed(1)} + Bank £${bank.toFixed(1)}). Max ${maxPT} pemain per tim.
        Objektif LP menggabungkan GWScore, histori 10 GW, konsistensi, dan tren.`)}

      <div class="stat-strip">
        <div class="stat-box"><div class="stat-label">Formasi</div><div class="stat-val">${formation}</div></div>
        <div class="stat-box"><div class="stat-label">XI Score</div><div class="stat-val" style="color:var(--blue)">${xiScore.toFixed(2)}</div></div>
        <div class="stat-box"><div class="stat-label">15-Man Score</div><div class="stat-val" style="color:var(--green)">${totalScore.toFixed(2)}</div></div>
        <div class="stat-box"><div class="stat-label">LP Objective</div><div class="stat-val" style="color:var(--gold)">${lpObjective?.toFixed(2)||'–'}</div></div>
        <div class="stat-box"><div class="stat-label">Total Harga</div><div class="stat-val" style="color:${totalPrice>totalBudget?'var(--red)':'var(--text)'}">£${totalPrice.toFixed(1)}</div></div>
        <div class="stat-box"><div class="stat-label">Sisa Budget</div><div class="stat-val" style="color:${remaining>=0?'var(--green)':'var(--red)'}">£${remaining.toFixed(1)}</div></div>
        <div class="stat-box"><div class="stat-label">Captain</div><div class="stat-val" style="font-size:13px;color:var(--gold)">${cap?.Player||'–'}</div></div>
      </div>

      <div style="margin-bottom:12px">${teamTags}</div>

      <div class="table-wrap">
        <table>
          <thead><tr>
            <th>#</th><th>Pos</th><th>Pemain</th><th>Tim</th>
            <th class="r">GWScore</th>
            <th class="r" title="LP Objective Score = GWScore×0.55 + HistAvg×0.30 + Konsistensi×2 + Tren×0.5">LP Score</th>
            <th class="r" title="Rata-rata poin aktual 10 GW terakhir">Hist Avg</th>
            <th class="r" title="Konsistensi scoring (100% = tidak pernah blank)">Consist</th>
            <th class="r" title="Tren poin per GW (▲ = membaik)">Tren</th>
            <th class="c" title="Fixture GW ini — 2️⃣ = DGW, ⛔ = BGW">Fixture</th><th class="r">£</th>
          </tr></thead>
          <tbody>
            ${xiRows}
            <tr class="row-sep"><td colspan="11" style="font-size:10px;letter-spacing:2px;color:var(--text3);text-transform:uppercase;padding:8px 12px;background:var(--bg3)">Bench</td></tr>
            ${benchRows}
            <tr class="row-total">
              <td colspan="4" style="font-size:11px;color:var(--text3)">TOTAL (15 pemain)</td>
              <td class="mono r" style="font-weight:700;color:var(--green)">${totalScore.toFixed(2)}</td>
              <td class="mono r" style="font-weight:700;color:var(--gold)">${lpObjective?.toFixed(2)||'–'}</td>
              <td colspan="4"></td>
              <td class="mono r" style="font-weight:700">£${totalPrice.toFixed(1)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      ${lpInfoHtml}
      ${corrHtml}
      ${compHtml}`;
  },

  lineupOptimize() {
    return this._optimizePanel('gw');
  },

  // ══════════════════════════════════════════════════════
  // BACKTEST REPORT — Model Performance Across GWs
  // ══════════════════════════════════════════════════════
  backtestReport() {
    const snaps = Store._snapshotsData;
    const liveAll = Store._liveAllData;

    if (!snaps || !liveAll) {
      App.ensureHistoricalData();   // render ulang sendiri saat selesai
      if (!Store._historicalTried) return H.info('Memuat data historis (snapshots + live-all)…');
      return `
        <div class="section-title">📊 Backtest Report</div>
        ${H.info(`Data historis belum tersedia. Push <code>fetch-fpl.js</code> dan run GitHub Actions untuk generate:
          <br>• <code>snapshots.json</code> — statistik pemain per GW
          <br>• <code>live-all.json</code> — poin aktual per GW
          <br>• <code>weights-history.json</code> — adaptive weights per GW`)}
        <div class="btn-row">
          <button class="btn btn-secondary" onclick="App.refresh()">↻ Refresh Data</button>
        </div>`;
    }

    const bs = Store.bootstrap;
    if (!bs) return H.info('Bootstrap data belum dimuat.');

    const gwNums = Object.keys(snaps).map(Number).filter(g => g > 1 && liveAll[g]?.length).sort((a,b)=>a-b);
    if (!gwNums.length) return H.info('Tidak ada GW dengan data snapshot + live.');

    // Kedua model diuji dengan pemain, batas menit, dan pemilih formasi yang sama.
    const byWeights = gwNums.map(g => Process.backtestGW(g, p => Process.calcGWScore(p, Store.gwWeights))).filter(Boolean);
    const byXpts    = gwNums.map(g => { const f = Process.xptsFor(g); return f && Process.backtestGW(g, f); }).filter(Boolean);
    const isX       = Store.scoreModel === 'xpts' && byXpts.length > 0;
    const gwMetrics = isX ? byXpts : byWeights;
    const modelName = isX ? 'model xPts' : 'GW Scoring dengan bobot Anda saat ini';
    const untested  = isX ? [] : Process.untestedCriteria(Store.gwWeights).map(k => CRITERIA_MAP[k].label);
    // Perbandingan hanya di GW yang dimiliki keduanya
    const both = byXpts.filter(m => byWeights.some(w => w.gw === m.gw)).map(m => m.gw);
    const cmpRow = (l, ms, on) => {
      const r = ms.filter(m => both.includes(m.gw)), av = k => r.reduce((s, m) => s + m[k], 0) / r.length;
      return `<tr style="${on ? 'font-weight:700' : ''}"><td>${l}${on ? ' (aktif)' : ''}</td><td class="mono r">${av('xiPts').toFixed(1)}</td><td class="mono r">${av('spearman').toFixed(3)}</td><td class="mono r">${av('overlap').toFixed(1)}/11</td></tr>`;
    };
    const cmpHtml = both.length ? `
      <div class="table-wrap" style="margin-bottom:16px;max-width:560px"><table>
        <thead><tr><th>Model (${both.length} GW)</th><th class="r">Poin XI</th><th class="r">ρ</th><th class="r">Top 11</th></tr></thead>
        <tbody>${cmpRow('xPts', byXpts, isX)}${cmpRow('Bobot kriteria', byWeights, !isX)}</tbody></table></div>` : '';

    if (!gwMetrics.length) return H.info('Tidak cukup data untuk backtest.');

    // Overall averages
    const vsFpl   = gwMetrics.filter(m => m.avgFpl != null);
    const avgXI   = +(gwMetrics.reduce((s,m) => s + m.xiPts, 0) / gwMetrics.length).toFixed(1);
    const avgDiff = vsFpl.length ? +(vsFpl.reduce((s,m) => s + m.xiPts - m.avgFpl, 0) / vsFpl.length).toFixed(1) : 0;
    const signed  = v => (v > 0 ? '+' : '') + v;
    const dCol    = v => v > 0 ? 'var(--green)' : v < 0 ? 'var(--red)' : 'var(--text3)';
    const avgSpearman = +(gwMetrics.reduce((s,m) => s + m.spearman, 0) / gwMetrics.length).toFixed(3);
    const avgOverlap = +(gwMetrics.reduce((s,m) => s + m.overlap, 0) / gwMetrics.length).toFixed(1);
    const qualColor = avgSpearman >= 0.3 ? 'var(--green)' : avgSpearman >= 0.15 ? 'var(--gold)' : 'var(--red)';
    const qualLabel = avgSpearman >= 0.3 ? '✓ Baik' : avgSpearman >= 0.15 ? '↔ Cukup' : '✗ Perlu Improve';

    // Table rows
    const rows = gwMetrics.map(m => {
      const sColor = m.spearman >= 0.3 ? 'var(--green)' : m.spearman >= 0.15 ? 'var(--gold)' : 'var(--red)';
      const barW = Math.max(5, Math.min(100, m.spearman * 100));
      return `<tr>
        <td class="c dim">GW${m.gw}</td>
        <td class="mono r">${m.n}</td>
        <td class="mono r">${m.meanA}</td>
        <td class="mono r" title="Formasi ${m.formation}" style="font-weight:700">${m.xiPts}</td>
        <td class="mono r">${m.avgFpl ?? '–'}</td>
        <td class="mono r" style="color:${dCol(m.xiPts - m.avgFpl)}">${m.avgFpl == null ? '–' : signed(m.xiPts - m.avgFpl)}</td>
        <td class="mono r" style="color:${sColor};font-weight:700">${m.spearman}</td>
        <td style="min-width:80px"><div class="corr-bar"><div class="corr-fill corr-pos" style="width:${barW}%"></div></div></td>
        <td class="mono c" style="color:${m.overlap>=6?'var(--green)':m.overlap>=4?'var(--gold)':'var(--red)'}">${m.overlap}/11</td>
      </tr>`;
    }).join('');

    // Sparkline-like visual for spearman trend
    const maxS = Math.max(...gwMetrics.map(m => Math.abs(m.spearman)), 0.01);
    const sparkW = 400, sparkH = 80;
    const sparkPts = gwMetrics.map((m, i) => {
      const x = gwMetrics.length > 1 ? i / (gwMetrics.length - 1) * (sparkW - 20) + 10 : sparkW / 2;
      const y = sparkH - (m.spearman / maxS) * (sparkH - 20) - 10;
      return `${x},${y}`;
    }).join(' ');
    const sparkSvg = `<svg width="${sparkW}" height="${sparkH}" style="display:block;margin:8px 0">
      <polyline points="${sparkPts}" fill="none" stroke="var(--green)" stroke-width="2"/>
      ${gwMetrics.map((m, i) => {
        const x = gwMetrics.length > 1 ? i / (gwMetrics.length - 1) * (sparkW - 20) + 10 : sparkW / 2;
        const y = sparkH - (m.spearman / maxS) * (sparkH - 20) - 10;
        return `<circle cx="${x}" cy="${y}" r="3" fill="${m.spearman>=0.3?'var(--green)':m.spearman>=0.15?'var(--gold)':'var(--red)'}"/>`;
      }).join('')}
      <text x="5" y="12" fill="var(--text3)" font-size="9" font-family="JetBrains Mono">Spearman ρ per GW</text>
    </svg>`;

    return `
      <div class="section-title">📊 Backtest Report — Model Performance</div>
      ${H.info(`Menguji <b>${modelName}</b> di ${gwMetrics.length} GW lampau, hanya memakai data sebelum tiap GW dimulai.
        <b>Spearman ρ</b> = korelasi ranking prediksi vs aktual. <b>Top 11 Overlap</b> = berapa dari 11 pemain terbaik prediksi yang benar-benar masuk 11 terbaik aktual.`)}

      <div class="stat-strip">
        <div class="stat-box"><div class="stat-label">GW Dianalisis</div><div class="stat-val">${gwMetrics.length}</div></div>
        <div class="stat-box"><div class="stat-label">Avg Poin XI</div><div class="stat-val">${avgXI}</div></div>
        <div class="stat-box"><div class="stat-label">vs Rata-rata FPL</div><div class="stat-val" style="color:${dCol(avgDiff)}">${signed(avgDiff)}</div></div>
        <div class="stat-box"><div class="stat-label">Avg Spearman ρ</div><div class="stat-val" style="color:${qualColor}">${avgSpearman}</div></div>
        <div class="stat-box"><div class="stat-label">Avg Top 11</div><div class="stat-val" style="color:var(--gold)">${avgOverlap}/11</div></div>
        <div class="stat-box"><div class="stat-label">Kualitas Model</div><div class="stat-val" style="font-size:13px;color:${qualColor}">${qualLabel}</div></div>
      </div>

      ${H.modelBadge()}
      ${cmpHtml}
      <div class="chart-card" style="margin-bottom:16px;padding:12px">
        <div class="chart-title">Spearman ρ Trend per GW</div>
        ${sparkSvg}
      </div>

      <div class="table-wrap max-h">
        <table>
          <thead><tr>
            <th class="c">GW</th><th class="r">Pemain</th><th class="r">Avg Pts</th>
            <th class="r" title="Poin aktual XI rekomendasi, termasuk kapten">Poin XI</th>
            <th class="r" title="Rata-rata poin manajer FPL di GW itu">Avg FPL</th>
            <th class="r" title="Poin XI dikurangi Avg FPL">Selisih</th>
            <th class="r" title="Spearman Rank Correlation">ρ</th>
            <th>Korelasi</th>
            <th class="c" title="Berapa dari top 11 prediksi yang benar di top 11 aktual">Top 11</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>

      <div class="info-box" style="margin-top:16px">
        <b>Cara baca:</b><br>
        • <b>Poin XI</b>: Poin aktual XI terbaik versi model, termasuk kapten (wakil bila kapten tidak main), tanpa autosub.<br>
        • <b>Selisih</b>: Poin XI dikurangi rata-rata manajer FPL. Positif = model lebih baik dari rata-rata.<br>
        • <b>Spearman ρ</b>: Korelasi ranking (-1 s/d +1). ≥0.3 = baik, ≥0.15 = cukup, <0.15 = perlu tune.<br>
        • <b>Top 11 Overlap</b>: Berapa pemain prediksi terbaik yang benar-benar mencetak poin terbaik. ≥6/11 = bagus.<br>
        • <b>Batasan</b>: Status cedera saat itu tidak tersimpan, jadi semua pemain dianggap tersedia.${untested.length ? ` Kriteria tanpa riwayat tidak ikut diuji: ${untested.join(', ')}.` : ''}
      </div>`;
  },

  // ── Shared Optimize Panel (GW + Scout) ──
  // Timeline GW: geser ujung untuk mengubah rentang, geser bagian tengah untuk memindahkannya.
  _lookbackTimeline(gws, used, tab, sub) {
    const n = gws.length, a = gws.indexOf(used[0]), b = gws.indexOf(used[used.length - 1]);
    const label = `GW${gws[a]}${a === b ? '' : '–' + gws[b]} (${b - a + 1} GW)`;
    const handle = (k, i, l) => `<div class="lb-handle" data-h="${k}" role="slider" tabindex="0" aria-label="${l}"
      aria-valuemin="${gws[0]}" aria-valuemax="${gws[n-1]}" aria-valuenow="${gws[i]}"></div>`;
    return `<div class="lb-wrap">
      <div class="lb-head"><span class="dim">Lookback performa:</span> <b class="lb-label">${label}</b>
        <button class="btn btn-sm btn-secondary" onclick="Store.optimizeRange=null;Nav.goSubtab('${tab}','${sub}')">5 GW terakhir</button>
        <button class="btn btn-sm btn-secondary" onclick="UI.setLookback(${gws[0]},${gws[n-1]},'${tab}','${sub}')">Semua</button></div>
      <div class="lb-track" style="--n:${n};--a:${a};--b:${b}" data-gws="${gws.join(',')}" data-a="${a}" data-b="${b}" data-tab="${tab}" data-sub="${sub}"
           onpointerdown="UI.lookbackDrag(event,this)" onkeydown="UI.lookbackKey(event,this)">
        ${gws.map((g, i) => `<div class="lb-tick${i >= a && i <= b ? ' on' : ''}">${g}</div>`).join('')}
        <div class="lb-band">${handle('a', a, 'GW awal')}${handle('b', b, 'GW akhir')}</div>
      </div>
    </div>`;
  },

  _optimizePanel(mode) {
    if (!Store.bootstrap || !Store.players.length) return H.info('Data belum dimuat.');
    const weights   = mode === 'gw' ? Store.gwWeights : Store.scoutWeights;
    const backTab   = mode === 'gw' ? 'wlineup' : 'swt';
    const parentTab = mode === 'gw' ? 'lineup' : 'scout';
    const applyFn   = mode === 'gw' ? 'applySuggestedWeights' : 'applySuggestedScoutWeights';
    const optTab    = mode === 'gw' ? 'optimize' : 'soptimize';
    const lookback  = Store.optimizeLookback || 1;
    const posArr    = ['GK','DEF','MID','FWD'];

    // ── Require snapshot data to avoid data leakage ──────────────────────
    if (!Store._snapshotsData || !Store._liveAllData) {
      App.ensureHistoricalData();   // fire-and-forget; render ulang sendiri saat selesai
      const msg = Store._historicalTried
        ? `Data historis (snapshots + live-all) tidak tersedia.<br>
           File <code>data/snapshots.json</code> / <code>data/live-all.json</code> gagal dimuat atau masih kosong.`
        : 'Memuat data historis (snapshots + live-all)…';
      return `
        <div class="section-title">⚡ ${mode==='gw'?'GW':'Scout'} Weight Optimizer</div>
        ${H.info(msg)}
        <div class="btn-row"><button class="btn btn-secondary" onclick="Nav.goSubtab('${parentTab}','${backTab}')">← Kembali</button></div>`;
    }

    // ── Compute snapshot-based correlations (leak-free) ──────────────────
    const result = Process._snapCorrelations(lookback);
    if (!result) {
      return `
        <div class="section-title">⚡ ${mode==='gw'?'GW':'Scout'} Weight Optimizer</div>
        ${H.info('Tidak cukup data GW historis untuk menghitung korelasi. Perlu minimal 1 GW dengan snapshot + live-all.')}
        <div class="btn-row"><button class="btn btn-secondary" onclick="Nav.goSubtab('${parentTab}','${backTab}')">← Kembali</button></div>`;
    }

    const { overallCorr, suggested, corrCnt, gwsUsed, gwsFixUsed, eligibleCount, allOptKeys, fixKeys } = result;
    const optKeySet = new Set(allOptKeys);
    const fixKeySet = new Set(fixKeys || []);

    // round_points = event_points of the target GW → identical to actual → pure leakage
    const leaky = new Set(['round_points']);
    // fdr_multi requires forward-looking fixture window per historical GW — skip for now
    const cannotCompute = new Set(['fdr_multi']);

    const gwLabel = gwsUsed.length > 1
      ? `GW${gwsUsed[0]}–GW${gwsUsed[gwsUsed.length-1]}`
      : `GW${gwsUsed[0]}`;
    const fixLabel = gwsFixUsed?.length > 1
      ? `GW${gwsFixUsed[0]}–GW${gwsFixUsed[gwsFixUsed.length-1]} (${gwsFixUsed.length} GW)`
      : gwsFixUsed?.length === 1 ? `GW${gwsFixUsed[0]}` : gwLabel;
    const allKeys = CRITERIA.map(c => c.key);

    const lookbackOpts = this._lookbackTimeline(gwsFixUsed, gwsUsed, parentTab, optTab);

    // Sort: computable criteria by |r| desc, then rest
    const sortedKeys = [
      ...[...allKeys].filter(k => optKeySet.has(k)).sort((a,b) => Math.abs(overallCorr[b]||0) - Math.abs(overallCorr[a]||0)),
      ...[...allKeys].filter(k => !optKeySet.has(k)),
    ];

    const currentActive = new Set(Object.keys(weights));

    const rows = sortedKeys.map(key => {
      const cr = CRITERIA_MAP[key]; if (!cr) return '';
      const tip = cr.tip ? ` title="${cr.tip}"` : '';
      const isActive = currentActive.has(key);
      const currentW = posArr.map(p =>
        `<td class="mono c dim">${isActive ? ((weights[key]?.[p]||0)*100).toFixed(0)+'%' : '–'}</td>`
      ).join('');

      if (optKeySet.has(key)) {
        // ── Computable: snapshot stats + historical fixture data ──
        const cnt       = corrCnt?.[key] ?? 0;
        const corr      = overallCorr[key] || 0;
        const isFixKey  = fixKeySet.has(key);
        const noData    = cnt === 0;

        // Criteria with 0 GWs of data: show explicit warning instead of silent 0
        if (noData) {
          const hint = isFixKey
            ? 'tidak ada GW DGW/BGW dalam data'
            : `tidak ada data dalam window ${gwsUsed.length} GW`;
          return `<tr class="opt-dim">
            <td${tip}><span class="crit-label">${cr.label}</span> <span class="crit-group">${cr.group}</span></td>
            <td class="mono c dim" colspan="2" style="font-size:10px;color:var(--orange)" title="${hint}">⚠ ${hint}</td>
            ${currentW}${posArr.map(()=>`<td class="mono c dim">–</td>`).join('')}
          </tr>`;
        }

        const corrBar   = `<div class="corr-bar"><div class="corr-fill ${corr>=0?'corr-pos':'corr-neg'}" style="width:${Math.min(100,Math.abs(corr)*100)}%"></div></div>`;
        const corrColor = corr > 0.15 ? 'var(--green)' : corr > 0 ? 'var(--text2)' : corr > -0.05 ? 'var(--text3)' : 'var(--red)';
        // Low-data warning badge (< 3 GWs)
        const dataBadge = cnt < 3
          ? `<span title="${cnt} GW data" style="font-size:9px;color:var(--orange);margin-left:4px">⚠${cnt}GW</span>`
          : isFixKey
            ? `<span title="${cnt} GW data (full season)" style="font-size:9px;color:var(--blue);margin-left:4px">↔${cnt}GW</span>`
            : '';
        const hasSuggest = posArr.some(p => (suggested[key]?.[p]||0) > 0.01);
        const suggestW  = posArr.map(p => {
          const sw = ((suggested[key]?.[p]||0)*100).toFixed(0);
          return `<td class="mono c ${+sw>5?'s-hi':+sw>0?'':'dim'}">${sw}%</td>`;
        }).join('');
        return `<tr class="${hasSuggest?'':'opt-dim'}">
          <td${tip}><span class="crit-label">${cr.label}</span> <span class="crit-group">${cr.group}</span>${dataBadge}</td>
          <td class="mono c" style="color:${corrColor}">${corr.toFixed(3)}</td>
          <td>${corrBar}</td>
          ${currentW}${suggestW}
        </tr>`;
      } else if (leaky.has(key)) {
        // ── Leaky: explicitly excluded ──
        return `<tr class="opt-dim">
          <td${tip}><span class="crit-label">${cr.label}</span> <span class="crit-group">${cr.group}</span></td>
          <td class="mono c dim" colspan="2" style="font-size:10px;color:var(--red)" title="Data leakage: nilai ini identik dengan target GW">leakage—dikecualikan</td>
          ${currentW}${posArr.map(()=>`<td class="mono c dim">–</td>`).join('')}
        </tr>`;
      } else {
        // ── No historical data (ep_next, tsb, transfers, dll.) ──
        const note = cannotCompute.has(key) ? 'perlu data multi-GW ke depan' : 'tidak ada data historis (tidak disimpan di snapshot)';
        return `<tr class="opt-dim">
          <td${tip}><span class="crit-label">${cr.label}</span> <span class="crit-group">${cr.group}</span></td>
          <td class="mono c dim" colspan="2" style="font-size:10px">${note}</td>
          ${currentW}${posArr.map(()=>`<td class="mono c dim">–</td>`).join('')}
        </tr>`;
      }
    }).join('');

    return `
      <div class="section-title">⚡ ${mode==='gw'?'GW':'Scout'} Weight Optimizer — ${gwLabel}</div>
      ${H.info(`Korelasi Pearson dihitung dari <b>snapshot GW N-1 + fixture historis GW N</b> vs poin aktual GW N — tanpa data leakage.<br>
        <b>Kriteria performa</b> (ppg, form, xgi, dll.): lookback <b>${gwsUsed.length} GW</b> (${gwLabel}), <b>${eligibleCount} player-GW</b> eligible.<br>
        <b>Kriteria fixture</b> (FDR, Home, DGW/Blank): seluruh musim <b>${fixLabel}</b> — event DGW/BGW langka, butuh window penuh.`)}
      <div class="filters" style="margin-bottom:14px">
        ${lookbackOpts}
        <span class="dim" style="font-size:11px;margin-left:auto">Sorted by |r|</span>
      </div>
      <div class="table-wrap" style="max-width:960px">
        <table class="weight-table opt-table">
          <thead><tr>
            <th rowspan="2">Kriteria</th><th rowspan="2" class="c">r</th><th rowspan="2">Korelasi</th>
            <th colspan="4" class="c" style="border-bottom:1px solid var(--border2)">Current</th>
            <th colspan="4" class="c" style="border-bottom:1px solid var(--border2);color:var(--green)">Suggested</th>
          </tr><tr>
            ${posArr.map(p=>`<th class="c" style="font-size:9px">${p}</th>`).join('')}
            ${posArr.map(p=>`<th class="c" style="font-size:9px;color:var(--green)">${p}</th>`).join('')}
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div class="btn-row" style="margin-top:14px">
        <button class="btn btn-primary" onclick="UI.${applyFn}()">✓ Apply Suggested</button>
        <button class="btn btn-secondary" onclick="Nav.goSubtab('${parentTab}','${backTab}')">← Kembali</button>
      </div>
      <div class="info-box" style="margin-top:16px">
        <b>Cara baca:</b> <code>r</code> = korelasi Pearson (data sebelum GW → poin GW N).
        Badge <span style="color:var(--blue)">↔NGW</span> = fixture criteria (full season, N GW total).
        Badge <span style="color:var(--orange)">⚠NGW</span> = data terbatas (&lt;3 GW) — korelasi kurang reliable.
        Baris <span style="color:var(--orange)">oranye</span> = 0 GW data (window tidak mengandung DGW/BGW atau semua pemain tidak memenuhi syarat).
        Baris <span style="color:var(--red)">merah</span> = dikecualikan karena data leakage.
        Apply → semua kriteria berbobot &gt; 0 otomatis aktif.
      </div>`;
  },

  // ── GW Scoring table ───────────────────────────────────
  // ── xPts — perkiraan poin beberapa GW ke depan ──
  lineupXpts() {
    const x = Store._xpts;
    if (!x?.gws?.length) return H.info('Data xPts belum tersedia. File <code>data/xpts.json</code> dibuat otomatis oleh GitHub Actions.');
    // GW yang deadline-nya sudah lewat tidak ditampilkan
    const idx = x.gws.map((g, i) => [g, i]).filter(([g]) => g > Store.currentGW);
    if (!idx.length) return H.info('Data xPts belum diperbarui untuk GW depan.');
    const bs = Store.bootstrap, pos = {1:'GK',2:'DEF',3:'MID',4:'FWD'}, i0 = idx[0][1];
    const teams = Object.fromEntries(bs.teams.map(t => [t.id, t.short_name]));
    const mine = new Set((Store.mySquadData || []).map(p => p.id));
    const onlyMine = Store.xptsMine && mine.size;
    const list = bs.elements.filter(e => x.players[e.id] && e.status !== 'u').map(e => {
      const d = x.players[e.id];
      return { e, d, pos: pos[e.element_type], sum: idx.reduce((s, [, i]) => s + (d.xp[i] || 0), 0) };
    }).filter(r => r.pos && (Store.posFilter === 'ALL' || r.pos === Store.posFilter) && (!onlyMine || mine.has(r.e.id)));
    const sortI = idx.some(([, i]) => i === Store.xptsSort) ? Store.xptsSort : null;
    list.sort((a, b) => sortI != null ? b.d.xp[sortI] - a.d.xp[sortI] : b.sum - a.sum);
    const n = H.numFmt, cls = v => v >= 4.5 ? 's-hi' : v >= 3 ? 's-mid' : v >= 1 ? 's-lo' : 's-null';
    const B = { main:'Main', gol:'Gol', assist:'Assist', cs:'Clean sheet', dc:'DefCon', save:'Save', bonus:'Bonus', minus:'Minus' };
    const rows = list.slice(0, 150).map((r, i) => {
      const tip = Object.entries(r.d.b || {}).map(([k, v]) => `${B[k]} ${v > 0 ? '+' : ''}${v}`).join(' · ');
      return `<tr>
        <td class="dim">${i+1}</td><td>${H.posPill(r.pos)}</td>
        <td>${H.pLink({ id: r.e.id, Player: r.e.web_name })}${mine.has(r.e.id) ? ' <span title="Di skuad Anda" style="color:var(--green)">●</span>' : ''}${r.e.status !== 'a' ? '<span class="doubt-tag">⚠</span>' : ''}</td>
        <td>${H.teamTag(teams[r.e.team])}</td>
        <td class="mono dim r">£${(r.e.now_cost/10).toFixed(1)}</td>
        <td class="mono r">${r.d.xm}'</td><td class="mono dim r">${Math.round(r.d.p60*100)}%</td>
        ${idx.map(([, i2]) => `<td class="mono r ${cls(r.d.xp[i2])}" ${i2 === i0 ? `title="${H.esc(tip)}"` : ''}>${n(r.d.xp[i2], 1)}</td>`).join('')}
        <td class="mono r" style="font-weight:700">${n(r.sum, 1)}</td>
      </tr>`;
    }).join('');
    const go = js => `${js};Nav.goSubtab('lineup','xpts')`;
    const btn = ['ALL','GK','DEF','MID','FWD'].map(p =>
      `<button class="filter-btn ${Store.posFilter===p?'active':''}" onclick="${go(`Store.posFilter='${p}'`)}">${p}</button>`).join('');
    const th = (l, i) => `<th class="r" style="cursor:pointer${sortI === i ? ';color:var(--green)' : ''}" title="Urutkan" onclick="${go(`Store.xptsSort=${i}`)}">${l}</th>`;
    return `
      <div class="section-title">📈 xPts — Perkiraan Poin GW${idx[0][0]}-${idx[idx.length-1][0]}</div>
      ${H.info('Perkiraan poin FPL dari peluang bermain, xG/xA, clean sheet, DefCon, bonus, dan lawan. Klik judul kolom untuk mengurutkan. Arahkan kursor ke kolom GW pertama untuk melihat rinciannya.')}
      <div class="filters">${btn}
        ${mine.size ? `<button class="filter-btn ${onlyMine?'active':''}" onclick="${go('Store.xptsMine=!Store.xptsMine')}">Skuad saya</button>` : ''}
        <span class="dim" style="font-size:12px;margin-left:auto">${Math.min(150, list.length)} dari ${list.length} pemain</span>
      </div>
      <div class="table-wrap max-h"><table>
        <thead><tr><th>#</th><th>Pos</th><th>Pemain</th><th>Tim</th><th class="r">£</th>
          <th class="r" title="Perkiraan menit per laga bila fit">Menit</th><th class="r" title="Peluang main 60 menit atau lebih bila fit">≥60'</th>
          ${idx.map(([g, i]) => th('GW' + g, i)).join('')}${th('Total', null)}</tr></thead>
        <tbody>${rows}</tbody></table></div>`;
  },

  lineupScoring() {
    const pl = Store.scoredPlayers;
    if (!pl.length) return H.error('Tidak ada data pemain.');
    const maxS = Math.max(...pl.map(p=>p.GWScore), 1);
    const filterBtns = ['ALL','GK','DEF','MID','FWD'].map(p =>
      `<button class="filter-btn ${Store.posFilter===p?'active':''}"
               onclick="UI.setFilter('${p}')">${p}</button>`
    ).join('');
    let filtered = pl
      .filter(p=>Store.posFilter==='ALL'||p.Position===Store.posFilter)
      .filter(p=>!Store.searchQuery||p.Player.toLowerCase().includes(Store.searchQuery.toLowerCase()))
      .sort((a,b)=>b.GWScore-a.GWScore);

    const rows = filtered.map((p,i)=>{
      const sc=p.GWScore, bw=Math.round(sc/maxS*100);
      const d=p.doubt?'<span class="doubt-tag">⚠</span>':'';
      const lp=H.gwPts(p.id,p.livePoints,p.liveMinutes);
      const live=lp!=null&&lp!==''?`<span style="color:var(--gold);font-size:11px"> [${lp}${lp==='-'?'':'pts'}]</span>`:'';
      return `<tr>
        <td class="dim" style="width:32px">${i+1}</td>
        <td>${H.posPill(p.Position)}</td>
        <td>${H.pLink(p)}${d}${live}</td>
        <td>${H.teamTag(p.Team)}</td>
        <td>
          <div class="score-bar-wrap">
            <span class="mono ${H.gwClass(sc)}" style="min-width:36px">${sc.toFixed(2)}</span>
            <div class="score-bar"><div class="score-bar-fill" style="width:${bw}%;background:${H.scoreColor(sc)}"></div></div>
          </div>
        </td>
        <td class="mono dim r">${H.numFmt(p.FDR_next,1)}</td>
        <td class="c">${p.isHome?'🏠':'✈'} <span class="dim" style="font-size:11px">${p.opponent}</span></td>
        <td class="c">${p.isBlank?'<span style="color:var(--red);font-weight:700">⛔</span>':p.isDGW?'<span style="color:var(--blue);font-weight:700">2️⃣</span>':'–'}</td>
        <td class="mono r">${H.numFmt(p.PPG,1)}</td>
        <td class="mono r">${H.numFmt(p.xGI,2)}</td>
        <td class="mono r">${p.xGCpm!=null?H.numFmt(p.xGCpm,2):'–'}</td>
        <td class="mono r">${p.Saves||0}</td>
        <td class="mono dim r">${H.pct(p.TSB)}</td>
        <td class="mono dim r">£${p.Price.toFixed(1)}</td>
      </tr>`;
    }).join('');

    return `
      ${H.gwTargetBanner()}
      ${H.modelBadge()}
      <div class="filters">
        ${filterBtns}
        <input class="search-input" type="text" placeholder="Cari pemain…"
               value="${Store.searchQuery}" oninput="UI.setSearch(this.value)">
        <span class="dim" style="font-size:12px;margin-left:auto">${filtered.length} pemain</span>
        <button class="btn btn-sm btn-secondary" onclick="UI.exportGWScoring()" title="Export CSV">📥 CSV</button>
      </div>
      <div class="table-wrap max-h">
        <table>
          <thead><tr>
            <th>#</th><th>Pos</th><th>Pemain</th><th>Tim</th>
            <th>GWScore</th><th class="r">FDR</th><th>Lawan</th><th class="c">GW</th>
            <th class="r">PPG</th><th class="r">xGI</th><th class="r">xGC/90</th>
            <th class="r">Saves</th><th class="r">TSB%</th><th class="r">£</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },

  // ── GW Recommendation ──────────────────────────────────
  lineupRec() {
    const fms = Store.formations;
    if (!fms.length) return H.error('Data belum siap.');
    const sel=Store.selectedForm, f=fms[sel];
    const rankColors={1:'var(--gold)',2:'#90caf9',3:'var(--purple)'};
    // Only show actual points for confirmed past GWs
    const isPastGW = Store.targetGW > 0 && Store.targetGW < Store.currentGW;
    const isCurrentFinished = Store.targetGW === Store.currentGW && Store.bootstrap?.events?.find(e=>e.id===Store.currentGW)?.finished;
    const hasLive = f.hasLive && (isPastGW || isCurrentFinished);

    // Sort by actual pts for "pts rank"
    const byPts = [...fms].sort((a,b)=>(b.totalWithCap||0)-(a.totalWithCap||0));

    const cards = fms.map((fm,i)=>{
      const ptsRank = byPts.findIndex(x=>x.name===fm.name)+1;
      const ptsLabel = hasLive
        ? `<div class="rc-pts">${fm.totalWithCap} <span>pts</span></div>
           <div class="rc-pts-rank">#${ptsRank} pts</div>`
        : '';
      const budgetCls = (fm.totalPrice||0) > 105 ? 'rc-budget-over' : '';
      return `
      <div class="rank-card rank-${fm.rank} ${i===sel?'selected':''}"
           style="--rc:${rankColors[fm.rank]||'var(--border2)'}"
           onclick="UI.selectForm(${i})">
        <div class="rc-rank">${fm.rank}</div>
        <div class="rc-name">${fm.name}</div>
        <div class="rc-score">${fm.total.toFixed(2)}</div>
        <div class="rc-label">GW Score</div>
        <div class="rc-budget ${budgetCls}">£${(fm.totalPrice||0).toFixed(1)}</div>
        ${ptsLabel}
      </div>`;
    }).join('');

    // Summary strip
    const bestPtsForm = hasLive ? byPts[0] : null;

    // Percentile calculation (when live data available)
    let percentileHtml = '';
    if (hasLive && f.totalWithCap) {
      const targetGW = Store.targetGW || Store.currentGW;
      const gwEvent = Store.bootstrap?.events?.find(e => e.id === targetGW);
      const avgScore = gwEvent?.average_entry_score || 0;
      const highestScore = gwEvent?.highest_score || 100;
      if (avgScore > 0) {
        // Estimate percentile using normal distribution approximation
        // FPL GW scores: mean=avgScore, std≈0.45*avgScore (empirical)
        const std = Math.max(avgScore * 0.45, 10);
        const z = (f.totalWithCap - avgScore) / std;
        // Approximate CDF: Φ(z) using logistic approximation
        const pctile = Math.min(99.9, Math.max(0.1, 100 / (1 + Math.exp(-1.7 * z))));
        const pct = H._pctLabel(pctile);
        percentileHtml = `
        <div class="eval-stat">
          <div class="eval-stat-label">GW Average</div>
          <div class="eval-stat-val dim">${avgScore}</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">GW Highest</div>
          <div class="eval-stat-val dim">${highestScore}</div>
        </div>
        <div class="eval-stat highlight">
          <div class="eval-stat-label">Ranking</div>
          <div class="eval-stat-val" style="color:${pct.color};font-size:16px">${pct.emoji} Top ${pct.top}%</div>
          <div style="font-size:10px;color:var(--text3);margin-top:2px">Lebih baik dari ${pct.beat}% manajer</div>
        </div>`;
      }
    }
    // Budget assessment (full 15-man squad)
    const budget = f.totalPrice || 0;
    const xiPrice = f.xiPrice || 0;
    const benchPrice = f.benchPrice || 0;
    const BUDGET_LIMIT = 100;
    const budgetOver = budget > BUDGET_LIMIT * 1.05;
    const budgetColor = budgetOver ? 'var(--red)' : budget > BUDGET_LIMIT ? 'var(--orange)' : 'var(--green)';
    const budgetWarn = budgetOver
      ? `<div style="font-size:10px;color:var(--red);margin-top:2px">⚠ Over £${BUDGET_LIMIT} (+${(budget-BUDGET_LIMIT).toFixed(1)})</div>`
      : '';

    const budgetCtl = `
      <div class="info-box" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;font-size:12px">
        <label for="budget-cap"><b>Batas total budget (15 pemain)</b></label>
        <span>£ <input id="budget-cap" type="number" step="0.5" min="0" value="${CFG.budgetCap||0}" style="width:80px" onchange="UI.setBudgetCap(this.value)"></span>
        <span class="dim">0 = tanpa batas · default 100.0 agar rekomendasi realistis</span>
      </div>`;
    const summaryStrip = budgetCtl + `
      <div class="eval-summary-strip">
        <div class="eval-stat">
          <div class="eval-stat-label">Formasi</div>
          <div class="eval-stat-val">${f.name}</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">GW Score (XI)</div>
          <div class="eval-stat-val" style="color:var(--blue)">${f.total.toFixed(2)}</div>
        </div>
        <div class="eval-stat${budgetOver?' highlight':''}">
          <div class="eval-stat-label">Budget (15)</div>
          <div class="eval-stat-val" style="color:${budgetColor};font-size:18px">£${budget.toFixed(1)}</div>
          <div style="font-size:10px;color:var(--text3);margin-top:1px">XI £${xiPrice.toFixed(1)} + Bench £${benchPrice.toFixed(1)}</div>
          ${budgetWarn}
        </div>
        ${hasLive ? `
        <div class="eval-stat">
          <div class="eval-stat-label">Poin 11 Pemain</div>
          <div class="eval-stat-val" style="color:var(--text)">${f.totalActual}</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">+ Captain (×2)</div>
          <div class="eval-stat-val" style="color:var(--gold)">+${f.capBonus}</div>
        </div>
        <div class="eval-stat highlight">
          <div class="eval-stat-label">Total Poin</div>
          <div class="eval-stat-val" style="color:var(--green);font-size:24px">${f.totalWithCap}</div>
        </div>
        ${percentileHtml}
        ` : `
        <div class="eval-stat">
          <div class="eval-stat-label">Poin Aktual</div>
          <div class="eval-stat-val dim">Menunggu GW</div>
        </div>
        `}
      </div>`;

    // Weight source indicator
    const usingAdaptive = !!Store._activeBacktestWeights;
    const weightBadge = usingAdaptive
      ? `<div class="info-box" style="background:rgba(0,230,118,.06);border-color:rgba(0,230,118,.2);color:var(--green);margin-bottom:10px;font-size:12px">
          ⚡ Menggunakan <b>Adaptive Weights</b> dari hasil GW${Store.targetGW-1}.
          <a href="#" onclick="Nav.goSubtab('lineup','wlineup');return false" style="color:var(--blue);margin-left:8px">Lihat perbandingan →</a>
        </div>`
      : '';

    return `
      ${H.gwTargetBanner()}
      ${H.modelBadge()}
      ${weightBadge}
      <div class="rank-grid">${cards}</div>
      ${summaryStrip}
      <div class="lineup-container">
        <div>
          <div class="section-title">Lineup — Formasi ${f.name}</div>
          <div class="table-wrap">
            <table>
              <thead><tr>
                <th>Slot</th><th>Pemain</th><th>Tim</th><th>Lawan</th>
                <th class="r">GWScore</th>${hasLive?'<th class="r">Poin</th>':''}<th class="r">FDR</th><th class="r">PPG</th><th class="r">£</th>
              </tr></thead>
              <tbody>${this._lineupRows(f, hasLive)}</tbody>
            </table>
          </div>
        </div>
        ${this._pitch(f)}
      </div>`;
  },

  _lineupRows(f, hasLive=false) {
    const ptsCol = hasLive;
    const emptyPts = ptsCol ? '<td></td>' : '';
    const R = (slot,p,cls='')=>{
      if(!p) return `<tr class="${cls}"><td style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:var(--text3);width:70px">${slot}</td><td class="dim">–</td><td></td><td></td><td></td>${emptyPts}<td></td><td></td><td></td></tr>`;
      const sc=p.GWScore, d=p.doubt?'<span class="doubt-tag">⚠</span>':'';
      const dgw=p.isBlank?'<span style="color:var(--red);font-size:10px"> ⛔BGW</span>'
                :p.isDGW?'<span style="color:var(--blue);font-size:10px"> 2GW</span>':'';
      const isCap = f.cap && p.id===f.cap.id;
      const isVC  = f.vc && p.id===f.vc.id;
      const badge = isCap?'<span class="cap-tag">★ C</span>':isVC?'<span class="vc-tag">☆ V</span>':'';
      const lp = H.gwPts(p.id, p.livePoints, p.liveMinutes);
      const ptsCell = ptsCol
        ? `<td class="mono r ${H.ptsClass(lp)}" style="font-weight:700"${lp===''?` title="${H.gwKickoff(p.id)}"`:''}>
            ${lp!=null?lp:'–'}${isCap&&typeof lp==='number'?`<span class="cap-x2"> ×2=${lp*2}</span>`:''}
           </td>`
        : '';
      return `<tr class="${cls}${isCap?' row-cap':''}${isVC?' row-vc':''}">
        <td style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:var(--text3)">${slot}</td>
        <td style="font-size:15px;font-weight:600">${H.pLink(p)}${d}${dgw}${badge}</td>
        <td>${H.teamTag(p.Team)}</td>
        <td class="dim" style="font-size:12px">${p.isHome?'🏠':'✈'} ${p.opponent||'?'}</td>
        <td class="mono r ${H.gwClass(sc)}">${sc.toFixed(2)}</td>
        ${ptsCell}
        <td class="mono dim r">${H.numFmt(p.FDR_next,1)}</td>
        <td class="mono dim r">${H.numFmt(p.PPG,1)}</td>
        <td class="mono dim r">£${p.Price.toFixed(1)}</td>
      </tr>`;
    };
    const pad=(a,n)=>[...a,...Array(n-a.length).fill(null)];
    const rows=[];
    rows.push(R('GK',f.gk,'row-sep'));
    pad(f.def,5).forEach((p,i)=>rows.push(R(`DEF ${i+1}`,p,i===0?'row-sep':'')));
    pad(f.mid,5).forEach((p,i)=>rows.push(R(`MID ${i+1}`,p,i===0?'row-sep':'')));
    pad(f.fwd,3).forEach((p,i)=>rows.push(R(`FWD ${i+1}`,p,i===0?'row-sep':'')));

    // Bench rows
    if (f.bench?.length) {
      rows.push(`<tr class="row-sep"><td colspan="${ptsCol?9:8}" style="font-size:10px;letter-spacing:2px;color:var(--text3);text-transform:uppercase;padding:6px 12px;background:var(--bg3)">Bench</td></tr>`);
      f.bench.forEach((p,i) => {
        if (!p) return;
        const sc = p.GWScore;
        const d = p.doubt ? '<span class="doubt-tag">⚠</span>' : '';
        const lp = H.gwPts(p.id, p.livePoints, p.liveMinutes);
        const ptsCell = ptsCol
          ? `<td class="mono r dim">${lp!=null?lp:'–'}</td>`
          : '';
        rows.push(`<tr style="opacity:0.6">
          <td style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:var(--text4)">B${i+1}</td>
          <td style="font-size:14px;color:var(--text3)">${H.pLink(p)}${d}</td>
          <td>${H.teamTag(p.Team)}</td>
          <td class="dim" style="font-size:12px">${p.isHome?'🏠':'✈'} ${p.opponent||'?'}</td>
          <td class="mono r dim">${sc.toFixed(2)}</td>
          ${ptsCell}
          <td class="mono dim r">${H.numFmt(p.FDR_next,1)}</td>
          <td class="mono dim r">${H.numFmt(p.PPG,1)}</td>
          <td class="mono dim r">£${p.Price.toFixed(1)}</td>
        </tr>`);
      });
    }

    // Total & Rank rows
    if (ptsCol) {
      rows.push(`<tr class="row-total">
        <td style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:var(--text3)">Total</td>
        <td colspan="3" class="dim" style="font-size:12px">11 pemain</td>
        <td class="mono r" style="font-size:18px;font-weight:700;color:var(--blue)">${f.total.toFixed(2)}</td>
        <td class="mono r" style="font-size:14px;color:var(--text2)">${f.totalActual}</td>
        <td></td><td></td><td></td></tr>`);
      rows.push(`<tr class="row-total-pts">
        <td style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:var(--gold)">+ Captain</td>
        <td colspan="3" class="dim" style="font-size:12px">${f.cap?f.cap.Player+' ×2':''}</td>
        <td></td>
        <td class="mono r" style="font-size:20px;font-weight:800;color:var(--green)">${f.totalWithCap}</td>
        <td></td><td></td><td></td></tr>`);
    } else {
      rows.push(`<tr class="row-total">
        <td style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:var(--text3)">Total</td>
        <td colspan="3" class="dim" style="font-size:12px">XI + Bench (${11 + (f.bench?.length||0)} pemain)</td>
        <td class="mono r" style="font-size:18px;font-weight:700;color:var(--green)">${f.total.toFixed(2)}</td>
        <td></td><td></td><td class="mono r dim" style="font-size:13px">£${(f.totalPrice||0).toFixed(1)}</td></tr>`);
    }
    rows.push(`<tr class="row-rank">
      <td style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:var(--text3)">Rank</td>
      <td colspan="3" class="dim" style="font-size:12px">dari ${Store.formations.length} formasi</td>
      <td class="mono r" style="font-size:20px;font-weight:800;color:${f.rank===1?'var(--gold)':f.rank===2?'#90caf9':f.rank===3?'var(--purple)':'var(--text2)'}">#${f.rank}</td>
      ${ptsCol?'<td></td>':''}<td></td><td></td><td></td></tr>`);
    return rows.join('');
  },

  _pitch(f) {
    const hasLive = f.hasLive;
    const chip=(p,ex='')=>{
      if(!p) return `<div class="player-chip empty"><div class="pc-photo"><div class="p-shirt sh-default"></div></div></div>`;
      const d=p.doubt?' doubt':'';
      const isCap = f.cap && p.id===f.cap.id;
      const isVC  = f.vc && p.id===f.vc.id;
      const capBadge = isCap ? '<div class="p-cap-badge cap-badge">C</div>' : isVC ? '<div class="p-cap-badge vc-badge">V</div>' : '';
      const lp = H.gwPts(p.id, p.livePoints, p.liveMinutes, isCap ? 2 : 1);
      const ptsHtml = hasLive && lp!=null && lp!==''
        ? `<div class="p-chip-pts ${H.ptsClass(lp)}">${lp}</div>`
        : '';
      const tip = `${p.Player} (${p.Team})\n${p.Position} · £${p.Price.toFixed(1)}\nGWScore: ${p.GWScore.toFixed(2)}\nFDR: ${H.numFmt(p.FDR_next,1)} · ${p.isHome?'Home':'Away'} vs ${p.opponent||'?'}\nPPG: ${H.numFmt(p.PPG,1)} · xGI: ${H.numFmt(p.xGI,2)}${p.isBlank?' · ⛔ BLANK':''}${p.isDGW?' · 2️⃣ DGW':''}`;
      const oppLabel = p.isBlank ? '<span class="p-opp-blank">⛔</span>'
        : `<span class="p-opp-vs">${p.opponent||'?'}</span><span class="p-opp-ha">(${p.isHome?'H':'A'})</span>`;
      return `<div class="player-chip${isCap?' is-cap':isVC?' is-vc':''}${d}" data-pid="${p.id}" title="${tip}">
        ${H.pitchPhoto(p, capBadge)}
        <div class="pc-plate">
          <div class="p-chip-name">${p.Player.split(' ').slice(-1)[0]}</div>
          <div class="pc-meta"><span class="p-chip-score${d}">${p.GWScore.toFixed(1)}</span><span class="p-chip-fixture">${oppLabel}</span></div>
        </div>
        ${ptsHtml}
      </div>`;
    };
    const ptsHeader = hasLive
      ? ` — <span style="color:var(--green)">${f.totalWithCap} pts</span>`
      : '';
    return `<div class="pitch-wrap">
      <div class="section-title">Pitch View${ptsHeader}</div>
      <div class="pitch">
        <svg class="pitch-lines" viewBox="0 0 100 150" preserveAspectRatio="none">
          <rect x="5" y="5" width="90" height="140" rx="1" stroke="white" stroke-width=".8" fill="none"/>
          <line x1="5" y1="75" x2="95" y2="75" stroke="white" stroke-width=".4"/>
          <circle cx="50" cy="75" r="12" stroke="white" stroke-width=".4" fill="none"/>
          <rect x="25" y="5" width="50" height="18" stroke="white" stroke-width=".4" fill="none"/>
          <rect x="37" y="5" width="26" height="9" stroke="white" stroke-width=".4" fill="none"/>
          <rect x="25" y="127" width="50" height="18" stroke="white" stroke-width=".4" fill="none"/>
          <rect x="37" y="136" width="26" height="9" stroke="white" stroke-width=".4" fill="none"/>
        </svg>
        <div class="pitch-inner">
          <div class="pitch-row" style="flex:1.2">${f.fwd.map(p=>chip(p)).join('')}</div>
          <div class="pitch-row" style="flex:1.4">${f.mid.map(p=>chip(p)).join('')}</div>
          <div class="pitch-row" style="flex:1.4">${f.def.map(p=>chip(p)).join('')}</div>
          <div class="pitch-row" style="flex:1">${chip(f.gk)}</div>
        </div>
      </div>
    </div>`;
  },

  // ── Evaluasi Poin — Perbandingan poin aktual semua formasi ──
  lineupEval() {
    const fms = Store.formations;
    if (!fms.length) return H.error('Data belum siap.');
    // Evaluasi hanya untuk GW berjalan / yang sudah berjalan — bukan GW depan (mode Auto = GW depan)
    if ((!Store.targetGW || Store.targetGW > Store.currentGW) && Store.currentGW > 0 && !Store._evalSwitching) {
      Store._evalSwitching = true;
      // Ditunda satu langkah: bila datanya sudah termuat, changeTargetGW langsung merender,
      // dan hasilnya akan tertimpa pesan "Memuat…" di bawah.
      Promise.resolve().then(() => {
        const done = UI.changeTargetGW(Store.currentGW);
        Store._evalAuto = true;
        return done;
      }).finally(() => { Store._evalSwitching = false; });
      return H.info(`Memuat evaluasi GW${Store.currentGW}…`);
    }
    const targetGW = Store.targetGW || Store.currentGW;
    const isPast = Store.targetGW > 0 && Store.targetGW <= Store.currentGW;
    const hasLive = fms[0]?.hasLive && isPast;

    if (!hasLive) {
      if (Store.targetGW > 0 && Store.targetGW < Store.currentGW) {
        return H.gwTargetBanner() + `
          <div class="error-box">
            ⚠ <b>Data poin GW${targetGW} gagal dimuat.</b><br>
            Pastikan <code>live-all.json</code> sudah di-generate via GitHub Actions (<code>fetch-fpl.js</code>).<br>
            Atau coba klik ulang GW${targetGW} di dropdown — akan mencoba direct fetch + CORS proxy.
          </div>`;
      }
      return H.gwTargetBanner() + H.info(`Data poin aktual belum tersedia untuk GW${targetGW}. Poin muncul setelah pertandingan dimulai.`);
    }

    // Sort formations by actual pts
    const byPts = [...fms].sort((a,b)=>b.totalWithCap-a.totalWithCap);
    const maxPts = Math.max(...byPts.map(f=>f.totalWithCap), 1);
    const bestPtsForm = byPts[0];
    // Formasi yang direkomendasikan = skor prediksi tertinggi (bukan poin tertinggi)
    let bestForm = [...fms].sort((a,b)=>b.total-a.total)[0];
    // Rekomendasi asli yang disimpan bot sebelum deadline (bukan hasil hitung ulang)
    const savedRec = Store._recsData?.[targetGW];
    if (savedRec) {
      const byId = new Map((Store.players||[]).map(p=>[p.id,p]));
      const all = savedRec.xi.map(x => {
        const p = byId.get(x.id);
        return p ? {...p, GWScore: x.score, opponent: x.opp || p.opponent} : null;
      }).filter(Boolean);
      const cap = all.find(p=>p.id===savedRec.captain) || null;
      const totalActual = all.reduce((s,p)=>s+(p.livePoints??0),0);
      const capBonus = cap?.livePoints ?? 0;
      if (all.length) bestForm = { name: savedRec.formation, total: savedRec.total, all, cap, rank: 1, totalActual, capBonus, totalWithCap: totalActual + capBonus, saved: true, model: savedRec.model || 'weights' };
    }
    const recPtsRank = 1 + byPts.filter(f=>f.totalWithCap>bestForm.totalWithCap).length;

    // Percentile for eval
    let evalPercentile = '';
    if (bestForm.totalWithCap) {
      const gwEvent = Store.bootstrap?.events?.find(e => e.id === targetGW);
      const avgScore = gwEvent?.average_entry_score || 0;
      const highestScore = gwEvent?.highest_score || 100;
      if (avgScore > 0) {
        const std = Math.max(avgScore * 0.45, 10);
        const z = (bestForm.totalWithCap - avgScore) / std;
        const pctile = Math.min(99.9, Math.max(0.1, 100 / (1 + Math.exp(-1.7 * z))));
        const top = (100 - pctile).toFixed(1);
        const pct = H._pctLabel(pctile);
        evalPercentile = `
        <div class="eval-stat">
          <div class="eval-stat-label">GW Avg</div>
          <div class="eval-stat-val dim">${avgScore}</div>
        </div>
        <div class="eval-stat highlight">
          <div class="eval-stat-label">Ranking</div>
          <div class="eval-stat-val" style="color:${pct.color}">${pct.emoji} Top ${pct.top}%</div>
          <div style="font-size:10px;color:var(--text3);margin-top:2px">${pct.label}</div>
        </div>`;
      }
    }

    // Summary
    let html = `
      <div class="eval-summary-strip">
        <div class="eval-stat highlight">
          <div class="eval-stat-label">Formasi Rekomendasi</div>
          <div class="eval-stat-val" style="color:var(--gold)">${bestForm.name}</div>
          <div style="font-size:10px;color:var(--text3);margin-top:2px">GW Score ${bestForm.total.toFixed(2)}</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">Total Poin Rekomendasi</div>
          <div class="eval-stat-val" style="color:var(--green)">${bestForm.totalWithCap}</div>
          <div style="font-size:10px;color:var(--text3);margin-top:2px">Peringkat poin #${recPtsRank} dari ${fms.length} formasi</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">Formasi Poin Tertinggi</div>
          <div class="eval-stat-val" style="color:var(--blue)">${bestPtsForm.name} (${bestPtsForm.totalWithCap})</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">Captain Rekomendasi</div>
          <div class="eval-stat-val" style="color:var(--gold)">${bestForm.cap?bestForm.cap.Player+' ('+((bestForm.cap.livePoints||0)*2)+' pts)':'–'}</div>
        </div>
        ${evalPercentile}
      </div>`;

    // Ranking table
    html += `
      ${H.gwTargetBanner()}
      <div class="section-title">Ranking Formasi — Poin Aktual GW${targetGW}${isPast?' (Backtest)':''}</div>
      <div class="table-wrap">
        <table>
          <thead><tr>
            <th class="c">#</th><th>Formasi</th>
            <th class="r">GW Score</th><th class="r">Rank Score</th>
            <th class="r">Poin (11)</th><th class="r">Cap Bonus</th>
            <th class="r">Total Poin</th><th class="r">Rank Poin</th>
            <th>Bar</th>
          </tr></thead>
          <tbody>`;

    byPts.forEach((fm, i) => {
      const pct = Math.round(fm.totalWithCap / maxPts * 100);
      const barColor = i===0?'var(--gold)':i===1?'var(--blue)':'var(--border2)';
      html += `<tr class="${i===0?'row-best':''}">
        <td class="c mono" style="font-size:18px;font-weight:800;color:${i===0?'var(--gold)':i===1?'#90caf9':i===2?'var(--purple)':'var(--text3)'}">${i+1}</td>
        <td style="font-size:16px;font-weight:700;letter-spacing:1px">${fm.name}</td>
        <td class="mono r ${H.scoreClass(fm.total/10)}">${fm.total.toFixed(2)}</td>
        <td class="mono dim r">#${fm.rank}</td>
        <td class="mono r">${fm.totalActual}</td>
        <td class="mono r" style="color:var(--gold)">+${fm.capBonus}</td>
        <td class="mono r" style="font-weight:800;font-size:16px;color:var(--green)">${fm.totalWithCap}</td>
        <td class="mono c" style="font-weight:700;color:${i===0?'var(--gold)':'var(--text3)'}">#${i+1}</td>
        <td style="min-width:160px">
          <div class="eval-bar"><div class="eval-bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
        </td>
      </tr>`;
    });
    html += `</tbody></table></div>`;

    // Model quality: correlation between score rank and points rank
    const scoreRanks = fms.map(fm => fm.rank);
    const ptsRanks = fms.map(fm => byPts.findIndex(x=>x.name===fm.name)+1);
    // Spearman rank correlation
    const n = scoreRanks.length;
    const dSq = scoreRanks.reduce((s,sr,i) => s + Math.pow(sr - ptsRanks[i], 2), 0);
    const spearman = +(1 - (6 * dSq) / (n * (n*n - 1))).toFixed(3);
    const qualColor = spearman >= 0.8 ? 'var(--green)' : spearman >= 0.5 ? 'var(--gold)' : 'var(--red)';
    const qualLabel = spearman >= 0.8 ? '✓ Model Baik' : spearman >= 0.5 ? '↔ Cukup' : '✗ Perlu Tune';
    const bestScoreForm = [...fms].sort((a,b)=>b.total-a.total)[0];
    const bestPtsFormName = byPts[0]?.name;
    const match = bestScoreForm.name === bestPtsFormName;

    html += `
      <div class="stat-strip" style="margin-top:16px">
        <div class="stat-box">
          <div class="stat-label">Model Correlation</div>
          <div class="stat-val" style="color:${qualColor}">${spearman}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Kualitas Model</div>
          <div class="stat-val" style="font-size:13px;color:${qualColor}">${qualLabel}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Best Score = Best Pts?</div>
          <div class="stat-val" style="color:${match?'var(--green)':'var(--red)'}">${match?'✓ Ya':'✗ Tidak'} (${bestScoreForm.name} vs ${bestPtsFormName})</div>
        </div>
      </div>`;

    // Detail pemain formasi terbaik
    html += `
      <div class="section-title" style="margin-top:24px">Detail Poin Rekomendasi — ${bestForm.name} (Total: ${bestForm.totalWithCap} pts) · GW${targetGW}${bestForm.saved && (bestForm.model === 'xpts') !== Store.usingXpts ? ` · <span class="dim">skor dari model ${bestForm.model === 'xpts' ? 'xPts' : 'bobot kriteria'}, tidak sebanding dengan skor formasi di atas</span>` : ''}</div>
      <div class="table-wrap">
        <table>
          <thead><tr>
            <th>Pos</th><th>Pemain</th><th>Tim</th><th>Lawan</th>
            <th class="r">GWScore</th><th class="r">Poin</th><th class="c">Cap</th><th class="r">Kontribusi</th>
          </tr></thead>
          <tbody>`;

    (bestForm.all||[]).forEach(p => {
      const isCap = bestForm.cap && p.id===bestForm.cap.id;
      const pts = p.livePoints ?? 0;
      const contrib = isCap ? pts*2 : pts;
      html += `<tr class="${isCap?'row-cap':''}">
        <td>${H.posPill(p.Position)}</td>
        <td style="font-weight:600">${H.pLink(p)}${p.doubt?' <span class="doubt-tag">⚠</span>':''}</td>
        <td>${H.teamTag(p.Team)}</td>
        <td class="dim" style="font-size:12px">${p.isHome?'🏠':'✈'} ${p.opponent||'?'}</td>
        <td class="mono r ${H.gwClass(p.GWScore)}">${p.GWScore.toFixed(2)}</td>
        <td class="mono r ${H.ptsClass(H.gwPts(p.id,p.livePoints,p.liveMinutes))}" style="font-weight:700">${H.gwPts(p.id,p.livePoints,p.liveMinutes)??'–'}</td>
        <td class="c">${isCap?'<span style="background:var(--gold);color:#000;padding:1px 6px;border-radius:3px;font-size:10px;font-weight:800">C ×2</span>':''}</td>
        <td class="mono r" style="font-weight:700;color:${contrib>=8?'var(--green)':contrib>=4?'var(--blue)':'var(--text3)'}">${typeof H.gwPts(p.id,p.livePoints,p.liveMinutes)==='number'?contrib:(H.gwPts(p.id,p.livePoints,p.liveMinutes)??contrib)}</td>
      </tr>`;
    });

    const totalContrib = (bestForm.all||[]).reduce((s,p)=>{
      const pts=p.livePoints??0;
      return s+(bestForm.cap&&p.id===bestForm.cap.id?pts*2:pts);
    },0);

    html += `<tr class="row-total">
      <td colspan="7" style="font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:var(--text3)">Total Kontribusi (termasuk captain ×2)</td>
      <td class="mono r" style="font-size:20px;font-weight:800;color:var(--green)">${totalContrib}</td>
    </tr></tbody></table></div>`;

    // Accuracy analysis
    html += `
      <div class="section-title" style="margin-top:24px">Akurasi Prediksi — GW Score vs Poin Aktual</div>
      <div class="eval-accuracy-grid">`;

    const allSelected = new Map();
    fms.forEach(fm => (fm.all||[]).forEach(p => { if(!allSelected.has(p.id)) allSelected.set(p.id,p); }));
    const uniquePlayers = [...allSelected.values()].sort((a,b)=>(b.livePoints??0)-(a.livePoints??0));

    html += `<div class="table-wrap"><table>
      <thead><tr><th>Pos</th><th>Pemain</th><th>Tim</th>
        <th class="r">GWScore</th><th class="r">Poin Aktual</th><th class="r">Selisih</th><th>Akurasi</th>
      </tr></thead><tbody>`;

    uniquePlayers.forEach(p => {
      const pts = p.livePoints ?? 0;
      const diff = pts - p.GWScore;
      const pct  = p.GWScore > 0 ? Math.min(100, Math.round(pts / p.GWScore * 100)) : 0;
      html += `<tr>
        <td>${H.posPill(p.Position)}</td>
        <td style="font-weight:600">${H.pLink(p)}</td>
        <td>${H.teamTag(p.Team)}</td>
        <td class="mono r ${H.gwClass(p.GWScore)}">${p.GWScore.toFixed(2)}</td>
        <td class="mono r ${H.ptsClass(H.gwPts(p.id,p.livePoints,p.liveMinutes))}" style="font-weight:700">${H.gwPts(p.id,p.livePoints,p.liveMinutes)??'–'}</td>
        <td class="mono r" style="color:${diff>=0?'var(--green)':'var(--red)'}">
          ${p.livePoints!=null?(diff>=0?'+':'')+diff.toFixed(1):'–'}
        </td>
        <td style="min-width:100px">
          <div class="eval-bar"><div class="eval-bar-fill" style="width:${pct}%;background:${pct>=70?'var(--green)':pct>=40?'var(--gold)':'var(--red)'}"></div></div>
        </td>
      </tr>`;
    });

    html += `</tbody></table></div></div>`;
    return html;
  },

  // ── Scout Weight (read-only) ───────────────────────────
  scoutWeight() {
    if (!Store.scoutWeights) Store.scoutWeights = JSON.parse(JSON.stringify(CFG.SCOUT_WEIGHTS));
    return this._criteriaWeightPanel('scout', Store.scoutWeights, 'Scout Scoring Weights',
      'Edit bobot lalu klik <b>Apply</b>. Total tiap posisi harus = 100%.');
  },

  scoutOptimize() {
    return this._optimizePanel('scout');
  },

  // ══════════════════════════════════════════════════════
  // PRICE CHANGE PREDICTOR
  // ══════════════════════════════════════════════════════
  pricePredictor() {
    if (!Store.bootstrap) return H.info('Data belum dimuat.');
    const bs = Store.bootstrap;
    const teamMap = {};
    bs.teams.forEach(t => { teamMap[t.id] = t; });

    // FPL price change threshold: ~100K net transfers for £0.1 change
    // We estimate probability based on net transfer ratio
    const players = bs.elements.filter(p => p.status !== 'u').map(p => {
      const netIn  = (+p.transfers_in_event || 0);
      const netOut = (+p.transfers_out_event || 0);
      const net    = netIn - netOut;
      const tsb    = +p.selected_by_percent || 0;
      // Total FPL managers ~11M, but active ~4M
      const activeMgrs = 4000000;
      const owned = Math.round(tsb / 100 * activeMgrs);
      // Threshold: need ~ownership/10 net transfers for price change
      const threshold = Math.max(owned * 0.04, 50000);
      const riseProb  = net > 0 ? Math.min(99, Math.round(net / threshold * 100)) : 0;
      const fallProb  = net < 0 ? Math.min(99, Math.round(Math.abs(net) / threshold * 100)) : 0;
      const direction = riseProb > 50 ? 'rise' : fallProb > 50 ? 'fall' : 'stable';
      const costChange = (+p.cost_change_event || 0) / 10;
      const costStart  = (+p.cost_change_start || 0) / 10;

      return {
        id: p.id,
        Player: p.web_name,
        Team: teamMap[p.team]?.short_name || '?',
        Position: ['','GK','DEF','MID','FWD'][p.element_type] || '?',
        Price: p.now_cost / 10,
        TSB: tsb,
        TIn: netIn,
        TOut: netOut,
        Net: net,
        riseProb, fallProb, direction,
        costChange, costStart,
        status: p.status,
      };
    });

    // Sort by probability (highest first)
    const risers = [...players].filter(p => p.riseProb > 20).sort((a,b) => b.riseProb - a.riseProb).slice(0, 20);
    const fallers = [...players].filter(p => p.fallProb > 20).sort((a,b) => b.fallProb - a.fallProb).slice(0, 20);

    const makeRow = (p, type) => {
      const prob = type === 'rise' ? p.riseProb : p.fallProb;
      const probColor = prob >= 80 ? 'var(--green)' : prob >= 50 ? 'var(--gold)' : 'var(--text2)';
      const probBar = `<div class="corr-bar" style="width:60px"><div class="corr-fill ${type==='rise'?'corr-pos':'corr-neg'}" style="width:${prob}%"></div></div>`;
      const arrow = type === 'rise' ? '📈' : '📉';
      return `<tr>
        <td>${H.posPill(p.Position)}</td>
        <td style="font-weight:600">${H.pLink(p)}</td>
        <td>${H.teamTag(p.Team)}</td>
        <td class="mono r">£${p.Price.toFixed(1)}</td>
        <td class="mono r" style="color:${type==='rise'?'var(--green)':'var(--red)'}">${p.costChange>=0?'+':''}${p.costChange.toFixed(1)}</td>
        <td class="mono r s-hi">${p.TIn.toLocaleString()}</td>
        <td class="mono r s-lo">${p.TOut.toLocaleString()}</td>
        <td class="mono r" style="color:${p.Net>0?'var(--green)':'var(--red)'}${p.Net===0?';color:var(--text3)':''}">${p.Net>0?'+':''}${p.Net.toLocaleString()}</td>
        <td class="mono c" style="color:${probColor};font-weight:700">${arrow} ${prob}%</td>
        <td>${probBar}</td>
      </tr>`;
    };

    const riseRows = risers.map(p => makeRow(p, 'rise')).join('');
    const fallRows = fallers.map(p => makeRow(p, 'fall')).join('');

    const tableHead = `<thead><tr>
      <th>Pos</th><th>Pemain</th><th>Tim</th><th class="r">Harga</th><th class="r">Δ GW</th>
      <th class="r">In</th><th class="r">Out</th><th class="r">Net</th><th class="c">Prob</th><th></th>
    </tr></thead>`;

    return `
      <div class="section-title">💰 Price Change Predictor — GW${Store.currentGW||'–'}</div>
      ${H.info('Prediksi kenaikan/penurunan harga berdasarkan net transfer relatif terhadap ownership. Threshold bervariasi per pemain.')}

      <div class="two-col">
        <div>
          <div class="section-title" style="color:var(--green)">📈 Likely to Rise (${risers.length})</div>
          <div class="table-wrap" style="max-height:500px;overflow-y:auto">
            <table>${tableHead}<tbody>${riseRows||'<tr><td colspan="10" class="dim c">Tidak ada kandidat naik harga</td></tr>'}</tbody></table>
          </div>
        </div>
        <div>
          <div class="section-title" style="color:var(--red)">📉 Likely to Fall (${fallers.length})</div>
          <div class="table-wrap" style="max-height:500px;overflow-y:auto">
            <table>${tableHead}<tbody>${fallRows||'<tr><td colspan="10" class="dim c">Tidak ada kandidat turun harga</td></tr>'}</tbody></table>
          </div>
        </div>
      </div>`;
  },

  // ══════════════════════════════════════════════════════
  // DIFFERENTIAL FINDER
  // ══════════════════════════════════════════════════════
  differentialFinder() {
    if (!Store.scoredPlayers.length) return H.info('Data belum dimuat.');

    const maxTSB = +(Store._diffMaxTSB || 10);
    const posFilter = Store._diffPos || 'ALL';

    const fBtns = ['ALL','GK','DEF','MID','FWD'].map(p =>
      `<button class="filter-btn ${posFilter===p?'active':''}"
        onclick="Store._diffPos='${p}';Nav.goSubtab('scout','diff')">${p}</button>`
    ).join('');

    const tsbSlider = `
      <div style="display:flex;align-items:center;gap:10px;margin-left:auto">
        <span class="dim" style="font-size:11px">Max TSB:</span>
        <input type="range" min="1" max="30" step="1" value="${maxTSB}" class="fdr-slider"
          oninput="Store._diffMaxTSB=+this.value;document.getElementById('diff-tsb-val').textContent=this.value+'%';Nav.goSubtab('scout','diff')">
        <span id="diff-tsb-val" class="mono" style="font-size:12px;color:var(--gold);min-width:30px">${maxTSB}%</span>
      </div>`;

    const diffs = Store.scoredPlayers
      .filter(p => p.TSB <= maxTSB && p.TSB > 0)
      .filter(p => posFilter === 'ALL' || p.Position === posFilter)
      .filter(p => !p.isBlank)
      .sort((a,b) => b.GWScore - a.GWScore)
      .slice(0, 30);

    const rows = diffs.map((p,i) => {
      const sc = p.GWScore;
      const diffScore = +(sc * (1 + (10 - p.TSB) / 10)).toFixed(2); // Bonus for low ownership
      return `<tr>
        <td class="dim">${i+1}</td>
        <td>${H.posPill(p.Position)}</td>
        <td style="font-weight:600">${H.pLink(p)}${p.doubt?'<span class="doubt-tag">⚠</span>':''}</td>
        <td>${H.teamTag(p.Team)}</td>
        <td class="mono r ${H.gwClass(sc)}">${sc.toFixed(2)}</td>
        <td class="mono r" style="color:var(--gold);font-weight:700">${diffScore.toFixed(2)}</td>
        <td class="mono r dim">${H.pct(p.TSB)}</td>
        <td class="c">${p.isHome?'🏠':'✈'} <span class="dim" style="font-size:11px">${p.opponent}</span></td>
        <td class="mono r">${H.numFmt(p.FDR_next,1)}</td>
        <td class="mono r">${H.numFmt(p.Form,1)}</td>
        <td class="mono r">${H.numFmt(p.PPG,1)}</td>
        <td class="mono r">${H.numFmt(p.xGI,2)}</td>
        <td class="mono dim r">£${p.Price.toFixed(1)}</td>
      </tr>`;
    }).join('');

    return `
      <div class="section-title">🔮 Differential Finder — TSB ≤ ${maxTSB}%</div>
      ${H.info('Pemain dengan ownership rendah tapi skor tinggi. <b>Diff Score</b> = GWScore × bonus low-ownership. Ideal untuk mengejar rank.')}
      <div class="filters">
        ${fBtns}
        ${tsbSlider}
      </div>
      <div class="table-wrap max-h">
        <table>
          <thead><tr>
            <th>#</th><th>Pos</th><th>Pemain</th><th>Tim</th>
            <th class="r" title="GW Score standar">Score</th>
            <th class="r" title="Score × bonus ownership rendah" style="color:var(--gold)">Diff Score</th>
            <th class="r">TSB%</th><th>Lawan</th><th class="r">FDR</th>
            <th class="r">Form</th><th class="r">PPG</th><th class="r">xGI</th><th class="r">£</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },

  // ══════════════════════════════════════════════════════
  // CAPTAIN SIMULATOR
  // ══════════════════════════════════════════════════════
  captainSimulator() {
    if (!Store.scoredPlayers.length) return H.info('Data belum dimuat.');

    const bs = Store.bootstrap;
    const liveMap = {};
    if (Store.liveEvent?.elements) Store.liveEvent.elements.forEach(e => { liveMap[e.id] = e.stats; });

    // Top captain candidates: sort by weighted captain score
    const candidates = Store.scoredPlayers
      .filter(p => !p.isBlank && p.Position !== 'GK')
      .map(p => {
        const live = liveMap[p.id];
        const livePts = live?.total_points ?? null;
        const liveMin = live?.minutes ?? null;
        // Captain score: heavily weight form, xGI, PPG, and FDR
        const capScore = +(
          (p.scores?.form || 0) * 0.25 +
          (p.scores?.xgi || 0) * 0.25 +
          (p.scores?.ppg || 0) * 0.20 +
          (p.scores?.fdr_short || 0) * 0.15 +
          (p.scores?.home || 0) * 0.05 +
          (p.scores?.ep_next || 0) * 0.10
        ).toFixed(2);
        const ep = +(bs?.elements?.find(e => e.id === p.id)?.ep_next || 0);
        return { ...p, capScore: +capScore, ep, livePts, liveMin };
      })
      .sort((a,b) => b.capScore - a.capScore)
      .slice(0, 10);

    const hasLive = candidates.some(c => c.livePts != null);

    const rows = candidates.map((p,i) => {
      const medal = i===0?'🥇':i===1?'🥈':i===2?'🥉':'';
      const liveCol = hasLive
        ? (() => { const lp = H.gwPts(p.id, p.livePts, p.liveMin, 1, Store.currentGW);
            return `<td class="mono r ${H.ptsClass(lp)}" style="font-weight:700">${typeof lp==='number'?`${lp} → <b style="color:var(--gold)">${lp*2}</b>`:(lp??'')}</td>`; })()
        : '';
      return `<tr class="${i===0?'highlight-row':''}">
        <td style="font-size:16px;text-align:center">${medal||i+1}</td>
        <td>${H.posPill(p.Position)}</td>
        <td style="font-weight:${i<3?700:400}">${H.pLink(p)}${p.doubt?'<span class="doubt-tag">⚠</span>':''}${p.isDGW?'<span style="color:var(--blue);font-size:10px"> 2GW</span>':''}</td>
        <td>${H.teamTag(p.Team)}</td>
        <td class="c">${p.isHome?'🏠':'✈'} <span class="dim" style="font-size:11px">${p.opponent}</span></td>
        <td class="mono r ${H.fdrClass(p.FDR_next)}" style="font-weight:700">${H.numFmt(p.FDR_next,1)}</td>
        <td class="mono r ${H.scoreClass(p.capScore)}" style="font-size:15px;font-weight:700">${p.capScore}</td>
        <td class="mono r">${H.numFmt(p.ep,1)}</td>
        <td class="mono r">${H.numFmt(p.Form,1)}</td>
        <td class="mono r">${H.numFmt(p.PPG,1)}</td>
        <td class="mono r">${H.numFmt(p.xGI,2)}</td>
        <td class="mono dim r">${H.pct(p.TSB)}</td>
        ${liveCol}
      </tr>`;
    }).join('');

    // Breakdown chart for top 3
    const top3 = candidates.slice(0,3);
    const factors = [
      {key:'form', label:'Form', w:25},
      {key:'xgi', label:'xGI', w:25},
      {key:'ppg', label:'PPG', w:20},
      {key:'fdr_short', label:'FDR', w:15},
      {key:'ep_next', label:'EP', w:10},
      {key:'home', label:'H/A', w:5},
    ];
    const breakdownRows = factors.map(f => {
      const cells = top3.map(p => {
        const v = p.scores?.[f.key] || 0;
        return `<td class="mono c ${H.scoreClass(v)}">${v.toFixed(1)}</td>`;
      }).join('');
      return `<tr><td>${f.label} <span class="dim">(${f.w}%)</span></td>${cells}</tr>`;
    }).join('');
    const totalCells = top3.map(p => `<td class="mono c" style="font-weight:700;color:var(--green);font-size:15px">${p.capScore}</td>`).join('');
    const breakdownHead = top3.map(p => `<th class="c" style="min-width:80px">${p.Player.split(' ').slice(-1)[0]}</th>`).join('');

    return `
      <div class="section-title">👑 Captain Simulator — GW${Store.currentGW||'–'}</div>
      ${H.info('Captain Score = Form(25%) + xGI(25%) + PPG(20%) + FDR(15%) + EP(10%) + Home(5%). Pemain terbaik untuk captain minggu ini.')}

      <div class="two-col">
        <div>
          <div class="section-title">Top 10 Kandidat Captain</div>
          <div class="table-wrap" style="max-height:500px;overflow-y:auto">
            <table>
              <thead><tr>
                <th class="c">#</th><th>Pos</th><th>Pemain</th><th>Tim</th><th>Lawan</th>
                <th class="r">FDR</th><th class="r" style="color:var(--gold)">Cap Score</th>
                <th class="r">EP</th><th class="r">Form</th><th class="r">PPG</th><th class="r">xGI</th>
                <th class="r">TSB%</th>${hasLive?'<th class="r">Live (×2)</th>':''}
              </tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
        </div>
        <div>
          <div class="section-title">Perbandingan Top 3</div>
          <div class="table-wrap">
            <table class="weight-table">
              <thead><tr><th>Faktor</th>${breakdownHead}</tr></thead>
              <tbody>${breakdownRows}</tbody>
              <tfoot><tr class="wt-trow"><td>Total</td>${totalCells}</tr></tfoot>
            </table>
          </div>
          <div class="info-box" style="margin-top:14px">
            <b>Rekomendasi Captain:</b><br>
            🥇 <b style="color:var(--green)">${top3[0]?.Player||'–'}</b> (${top3[0]?.Team||''}) — Score ${top3[0]?.capScore||0}
            ${top3[0]?.isHome?', bermain di kandang':''}
            ${top3[0]?.isDGW?' 🔥 Double GW!':''}
            <br>
            🥈 Alternatif: <b>${top3[1]?.Player||'–'}</b> (${top3[1]?.capScore||0})
            &nbsp;|&nbsp;
            🥉 <b>${top3[2]?.Player||'–'}</b> (${top3[2]?.capScore||0})
          </div>
        </div>
      </div>`;
  },

  // ══════════════════════════════════════════════════════
  // HEAD-TO-HEAD DASHBOARD
  // ══════════════════════════════════════════════════════
  headToHead() {
    const managers = Store.leagueManagers || [];
    if (!managers.length) return H.info('Data liga belum dimuat.');
    const m1Id = Store._h2h1 || managers[0]?.entryId;
    const m2Id = Store._h2h2 || (managers.length > 1 ? managers[1].entryId : managers[0]?.entryId);

    const sel = (id, storeKey) => `<select class="header-select" style="max-width:200px" onchange="Store.${storeKey}=+this.value;Nav.goSubtab('league','h2h')">
      ${managers.map(m => `<option value="${m.entryId}" ${m.entryId==id?'selected':''}>${m.entryName}</option>`).join('')}</select>`;

    const h1 = Store.managerHistory[m1Id] || Store.managerHistory[String(m1Id)];
    const h2 = Store.managerHistory[m2Id] || Store.managerHistory[String(m2Id)];
    const e1 = h1?.current || (Array.isArray(h1) ? h1 : []);
    const e2 = h2?.current || (Array.isArray(h2) ? h2 : []);
    const m1 = managers.find(m => m.entryId == m1Id) || {};
    const m2 = managers.find(m => m.entryId == m2Id) || {};

    const gwLabels = [...new Set([...e1,...e2].map(e => Number(e.event)))].sort((a,b)=>a-b);
    let w1=0, w2=0, draws=0;
    const rows = gwLabels.map(gw => {
      const p1 = Number(e1.find(e=>Number(e.event)===gw)?.points || 0);
      const p2 = Number(e2.find(e=>Number(e.event)===gw)?.points || 0);
      if (p1>p2) w1++; else if (p2>p1) w2++; else draws++;
      const cls1 = p1>p2?'s-hi':p1<p2?'s-lo':'';
      const cls2 = p2>p1?'s-hi':p2<p1?'s-lo':'';
      return `<tr><td class="c dim">GW${gw}</td><td class="mono r ${cls1}">${p1}</td><td class="mono r ${cls2}">${p2}</td><td class="c dim">${p1-p2>0?'+':''}${p1-p2}</td></tr>`;
    }).join('');

    const t1 = m1.total || e1.reduce((s,e)=>Math.max(s,Number(e.total_points)||0),0);
    const t2 = m2.total || e2.reduce((s,e)=>Math.max(s,Number(e.total_points)||0),0);

    return `
      ${UI.leagueSelectHTML()}
      <div class="section-title">⚔ Head-to-Head</div>
      <div style="display:flex;gap:12px;margin-bottom:16px;align-items:center;flex-wrap:wrap">
        ${sel(m1Id,'_h2h1')} <span style="color:var(--gold);font-weight:700;font-size:18px">VS</span> ${sel(m2Id,'_h2h2')}
      </div>
      <div class="stat-strip">
        <div class="stat-box"><div class="stat-label"><span class="pl-link" data-entry="${m1.entryId}">${H.esc(m1.entryName||'?')}</span></div><div class="stat-val">${t1}</div></div>
        <div class="stat-box"><div class="stat-label">GW Menang</div><div class="stat-val" style="color:var(--green)">${w1} - ${draws} - ${w2}</div></div>
        <div class="stat-box"><div class="stat-label"><span class="pl-link" data-entry="${m2.entryId}">${H.esc(m2.entryName||'?')}</span></div><div class="stat-val">${t2}</div></div>
        <div class="stat-box"><div class="stat-label">Selisih</div><div class="stat-val ${t1>t2?'':'s-lo'}">${t1-t2>0?'+':''}${t1-t2}</div></div>
      </div>
      <div class="table-wrap max-h">
        <table>
          <thead><tr><th class="c">GW</th><th class="r">${m1.entryName||'Manager 1'}</th><th class="r">${m2.entryName||'Manager 2'}</th><th class="c">Δ</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },

  // ══════════════════════════════════════════════════════
  // SEASON PLANNER (FDR across remaining GWs)
  // ══════════════════════════════════════════════════════
  seasonPlanner() {
    if (!Store.bootstrap || !Store.fixtures) return H.info('Data belum dimuat.');
    const bs = Store.bootstrap;
    const teamMap = {};
    bs.teams.forEach(t => { teamMap[t.id] = t; });
    const upcoming = Store.fixtures.filter(f => !f.finished_provisional).sort((a,b)=>a.event-b.event);
    const gwRange = [...new Set(upcoming.map(f=>f.event))].sort((a,b)=>a-b);
    const type = Store.seasonPlannerType || 'def';

    const fc = Process.fdrCalc(bs);

    const teamData = bs.teams.map(t => {
      let totalFdr = 0, count = 0;
      const gwCells = gwRange.map(gwN => {
        const fixes = upcoming.filter(f=>f.event===gwN&&(f.team_h===t.id||f.team_a===t.id));
        if (!fixes.length) return { opp:'–', fdr:0, blank:true, dgw:false, isHome:false };
        return fixes.map(f => {
          const isH = f.team_h===t.id;
          const opp = teamMap[isH?f.team_a:f.team_h];
          const fdrD = fc.fdrDef(opp, isH, 1);
          const fdrA = fc.fdrAtk(opp, isH, 1);
          const fdr = type==='def'?fdrD : type==='atk'?fdrA : +((fdrD+fdrA)/2).toFixed(1);
          totalFdr += fdr; count++;
          return { opp:opp?.short_name||'?', fdr, blank:false, dgw:fixes.length>1, isHome:isH };
        });
      });
      return { team:t.short_name, id:t.id, avg: count>0?+(totalFdr/count).toFixed(1):null, gwCells };
    }).sort((a,b)=>(a.avg??9)-(b.avg??9));

    // Find rotation pairs (2 teams where combined FDR is consistently low)
    const pairs = [];
    for (let i=0;i<teamData.length;i++) {
      for (let j=i+1;j<teamData.length;j++) {
        const t1=teamData[i], t2=teamData[j];
        let combined=0, cnt=0;
        gwRange.forEach((_,gi)=>{
          const c1=t1.gwCells[gi], c2=t2.gwCells[gi];
          const f1=Array.isArray(c1)?Math.min(...c1.map(x=>x.fdr)):c1.fdr||3;
          const f2=Array.isArray(c2)?Math.min(...c2.map(x=>x.fdr)):c2.fdr||3;
          combined+=Math.min(f1,f2); cnt++;
        });
        pairs.push({t1:t1.team,t2:t2.team,avg:+(combined/cnt).toFixed(2)});
      }
    }
    pairs.sort((a,b)=>a.avg-b.avg);
    const topPairs = pairs.slice(0,5);

    const typeLabels = {def:'DEF — kesulitan bertahan vs serangan lawan',atk:'ATK — kesulitan menyerang vs pertahanan lawan',ovr:'OVR — rata-rata DEF & ATK'};
    const typeBtns = ['def','atk','ovr'].map(k=>
      `<button class="btn ${type===k?'btn-primary':'btn-ghost'}" onclick="Store.seasonPlannerType='${k}';Nav.goSubtab('fdr','season')" style="padding:4px 12px;font-size:11px">${k.toUpperCase()}</button>`
    ).join('');

    const gwHeaders = gwRange.map(g=>`<th class="c" style="font-size:9px;min-width:50px">GW${g}</th>`).join('');
    const trows = teamData.map(td => {
      const cells = td.gwCells.map(c => {
        if (!Array.isArray(c)) {
          if (c.blank) return `<td class="fdr-cell fdr-none">–</td>`;
          return `<td class="fdr-cell ${H.fdrClass(c.fdr)}"><div class="fc-opp">${c.opp}</div><div class="fc-ha">${c.isHome?'(H)':'(A)'}</div></td>`;
        }
        if (c.length === 1) {
          const x = c[0];
          return `<td class="fdr-cell ${H.fdrClass(x.fdr)}"><div class="fc-opp">${x.opp}</div><div class="fc-ha">${x.isHome?'(H)':'(A)'}</div></td>`;
        }
        const avgFdr = +(c.reduce((s,x)=>s+x.fdr,0)/c.length).toFixed(1);
        const fixItems = c.map(x => `<div class="fdr-dgw-fix ${H.fdrClass(x.fdr)}"><span class="${x.isHome?'fc-home':'fc-away'}">${x.opp} ${x.isHome?'(H)':'(A)'}</span></div>`).join('');
        return `<td class="fdr-cell fdr-dgw-cell ${H.fdrClass(avgFdr)}"><div class="fdr-dgw-badge">DGW</div>${fixItems}</td>`;
      }).join('');
      return `<tr><td style="font-weight:700;position:sticky;left:0;background:var(--bg2);z-index:1">${td.team}</td>${cells}<td class="fdr-avg-col ${H.fdrClass(td.avg)}">${td.avg??'–'}</td></tr>`;
    }).join('');

    const pairCards = topPairs.map((p,i)=>
      `<div class="stat-box"><div class="stat-label">#${i+1} Rotation Pair</div><div class="stat-val" style="font-size:14px">${p.t1} + ${p.t2}</div><div class="dim" style="font-size:11px">Avg FDR: ${p.avg}</div></div>`
    ).join('');

    return `
      <div class="section-title">📅 Season Planner — Sisa ${gwRange.length} GW</div>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap">
        <span class="dim" style="font-size:11px">Perspektif:</span>${typeBtns}
        <span class="dim" style="font-size:10px;margin-left:4px">${typeLabels[type]}</span>
      </div>
      ${H.info('FDR seluruh sisa musim. Rotation Pairs = 2 tim yang bergantian fixture mudah. Blank GW tidak dihitung dalam rata-rata.')}
      <div class="stat-strip">${pairCards}</div>
      <div class="table-wrap" style="overflow:auto;max-height:calc(100vh - 360px)">
        <table class="fdr-table"><thead><tr><th>Tim</th>${gwHeaders}<th class="c">Avg</th></tr></thead><tbody>${trows}</tbody></table>
      </div>`;
  },

  // ══════════════════════════════════════════════════════
  // DGW/BGW PLANNER
  // ══════════════════════════════════════════════════════
  dgwPlanner() {
    if (!Store.bootstrap || !Store.fixtures) return H.info('Data belum dimuat.');
    const bs = Store.bootstrap;
    const teamMap = {};
    bs.teams.forEach(t => { teamMap[t.id] = t; });
    const gw = Store.currentGW || 1;

    // FDR normalization (OVR = avg DEF+ATK, same bounds as FDR Matrix)
    const fc = Process.fdrCalc(bs);
    const calcFdrOvr = (opp, isHome) => {
      const fdrD = fc.fdrDef(opp, isHome, 1);
      const fdrA = fc.fdrAtk(opp, isHome, 1);
      return +((fdrD + fdrA) / 2).toFixed(1);
    };

    // All remaining GWs
    const allFix = Store.fixtures.sort((a,b) => a.event - b.event);
    const gwRange = [...new Set(allFix.map(f => f.event))].sort((a,b) => a-b);

    // Build match count per team per GW
    const teamGWData = {}; // {teamId: {gw: {count, opponents:[]}}}
    bs.teams.forEach(t => { teamGWData[t.id] = {}; });

    gwRange.forEach(gwNum => {
      const gwFixes = allFix.filter(f => f.event === gwNum);
      bs.teams.forEach(t => { teamGWData[t.id][gwNum] = { count: 0, opps: [], finished: false }; });
      gwFixes.forEach(f => {
        const hTeam = teamMap[f.team_h], aTeam = teamMap[f.team_a];
        if (hTeam && aTeam) {
          teamGWData[f.team_h][gwNum].count++;
          teamGWData[f.team_h][gwNum].opps.push({ opp: aTeam.short_name, isHome: true, fdr: calcFdrOvr(aTeam, true) });
          teamGWData[f.team_h][gwNum].finished = f.finished;
          teamGWData[f.team_a][gwNum].count++;
          teamGWData[f.team_a][gwNum].opps.push({ opp: hTeam.short_name, isHome: false, fdr: calcFdrOvr(hTeam, false) });
          teamGWData[f.team_a][gwNum].finished = f.finished;
        }
      });
    });

    // Summary stats
    const dgwGWs = gwRange.filter(g => {
      return bs.teams.some(t => (teamGWData[t.id]?.[g]?.count||0) > 1);
    });
    const bgwGWs = gwRange.filter(g => {
      return bs.teams.some(t => (teamGWData[t.id]?.[g]?.count||0) === 0);
    });

    // My squad blank/DGW info
    const mySquad = Store.mySquadData || [];
    const myTeamIds = mySquad.map(p => bs.teams.find(t => t.short_name === p.Team)?.id).filter(Boolean);

    // Build grid: rows=teams, cols=GWs (only future)
    const futureGWs = gwRange.filter(g => g >= gw);
    const headGWs = futureGWs.map(g => {
      const isDGW = bs.teams.some(t => (teamGWData[t.id]?.[g]?.count||0) > 1);
      const isBGW = bs.teams.some(t => (teamGWData[t.id]?.[g]?.count||0) === 0);
      const cls = isDGW ? 'dgw-col' : isBGW ? 'bgw-col' : '';
      return `<th class="c ${cls}" style="min-width:44px;font-size:9px">GW${g}${isDGW?'<br><span style="color:var(--blue);font-size:8px">DGW</span>':''}${isBGW?'<br><span style="color:var(--red);font-size:8px">BGW</span>':''}</th>`;
    }).join('');

    // Sort teams by EPL table position
    const eplTable = Process.eplFromFixtures ? Process.eplFromFixtures(bs, Store.fixtures) : [];
    const eplOrder = {};
    eplTable.forEach((t,i) => { eplOrder[t.short || t.short_name] = i; });
    const sortedTeams = [...bs.teams].sort((a,b) => (eplOrder[a.short_name]??99) - (eplOrder[b.short_name]??99));

    const rows = sortedTeams.map(t => {
      const isMyTeam = myTeamIds.includes(t.id);
      const cells = futureGWs.map(g => {
        const data = teamGWData[t.id]?.[g] || { count: 0, opps: [] };
        const n = data.count;
        let cls = '', content = '–', tip = '';
        if (n === 0) {
          cls = 'dgw-blank'; content = '⛔'; tip = 'Blank GW — tidak ada pertandingan';
        } else if (n === 1) {
          const o = data.opps[0];
          const fdrCls = H.fdrClass(o?.fdr);
          cls = fdrCls;
          content = `<span class="${o?.isHome?'fc-home':'fc-away'}" style="font-size:9px">${o?.opp||'?'} ${o?.isHome?'H':'A'}</span><div style="font-size:8px;opacity:.8">${o?.fdr?.toFixed(1)??''}</div>`;
          tip = `vs ${o?.opp} (${o?.isHome?'H':'A'}) FDR: ${o?.fdr?.toFixed(1)}`;
        } else {
          cls = 'dgw-double';
          content = data.opps.map(o => `<span class="${o.isHome?'fc-home':'fc-away'} ${H.fdrClass(o.fdr)}" style="font-size:8px;display:block;border-radius:2px;margin:1px 0;padding:1px 2px">${o.opp} ${o.isHome?'H':'A'} <span style="opacity:.75">${o.fdr?.toFixed(1)}</span></span>`).join('');
          tip = `DGW: ${data.opps.map(o=>`${o.opp}(${o.isHome?'H':'A'}) FDR:${o.fdr?.toFixed(1)}`).join(', ')}`;
        }
        if (data.finished) cls += ' dgw-past';
        return `<td class="c ${cls}${isMyTeam?' dgw-my':''}" title="${tip}">${content}</td>`;
      }).join('');
      return `<tr class="${isMyTeam?'dgw-my-row':''}">
        <td style="font-weight:700;white-space:nowrap;position:sticky;left:0;background:var(--bg2);z-index:2;border-right:1px solid var(--border)">${t.short_name}</td>
        ${cells}
      </tr>`;
    }).join('');

    // My squad DGW/BGW summary
    let myDGWInfo = '';
    if (mySquad.length) {
      const nextDGW = futureGWs.find(g => myTeamIds.some(tid => (teamGWData[tid]?.[g]?.count||0) > 1));
      const nextBGW = futureGWs.find(g => myTeamIds.some(tid => (teamGWData[tid]?.[g]?.count||0) === 0));
      const blanksNextGW = myTeamIds.filter(tid => (teamGWData[tid]?.[futureGWs[0]]?.count||0) === 0).length;
      const dgwNextGW = myTeamIds.filter(tid => (teamGWData[tid]?.[futureGWs[0]]?.count||0) > 1).length;

      myDGWInfo = `
      <div class="stat-strip" style="margin-bottom:14px">
        <div class="stat-box"><div class="stat-label">Next DGW</div><div class="stat-val" style="color:var(--blue)">${nextDGW?'GW'+nextDGW:'–'}</div></div>
        <div class="stat-box"><div class="stat-label">Next BGW</div><div class="stat-val" style="color:var(--red)">${nextBGW?'GW'+nextBGW:'–'}</div></div>
        <div class="stat-box"><div class="stat-label">GW${futureGWs[0]} Blank</div><div class="stat-val" style="color:${blanksNextGW?'var(--red)':'var(--green)'}">${blanksNextGW} pemain</div></div>
        <div class="stat-box"><div class="stat-label">GW${futureGWs[0]} DGW</div><div class="stat-val" style="color:var(--blue)">${dgwNextGW} pemain</div></div>
      </div>`;
    }

    return `
      <div class="section-title">⚡ DGW/Blank GW Planner</div>
      ${H.info(`Hijau terang = tim Anda punya DGW. Merah = tim Anda blank. Gunakan untuk merencanakan chip (Free Hit untuk BGW, Bench Boost untuk DGW).`)}
      ${myDGWInfo}
      <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;font-size:11px;align-items:center">
        <span class="dgw-double" style="padding:3px 8px;border-radius:3px">DGW (2 match)</span>
        <span class="dgw-blank" style="padding:3px 8px;border-radius:3px">⛔ Blank</span>
        <span style="padding:3px 8px;border-radius:3px;background:rgba(0,230,118,.1);border:1px solid var(--green3)">Tim Saya</span>
        <span style="color:var(--text3);font-size:10px;margin-left:4px">Warna sel = FDR OVR (hijau=mudah, merah=sulit). Angka kecil = nilai FDR.</span>
      </div>
      <div class="table-wrap max-h" style="max-width:calc(100vw - 12px)">
        <table class="dgw-table" style="font-size:11px">
          <thead><tr>
            <th style="position:sticky;left:0;background:var(--bg3);z-index:4;min-width:50px">Tim</th>
            ${headGWs}
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },

  // ══════════════════════════════════════════════════════
  // SET & FORGET VS ACTIVE
  // ══════════════════════════════════════════════════════
  setAndForget() {
    const myId = CFG.myTeamId;
    if (!myId) return H.info('Masukkan FPL Team ID di Settings terlebih dahulu.');
    const hist = Store.managerHistory[myId] || Store.managerHistory[String(myId)];
    const events = hist?.current || (Array.isArray(hist)?hist:[]);
    if (!events.length) return H.info('Memerlukan data history. Pastikan Team ID benar.');

    const impactJson = Store.setForgetData;
    const impactMap = {};
    if (impactJson?.impactData) {
      impactJson.impactData.forEach(d => { impactMap[d.gw] = d; });
    }
    const hasImpact = Object.keys(impactMap).length > 0;

    // Build per-GW data
    let cumActual=0, cumNoTransfer=0, totalHitCost=0, totalTrans=0, totalImpact=0;
    const gwData = events.sort((a,b)=>Number(a.event)-Number(b.event)).map(e => {
      const gwNum = Number(e.event);
      const gwPts = Number(e.points) || 0;
      const hitCost = Number(e.event_transfers_cost) || 0;
      const nTrans = Number(e.event_transfers) || 0;
      const benchPts = Number(e.points_on_bench) || 0;
      const netPts = gwPts - hitCost;

      // Transfer impact: points gained by transferring
      const imp = impactMap[gwNum];
      const gwImpact = imp?.impact ?? null;  // null = no data, 0 = no transfer
      const hasTrans = imp?.transfers?.length > 0;
      
      // No-transfer points: what you'd get if you kept old players
      // = actual GW points - impact of new players + 0 hit cost
      const noTransPts = hasImpact && gwImpact != null
        ? gwPts - gwImpact  // Points with old players instead of new
        : gwPts;            // No transfer data → assume same

      totalHitCost += hitCost;
      totalTrans += nTrans;
      if (gwImpact != null) totalImpact += gwImpact;
      cumActual += netPts;
      cumNoTransfer += noTransPts;

      return {
        gw: gwNum, gwPts, hitCost, netPts, nTrans, benchPts,
        gwImpact, noTransPts, hasTrans,
        details: imp?.transfers || [],
        cumActual, cumNoTransfer,
      };
    });

    const last = gwData[gwData.length-1] || {};
    const netBenefit = totalImpact - totalHitCost;  // Net value of all transfers
    const isPositive = netBenefit >= 0;
    const sumOf = k => gwData.reduce((s, d) => s + (d[k] || 0), 0);

    // Transfer detail rows (expandable)
    // Terbaru di atas; kumulatif sudah dihitung urut naik di gwData
    const rows = [...gwData].reverse().map(d => {
      const hasHit = d.hitCost > 0;
      const impCls = d.gwImpact > 0 ? 's-hi' : d.gwImpact < 0 ? 's-lo' : 'dim';
      const detailHtml = d.details.length ? d.details.map(t =>
        `<div style="font-size:10px;color:var(--text3);padding:0 12px">` +
        `❌ ${t.playerOut} (${t.outPts}pts) → ✅ ${t.playerIn} (${t.inPts}pts) = ` +
        `<span style="color:${t.impact>=0?'var(--green)':'var(--red)'}">` +
        `${t.impact>=0?'+':''}${t.impact}</span></div>`
      ).join('') : '';

      return `<tr class="${hasHit?'row-cap':''}">
        <td class="c dim">GW${d.gw}</td>
        <td class="mono r">${d.gwPts}</td>
        <td class="mono r ${hasHit?'s-lo':'dim'}">${hasHit?'-'+d.hitCost:''}</td>
        <td class="mono r" style="font-weight:600">${d.netPts}</td>
        ${hasImpact?`<td class="mono r" style="color:var(--blue)">${d.hasTrans?d.noTransPts:'–'}</td>`:''}
        ${hasImpact?`<td class="mono r ${impCls}">${d.gwImpact!=null&&d.hasTrans?(d.gwImpact>0?'+':'')+d.gwImpact:'–'}</td>`:''}
        <td class="mono r dim">${d.nTrans||'–'}</td>
        <td class="mono r dim">${d.benchPts||'–'}</td>
        <td class="mono r" style="color:var(--green)">${d.cumActual}</td>
      </tr>${detailHtml?'<tr><td colspan="9" style="padding:0;border:none">'+detailHtml+'</td></tr>':''}`;
    }).join('');

    return `
      <div class="section-title">📊 Transfer Impact Analysis</div>
      ${hasImpact
        ? H.info(`Membandingkan poin <b>pemain yang di-transfer IN</b> vs <b>pemain yang di-transfer OUT</b> di setiap GW.
          <br>Impact positif = pemain baru mencetak lebih banyak poin. Negatif = pemain lama lebih baik.
          <br><b>No-Trans Pts</b> = poin jika Anda tidak melakukan transfer di GW tersebut (tetap pakai pemain lama).`)
        : H.info(`Data transfer impact belum tersedia. <b>Jalankan GitHub Actions</b> untuk generate <code>transfer-impact.json</code>.
          <br>Saat ini hanya menampilkan hit cost analysis.`)
      }
      <div class="stat-strip">
        <div class="stat-box"><div class="stat-label">Total Aktual (Net)</div><div class="stat-val">${last.cumActual||0}</div></div>
        <div class="stat-box"><div class="stat-label">Total Hit Cost</div><div class="stat-val s-lo">${totalHitCost>0?'-'+totalHitCost:'0'}</div></div>
        ${hasImpact?`<div class="stat-box"><div class="stat-label">Transfer Impact</div><div class="stat-val ${totalImpact>=0?'':'s-lo'}">${totalImpact>=0?'+':''}${totalImpact} pts</div></div>`:''}
        ${hasImpact?`<div class="stat-box"><div class="stat-label">Net Benefit</div><div class="stat-val ${isPositive?'':'s-lo'}">${netBenefit>=0?'+':''}${netBenefit} pts</div></div>`:''}
        <div class="stat-box"><div class="stat-label">Total Transfer</div><div class="stat-val dim">${totalTrans}</div></div>
        ${hasImpact?`<div class="stat-box"><div class="stat-label">Verdict</div><div class="stat-val" style="font-size:12px;color:${isPositive?'var(--green)':'var(--red)'}">
          ${isPositive ? '✓ Transfer menguntungkan' : '✗ Transfer merugikan'} (${netBenefit>=0?'+':''}${netBenefit})
        </div></div>`:''}
      </div>
      <div class="table-wrap max-h">
        <table>
          <thead class="ti-head"><tr>
            <th class="c">GW</th><th class="r">Poin GW</th><th class="r">Hit</th><th class="r">Net</th>
            ${hasImpact?'<th class="r" style="color:var(--blue)" title="Poin jika tetap pakai pemain lama">No-Trans</th><th class="r" title="Selisih poin pemain baru vs lama">Impact</th>':''}
            <th class="r">Trans</th><th class="r">Bench</th>
            <th class="r" style="color:var(--green)">Cum Net</th>
          </tr>
          <tr class="ti-total">
            <td class="c">Total</td>
            <td class="mono r">${sumOf('gwPts')}</td>
            <td class="mono r ${totalHitCost>0?'s-lo':'dim'}">${totalHitCost>0?'-'+totalHitCost:'–'}</td>
            <td class="mono r">${sumOf('netPts')}</td>
            ${hasImpact?`<td class="mono r" style="color:var(--blue)">${sumOf('noTransPts')}</td>`:''}
            ${hasImpact?`<td class="mono r ${totalImpact>0?'s-hi':totalImpact<0?'s-lo':'dim'}">${totalImpact>0?'+':''}${totalImpact}</td>`:''}
            <td class="mono r">${totalTrans||'–'}</td>
            <td class="mono r">${sumOf('benchPts')||'–'}</td>
            <td class="mono r" style="color:var(--green)">${last.cumActual||0}</td>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },
  _criteriaWeightPanel(mode, weights, title, hint) {
    const prefix = mode === 'gw' ? 'gwt' : 'scwt';
    const pos = ['GK','DEF','MID','FWD'];
    const activeKeys = Object.keys(weights);

    // Sort active keys by group order
    const groupOrder = ['Fixture','Performance','Attacking','Defending','ICT','Discipline','Value','Transfers','Other'];
    const sortedKeys = [...activeKeys].sort((a,b) => {
      const ga = CRITERIA_MAP[a]?.group || 'Other', gb = CRITERIA_MAP[b]?.group || 'Other';
      const ia = groupOrder.indexOf(ga), ib = groupOrder.indexOf(gb);
      return (ia===-1?99:ia) - (ib===-1?99:ib);
    });

    // Pre-compute display values using largest-remainder per position (ensures sum = 100%)
    const displayVals = {};
    sortedKeys.forEach(key => { displayVals[key] = {}; });
    pos.forEach(p => {
      const rawPcts = sortedKeys.map(key => ((weights[key]?.[p]||0)*100));
      const floors = rawPcts.map(v => Math.floor(v));
      const rems = rawPcts.map((v,i) => ({i, r: v - floors[i]}));
      let deficit = 100 - floors.reduce((s,v)=>s+v,0);
      rems.sort((a,b)=>b.r-a.r);
      for (let j=0; j<deficit && j<rems.length; j++) floors[rems[j].i]++;
      sortedKeys.forEach((key,i) => { displayVals[key][p] = floors[i]; });
    });

    // Weight table rows with group separators and tooltips
    let lastGroup = '';
    const rows = sortedKeys.map(key => {
      const crit = CRITERIA_MAP[key];
      const label = crit ? crit.label : key;
      const grp = crit?.group || '';
      const tip = crit?.tip ? ` title="${crit.tip}"` : '';
      const vals = weights[key] || {GK:0,DEF:0,MID:0,FWD:0};
      // Group separator
      let sep = '';
      if (grp && grp !== lastGroup) {
        sep = `<tr class="wt-group-sep"><td colspan="${pos.length+2}" class="wt-group-label">${grp}</td></tr>`;
        lastGroup = grp;
      }
      return `${sep}<tr>
        <td class="crit-cell"${tip}>
          <span class="crit-label">${label}</span>
        </td>
        ${pos.map(p => `<td>
          <input class="weight-input" type="number"
            data-factor="${key}" data-pos="${p}" data-mode="${mode}"
            value="${displayVals[key]?.[p] ?? 0}"
            min="0" max="100" step="1"
            oninput="UI.updateWeightTotals('${prefix}')">
        </td>`).join('')}
        <td class="crit-action">
          <button class="btn-crit-remove" onclick="UI.removeCriteria('${mode}','${key}')" title="Hapus">✕</button>
        </td>
      </tr>`;
    }).join('');

    const totRow = pos.map(p => `<td class="wt-total" id="${prefix}-${p}">–</td>`).join('');

    // FDR Horizon slider — only for Scout mode
    const fdrSlider = mode === 'scout' ? `
      <div class="fdr-horizon-row">
        <label>FDR Horizon: <b id="fdr-horizon-val">${Store.fdrHorizon}</b> GW</label>
        <input type="range" min="1" max="8" step="1" value="${Store.fdrHorizon}"
          class="fdr-slider" oninput="UI.setFdrHorizon(this.value)">
        <span class="dim" style="font-size:11px">1 = hanya GW depan · 8 = rata-rata 8 GW</span>
      </div>` : '';

    // Criteria selector (grouped) with tooltips
    const groups = {};
    CRITERIA.forEach(c => {
      if (!groups[c.group]) groups[c.group] = [];
      groups[c.group].push(c);
    });
    const selectorRows = groupOrder.filter(g => groups[g]).map(grp => {
      const crits = groups[grp];
      const items = crits.map(c => {
        const isActive = activeKeys.includes(c.key);
        const tip = c.tip ? ` title="${c.tip}"` : '';
        return `<button class="crit-chip ${isActive ? 'active' : ''}"
          onclick="UI.toggleCriteria('${mode}','${c.key}')"
          ${isActive ? 'disabled' : ''}${tip}>
          ${isActive ? '✓ ' : '+ '}${c.label}
        </button>`;
      }).join('');
      return `<div class="crit-group-row">
        <div class="crit-group-label">${grp}</div>
        <div class="crit-chips">${items}</div>
      </div>`;
    }).join('');

    return `
      <div class="section-title">${title}</div>
      <div class="info-box">${hint}</div>
      ${fdrSlider}

      <div class="table-wrap" style="max-width:700px">
        <table class="weight-table">
          <thead><tr>
            <th>Kriteria</th>${pos.map(p => `<th>${p}</th>`).join('')}<th style="width:36px"></th>
          </tr></thead>
          <tbody>${rows}</tbody>
          <tfoot><tr class="wt-trow"><td style="color:var(--text3)">Total</td>${totRow}<td></td></tr></tfoot>
        </table>
      </div>

      <div class="btn-row">
        <button class="btn btn-primary" onclick="UI.apply${mode==='gw'?'GW':'Scout'}Weights()">✓ Apply & Recalculate</button>
        <button class="btn btn-secondary" onclick="UI.reset${mode==='gw'?'GW':'Scout'}Weights()">↺ Reset Default</button>
        ${mode==='gw'?'<button class="btn btn-secondary" onclick="Nav.goSubtab(\'lineup\',\'optimize\')">⚡ Optimize dari Data</button>':''}
      </div>

      <div class="section-title" style="margin-top:24px">Tambah Kriteria</div>
      <div class="crit-selector">${selectorRows}</div>
    `;
  },

  // ── Scout Scoring ──────────────────────────────────────
  scoutScoring() {
    const sd = Store.sheetsData?.scoutScoring || [];
    // all.json's scoutScoring is raw player stats with no ScoutScore computed (older
    // fetch-fpl.js runs, or pipeline still catching up) — detect that and use the
    // properly-scored client-side pipeline (Store.scoredPlayers) instead.
    const sdHasScores = sd.length && sd.some(p => p.ScoutScore != null);
    const pl = sdHasScores ? sd : Store.scoredPlayers.map(p=>({...p, ScoutScore:p.GWScore}));

    // Filter states
    const posF = Store.posFilter || 'ALL';
    const teamF = Store._scoutTeam || 'ALL';
    const sortBy = Store._scoutSortBy || 'ScoutScore';
    const maxPrice = Store._scoutMaxPrice || 20;
    const minPrice = Store._scoutMinPrice || 0;
    const searchQ = Store.searchQuery || '';

    // Position filter
    const fBtns = ['ALL','GK','DEF','MID','FWD'].map(p=>
      `<button class="filter-btn ${posF===p?'active':''}"
               onclick="Store.posFilter='${p}';Nav.goSubtab('scout','sscoring')">${p}</button>`
    ).join('');

    // Team filter
    const teams = [...new Set(pl.map(p=>p.Team||p.Team2||'?'))].filter(t=>t!=='?').sort();
    const teamSelect = `<select class="header-select" style="max-width:100px"
      onchange="Store._scoutTeam=this.value;Nav.goSubtab('scout','sscoring')">
      <option value="ALL" ${teamF==='ALL'?'selected':''}>All Teams</option>
      ${teams.map(t=>`<option value="${t}" ${teamF===t?'selected':''}>${t}</option>`).join('')}
    </select>`;

    // Sort by criteria
    const sortOptions = [
      {k:'ScoutScore',l:'Scout Score'},{k:'GWScore',l:'GW Score'},{k:'PPG',l:'PPG'},
      {k:'Form',l:'Form'},{k:'xGI',l:'xGI'},{k:'ICT',l:'ICT'},{k:'FDR_next',l:'FDR (low first)'},
      {k:'Price',l:'Price'},{k:'TSB',l:'TSB%'},{k:'EP',l:'EP'},
    ];
    const sortSelect = `<select class="header-select" style="max-width:120px"
      onchange="Store._scoutSortBy=this.value;Nav.goSubtab('scout','sscoring')">
      ${sortOptions.map(o=>`<option value="${o.k}" ${sortBy===o.k?'selected':''}>${o.l}</option>`).join('')}
    </select>`;

    // Price filter
    const priceFilter = `<div class="price-slider-wrap">
      <span class="dim" style="font-size:10px">£${minPrice.toFixed(1)}</span>
      <input type="range" class="fdr-slider" min="3" max="16" step="0.5" value="${minPrice}"
        oninput="Store._scoutMinPrice=+this.value;document.getElementById('scout-minp').textContent='£'+this.value;Nav.goSubtab('scout','sscoring')">
      <span class="dim">–</span>
      <input type="range" class="fdr-slider" min="3" max="16" step="0.5" value="${maxPrice}"
        oninput="Store._scoutMaxPrice=+this.value;document.getElementById('scout-maxp').textContent='£'+this.value;Nav.goSubtab('scout','sscoring')">
      <span class="dim" style="font-size:10px" id="scout-maxp">£${maxPrice.toFixed(1)}</span>
    </div>`;

    // Apply filters
    let sorted = [...pl]
      .filter(p => posF==='ALL' || p.Position===posF)
      .filter(p => teamF==='ALL' || (p.Team||p.Team2)===teamF)
      .filter(p => (p.Price||0) >= minPrice && (p.Price||0) <= maxPrice)
      .filter(p => !searchQ || (p.Player||'').toLowerCase().includes(searchQ.toLowerCase()));

    // Sort
    if (sortBy === 'FDR_next') {
      sorted.sort((a,b) => (a.FDR_next||a['FDR Next']||5) - (b.FDR_next||b['FDR Next']||5));
    } else {
      sorted.sort((a,b) => (b[sortBy]||0) - (a[sortBy]||0));
    }

    const rows = sorted.map((p,i)=>{
      const sc=p.ScoutScore||0;
      const d=(p.status==='d'||p.doubt)?'<span class="doubt-tag">⚠</span>':'';
      return `<tr>
        <td class="dim">${i+1}</td>
        <td>${H.posPill(p.Position)}</td>
        <td>${p.Player?H.pLink(p):'?'}${d}</td>
        <td>${H.teamTag(p.Team||p.Team2||'?')}</td>
        <td class="mono r ${H.gwClass(sc)}">${sc.toFixed(2)}</td>
        <td class="mono dim r">${H.numFmt(p['FDR Next']||p.FDR_next,1)}</td>
        <td class="c">${p['Home?']===true||p.isHome===true?'🏠':'✈'}</td>
        <td class="mono r">${H.numFmt(p.Form||p.form,1)}</td>
        <td class="mono r">${H.numFmt(p.PPG,1)}</td>
        <td class="mono r">${H.numFmt(p.xGI,2)}</td>
        <td class="mono r">${H.numFmt(p.ICT,1)}</td>
        <td class="mono dim r">${H.pct(p.TSB)}</td>
        <td class="mono dim r">£${H.numFmt(p.Price,1)}</td>
      </tr>`;
    }).join('');

    return `
      <div class="filters">
        ${fBtns}
        ${teamSelect}
        ${sortSelect}
        ${priceFilter}
        <input class="search-input" type="text" placeholder="Cari…" value="${searchQ}"
               oninput="Store.searchQuery=this.value;Nav.goSubtab('scout','sscoring')">
        <span class="dim" style="font-size:12px;margin-left:auto">${sorted.length} pemain</span>
        <button class="btn btn-sm btn-secondary" onclick="UI.exportScoutScoring()" title="Export CSV">📥</button>
      </div>
      <div class="table-wrap max-h">
        <table>
          <thead><tr>
            <th>#</th><th>Pos</th><th>Pemain</th><th>Tim</th>
            <th class="r">Scout Score</th><th class="r">FDR</th><th class="c">H/A</th>
            <th class="r">Form</th><th class="r">PPG</th><th class="r">xGI</th>
            <th class="r">ICT</th><th class="r">TSB%</th><th class="r">£</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },
  // ── Scout Recommendation ───────────────────────────────
  scoutRec() {
    // Try sheets pre-computed first
    const sr = Store.sheetsData?.scoutRec || [];
    if (sr.length) return this._scoutRecFromSheets(sr);

    // Generate from FPL API data
    return this._scoutRecFromAPI();
  },

  _scoutRecFromSheets(sr) {
    const byPlayer = {};
    sr.forEach(r => {
      const k = `${r.squad_role}__${r.Player}`;
      if (!byPlayer[k]) byPlayer[k] = {...r, candidates:[]};
      byPlayer[k].candidates.push(r);
    });
    const blocks = Object.values(byPlayer).map(p => {
      const crows = p.candidates.map(c=>{
        const v=c.Verdict||'';
        const vcls=v.includes('✓')?'verdict-good':v.includes('↔')?'verdict-marg':'verdict-keep';
        return `<tr>
          <td>${c.Kandidat||'–'}</td>
          <td class="mono r">£${H.numFmt(c.Harga,1)}</td>
          <td class="mono r ${H.scoreClass(c['Skor Kandidat']||0)}">${H.numFmt(c['Skor Kandidat'],2)}</td>
          <td class="mono r ${(c.Delta||0)>0?'s-hi':(c.Delta||0)<0?'s-lo':'dim'}">${H.numFmt(c.Delta,2)}</td>
          <td class="mono dim r">${H.numFmt(c['FDR Next'],1)}</td>
          <td class="mono r">${H.numFmt(c.Form,1)}</td>
          <td class="${vcls}">${v}</td>
        </tr>`;
      }).join('');
      return `<div class="rec-player-block">
        <div class="rec-header">
          <span class="pos-pill pos-${p.Position}">${p.Position}</span>
          <span class="rec-player-name">${H.pLink(p)}</span>
          <span class="dim" style="font-size:11px">${p.squad_role}</span>
          <span class="rec-score-badge">${H.numFmt(p.ScoutScore,2)}</span>
          <span class="rec-urgency">${p.TransferUrgency||''}</span>
        </div>
        <div class="rec-candidates">
          <table>
            <thead><tr>
              <th>Kandidat</th><th class="r">£</th><th class="r">Score</th>
              <th class="r">Δ</th><th class="r">FDR</th><th class="r">Form</th><th>Verdict</th>
            </tr></thead>
            <tbody>${crows}</tbody>
          </table>
        </div>
      </div>`;
    }).join('');
    return `<div class="section-title">Scout Recommendation (Google Sheets)</div>${blocks}`;
  },

  _scoutRecFromAPI() {
    const squad = Store.mySquadData;
    const allPlayers = Store.scoredPlayers;
    if (!allPlayers.length) return H.error('Data pemain belum dimuat. Klik Refresh.');

    // If no squad: show best-per-position recommendations
    if (!squad?.length) {
      if (!CFG.myTeamId) {
        return H.info(`Untuk rekomendasi berdasarkan skuad Anda, masukkan <b>FPL Team ID</b> di tab ⚙ Settings.<br><br>
          Temukan ID di URL profil FPL: <code>fantasy.premierleague.com/entry/<b>ID</b>/…</code>
          <br><br>Sementara itu, berikut <b>Top Pick per posisi</b> berdasarkan GW Score:`)
          + this._topPicksFallback(allPlayers);
      }
      return H.info('Skuad Anda sedang dimuat. Tunggu beberapa detik atau klik Refresh.')
        + this._topPicksFallback(allPlayers);
    }

    const squadIds = new Set(squad.map(p => p.id));
    const mi = Store.myManagerInfo;
    const bank = mi?.last_deadline_bank ? mi.last_deadline_bank / 10 : 0;
    const teamValue = mi?.last_deadline_total_value ? mi.last_deadline_total_value / 10 : 0;

    // Team map for fixture display
    const teamMap = {};
    Store.bootstrap?.teams?.forEach(t=>{ teamMap[t.id]=t.short_name; });

    // For each squad player, find their full data from scoredPlayers
    const analysis = squad.map(sq => {
      const full = allPlayers.find(p => p.id === sq.id);
      const gwScore = full?.GWScore ?? sq.ScoutScore ?? 0;
      const pos = sq.Position;
      const sellingPrice = sq.Price; // approximate (FPL uses purchase price logic)

      // Candidates: same position, NOT in squad, sorted by GWScore desc
      const candidates = allPlayers
        .filter(p => p.Position === pos && !squadIds.has(p.id))
        .sort((a, b) => b.GWScore - a.GWScore)
        .slice(0, 5)
        .map(c => {
          const delta = +(c.GWScore - gwScore).toFixed(2);
          const affordable = (c.Price <= sellingPrice + bank);
          const priceDiff = +(c.Price - sellingPrice).toFixed(1);

          // Next 3 fixtures from element-summary (if loaded)
          const pf = Store.playerFixtures[c.id];
          let fixHtml = '';
          if (pf?.fixtures?.length) {
            const next3 = pf.fixtures.filter(f=>!f.finished).slice(0,3);
            fixHtml = next3.map(fx=>{
              const isHome = fx.is_home;
              const opp = teamMap[isHome?fx.team_a:fx.team_h]||'?';
              const diff = fx.difficulty;
              const cls = diff<=2?'fix-easy':diff<=3?'fix-med':'fix-hard';
              return `<span class="sc-fix ${cls}" title="GW${fx.event} FDR:${diff}">${isHome?'':'@'}${opp}</span>`;
            }).join('');
          }

          let verdict, vcls;
          if (delta >= 1.5 && affordable) {
            verdict = '✓ Transfer masuk'; vcls = 'verdict-rec';
          } else if (delta >= 0.5 && affordable) {
            verdict = '↔ Pertimbangkan'; vcls = 'verdict-watch';
          } else if (delta > 0 && !affordable) {
            verdict = '💰 Over budget'; vcls = 'verdict-warn';
          } else {
            verdict = '— Tidak perlu'; vcls = 'verdict-keep';
          }
          return { ...c, delta, verdict, vcls, affordable, priceDiff, fixHtml };
        });

      // Determine urgency — 4 levels
      const bestDelta = candidates[0]?.delta || 0;
      let urgency, urgCls, urgOrder;
      if (gwScore <= 2 || sq.status === 'i' || sq.status === 'u') {
        urgency = '🔴 Transfer Segera'; urgCls = 'urg-high'; urgOrder = 0;
      } else if (bestDelta >= 1.5 && candidates[0]?.affordable) {
        urgency = '🟡 Rekomendasi Transfer'; urgCls = 'urg-rec'; urgOrder = 1;
      } else if (sq.status === 'd' || gwScore <= 3.5 || (bestDelta >= 0.5 && candidates[0]?.affordable)) {
        urgency = '🔵 Perlu Pantau'; urgCls = 'urg-mid'; urgOrder = 2;
      } else {
        urgency = '🟢 Aman'; urgCls = 'urg-low'; urgOrder = 3;
      }

      // Next fixtures for current player
      const myPf = Store.playerFixtures[sq.id];
      let myFixHtml = '';
      if (myPf?.fixtures?.length) {
        const next3 = myPf.fixtures.filter(f=>!f.finished).slice(0,3);
        myFixHtml = next3.map(fx=>{
          const isHome = fx.is_home;
          const opp = teamMap[isHome?fx.team_a:fx.team_h]||'?';
          const diff = fx.difficulty;
          const cls = diff<=2?'fix-easy':diff<=3?'fix-med':'fix-hard';
          return `<span class="sc-fix ${cls}" title="GW${fx.event} FDR:${diff}">${isHome?'':'@'}${opp}</span>`;
        }).join('');
      }

      return {
        ...sq, gwScore, candidates, urgency, urgCls, urgOrder,
        full, myFixHtml,
      };
    });

    // Sort: by urgency priority (Segera first → Aman last), then by gwScore ascending
    const roleOrder = {'Captain':0,'Vice Captain':1,'Starting XI':2,'Bench':3};
    analysis.sort((a, b) => {
      if (a.urgOrder !== b.urgOrder) return a.urgOrder - b.urgOrder;
      return a.gwScore - b.gwScore;
    });

    // Count urgencies
    const urgCounts = { high:0, rec:0, mid:0, low:0 };
    analysis.forEach(a => {
      if (a.urgency.includes('🔴')) urgCounts.high++;
      else if (a.urgency.includes('🔵')) urgCounts.rec++;
      else if (a.urgency.includes('🟡')) urgCounts.mid++;
      else urgCounts.low++;
    });

    // Build HTML
    let html = `
      <div class="eval-summary-strip">
        <div class="eval-stat">
          <div class="eval-stat-label">Skuad</div>
          <div class="eval-stat-val">${squad.length} pemain</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">Bank</div>
          <div class="eval-stat-val" style="color:var(--text2)">£${bank.toFixed(1)}</div>
        </div>
        ${teamValue?`<div class="eval-stat">
          <div class="eval-stat-label">Team Value</div>
          <div class="eval-stat-val" style="color:var(--text2)">£${teamValue.toFixed(1)}</div>
        </div>`:''}
        <div class="eval-stat" ${urgCounts.high?'style="border-color:rgba(255,82,82,.3)"':''}>
          <div class="eval-stat-label">🔴 Transfer Segera</div>
          <div class="eval-stat-val" style="color:var(--red)">${urgCounts.high}</div>
        </div>
        <div class="eval-stat" ${urgCounts.rec?'style="border-color:rgba(255,215,64,.3)"':''}>
          <div class="eval-stat-label">🟡 Rekomendasi</div>
          <div class="eval-stat-val" style="color:var(--gold)">${urgCounts.rec}</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">🔵 Perlu Pantau</div>
          <div class="eval-stat-val" style="color:var(--blue)">${urgCounts.mid}</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">🟢 Aman</div>
          <div class="eval-stat-val" style="color:var(--green)">${urgCounts.low}</div>
        </div>
      </div>
      <div class="section-title">Scout Recommendation — GW ${Store.currentGW||'–'} (dari FPL API)</div>
    `;

    // Player blocks
    analysis.forEach(a => {
      const crows = a.candidates.map(c => {
        const dCls = c.delta > 0 ? 's-hi' : c.delta < 0 ? 's-lo' : 'dim';
        return `<tr>
          <td style="font-weight:600">${H.pLink(c)}${c.doubt?' <span class="doubt-tag">⚠</span>':''}</td>
          <td>${H.teamTag(c.Team)}</td>
          <td class="mono r">£${c.Price.toFixed(1)}</td>
          <td class="mono r ${H.gwClass(c.GWScore)}">${c.GWScore.toFixed(2)}</td>
          <td class="mono r ${dCls}" style="font-weight:700">${c.delta>=0?'+':''}${c.delta.toFixed(2)}</td>
          <td class="mono dim r">${H.numFmt(c.FDR_next,1)}</td>
          <td class="c">${c.isHome?'🏠':'✈'} <span class="dim" style="font-size:10px">${c.opponent||'?'}</span></td>
          <td class="mono r">${H.numFmt(c.Form,1)}</td>
          <td class="mono r">${H.numFmt(c.PPG,1)}</td>
          ${c.fixHtml?`<td style="font-size:10px">${c.fixHtml}</td>`:'<td class="dim" style="font-size:10px">–</td>'}
          <td class="${c.vcls}">${c.verdict}</td>
        </tr>`;
      }).join('');

      const statusBadge = a.status === 'i' ? '<span class="rec-status-badge status-inj">Cedera</span>'
                        : a.status === 'u' ? '<span class="rec-status-badge status-una">Tidak tersedia</span>'
                        : a.status === 'd' ? '<span class="rec-status-badge status-dbt">Meragukan</span>'
                        : '';

      html += `<div class="rec-player-block ${a.urgCls}">
        <div class="rec-header">
          <span class="pos-pill pos-${a.Position}">${a.Position}</span>
          <span class="rec-player-name">${H.pLink(a)}</span>
          ${statusBadge}
          <span class="dim" style="font-size:11px">${a.squad_role}</span>
          <span class="rec-score-badge">${a.gwScore.toFixed(2)}</span>
          <span class="rec-urgency ${a.urgCls}">${a.urgency}</span>
          <span class="dim" style="font-size:11px;margin-left:auto">£${a.Price.toFixed(1)} · ${H.teamTag(a.Team)}${a.myFixHtml?' · '+a.myFixHtml:''}</span>
        </div>
        ${crows ? `<div class="rec-candidates">
          <table>
            <thead><tr>
              <th>Kandidat</th><th>Tim</th><th class="r">£</th><th class="r">Score</th>
              <th class="r">Δ</th><th class="r">FDR</th><th class="c">H/A</th>
              <th class="r">Form</th><th class="r">PPG</th><th>Next 3</th><th>Verdict</th>
            </tr></thead>
            <tbody>${crows}</tbody>
          </table>
        </div>` : ''}
      </div>`;
    });

    return html;
  },

  // Fallback: show top picks per position when no squad data
  _topPicksFallback(allPlayers) {
    const positions = ['GK','DEF','MID','FWD'];
    let html = '<div style="margin-top:16px">';
    positions.forEach(pos => {
      const top5 = allPlayers.filter(p=>p.Position===pos).sort((a,b)=>b.GWScore-a.GWScore).slice(0,5);
      if (!top5.length) return;
      html += `<div class="rec-player-block" style="margin-bottom:12px">
        <div class="rec-header">
          <span class="pos-pill pos-${pos}">${pos}</span>
          <span class="rec-player-name">Top 5 ${pos}</span>
        </div>
        <div class="rec-candidates"><table>
          <thead><tr><th>Pemain</th><th>Tim</th><th class="r">£</th><th class="r">GWScore</th><th class="r">FDR</th><th class="c">H/A</th><th class="r">Form</th><th class="r">PPG</th></tr></thead>
          <tbody>${top5.map(p=>`<tr>
            <td style="font-weight:600">${H.pLink(p)}${p.doubt?' <span class="doubt-tag">⚠</span>':''}</td>
            <td>${H.teamTag(p.Team)}</td>
            <td class="mono r">£${p.Price.toFixed(1)}</td>
            <td class="mono r ${H.gwClass(p.GWScore)}">${p.GWScore.toFixed(2)}</td>
            <td class="mono dim r">${H.numFmt(p.FDR_next,1)}</td>
            <td class="c">${p.isHome?'🏠':'✈'} <span class="dim" style="font-size:10px">${p.opponent||'?'}</span></td>
            <td class="mono r">${H.numFmt(p.Form,1)}</td>
            <td class="mono r">${H.numFmt(p.PPG,1)}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>`;
    });
    html += '</div>';
    return html;
  },

  // ── FDR Matrix ──────────────────────────────────────────
  fdrMatrix(type) {
    // Prefer live bootstrap+fixtures (same model as the rest of the app); fall back
    // to the pre-computed all.json matrix only when live data isn't loaded.
    if (Store.bootstrap && Store.fixtures?.length) return this._fdrFromBootstrap(type);
    const sd = Store.sheetsData?.fdr?.[type];
    if (sd?.length) return this._renderFDRTable(sd, type.toUpperCase());
    return H.info('FDR Matrix memerlukan FPL API. Klik Refresh.');
  },

  _fdrFromBootstrap(type) {
    const bs   = Store.bootstrap;
    const fix  = Store.fixtures || [];
    const teamMap = {};
    bs.teams.forEach(t=>{ teamMap[t.id]=t; });

    const fc = Process.fdrCalc(bs);

    const gw0  = Store.currentGW||1;
    const upcoming = fix.filter(f=>!f.finished_provisional).sort((a,b)=>a.event-b.event);
    // Get next 8 GWs
    const gwRange = [...new Set(upcoming.map(f=>f.event))].slice(0,8);

    const rows = bs.teams.map(t => {
      const fixes = gwRange.map(gw => {
        const gwFixes = upcoming.filter(f=>f.event===gw&&(f.team_h===t.id||f.team_a===t.id));
        if (!gwFixes.length) return null;
        return gwFixes.map(f => {
          const isHome=f.team_h===t.id;
          const opp   =teamMap[isHome?f.team_a:f.team_h];
          if(!opp) return null;
          const fdrD=fc.fdrDef(opp, isHome, 1);
          const fdrA=fc.fdrAtk(opp, isHome, 1);
          const val  =type==='def'?fdrD:type==='atk'?fdrA:+((fdrD+fdrA)/2).toFixed(1);
          return {opp:opp.short_name,isHome,val};
        }).filter(Boolean);
      });

      // Avg from actual upcoming fixture difficulties (blanks excluded, DGW each fixture counted)
      const allVals = fixes.filter(Boolean).flat().map(f => f.val);
      const avg = allVals.length ? +(allVals.reduce((s,v) => s+v, 0) / allVals.length).toFixed(1) : null;

      return {team:t.short_name, teamId:t.id, avg, fixes, fixtures:upcoming.filter(f=>f.team_h===t.id||f.team_a===t.id).length};
    });

    // Sort by EPL table position (best team on top)
    const eplTable = Process.eplFromFixtures ? Process.eplFromFixtures(bs, fix) : [];
    const eplPos = {};
    eplTable.forEach((t,i) => { eplPos[t.short||t.short_name] = i; });
    rows.sort((a,b) => {
      const pa = eplPos[a.team] ?? 99, pb = eplPos[b.team] ?? 99;
      return pa - pb;
    });

    const gwLabels = gwRange.map(g=>`GW${g}`);
    return this._renderFDRTableFlat(rows, gwLabels, type.toUpperCase(), false);
  },

  _renderFDRTableFlat(rows, gwLabels, label, fromSheets=true) {
    const headGWs = gwLabels.map(g=>`<th class="c">${g}</th>`).join('');
    const trows = rows.map(row => {
      const cells = row.fixes.map(fixArr => {
        if (!fixArr||!fixArr.length) return `<td class="fdr-cell fdr-none">–</td>`;
        if (fixArr.length === 1) {
          const fix = fixArr[0];
          const cls=H.fdrClass(fix.val);
          const ha =fix.isHome?'fc-home':'fc-away';
          return `<td class="fdr-cell ${cls}">
            <div class="fc-opp ${ha}">${fix.opp} ${fix.isHome?'(H)':'(A)'}</div>
            <div class="fc-val">${fix.val.toFixed(1)}</div>
          </td>`;
        }
        // DGW: combine all fixtures into single cell
        const avgVal = +(fixArr.reduce((s,f)=>s+f.val,0)/fixArr.length).toFixed(1);
        const cls = H.fdrClass(avgVal);
        const fixItems = fixArr.map(fix => {
          const ha = fix.isHome?'fc-home':'fc-away';
          const fixCls = H.fdrClass(fix.val);
          return `<div class="fdr-dgw-fix ${fixCls}"><span class="${ha}">${fix.opp} ${fix.isHome?'(H)':'(A)'}</span></div>`;
        }).join('');
        return `<td class="fdr-cell fdr-dgw-cell ${cls}">
          <div class="fdr-dgw-badge">DGW</div>
          ${fixItems}
        </td>`;
      }).join('');
      // Recompute avg from actual fixture values (works for both Bootstrap and Sheets sources)
      const allVals = (row.fixes||[]).filter(arr=>arr&&arr.length>0).flat().map(f=>f?.val).filter(v=>v!=null);
      const displayAvg = allVals.length ? +(allVals.reduce((s,v)=>s+v,0)/allVals.length).toFixed(1) : null;
      return `<tr>
        <td style="font-weight:700">${row.team}</td>
        ${cells}
        <td class="fdr-avg-col ${H.fdrClass(displayAvg)}">${displayAvg?.toFixed(1)??'–'}</td>
      </tr>`;
    }).join('');

    return `
      <div class="section-title">FDR Matrix — ${label}${fromSheets?'':' (dari FPL API)'}</div>
      <div class="table-wrap max-h">
        <table class="fdr-table">
          <thead><tr><th>Tim</th>${headGWs}<th class="c">Avg</th></tr></thead>
          <tbody>${trows}</tbody>
        </table>
      </div>
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
        ${['<2 Sangat Mudah','2.0–2.4 Mudah','2.5–2.9 Sedang','3.0–3.4 Sulit','≥3.5 Sangat Sulit'].map((l,i)=>
          `<span class="fdr-${i+1}" style="padding:3px 10px;border-radius:3px;font-size:11px;font-weight:700">${l}</span>`).join('')}
      </div>`;
  },

  _renderFDRTable(data, label) {
    const gwLabels = (Store.sheetsData?.fdr?.gwLabels) || [];
    return this._renderFDRTableFlat(data, gwLabels, label);
  },

  // ── FDR Info (Team Strength) ───────────────────────────
  fdrInfo() {
    if (!Store.bootstrap) return H.info('Memerlukan FPL API.');
    const bs = Store.bootstrap;
    const fc = Process.fdrCalc(bs);
    const st = fc.strength;

    // Index: 100 = league average. Bars scaled over all four columns.
    const idx = v => Math.round(v*100);
    const allVals = Object.values(st).flatMap(v => [v.atkH, v.atkA, v.defH, v.defA].map(idx));
    const minV = Math.min(...allVals);
    const maxV = Math.max(...allVals);
    const range = maxV - minV || 1;

    const makebar = (raw,col) => {
      const v = idx(raw);
      const pct = Math.round(((v - minV) / range) * 100);
      return `<div class="score-bar-wrap" style="min-width:100px">
        <div class="score-bar"><div class="score-bar-fill" style="width:${pct}%;background:${col}"></div></div>
        <span class="mono dim" style="font-size:11px;min-width:36px">${v}</span>
      </div>`;
    };

    const rows = [...bs.teams].sort((a,b)=>st[b.id].ovr-st[a.id].ovr).map((t,i) => {
      const s = st[t.id];
      return `<tr>
        <td class="dim">${i+1}</td>
        <td style="font-weight:700">${t.short_name}</td>
        <td>${t.name}</td>
        <td>${makebar(s.atkH,'var(--green)')}</td>
        <td>${makebar(s.atkA,'var(--blue)')}</td>
        <td>${makebar(s.defH,'var(--gold)')}</td>
        <td>${makebar(s.defA,'var(--orange)')}</td>
        <td class="c mono" style="font-weight:700">${idx(s.ovr)}</td>
        <td class="c mono dim">${t.strength ?? '–'}</td>
      </tr>`;
    }).join('');
    return `
      <div class="section-title">Team Strength Breakdown</div>
      ${H.info('Strength dihitung dari hasil pertandingan musim ini: gol dicetak (ATK) dan gol kebobolan (DEF, lebih tinggi = lebih jarang kebobolan) per laga, dipisah kandang/tandang, relatif terhadap rata-rata liga (<b>100 = rata-rata</b>). Awal musim ditarik ke rating FPL sebagai prior (setara 4 laga), jadi makin banyak laga makin mencerminkan performa nyata. Nilai ini dipakai untuk semua kalkulasi FDR. Kolom <b>FPL</b> = rating resmi FPL (1–5) sebagai pembanding.')}
      <div class="table-wrap max-h">
        <table>
          <thead><tr>
            <th>#</th><th>Short</th><th>Tim</th>
            <th><span style="color:var(--green)">ATK Home</span></th>
            <th><span style="color:var(--blue)">ATK Away</span></th>
            <th><span style="color:var(--gold)">DEF Home</span></th>
            <th><span style="color:var(--orange)">DEF Away</span></th>
            <th class="c">Overall</th>
            <th class="c" title="Rating resmi FPL (1–5)">FPL</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },

  // ── EPL Table ──────────────────────────────────────────
  epl() {
    const sd = Store.sheetsData?.eplTable;
    if (sd?.length) {
      const rows = sd.map((t,i)=>this._eplRow(t,i+1)).join('');
      return `<div class="section-title">EPL Table</div>
        <div class="table-wrap max-h"><table>
          <thead><tr><th class="c">#</th><th>Klub</th>
            <th class="c">P</th><th class="c">W</th><th class="c">D</th><th class="c">L</th>
            <th class="c">GF</th><th class="c">GA</th><th class="c">GD</th><th class="c">Pts</th><th title="5 pertandingan terakhir: 🟩 Win · 🟨 Draw · 🟥 Loss">Form</th><th class="c" title="Strength dari hasil pertandingan (gol dicetak/kebobolan, kandang/tandang). 100 = rata-rata liga.">Strength</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`;
    }
    // Compute from fixtures
    if (!Store.bootstrap) return H.info('EPL Table memerlukan FPL API.');
    const teams = Process.eplFromFixtures(Store.bootstrap, Store.fixtures);
    if (!teams.length) return H.info('Belum ada data fixture yang selesai.');
    const rows = teams.map((t,i)=>this._eplRow(t,i+1)).join('');
    return `
      <div class="section-title">EPL Table — GW ${Store.currentGW||'–'}</div>
      <div class="table-wrap max-h"><table>
        <thead><tr><th class="c">#</th><th>Klub</th>
          <th class="c">P</th><th class="c">W</th><th class="c">D</th><th class="c">L</th>
          <th class="c">GF</th><th class="c">GA</th><th class="c">GD</th><th class="c">Pts</th><th title="5 pertandingan terakhir: 🟩 Win · 🟨 Draw · 🟥 Loss">Form</th><th class="c" title="Strength dari hasil pertandingan (gol dicetak/kebobolan, kandang/tandang). 100 = rata-rata liga.">Strength</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  },

  // ── EPL Hasil Pertandingan per GW ─────────────────────
  eplResults() {
    const bs = Store.bootstrap, fx = Store.fixtures;
    if (!bs || !fx?.length) return H.info('Hasil pertandingan memerlukan data fixture FPL.');
    const gws = [...new Set(fx.map(f => f.event).filter(Boolean))].sort((a,b)=>a-b);
    if (!gws.length) return H.info('Belum ada jadwal GW.');
    // Default: GW terakhir yang sudah ada pertandingan dimulai
    const started = fx.filter(f => f.started && f.event).map(f => f.event);
    const defGW = started.length ? Math.max(...started) : (Store.currentGW || gws[0]);
    let gw = Store.eplResGW;
    if (!gws.includes(gw)) gw = gws.includes(defGW) ? defGW : gws[0];
    Store.eplResGW = gw;

    const team = {}; bs.teams.forEach(t => team[t.id] = t);
    const pname = {}; bs.elements.forEach(p => pname[p.id] = p.web_name);
    const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    const stat = (f, id) => f.stats?.find(s => s.identifier === id) || { h:[], a:[] };
    const list = arr => (arr||[]).map(e => esc(pname[e.element]||'?') + (e.value > 1 ? ` ×${e.value}` : ''));

    const matches = fx.filter(f => f.event === gw)
      .sort((a,b) => (a.kickoff_time||'').localeCompare(b.kickoff_time||'') || a.id - b.id);
    const fmtDay  = iso => iso ? new Date(iso).toLocaleDateString('id-ID', { weekday:'long', day:'numeric', month:'long' }) : 'Jadwal belum ditentukan';
    const fmtTime = iso => iso ? new Date(iso).toLocaleTimeString('id-ID', { hour:'2-digit', minute:'2-digit' }) : 'TBD';

    const done = matches.filter(f => f.finished || f.finished_provisional).length;
    const goals = matches.reduce((s,f) => s + (f.team_h_score||0) + (f.team_a_score||0), 0);

    const side = (f, k) => {
      const g = list(stat(f,'goals_scored')[k]);
      const og = list(stat(f,'own_goals')[k==='h'?'a':'h']).map(n => `${n} (OG)`);
      const a = list(stat(f,'assists')[k]);
      const y = list(stat(f,'yellow_cards')[k]);
      const r = list(stat(f,'red_cards')[k]);
      const out = [];
      if (g.length || og.length) out.push(`<div>⚽ ${[...g, ...og].join(', ')}</div>`);
      if (a.length) out.push(`<div class="er-dim">🅰 ${a.join(', ')}</div>`);
      if (y.length) out.push(`<div class="er-dim">🟨 ${y.join(', ')}</div>`);
      if (r.length) out.push(`<div class="er-red">🟥 ${r.join(', ')}</div>`);
      return out.join('');
    };

    let lastDay = null;
    const cards = matches.map(f => {
      const h = team[f.team_h] || {}, a = team[f.team_a] || {};
      const day = fmtDay(f.kickoff_time);
      const dayHdr = day !== lastDay ? `<div class="er-day">${day}</div>` : '';
      lastDay = day;
      const hasScore = f.started && f.team_h_score != null;
      const live = f.started && !(f.finished || f.finished_provisional);
      let hc = '', ac = '';
      if (hasScore && !live) {
        if (f.team_h_score > f.team_a_score) { hc = 'er-win'; ac = 'er-loss'; }
        else if (f.team_h_score < f.team_a_score) { hc = 'er-loss'; ac = 'er-win'; }
      }
      const status = live ? `<span class="er-live">LIVE ${f.minutes||0}'</span>`
                   : hasScore ? `<span class="er-ft">FT</span>`
                   : `<span class="er-ft">${fmtTime(f.kickoff_time)}</span>`;
      const score = hasScore ? `${f.team_h_score} – ${f.team_a_score}` : 'vs';
      const bonus = (stat(f,'bonus').h||[]).concat(stat(f,'bonus').a||[]).sort((x,y)=>y.value-x.value)
        .map(e => `${esc(pname[e.element]||'?')} <b>${e.value}</b>`);
      const hDet = hasScore ? side(f,'h') : '', aDet = hasScore ? side(f,'a') : '';
      return `${dayHdr}<div class="er-card">
        <div class="er-row">
          <div class="er-team er-home ${hc}">${esc(h.name||'?')} <span class="epl-short">${esc(h.short_name||'')}</span></div>
          <div class="er-score ${hasScore?'':'er-vs'}">${score}<div>${status}</div></div>
          <div class="er-team er-away ${ac}"><span class="epl-short">${esc(a.short_name||'')}</span> ${esc(a.name||'?')}</div>
        </div>
        ${(hDet||aDet) ? `<div class="er-row er-detail"><div class="er-home">${hDet}</div><div></div><div class="er-away">${aDet}</div></div>` : ''}
        ${bonus.length ? `<div class="er-bonus">⭐ Bonus: ${bonus.join(' · ')}</div>` : ''}
      </div>`;
    }).join('');

    const idx = gws.indexOf(gw);
    const prev = gws[idx-1], next = gws[idx+1];
    const opts = gws.map(g => `<option value="${g}" ${g===gw?'selected':''}>GW ${g}</option>`).join('');
    return `
      <div class="er-head">
        <div class="section-title" style="margin:0">Hasil Pertandingan — GW ${gw}</div>
        <div class="er-nav">
          <button class="btn btn-secondary btn-sm" ${prev?'':'disabled'} onclick="Store.eplResGW=${prev||gw};Render.panel('epl','results')">‹</button>
          <select class="gw-select" onchange="Store.eplResGW=+this.value;Render.panel('epl','results')">${opts}</select>
          <button class="btn btn-secondary btn-sm" ${next?'':'disabled'} onclick="Store.eplResGW=${next||gw};Render.panel('epl','results')">›</button>
        </div>
      </div>
      <div class="er-summary">${done}/${matches.length} selesai · ${goals} gol${done ? ` · rata-rata ${(goals/Math.max(1,matches.filter(f=>f.started).length)).toFixed(1)} per laga` : ''}</div>
      <div class="er-list">${cards || H.info('Tidak ada pertandingan di GW ini.')}</div>`;
  },

  _eplRow(t,pos) {
    const zcls=pos<=4?'zone-cl':pos<=6?'zone-el':pos>=18?'zone-rel':'';
    const formDetails = t.formDetails || [];
    const formChars = String(t.form||'').split('');

    const dots = formChars.map((c, i) => {
      const d = formDetails[i];
      let tipHtml = c==='W'?'Win':c==='D'?'Draw':'Loss';
      if (d) {
        const score = d.isHome ? `${d.hScore}-${d.aScore}` : `${d.aScore}-${d.hScore}`;
        const ha = d.isHome ? 'Home' : 'Away';
        const resultColor = c==='W'?'var(--green)':c==='D'?'var(--gold)':'var(--red)';
        const resultLabel = c==='W'?'WIN':c==='D'?'DRAW':'LOSS';
        // Build structured tooltip
        let lines = [];
        lines.push(`<div style="font-weight:700;font-size:13px;color:${resultColor};margin-bottom:4px">GW${d.gw} — ${resultLabel}</div>`);
        lines.push(`<div style="margin-bottom:3px">${d.isHome?'🏠':'✈'} <b>vs ${d.opp}</b> (${ha})</div>`);
        lines.push(`<div style="font-size:15px;font-weight:800;margin-bottom:6px">${score}</div>`);

        if (d.myGoals?.length) {
          lines.push(`<div style="border-top:1px solid var(--border);padding-top:4px;margin-top:2px"><span style="color:var(--green)">⚽ ${t.short}:</span> ${d.myGoals.join(', ')}</div>`);
        }
        if (d.myAssists?.length) {
          lines.push(`<div><span style="color:var(--blue)">🅰 ${t.short}:</span> ${d.myAssists.join(', ')}</div>`);
        }
        if (d.oppGoals?.length) {
          lines.push(`<div style="margin-top:3px"><span style="color:var(--red)">⚽ ${d.opp}:</span> ${d.oppGoals.join(', ')}</div>`);
        }
        if (d.oppAssists?.length) {
          lines.push(`<div><span style="color:var(--orange)">🅰 ${d.opp}:</span> ${d.oppAssists.join(', ')}</div>`);
        }
        if (!d.myGoals?.length && !d.oppGoals?.length) {
          lines.push(`<div style="color:var(--text3);font-size:11px;margin-top:3px">Detail gol tidak tersedia</div>`);
        }
        tipHtml = lines.join('');
      }
      const cls = c==='W'?'form-w':c==='D'?'form-d':c==='L'?'form-l':'';
      return `<div class="${cls} form-dot-tip" data-tip="${tipHtml.replace(/"/g,'&quot;')}" onmouseenter="UI.showFormTip(this,event)" onmouseleave="UI.hideFormTip()"></div>`;
    }).join('');

    return `<tr class="${zcls}">
      <td class="epl-pos ${pos===1?'s-hi':pos<=4?'s-mid':''}">${pos}</td>
      <td class="epl-team">${t.club||t.name||'?'} <span class="epl-short">${t.short||t.short_name||''}</span></td>
      <td class="c mono dim">${t.p||0}</td><td class="c mono">${t.w||0}</td>
      <td class="c mono dim">${t.d||0}</td><td class="c mono dim">${t.l||0}</td>
      <td class="c mono" style="color:var(--green)">${t.gf||0}</td>
      <td class="c mono" style="color:var(--red)">${t.ga||0}</td>
      <td class="c mono ${(t.gd||0)>0?'s-hi':(t.gd||0)<0?'s-lo':''}">${(t.gd||0)>0?'+':''}${t.gd||0}</td>
      <td class="epl-pts">${t.pts||0}</td>
      <td><div class="epl-form">${dots}</div></td>
      <td class="epl-str c">${t.strength||t.Strength||'–'}</td>
    </tr>`;
  },

  // ── League Rekap ───────────────────────────────────────
  leagueRekap() {
    // Belum ada liga dikonfigurasi
    if (!CFG.leagues.length) {
      return `<div class="info-box" style="text-align:center;padding:40px 20px;margin:20px auto;max-width:480px">
        <div style="font-size:36px;margin-bottom:12px">🏆</div>
        <div style="font-size:16px;font-weight:700;margin-bottom:8px">Belum Ada Liga</div>
        <div style="color:var(--text2);margin-bottom:20px;line-height:1.6">
          Masukkan FPL Team ID di Settings untuk mendeteksi liga kamu secara otomatis.
        </div>
        <button class="btn btn-primary" onclick="Nav.goTab('settings')">Buka Settings →</button>
      </div>`;
    }

    // Build from FPL league standings + manager history
    const managers = Store.leagueManagers || [];
    const ls       = Store.leagueData;
    let entries    = ls ? Process.processLeague(ls) : [...managers];

    if (!entries.length)
      return UI.leagueSelectHTML() + H.info('Data Liga belum tersedia. Klik Refresh atau tunggu data dimuat dari FPL API.');

    const currentGW = Store.currentGW || 0;
    const myName    = CFG.myTeamName.toLowerCase();
    const hasInfos  = Object.keys(Store.managerInfos).length > 0;
    const hasHist   = Object.keys(Store.managerHistory).length > 0;

    // Calculate total transfers + extract overall rank and team value from history
    const totalTransfers = {};
    const overallRanks = {};
    const teamValues = {};
    if (hasHist) {
      entries.forEach(e => {
        const h = Store.managerHistory[e.entryId] || Store.managerHistory[String(e.entryId)];
        const events = h?.current || (Array.isArray(h) ? h : []);
        const chips = h?.chips || [];
        const chipGWs = new Set(chips.filter(c => {
          const n = (c.name||'').toLowerCase().replace(/[_ ]/g,'');
          return n.includes('wildcard') || n.includes('freehit');
        }).map(c => Number(c.event)));

        let trans = 0;
        events.forEach(ev => {
          if (!chipGWs.has(Number(ev.event))) {
            trans += Number(ev.event_transfers) || 0;
          }
        });
        totalTransfers[e.entryId] = trans;

        // Extract overall rank and team value from last GW in history
        const lastGW = events.reduce((a, b) => Number(b.event) > Number(a.event) ? b : a, events[0]);
        if (lastGW?.total_points) e.total = Number(lastGW.total_points);
        if (lastGW?.overall_rank) overallRanks[e.entryId] = Number(lastGW.overall_rank);
        if (lastGW?.value) teamValues[e.entryId] = Number(lastGW.value);
        // Also try bank
        if (lastGW?.bank != null && !teamValues[e.entryId]) teamValues[e.entryId] = Number(lastGW.value) || 0;
      });

      // Re-sort: higher total pts first, then fewer transfers
      entries.sort((a, b) => {
        if ((b.total||0) !== (a.total||0)) return (b.total||0) - (a.total||0);
        return (totalTransfers[a.entryId]||0) - (totalTransfers[b.entryId]||0);
      });

      // Re-assign rank
      entries.forEach((e, i) => {
        e._prevRank = e.rank;
        e.rank = i + 1;
      });
    }

    const rows = entries.map(e => {
      const isMe  = e.entryName.toLowerCase().includes(myName);
      const rnk   = e.rank;
      const rCls  = rnk===1?'r1':rnk===2?'r2':rnk===3?'r3':'';
      const delta  = (e.lastRank || e._prevRank || rnk) - rnk;
      const dCls  = delta>0?'trend-up':delta<0?'trend-down':'trend-same';
      const dStr  = delta>0?`⬆ +${delta}`:delta<0?`⬇ ${delta}`:'➡ =';
      const trans = totalTransfers[e.entryId];
      const ovrRank = overallRanks[e.entryId];
      const tv = teamValues[e.entryId];
      return `<tr class="${isMe?'highlight-row':''}">
        <td class="rekap-rank ${rCls}">${rnk}</td>
        <td class="${dCls}" style="font-size:14px">${dStr}</td>
        <td style="font-size:15px;font-weight:${isMe?700:400}"><span class="pl-link" data-entry="${e.entryId}">${H.esc(e.entryName)}</span></td>
        <td class="dim"><span class="pl-link" data-entry="${e.entryId}">${H.esc(e.playerName||'–')}</span></td>
        <td class="rekap-ep">${e.eventTotal??'–'}</td>
        <td class="rekap-tp">${e.total||0}</td>
        ${hasHist?`<td class="mono dim r" style="font-size:12px" title="Transfer tanpa chip WC/FH">${trans!=null?trans:'–'}</td>`:''}
        ${hasHist?`<td class="mono dim r" style="font-size:12px" title="Overall Rank">${ovrRank?'#'+ovrRank.toLocaleString():'–'}</td>`:''}
        ${hasHist?`<td class="mono dim r" style="font-size:12px" title="Team Value (termasuk bank)">£${tv?(tv/10).toFixed(1):'–'}</td>`:''}
      </tr>`;
    }).join('');

    return `
      ${UI.leagueSelectHTML()}
      <div class="stat-strip">
        <div class="stat-box"><div class="stat-label">Peserta</div><div class="stat-val">${entries.length}</div></div>
        <div class="stat-box"><div class="stat-label">GW Aktif</div><div class="stat-val blue">${currentGW}</div></div>
        <div class="stat-box"><div class="stat-label">Pemimpin</div><div class="stat-val" style="font-size:14px;color:var(--gold)">${entries[0]?.entryName?.split(' ')[0]||'–'}</div></div>
        <div class="stat-box"><div class="stat-label">Pts Tertinggi</div><div class="stat-val gold">${entries[0]?.total||0}</div></div>
      </div>
      <div class="chart-header">
        <div class="section-title" style="margin-bottom:0">Rekap Liga — ${Store.leagueData?.league?.name||CFG.leagues[CFG.selectedLeagueIdx]?.name||'–'}</div>
        <button class="btn btn-sm btn-secondary" onclick="UI.exportLeagueRekap()" title="Export CSV">📥 CSV</button>
      </div>
      ${hasHist?'':'<div class="info-box" style="margin-bottom:12px">ℹ Data transfer belum dimuat. Tiebreaker (poin sama → transfer lebih sedikit = rank lebih baik) akan aktif setelah history dimuat.</div>'}
      <div class="table-wrap max-h">
        <table>
          <thead><tr>
            <th class="c">#</th><th>Trend</th><th>Tim</th><th>Manajer</th>
            <th class="r">GW Pts</th><th class="r">Total Pts</th>
            ${hasHist?'<th class="r">Transfers</th>':''}
            ${hasHist?'<th class="r">Overall Rank</th><th class="r">Team Value</th>':''}
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },

  // ── League Charts ──────────────────────────────────────
  leagueCharts() {
    const managers = Store.leagueManagers || [];
    const histCount = Object.keys(Store.managerHistory).length;
    const hasMatrix = Store.leagueMatrix?.gwLabels?.length > 0;
    const ligaName = Store.leagueData?.league?.name || CFG.leagues[CFG.selectedLeagueIdx]?.name || '–';

    // Data status bar
    const statusHtml = `<div class="eval-summary-strip" style="margin-bottom:12px">
      <div class="eval-stat">
        <div class="eval-stat-label">Liga</div>
        <div class="eval-stat-val" style="font-size:13px">${ligaName}</div>
      </div>
      <div class="eval-stat">
        <div class="eval-stat-label">Manajer</div>
        <div class="eval-stat-val">${managers.length}</div>
      </div>
      <div class="eval-stat" ${histCount===0?'style="border-color:rgba(255,82,82,.3)"':''}>
        <div class="eval-stat-label">History Loaded</div>
        <div class="eval-stat-val" style="color:${histCount>0?'var(--green)':'var(--red)'}">${histCount} / ${managers.length}</div>
      </div>
      <div class="eval-stat">
        <div class="eval-stat-label">GW Data</div>
        <div class="eval-stat-val" style="color:${hasMatrix?'var(--green)':'var(--red)'}">${hasMatrix?Store.leagueMatrix.gwLabels.length+' GW':'–'}</div>
      </div>
      ${histCount===0&&managers.length>0?`<div class="eval-stat" style="flex:2">
        <div class="eval-stat-label" style="color:var(--red)">⚠ History fetch gagal</div>
        <div class="eval-stat-val dim" style="font-size:11px">CORS proxy mungkin rate-limited. Klik Retry atau buka Console (F12) untuk detail.</div>
      </div>`:''}
    </div>
    ${histCount===0&&managers.length>0?`<div class="btn-row" style="margin-bottom:16px">
      <button class="btn btn-primary" onclick="App.loadLeagueData(Store.currentGW)">↻ Retry Fetch History</button>
      <button class="btn btn-secondary" onclick="UI.clearCache('all');App.loadLeagueData(Store.currentGW)">🗑 Clear Cache & Retry</button>
    </div>`:''}`;

    return `
      ${UI.leagueSelectHTML()}
      ${statusHtml}
      <div class="section-title">Grafik Liga
        <button id="share-all-btn" class="btn btn-sm btn-primary" onclick="UI.shareAllLeague()" style="margin-left:auto;font-size:10px">📤 Share All</button>
      </div>
      ${UI.inviteRowHtml()}
      <div class="charts-grid">
        <div class="chart-card wide" id="card-bumpchart">
          <div class="chart-header"><div class="chart-title">📈 Ranking per GW — Bump Chart</div>
            <div style="display:flex;gap:6px;align-items:center">
              ${UI.shareBar('card-bumpchart','Bump_Chart')}
              <button id="bump-gif-btn" class="btn-share" onclick="UI.generateBumpGIF()" title="Download GIF animasi highlight per manajer">🎬 GIF</button>
            </div>
          </div>
          <div class="hm-league-name">${ligaName} ${UI.gwStatusChip(Store.currentGW)}</div>
          <div id="bump-chart-wrap" class="bump-svg-wrap">${hasMatrix?H.loader('Membangun chart…'):H.info('Data ranking per GW belum tersedia.')}</div>
        </div>
        <div class="chart-card" id="card-highlights" style="max-height:${Math.max(440, (managers.length||10)*36+40)}px">
          <div class="chart-header"><div class="chart-title">🏆 Manager Highlights — GW ${Store.currentGW||'–'}</div>${UI.shareBar('card-highlights','Manager_Highlights')}</div>
          <div class="hm-league-name">${ligaName} ${UI.gwStatusChip(Store.currentGW)}</div>
          <div id="manager-highlights" style="flex:1;overflow-y:auto">${this._managerHighlights()}</div>
        </div>
        <div class="chart-card" id="card-standings">
          <div class="chart-header"><div class="chart-title">🏅 Total Points Standings</div>${UI.shareBar('card-standings','Standings')}</div>
          <div class="hm-league-name">${ligaName} ${UI.gwStatusChip(Store.currentGW)}</div>
          <div id="standings-wrap" class="stb-wrap"></div>
        </div>
      </div>`;
  },

  _managerHighlights() {
    const managers = Store.leagueManagers || [];
    const hasHist = Object.keys(Store.managerHistory).length > 0;
    const hasPicks = Object.keys(Store.leaguePicks).length > 0;
    if (!managers.length) return '<div class="dim" style="padding:12px">Menunggu data liga…</div>';

    const gw = Store.currentGW || 0;
    const bs = Store.bootstrap;
    const live = Store.liveEvent;
    const items = [];

    // Helpers
    const mgrName = (eid) => {
      const m = managers.find(x => x.entryId == eid);
      return m ? `${m.playerName||'?'} (${m.entryName})` : '?';
    };
    const playerName = (elId) => bs?.elements?.find(e => e.id == elId)?.web_name || '?';
    // Fast lookup map for live GW points
    const liveMap = {};
    if (live?.elements) live.elements.forEach(el => { liveMap[el.id] = el.stats?.total_points || 0; });
    const liveP = (elId) => liveMap[elId] ?? liveMap[String(elId)] ?? 0;
    const minMap = {};
    if (live?.elements) live.elements.forEach(el => { minMap[el.id] = el.stats?.minutes ?? null; });
    const liveMin = (elId) => minMap[elId] ?? null;

    if (hasHist) {
      // GW untuk statistik "Week": GW terakhir yang sudah SELESAI dan datanya lengkap.
      // GW yang sedang berjalan hanya punya poin parsial/snapshot (manajer yang
      // barisnya belum ada terhitung 0), sehingga Best/Worst jadi menyesatkan.
      // FPL baru set event.finished setelah "data checked" (bisa berjam-jam setelah laga
      // terakhir), jadi GW juga dianggap selesai bila semua fixture-nya finished_provisional.
      const finishedGWs = new Set((bs?.events || []).filter(e => e.finished).map(e => Number(e.id)));
      const fixByGW = {};
      (Store.fixtures || []).forEach(f => { (fixByGW[f.event] = fixByGW[f.event] || []).push(f); });
      Object.keys(fixByGW).forEach(g => {
        const fx = fixByGW[g];
        if (g && fx.length && fx.every(f => f.finished || f.finished_provisional)) finishedGWs.add(Number(g));
      });
      const histRows = (m) => {
        const h = Store.managerHistory[m.entryId] || Store.managerHistory[String(m.entryId)];
        return h?.current || (Array.isArray(h) ? h : []);
      };
      let hgw = gw;
      for (let g = gw; g >= 1; g--) {
        if (finishedGWs.size && !finishedGWs.has(g)) continue;
        const have = managers.filter(m => histRows(m).some(e => Number(e.event) === g && Number(e.points) > 0)).length;
        if (have >= Math.ceil(managers.length * 0.8)) { hgw = g; break; }
      }
      this._highlightGW = hgw;
      // Untuk GW berjalan yang baru selesai, history per manajer sering tertinggal
      // (poin parsial); standings liga sudah berisi skor akhir -> pakai itu.
      const useStand = hgw === gw && managers.every(m => Number.isFinite(Number(m.eventTotal)) && Number.isFinite(Number(m.total)));
      const gwData = [];
      managers.forEach(m => {
        const h = Store.managerHistory[m.entryId] || Store.managerHistory[String(m.entryId)];
        const events = h?.current || (Array.isArray(h) ? h : []);
        const thisGW = events.find(e => Number(e.event) === hgw);
        const prevGW = events.find(e => Number(e.event) === hgw - 1);
        const chips = h?.chips || [];
        const chipGWs = new Set(chips.filter(c => {
          const n = (c.name||'').toLowerCase().replace(/[_ ]/g,'');
          return n.includes('wildcard') || n.includes('freehit');
        }).map(c => Number(c.event)));
        let totalTrans = 0, totalHits = 0;
        events.forEach(e => {
          if (!chipGWs.has(Number(e.event))) totalTrans += Number(e.event_transfers) || 0;
          totalHits += Number(e.event_transfers_cost) || 0;
        });
        gwData.push({
          entryId: m.entryId, name: mgrName(m.entryId),
          gwPts: useStand ? Number(m.eventTotal) : (Number(thisGW?.points) || 0),
          benchPts: Number(thisGW?.points_on_bench) || 0,
          gwTrans: Number(thisGW?.event_transfers) || 0,
          gwTransCost: Number(thisGW?.event_transfers_cost) || 0,
          totalTrans, totalHits,
          overallRank: Number(thisGW?.overall_rank) || 0,
          value: Number(thisGW?.value) || 0,
          bank: Number(thisGW?.bank) || 0,
        });
      });

      // ── League position delta (use total_points from history for consistency) ──
      const cumThis = {}, cumPrev = {};
      gwData.forEach(d => {
        const h = Store.managerHistory[d.entryId] || Store.managerHistory[String(d.entryId)];
        const events = h?.current || (Array.isArray(h) ? h : []);
        const thisEv = events.find(e => Number(e.event) === hgw);
        const prevEv = events.find(e => Number(e.event) === hgw - 1);
        const mm = managers.find(x => x.entryId == d.entryId);
        cumThis[d.entryId] = useStand ? Number(mm.total) : (Number(thisEv?.total_points) || 0);
        cumPrev[d.entryId] = Number(prevEv?.total_points) || 0;
      });
      // Peringkat: total poin lebih tinggi menang, seri dipecah dengan jumlah
      // transfer lebih sedikit - harus sama persis dengan buildLeagueRankMatrix
      // dan leagueRekap supaya posisi tidak pernah berbeda antar tampilan.
      const transOf = {};
      gwData.forEach(d => { transOf[d.entryId] = d.totalTrans; });
      const better = (o, id) => cumThis[o] > cumThis[id]
        || (cumThis[o] === cumThis[id] && (transOf[o]||0) < (transOf[id]||0));
      gwData.forEach(d => {
        const posNow  = gwData.filter(x => x.entryId !== d.entryId && better(x.entryId, d.entryId)).length + 1;
        const posPrev = gwData.filter(x => cumPrev[x.entryId] > cumPrev[d.entryId]).length + 1;
        d._leagueDelta = posPrev - posNow;
        d._leaguePos = posNow;
      });

      // ── COLUMN 1: Weekly highlights ──
      // 1. Manager of the Week
      const motw = gwData.reduce((a, b) => b.gwPts > a.gwPts ? b : a, gwData[0]);
      items.push({ icon:'🎯', label:'Manager of the Week', val:`${motw.gwPts} pts (GW${hgw})`, sub:motw.name, eid:motw.entryId });

      // 2. Biggest Rise
      const rise = gwData.reduce((a, b) => b._leagueDelta > a._leagueDelta ? b : a, gwData[0]);
      if (rise._leagueDelta > 0) items.push({ icon:'📈', label:'Biggest Rise', val:`+${rise._leagueDelta} pos → #${rise._leaguePos}`, sub:rise.name, eid:rise.entryId, cls:'s-hi' });
      else items.push({ icon:'📈', label:'Biggest Rise', val:'– (tidak ada)', sub:'' });

      // 3. Biggest Fall
      const fall = gwData.reduce((a, b) => b._leagueDelta < a._leagueDelta ? b : a, gwData[0]);
      if (fall._leagueDelta < 0) items.push({ icon:'📉', label:'Biggest Fall', val:`${fall._leagueDelta} pos → #${fall._leaguePos}`, sub:fall.name, eid:fall.entryId, cls:'s-lo' });
      else items.push({ icon:'📉', label:'Biggest Fall', val:'– (tidak ada)', sub:'' });

      // 4. Best Overall Rank
      const bestRank = gwData.filter(d => d.overallRank > 0).reduce((a, b) => b.overallRank < a.overallRank ? b : a, gwData[0]);
      if (bestRank.overallRank > 0) items.push({ icon:'🌍', label:'Best Overall Rank', val:`#${bestRank.overallRank.toLocaleString()}`, sub:bestRank.name, eid:bestRank.entryId });
      else items.push({ icon:'🌍', label:'Best Overall Rank', val:'–', sub:'' });

      // 5. Best GW Score (Week)
      {
        const bestWeek = [...gwData].sort((a,b) => b.gwPts - a.gwPts)[0];
        items.push({ icon:'⭐', label:'Best GW Score (Week)', val:`${bestWeek.gwPts} pts (GW${hgw})`, sub:bestWeek.name, eid:bestWeek.entryId, cls:'s-hi' });
      }

      // 6. Worst GW Score (Week)
      {
        const worstWeek = [...gwData].filter(d => d.gwPts > 0).sort((a,b) => a.gwPts - b.gwPts)[0] || gwData[0];
        items.push({ icon:'💔', label:'Worst GW Score (Week)', val:`${worstWeek.gwPts} pts (GW${hgw})`, sub:worstWeek.name, eid:worstWeek.entryId, cls:'s-lo' });
      }

      // 7. Best GW Score (Season)
      {
        let best = { pts:0, gw:0, name:'' };
        gwData.forEach(d => {
          const h = Store.managerHistory[d.entryId] || Store.managerHistory[String(d.entryId)];
          const events = h?.current || (Array.isArray(h) ? h : []);
          events.forEach(e => {
            const pts = Number(e.points) || 0;
            if (pts > best.pts) best = { pts, gw: Number(e.event), name: d.name, entryId: d.entryId };
          });
        });
        items.push({ icon:'🏅', label:'Best GW Score (Season)', val:`${best.pts} pts (GW${best.gw})`, sub:best.name, eid:best.entryId, cls:'s-hi' });
      }

      // 8. Worst GW Score (Season)
      {
        let worst = { pts:999, gw:0, name:'' };
        gwData.forEach(d => {
          const h = Store.managerHistory[d.entryId] || Store.managerHistory[String(d.entryId)];
          const events = h?.current || (Array.isArray(h) ? h : []);
          events.forEach(e => {
            const pts = Number(e.points) || 0;
            if (pts < worst.pts && pts > 0) worst = { pts, gw: Number(e.event), name: d.name, entryId: d.entryId };
          });
        });
        items.push({ icon:'😱', label:'Worst GW Score (Season)', val:`${worst.pts} pts (GW${worst.gw})`, sub:worst.name, eid:worst.entryId, cls:'s-lo' });
      }

      // 9. Best Captain Pick / 10. Worst Captain Pick
      const minPicksNeeded = Math.max(2, Math.ceil(managers.length * 0.5));
      if (hasPicks && Object.keys(liveMap).length > 0) {
        const capData = [];
        managers.forEach(m => {
          const p = Store.leaguePicks[m.entryId] || Store.leaguePicks[String(m.entryId)];
          if (!p?.picks) return;
          const capPick = p.picks.find(pk => pk.is_captain);
          if (!capPick) return;
          // Kapten tidak main → FPL memindahkan multiplier ke VC (kapten jadi 0,
          // VC jadi 2/3). Pakai VC itu supaya poin kapten efektif tidak tercatat 0.
          const vcPick = p.picks.find(pk => pk.is_vice_captain);
          const vcTook = capPick.multiplier === 0 && (vcPick?.multiplier || 0) > 1;
          const cap = vcTook ? vcPick : capPick;
          const basePts = liveP(cap.element);
          const mult = cap.multiplier || 2;
          const effectivePts = basePts * mult;
          // "-" bila kapten (dan VC) tidak main sama sekali, "0" bila main tanpa poin.
          const capShown = H.gwPts(cap.element, basePts, liveMin(cap.element), 1, Store.currentGW);
          capData.push({
            entryId: m.entryId,
            name: mgrName(m.entryId),
            player: playerName(cap.element) + (vcTook ? ' [VC]' : ''),
            elementId: cap.element,
            basePts, mult, effectivePts, capShown,
            gwPts: gwData.find(d => d.entryId == m.entryId)?.gwPts || 0,
          });
        });

        const picksCount = Object.keys(Store.leaguePicks).length;
        console.log(`[Highlights] Captain data: ${capData.length} picks, ${[...new Set(capData.map(c=>c.elementId))].length} unique, need ${minPicksNeeded}+`);

        if (capData.length >= minPicksNeeded) {
          // Best
          capData.sort((a,b) => b.effectivePts - a.effectivePts || b.gwPts - a.gwPts);
          const best = capData[0];
          const capTxt = c => typeof c.capShown === 'number' ? `(${c.basePts}×${c.mult})` : c.capShown === '-' ? '(tidak main)' : '(belum main)';
          items.push({ icon:'👑', label:'Best Captain Pick', val:`${best.capShown === '-' ? '-' : best.effectivePts + ' pts'}`, sub:`${best.player} ${capTxt(best)} — ${best.name}`, eid:best.entryId, cls:'s-hi' });

          // Worst: must be different manager
          capData.sort((a,b) => a.effectivePts - b.effectivePts || a.gwPts - b.gwPts);
          const worst = capData.find(c => c.entryId !== best.entryId);
          if (worst) {
            items.push({ icon:'💀', label:'Worst Captain Pick', val:`${worst.capShown === '-' ? '-' : worst.effectivePts + ' pts'}`, sub:`${worst.player} ${capTxt(worst)} — ${worst.name}`, eid:worst.entryId, cls:'s-lo' });
          } else {
            items.push({ icon:'💀', label:'Worst Captain Pick', val:'–', sub:'Semua memilih captain yang sama' });
          }
        } else {
          items.push({ icon:'👑', label:'Best Captain Pick', val:'–', sub:`Picks ${capData.length}/${managers.length} — setup GitHub Actions` });
          items.push({ icon:'💀', label:'Worst Captain Pick', val:'–', sub:`Picks ${capData.length}/${managers.length} — setup GitHub Actions` });
        }
      } else {
        items.push({ icon:'👑', label:'Best Captain Pick', val:'–', sub:'Setup GitHub Actions → league-picks.json' });
        items.push({ icon:'💀', label:'Worst Captain Pick', val:'–', sub:'Setup GitHub Actions → league-picks.json' });
      }

      // ── COLUMN 2: Season highlights ──
      // 9. Most Transfers (Season)
      const mostTrans = gwData.reduce((a, b) => b.totalTrans > a.totalTrans ? b : a, gwData[0]);
      items.push({ icon:'🔄', label:'Most Transfers (Season)', val:`${mostTrans.totalTrans} transfers`, sub:mostTrans.name, eid:mostTrans.entryId });

      // 10. Least Transfers (Season)
      const leastTrans = gwData.reduce((a, b) => b.totalTrans < a.totalTrans ? b : a, gwData[0]);
      items.push({ icon:'😴', label:'Least Transfers (Season)', val:`${leastTrans.totalTrans} transfers`, sub:leastTrans.name, eid:leastTrans.entryId });

      // 11. Best Team Value
      const bestVal = gwData.reduce((a, b) => b.value > a.value ? b : a, gwData[0]);
      if (bestVal.value > 0) items.push({ icon:'💰', label:'Best Team Value', val:`£${(bestVal.value/10).toFixed(1)}`, sub:bestVal.name, eid:bestVal.entryId });

      // 12. Lowest Team Value
      const lowVal = gwData.filter(d => d.value > 0).reduce((a, b) => b.value < a.value ? b : a, gwData[0]);
      if (lowVal.value > 0) items.push({ icon:'🪙', label:'Lowest Team Value', val:`£${(lowVal.value/10).toFixed(1)}`, sub:lowVal.name, eid:lowVal.entryId });

      // 13. Most Pts on Bench
      const benchK = gwData.reduce((a, b) => b.benchPts > a.benchPts ? b : a, gwData[0]);
      items.push({ icon:'💺', label:'Most Pts on Bench', val:`${benchK.benchPts} pts`, sub:benchK.name, eid:benchK.entryId });

      // 14. Most Bench Pts (Season)
      const benchSeason = gwData.map(d => {
        const h = Store.managerHistory[d.entryId] || Store.managerHistory[String(d.entryId)];
        const events = h?.current || (Array.isArray(h) ? h : []);
        return { ...d, totalBench: events.reduce((s, e) => s + (Number(e.points_on_bench) || 0), 0) };
      });
      const benchSK = benchSeason.reduce((a, b) => b.totalBench > a.totalBench ? b : a, benchSeason[0]);
      if (benchSK?.totalBench > 0) items.push({ icon:'🛋️', label:'Most Bench Pts (Season)', val:`${benchSK.totalBench} pts`, sub:benchSK.name, eid:benchSK.entryId });

      // 15. Transfer Hit this Week
      const hitMan = gwData.filter(d => d.gwTransCost > 0).reduce((a, b) => (b.gwTransCost > a.gwTransCost ? b : a), {gwTransCost:0});
      items.push({ icon:'💸', label:'Transfer Hit (Week)', val: hitMan.gwTransCost > 0 ? `-${hitMan.gwTransCost} pts` : '0 pts', sub: hitMan.name||'Tidak ada hit', eid: hitMan.gwTransCost > 0 ? hitMan.entryId : null, cls: hitMan.gwTransCost > 0 ? 's-lo' : '' });

      // 16. Most Total Hits (Season)
      const mostHits = gwData.reduce((a, b) => b.totalHits > a.totalHits ? b : a, gwData[0]);
      items.push({ icon:'🩸', label:'Most Hits Taken (Season)', val: mostHits.totalHits > 0 ? `-${mostHits.totalHits} pts` : '0 pts', sub: mostHits.name, eid: mostHits.entryId, cls: mostHits.totalHits > 0 ? 's-lo' : '' });
    }

    if (!items.length) return '<div class="dim" style="padding:12px">Menunggu data history dimuat…</div>';

    // Column count: 8 per column
    const colSize = Math.ceil(items.length / 2);

    return `<div class="highlights-list" style="grid-template-rows:repeat(${colSize},auto)">
      ${items.map(it => `<div class="hl-item">
        <div class="hl-icon">${it.icon}</div>
        <div class="hl-content">
          <div class="hl-label">${it.label}</div>
          <div class="hl-val ${it.cls||''}">${it.val}</div>
          <div class="hl-sub">${it.eid && it.sub ? `<span class="pl-link" data-entry="${it.eid}">${it.sub}</span>` : it.sub}</div>
        </div>
      </div>`).join('')}
    </div>`;
  },

  // ── Transfer & Chips ───────────────────────────────────
  leagueTransfer() {
    const selHTML = UI.leagueSelectHTML();
    const matrix = Store.transferMatrix;
    if (!matrix?.rows?.length) {
      const sd = Store.sheetsData?.league;
      if (sd?.transfer?.length && sd?.managers?.length) return selHTML + this._transferFromSheets(sd);
      return selHTML + H.info('Data Transfer & Chips sedang dimuat dari FPL API, atau tambahkan Google Sheets URL di Settings.');
    }
    return selHTML + this._renderTransferHeatmap(matrix);
  },

  _renderTransferHeatmap(matrix) {
    const {managers, rows} = matrix;
    const myName = CFG.myTeamName.toLowerCase();
    const totalGW = Store.bootstrap?.events?.length || 38;
    const midGW = Math.ceil(totalGW / 2);
    const leagueName = Store.leagueData?.league?.name || CFG.leagues[CFG.selectedLeagueIdx]?.name || 'Liga';

    const head = managers.map((m,i)=>{
      const isMe=m.entryName.toLowerCase().includes(myName);
      return `<th class="${isMe?'hm-me-head':''}" data-col="${i}" data-entry="${m.entryId}" style="min-width:72px;max-width:72px;overflow:hidden;text-overflow:ellipsis;font-size:10px;padding:6px 4px;cursor:pointer;text-align:center" title="${m.entryName}" onclick="UI.highlightHeatmapCol(${i})">${m.entryName.split(' ')[0]}</th>`;
    }).join('');

    // Compute totals per manager (only count numeric transfers, not chips)
    const totals = {};
    managers.forEach(m => { totals[m.entryId] = 0; });
    rows.forEach(row => {
      managers.forEach(m => {
        const val = row[m.entryId] || {count:0, chip:null};
        if (!val.chip) totals[m.entryId] += val.count;
      });
    });

    const trows = rows.map(row => {
      const gwNum = row.gw;
      const isHalfBorder = gwNum === midGW;
      const cells = managers.map((m,i) => {
        const val = row[m.entryId] || {count:0, chip:null};
        const isMe = m.entryName.toLowerCase().includes(myName);
        const chip = val.chip ? H.chipEmoji(val.chip) : null;
        const n    = val.count;
        const cls  = chip ? 'hm-chip' : `hm-${Math.min(n,5)}`;
        const disp = chip || (n===0?'–':n);
        return `<td class="${cls}${isMe?' hm-me':''}" data-col="${i}" title="${m.entryName}: ${chip||n+' transfer'}" style="text-align:center">${disp}</td>`;
      }).join('');
      const rowCls = isHalfBorder ? ' class="hm-half-border"' : '';
      return `<tr${rowCls}><td class="hm-gw">GW${gwNum}</td>${cells}</tr>`;
    }).join('');

    // Totals row
    const totalCells = managers.map((m,i) => {
      const isMe = m.entryName.toLowerCase().includes(myName);
      const t = totals[m.entryId] || 0;
      return `<td class="hm-total${isMe?' hm-me':''}" data-col="${i}" style="text-align:center">${t}</td>`;
    }).join('');

    const legend = [0,1,2,3,4,5].map(n =>
      `<span class="hm-${n}" style="padding:3px 9px;border-radius:3px;font-size:11px;font-weight:700">${n===0?'–':n===5?'5+':n}</span>`
    ).join('');

    return `
      <div id="card-transfers">
      <div class="chart-header">
        <div class="section-title" style="margin-bottom:0">Transfer & Chips per GW</div>
        ${UI.shareBar('card-transfers','Transfer_Chips')}
      </div>
      <div class="hm-league-name">${leagueName}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;align-items:center">
        ${legend}
        <span style="font-size:13px;margin-left:8px">🎯 FH &nbsp; 🃏 WC &nbsp; 💺 BB &nbsp; 👑 TC</span>
      </div>
      <div class="heatmap-wrap">
        <table class="heatmap-table">
          <thead><tr><th class="gw-h">GW</th>${head}</tr></thead>
          <tbody>${trows}</tbody>
          <tfoot><tr class="hm-total-row"><td class="hm-gw" style="font-weight:700">Total</td>${totalCells}</tr></tfoot>
        </table>
      </div>
      </div>`;
  },

  _transferFromSheets(sd) {
    const managers = sd.managers || [];
    const myName   = CFG.myTeamName.toLowerCase();
    const myIdx    = managers.findIndex(m=>m.toLowerCase().includes(myName));
    const head = managers.map((m,i)=>
      `<th class="${i===myIdx?'s-hi':''}" style="min-width:72px;max-width:72px;overflow:hidden;text-overflow:ellipsis;font-size:10px;padding:6px 4px" title="${m}">${m.split(' ')[0]}</th>`
    ).join('');
    const rows = sd.transfer.map(row=>{
      const gw=row[0];
      const cells=managers.map((m,i)=>{
        const val=String(row[i+1]||'0');
        const isMe=i===myIdx;
        const isChip=/[🎯🃏💺👑]/.test(val);
        const cls=isChip?'hm-chip':`hm-${Math.min(parseInt(val)||0,5)}`;
        return `<td class="${cls}${isMe?' hm-me':''}">${isChip?val:val==='0'?'–':val}</td>`;
      }).join('');
      return `<tr><td class="hm-gw">GW${gw}</td>${cells}</tr>`;
    }).join('');
    return `
      <div class="section-title">Transfer & Chips per GW (Google Sheets)</div>
      <div class="heatmap-wrap">
        <table class="heatmap-table">
          <thead><tr><th class="gw-h">GW</th>${head}</tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },

  // ── My Squad ───────────────────────────────────────────
  otherSquad() {
    const squad = Store.mySquadData;
    if (!squad?.length) {
      if (!CFG.myTeamId)
        return H.info('Tambahkan FPL Team ID Anda di Settings untuk melihat skuad aktif.');
      return H.info('Skuad Anda sedang dimuat… Jika tidak muncul, pastikan Team ID benar.');
    }
    const mi = Store.myManagerInfo;
    const infoStrip = mi ? `
      <div class="stat-strip">
        <div class="stat-box"><div class="stat-label">Team Name</div><div class="stat-val" style="font-size:14px;color:var(--text)">${mi.name||'–'}</div></div>
        <div class="stat-box"><div class="stat-label">Manager</div><div class="stat-val" style="font-size:14px;color:var(--text2)">${mi.player_first_name||''} ${mi.player_last_name||''}</div></div>
        <div class="stat-box"><div class="stat-label">Overall Rank</div><div class="stat-val blue">${mi.summary_overall_rank?mi.summary_overall_rank.toLocaleString():'–'}</div></div>
        <div class="stat-box"><div class="stat-label">Total Points</div><div class="stat-val gold">${mi.summary_overall_points||'–'}</div></div>
        <div class="stat-box"><div class="stat-label">GW Points</div><div class="stat-val">${mi.summary_event_points||'–'}</div></div>
        <div class="stat-box"><div class="stat-label">Team Value</div><div class="stat-val" style="color:var(--text2)">£${mi.last_deadline_total_value?(mi.last_deadline_total_value/10).toFixed(1):'–'}</div></div>
        <div class="stat-box"><div class="stat-label">Bank</div><div class="stat-val" style="color:var(--text2)">£${mi.last_deadline_bank?(mi.last_deadline_bank/10).toFixed(1):'–'}</div></div>
      </div>` : '';

    const roleMap = {'Captain':'captain','Vice Captain':'vc','Starting XI':'xi','Bench':'bench'};
    const cards = squad.map(p => {
      const roleKey = roleMap[p.squad_role]||'xi';
      const d = p.status==='d'?'<span class="doubt-tag">⚠ doubt</span>':'';
      const sc= p.ScoutScore||0;
      const lp = H.gwPts(p.id, p.livePoints, p.liveMinutes);
      const live = lp!=null && lp!=='' ? `<div style="font-family:'JetBrains Mono',monospace;font-size:13px;color:var(--gold);margin-top:4px">${lp==='-'?'- (tidak main)':`${lp} pts live`}</div>` : '';
      // Next fixtures from element-summary
      const pf = Store.playerFixtures[p.id];
      let fixHtml = '';
      if (pf?.fixtures?.length) {
        const next3 = pf.fixtures.filter(f=>!f.finished).slice(0,3);
        if (next3.length) {
          const teamMap = {};
          Store.bootstrap?.teams?.forEach(t=>{ teamMap[t.id]=t.short_name; });
          fixHtml = `<div class="sc-fixtures">${next3.map(fx=>{
            const isHome = fx.is_home;
            const opp = teamMap[isHome?fx.team_a:fx.team_h]||'?';
            const diff = fx.difficulty;
            const cls = diff<=2?'fix-easy':diff<=3?'fix-med':'fix-hard';
            return `<span class="sc-fix ${cls}" title="GW${fx.event} FDR:${diff}">${isHome?'':'@'}${opp}</span>`;
          }).join('')}</div>`;
        }
      }
      return `<div class="squad-card role-${roleKey} ${p.status==='d'?'status-d':''}">
        <div class="sc-role">${p.squad_role}${p.is_captain?' ⭐':p.is_vice_captain?' 🌟':''}</div>
        <div class="sc-name">${H.pLink(p)}${d}</div>
        <div class="sc-meta">
          ${H.posPill(p.Position)}
          ${H.teamTag(p.Team)}
          <span class="dim" style="font-family:'JetBrains Mono',monospace;font-size:12px">£${H.numFmt(p.Price,1)}</span>
        </div>
        <div class="sc-score">${sc.toFixed(2)}</div>
        ${live}
        <div class="sc-stats">
          <div class="sc-stat">PPG<span>${H.numFmt(p.PPG,1)}</span></div>
          <div class="sc-stat">Form<span>${H.numFmt(p.Form,1)}</span></div>
          <div class="sc-stat">xGI<span>${H.numFmt(p.xGI,2)}</span></div>
          <div class="sc-stat">FDR<span>${H.numFmt(p.FDR_next,1)}</span></div>
        </div>
        ${fixHtml}
      </div>`;
    }).join('');
    return `<div class="section-title">My Squad — GW ${Store.currentGW||'–'}</div>
      ${infoStrip}
      <div class="squad-grid">${cards}</div>`;
  },

  // ── My Formation (current squad on pitch) ──────────────
  myFormation() {
    const squad = Store.mySquadData;
    if (!squad?.length) {
      if (!CFG.myTeamId) return H.info('Tambahkan FPL Team ID di Settings.');
      return H.info('Skuad sedang dimuat… Klik Refresh jika tidak muncul.');
    }

    // Separate by position and role
    const starters = squad.filter(p => p.squad_role !== 'Bench');
    const bench = squad.filter(p => p.squad_role === 'Bench');
    const gk = starters.filter(p => p.Position === 'GK');
    const def = starters.filter(p => p.Position === 'DEF');
    const mid = starters.filter(p => p.Position === 'MID');
    const fwd = starters.filter(p => p.Position === 'FWD');
    const formName = `${def.length}-${mid.length}-${fwd.length}`;

    // Total score
    const totalScore = starters.reduce((s,p) => s + (p.ScoutScore||p.GWScore||0), 0);

    // Live points calculation (uses livePoints from live API, falls back to JSON live data via scored players)
    const hasLive = squad.some(p => p.livePoints != null);
    const totalLiveXI = starters.reduce((s,p) => s + (p.livePoints ?? 0), 0);
    const totalLiveBench = bench.reduce((s,p) => s + (p.livePoints ?? 0), 0);
    const capPlayer = starters.find(p => p.is_captain);
    const capBonus = capPlayer?.livePoints ?? 0;
    const totalLiveWithCap = totalLiveXI + capBonus;

    // Captain recommendation from own squad (DGW players get 1.5× bonus)
    const capCandidates = starters.filter(p => p.Position !== 'GK').sort((a,b) => {
      const scored_a = Store.scoredPlayers.find(sp => sp.id === a.id);
      const scored_b = Store.scoredPlayers.find(sp => sp.id === b.id);
      const sc = (p, sp) => ((sp?.scores?.form||0)*0.25+(sp?.scores?.xgi||0)*0.25+(sp?.scores?.ppg||0)*0.2+(sp?.scores?.fdr_short||0)*0.15) * (sp?.isDGW ? 1.5 : 1);
      return sc(b, scored_b) - sc(a, scored_a);
    });
    const recCap = capCandidates[0];
    const recCapScored = recCap ? Store.scoredPlayers.find(sp => sp.id === recCap.id) : null;

    const chip = (p) => {
      if (!p) return '';
      const sc = p.ScoutScore || p.GWScore || 0;
      const isCap = p.is_captain;
      const isVC = p.is_vice_captain;
      const capBadge = isCap ? '<div class="p-cap-badge cap-badge">C</div>' : isVC ? '<div class="p-cap-badge vc-badge">V</div>' : '';
      const scored = Store.scoredPlayers.find(sp => sp.id === p.id);
      const opp = scored?.opponent || '?';
      const isHome = scored?.isHome;
      const fdr = scored?.FDR_next;
      const tip = `${p.Player} (${p.Team})\n${p.Position} · £${p.Price.toFixed(1)}\nScore: ${sc.toFixed(2)}\nFDR: ${H.numFmt(fdr,1)} · ${isHome?'Home':'Away'} vs ${opp}\nPPG: ${H.numFmt(p.PPG,1)} · xGI: ${H.numFmt(p.xGI,2)}`;
      const oppLabel = scored?.isBlank ? '<span class="p-opp-blank">⛔</span>'
        : `<span class="p-opp-vs">${opp}</span><span class="p-opp-ha">(${isHome?'H':'A'})</span>`;
      const displayPts = H.gwPts(p.id, p.livePoints, p.liveMinutes, isCap ? 2 : 1);
      const ptsHtml = hasLive && displayPts != null && displayPts !== ''
        ? `<div class="p-chip-pts ${H.ptsClass(displayPts)}">${displayPts}${isCap&&typeof displayPts==='number'?' (×2)':''}</div>`
        : '';
      return `<div class="player-chip${isCap?' is-cap':isVC?' is-vc':''}${p.status==='d'?' doubt':''}" data-pid="${p.id}" title="${tip}">
        ${H.pitchPhoto(p, capBadge)}
        <div class="pc-plate">
          <div class="p-chip-name">${p.Player.split(' ').slice(-1)[0]}</div>
          <div class="pc-meta"><span class="p-chip-score">${sc.toFixed(1)}</span><span class="p-chip-fixture">${oppLabel}</span></div>
        </div>
        ${ptsHtml}
      </div>`;
    };

    const benchChips = bench.map(p => chip(p)).join('');

    const liveStripHtml = hasLive ? `
      <div class="eval-summary-strip" style="margin-bottom:12px">
        <div class="eval-stat">
          <div class="eval-stat-label">Poin 11 Pemain</div>
          <div class="eval-stat-val" style="color:var(--text)">${totalLiveXI}</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">+ Captain (×2)</div>
          <div class="eval-stat-val" style="color:var(--gold)">+${capBonus}</div>
        </div>
        <div class="eval-stat highlight">
          <div class="eval-stat-label">Total Live</div>
          <div class="eval-stat-val" style="color:var(--green);font-size:24px">${totalLiveWithCap}</div>
        </div>
        <div class="eval-stat">
          <div class="eval-stat-label">Bench</div>
          <div class="eval-stat-val dim">${totalLiveBench}</div>
        </div>
      </div>` : '';

    const colSpanPts = hasLive ? 8 : 7;

    return `
      <div class="section-title">My Formation — ${formName} · GW${Store.currentGW||'–'}</div>
      ${recCap ? `<div class="info-box">👑 <b>Rekomendasi Captain:</b> ${recCap.Player} (${recCap.Team})${recCapScored?.isDGW?' 🔥 DGW':''} — Form ${H.numFmt(recCap.Form,1)}, PPG ${H.numFmt(recCap.PPG,1)}, xGI ${H.numFmt(recCap.xGI,2)}</div>` : ''}
      ${liveStripHtml}
      <div class="lineup-container" style="grid-template-columns:1fr 480px">
        <div>
          <div class="section-title">Squad</div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Role</th><th>Pemain</th><th>Tim</th><th>Lawan</th><th class="r">Score</th>${hasLive?'<th class="r">Poin</th>':''}<th class="r">PPG</th><th class="r">£</th></tr></thead>
              <tbody>
                ${starters.map(p => {
                  const scored = Store.scoredPlayers.find(sp=>sp.id===p.id);
                  const sc = p.ScoutScore||p.GWScore||0;
                  const displayPts = H.gwPts(p.id, p.livePoints, p.liveMinutes, p.is_captain ? 2 : 1);
                  const ptsCell = hasLive
                    ? `<td class="mono r ${H.ptsClass(displayPts)}" style="font-weight:700">${displayPts!=null?(displayPts+(p.is_captain&&typeof displayPts==='number'?' ×2':'')):'–'}</td>`
                    : '';
                  return `<tr class="${p.is_captain?'row-cap':''}">
                    <td class="dim" style="font-size:11px;text-transform:uppercase">${p.squad_role}${p.is_captain?' ⭐':p.is_vice_captain?' 🌟':''}</td>
                    <td style="font-weight:600">${H.pLink(p)}</td>
                    <td>${H.teamTag(p.Team)}</td>
                    <td class="dim" style="font-size:12px">${scored?.isHome?'🏠':'✈'} ${scored?.opponent||'?'}</td>
                    <td class="mono r ${H.gwClass(sc)}">${sc.toFixed(2)}</td>
                    ${ptsCell}
                    <td class="mono dim r">${H.numFmt(p.PPG,1)}</td>
                    <td class="mono dim r">£${p.Price.toFixed(1)}</td>
                  </tr>`;
                }).join('')}
                <tr class="row-sep"><td colspan="${colSpanPts}" class="dim" style="font-size:10px;letter-spacing:1px">BENCH</td></tr>
                ${bench.map(p => {
                  const sc = p.ScoutScore||p.GWScore||0;
                  const ptsCell = hasLive
                    ? `<td class="mono r dim">${H.gwPts(p.id,p.livePoints,p.liveMinutes)??'–'}</td>`
                    : '';
                  return `<tr style="opacity:.6"><td class="dim" style="font-size:11px">Bench</td>
                    <td>${H.pLink(p)}</td><td>${H.teamTag(p.Team)}</td><td></td>
                    <td class="mono r dim">${sc.toFixed(2)}</td>${ptsCell}<td class="mono dim r">${H.numFmt(p.PPG,1)}</td><td class="mono dim r">£${p.Price.toFixed(1)}</td></tr>`;
                }).join('')}
                <tr class="row-total"><td>Total</td><td colspan="3"></td><td class="mono r" style="font-size:16px;font-weight:700;color:var(--green)">${totalScore.toFixed(2)}</td>${hasLive?`<td class="mono r" style="font-size:16px;font-weight:700;color:var(--gold)">${totalLiveWithCap}</td>`:''}<td></td><td></td></tr>
              </tbody>
            </table>
          </div>
        </div>
        <div class="pitch-wrap">
          <div class="section-title">Pitch${hasLive?` — ${totalLiveWithCap} pts`:''} — ${formName}</div>
          <div class="pitch">
            <svg class="pitch-lines" viewBox="0 0 100 150" preserveAspectRatio="none">
              <rect x="5" y="5" width="90" height="140" rx="1" stroke="white" stroke-width=".8" fill="none"/>
              <line x1="5" y1="75" x2="95" y2="75" stroke="white" stroke-width=".4"/>
              <circle cx="50" cy="75" r="12" stroke="white" stroke-width=".4" fill="none"/>
              <rect x="25" y="5" width="50" height="18" stroke="white" stroke-width=".4" fill="none"/>
              <rect x="25" y="127" width="50" height="18" stroke="white" stroke-width=".4" fill="none"/>
            </svg>
            <div class="pitch-inner">
              <div class="pitch-row" style="flex:1.2">${fwd.map(p=>chip(p)).join('')}</div>
              <div class="pitch-row" style="flex:1.4">${mid.map(p=>chip(p)).join('')}</div>
              <div class="pitch-row" style="flex:1.4">${def.map(p=>chip(p)).join('')}</div>
              <div class="pitch-row" style="flex:1">${gk.map(p=>chip(p)).join('')}</div>
              <div class="pitch-row pitch-bench">${benchChips}</div>
            </div>
          </div>
        </div>
      </div>`;
  },

  // ══════════════════════════════════════════════════════
  // TRANSFER SIMULATION
  // ══════════════════════════════════════════════════════
  transferSim() {
    const squad = Store.mySquadData;
    if (!squad?.length) {
      if (!CFG.myTeamId) return H.info('Masukkan FPL Team ID di Settings.');
      return H.info('Skuad sedang dimuat…');
    }

    const ts = Store._ts;
    const mi = Store.myManagerInfo;
    const bank = mi?.last_deadline_bank ? mi.last_deadline_bank / 10 : 0;
    const ft = ts.ft ?? (mi?.last_deadline_value ? 1 : 1); // Default 1 FT

    // Selling value of selected outs
    const outsValue = ts.outs.reduce((s,p) => s + p.sellPrice, 0);
    // Cost of selected ins
    const insValue = ts.ins.reduce((s,p) => s + p.Price, 0);
    // Available budget
    const budget = +(bank + outsValue - insValue).toFixed(1);

    // Hit calculation
    const numTransfers = ts.outs.length;
    const hitCost = Math.max(0, (numTransfers - ft)) * 4;

    // Build current squad with transfer markers
    const posOrder = {GK:0,DEF:1,MID:2,FWD:3};
    const sortedSquad = [...squad].sort((a,b) => posOrder[a.Position] - posOrder[b.Position]);
    const outIds = new Set(ts.outs.map(p=>p.id));
    const inIds = new Set(ts.ins.map(p=>p.id));

    // Score delta
    const oldScore = ts.outs.reduce((s,p) => s + (p.GWScore||0), 0);
    const newScore = ts.ins.reduce((s,p) => s + (p.GWScore||0), 0);
    const scoreDelta = +(newScore - oldScore).toFixed(2);

    // Squad rows
    const squadRows = sortedSquad.map(p => {
      const isOut = outIds.has(p.id);
      const sc = p.GWScore || 0;
      return `<tr class="${isOut?'ts-out-row':''}">
        <td>${H.posPill(p.Position)}</td>
        <td style="font-weight:600${isOut?';text-decoration:line-through;opacity:.5':''}">${H.pLink(p)}</td>
        <td>${H.teamTag(p.Team)}</td>
        <td class="mono r ${H.gwClass(sc)}">${sc.toFixed(1)}</td>
        <td class="mono dim r">£${p.sellPrice.toFixed(1)}</td>
        <td class="mono dim r" style="font-size:10px">£${p.Price.toFixed(1)}</td>
        <td class="c">${isOut
          ? `<button class="btn btn-sm" style="font-size:10px;padding:2px 6px;color:var(--green);border-color:var(--green)" onclick="UI.tsUndoOut(${p.id})">↩ Undo</button>`
          : `<button class="btn btn-sm btn-secondary" style="font-size:10px;padding:2px 6px" onclick="UI.tsSelectOut(${p.id})">Sell</button>`
        }</td>
      </tr>`;
    }).join('');

    // Incoming transfers
    const insRows = ts.ins.map(p => `<tr class="ts-in-row">
      <td>${H.posPill(p.Position)}</td>
      <td style="font-weight:600">${H.pLink(p)}</td>
      <td>${H.teamTag(p.Team)}</td>
      <td class="mono r ${H.gwClass(p.GWScore)}">${(p.GWScore||0).toFixed(1)}</td>
      <td class="mono dim r">£${p.Price.toFixed(1)}</td>
      <td class="c"><button class="btn btn-sm" style="font-size:10px;padding:2px 6px;color:var(--red);border-color:var(--red)" onclick="UI.tsUndoIn(${p.id})">✕</button></td>
    </tr>`).join('');

    // Candidates panel — show when there are outs without matching ins
    const outsWithoutIn = ts.outs.filter((_,i) => !ts.ins[i]);
    let candidatesHtml = '';
    if (outsWithoutIn.length > 0) {
      const targetPos = outsWithoutIn[outsWithoutIn.length-1].Position;
      const maxPT = CFG.maxPerTeam || 3;
      // Count current team composition (excluding outs, including ins)
      const teamCount = {};
      squad.forEach(p => { if (!outIds.has(p.id)) teamCount[p.Team] = (teamCount[p.Team]||0)+1; });
      ts.ins.forEach(p => { teamCount[p.Team] = (teamCount[p.Team]||0)+1; });

      const candidates = Store.scoredPlayers
        .filter(p => p.Position === targetPos)
        .filter(p => p.Price <= budget + 0.01)
        .filter(p => !squad.some(sq => sq.id === p.id) || outIds.has(p.id)) // not already in squad (unless being sold)
        .filter(p => !inIds.has(p.id)) // not already selected as in
        .filter(p => (teamCount[p.Team]||0) < maxPT) // max per team rule
        .sort((a,b) => b.GWScore - a.GWScore)
        .slice(0, 30);

      const candRows = candidates.map(p => {
        const sc = p.GWScore || 0;
        const scored = Store.scoredPlayers.find(sp=>sp.id===p.id);
        return `<tr class="ts-cand-row" onclick="UI.tsSelectIn(${p.id})" style="cursor:pointer">
          <td>${H.posPill(p.Position)}</td>
          <td style="font-weight:600">${H.pLink(p)}${p.doubt?'<span class="doubt-tag">⚠</span>':''}</td>
          <td>${H.teamTag(p.Team)}</td>
          <td class="mono r ${H.gwClass(sc)}">${sc.toFixed(2)}</td>
          <td class="mono dim r">${H.numFmt(p.FDR_next,1)}</td>
          <td class="c">${p.isHome?'🏠':'✈'} <span class="dim" style="font-size:10px">${p.opponent||''}</span></td>
          <td class="mono r">${H.numFmt(p.Form,1)}</td>
          <td class="mono r">${H.numFmt(p.PPG,1)}</td>
          <td class="mono r">${H.numFmt(p.xGI,2)}</td>
          <td class="mono dim r">£${p.Price.toFixed(1)}</td>
        </tr>`;
      }).join('');

      candidatesHtml = `
        <div class="section-title" style="margin-top:16px">Kandidat ${targetPos} — Budget £${budget.toFixed(1)}</div>
        <div class="table-wrap" style="max-height:350px;overflow-y:auto">
          <table>
            <thead><tr><th>Pos</th><th>Pemain</th><th>Tim</th><th class="r">Score</th><th class="r">FDR</th><th>Lawan</th><th class="r">Form</th><th class="r">PPG</th><th class="r">xGI</th><th class="r">£</th></tr></thead>
            <tbody>${candRows||'<tr><td colspan="10" class="dim c">Tidak ada kandidat sesuai budget</td></tr>'}</tbody>
          </table>
        </div>`;
    }

    return `
      <div class="section-title">🔄 Transfer Simulation</div>
      ${H.info('Klik <b>Sell</b> pada pemain yang ingin dijual, lalu pilih pengganti dari tabel kandidat. Bisa multi-transfer.')}

      <div class="stat-strip">
        <div class="stat-box"><div class="stat-label">Bank</div><div class="stat-val" style="color:var(--text2)">£${bank.toFixed(1)}</div></div>
        <div class="stat-box"><div class="stat-label">Budget</div><div class="stat-val ${budget<0?'s-lo':''}" style="font-size:20px">£${budget.toFixed(1)}</div></div>
        <div class="stat-box"><div class="stat-label">Free Transfers</div>
          <div class="stat-val"><input type="number" class="weight-input" style="width:40px;font-size:16px" value="${ft}" min="0" max="5"
            onchange="Store._ts.ft=+this.value;Nav.goSubtab('other','transfersim')"></div></div>
        <div class="stat-box"><div class="stat-label">Transfers</div><div class="stat-val">${numTransfers}</div></div>
        <div class="stat-box"><div class="stat-label">Hit Cost</div><div class="stat-val ${hitCost>0?'s-lo':''}">${hitCost>0?'-'+hitCost:'0'}</div></div>
        <div class="stat-box"><div class="stat-label">Score Δ</div><div class="stat-val ${scoreDelta>=0?'s-hi':'s-lo'}">${scoreDelta>=0?'+':''}${scoreDelta}</div></div>
        <div class="stat-box"><button class="btn btn-sm btn-secondary" onclick="UI.tsReset()" style="margin-top:4px">↺ Reset</button></div>
      </div>

      <div class="two-col">
        <div>
          <div class="section-title">My Squad <span class="dim" style="font-size:10px">(sell price / current price)</span></div>
          <div class="table-wrap" style="max-height:400px;overflow-y:auto">
            <table>
              <thead><tr><th>Pos</th><th>Pemain</th><th>Tim</th><th class="r">Score</th><th class="r">Sell £</th><th class="r">Now £</th><th></th></tr></thead>
              <tbody>${squadRows}</tbody>
            </table>
          </div>
        </div>
        <div>
          ${ts.ins.length ? `
            <div class="section-title" style="color:var(--green)">Transfers In (${ts.ins.length})</div>
            <div class="table-wrap" style="margin-bottom:12px">
              <table>
                <thead><tr><th>Pos</th><th>Pemain</th><th>Tim</th><th class="r">Score</th><th class="r">£</th><th></th></tr></thead>
                <tbody>${insRows}</tbody>
              </table>
            </div>` : ''}
          ${ts.outs.length ? `
            <div class="section-title" style="color:var(--red)">Transfers Out (${ts.outs.length})</div>
            <div style="margin-bottom:8px">${ts.outs.map(p=>`<span class="team-tag" style="margin-right:4px">❌ ${p.Player} (£${p.sellPrice.toFixed(1)})</span>`).join('')}</div>` : ''}
        </div>
      </div>
      ${candidatesHtml}`;
  },

  // ── Transfer Planner — urutan transfer 3-6 GW (hitungan di planner.js) ──
  transferPlanner() {
    const title = '<div class="section-title">🗓 Transfer Planner</div>';
    if (!CFG.myTeamId) return title + H.info('Masukkan FPL Team ID di Settings.');
    const gws = (Store._xpts?.gws || []).filter(g => g > Store.currentGW);
    if (!gws.length || typeof Planner === 'undefined') return title + H.info('Data xPts belum tersedia, jadi rencana belum bisa dihitung.');
    const S = Store._pl, D = S.data;
    if (!D || D.tid !== CFG.myTeamId || D.gw !== Store.currentGW) {
      if (S.error && S.errorFor === CFG.myTeamId + '|' + Store.currentGW) return title + H.info(S.error) + `<div class="btn-row"><button class="btn btn-secondary" onclick="UI.plReload()">↻ Coba lagi</button></div>`;
      UI.plLoad();
      return title + H.info('Memuat skuad, riwayat, dan transfer tim Anda…');
    }
    const n = Math.min(S.n, gws.length), use = gws.slice(0, n), st = UI.plState();
    const key = JSON.stringify([use, st, S.maxHits, S.minGain, S.locked, S.chips, Store._xpts.generated]);
    if (S.key !== key || S.bs !== Store.bootstrap) { S.res = UI.plSolve(use, st); S.key = key; S.bs = Store.bootstrap; S.show = 0; }
    const R = S.res, els = H._elById.bind(H), esc = H.esc, f1 = v => (+v).toFixed(1), sg = v => (v > 0 ? '+' : '') + f1(v);
    const nm = id => H.pLink({ id, Player: els(id)?.web_name || '?' }), xp = (id, i) => UI.plXp(id, use[i]);
    const opt = (v, cur, l) => `<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${l}</option>`;
    const sel = (l, id, opts, t = '') => `<label class="pl-ctl" title="${t}"><span class="dim">${l}</span><select onchange="UI.plSet('${id}',this.value)">${opts}</select></label>`;

    const controls = `<div class="pl-ctls">
      ${sel('Rentang', 'n', [3,4,5,6].filter(v => v <= gws.length || v === 3).map(v => opt(v, S.n, v + ' GW')).join(''))}
      ${sel(`FT GW${use[0]}`, 'ft', opt('', S.ft ?? '', `Otomatis (${D.ft})`) + [0,1,2,3,4,5].map(v => opt(v, S.ft ?? '', v)).join(''), 'Free transfer sebelum transfer yang sudah Anda lakukan')}
      ${sel('Hit per GW', 'maxHits', [[0,'Tanpa hit'],[1,'Maks. −4'],[2,'Maks. −8']].map(([v, l]) => opt(v, S.maxHits, l)).join(''))}
      ${sel('Untung minimal', 'minGain', [0,1,2,3].map(v => opt(v, S.minGain, v + ' poin')).join(''), 'Transfer hanya disarankan bila menambah lebih dari ini selama rentang rencana')}
      ${use.map(g => sel(`Chip GW${g}`, 'chip' + g, [['','–'],['bboost','💺 BB'],['3xc','👑 TC']].filter(([v]) => !v || UI.plChipWindow(v, g)).map(([v, l]) => opt(v, S.chips[g] || '', l)).join(''))).join('')}
    </div>`;

    // Transfer yang sudah dilakukan: FPL baru menampilkannya setelah deadline
    const pos = {1:'GK',2:'DEF',3:'MID',4:'FWD'}, byName = (a, b) => a.web_name.localeCompare(b.web_name);
    const outEl = st.squad.includes(S.outSel) ? els(S.outSel) : null;
    const doneHtml = `<div class="pl-box"><b>Transfer GW${use[0]} yang sudah Anda lakukan</b>
      <span class="dim">FPL baru menampilkannya setelah deadline, jadi masukkan di sini.</span>
      ${S.done.map((d, i) => `<div>${nm(d.out)} → ${nm(d.in)} <button class="btn btn-sm btn-secondary" onclick="UI.plUndo(${i})">✕</button></div>`).join('')}
      <div class="pl-ctls" style="margin:8px 0 0">
        <label class="pl-ctl"><span class="dim">Keluar</span><select onchange="UI.plOut(+this.value)"><option value="">Pilih pemain</option>
          ${st.squad.map(els).sort((a, b) => a.element_type - b.element_type || byName(a, b)).map(e => opt(e.id, outEl?.id, `${pos[e.element_type]} ${esc(e.web_name)}`)).join('')}</select></label>
        ${outEl ? `<label class="pl-ctl"><span class="dim">Masuk</span><select onchange="UI.plDone(${outEl.id},+this.value)"><option value="">Pilih pemain</option>
          ${Store.bootstrap.elements.filter(e => e.element_type === outEl.element_type && e.status !== 'u' && !st.squad.includes(e.id)
              && st.squad.filter(id => id !== outEl.id && els(id).team === e.team).length < 3).sort(byName)
            .map(e => opt(e.id, '', `${esc(e.web_name)} £${(e.now_cost/10).toFixed(1)}`)).join('')}</select></label>` : ''}
        <label class="pl-ctl" title="Isi bila bank di sini berbeda dari situs FPL, misalnya karena harga sudah berubah sejak Anda bertransfer"><span class="dim">Bank sekarang (£m)</span>
          <input type="number" step="0.1" min="0" style="width:90px" value="${S.bank != null ? (S.bank/10).toFixed(1) : ''}" placeholder="${(st.bank/10).toFixed(1)}" onchange="UI.plBank(this.value)"></label>
      </div></div>`;

    const info = `<div class="dim" style="font-size:12px;margin-bottom:10px">Titik awal: bank £${(st.bank/10).toFixed(1)}m · ${st.ft} FT tersisa${D.fh ? ' · skuad sebelum Free Hit' : ''}.
      Harga jual dihitung dari riwayat transfer Anda; harga pemain dianggap tetap.</div>`;
    const bad = st.bank < 0 ? H.error('Bank negatif setelah transfer yang Anda masukkan. Periksa daftarnya, atau isi "Bank sekarang" sesuai situs FPL.') : '';
    if (!R) return title + controls + doneHtml + (bad || H.error('Rencana tidak bisa dihitung untuk skuad ini.'));

    const P = R.plans[S.show] || R.plans[0], base = R.hold.pts;
    const tabs = R.plans.map((p, i) => {
      const g = p.plan[0], l = g.out.length ? g.out.map((o, k) => `${esc(els(o).web_name)} → ${esc(els(g.in[k]).web_name)}`).join(', ') : g.ft ? 'Simpan FT' : 'Tidak ada transfer';
      return `<button class="pl-tab${p === P ? ' active' : ''}" onclick="Store._pl.show=${i};Nav.goSubtab('other','planner')">
        <span>${i ? 'Alternatif ' + i : '★ Terbaik'} <b>${sg(p.pts - base)}</b></span><small>GW${use[0]}: ${l}</small></button>`;
    }).join('');
    const cards = P.plan.map((g, i) => {
      const mv = g.out.map((o, k) => {
        const d = use.slice(i).reduce((s, gw) => s + UI.plXp(g.in[k], gw) - UI.plXp(o, gw), 0);
        return `<div class="pl-mv"><span class="pl-out">${nm(o)}</span> → <span class="pl-in">${nm(g.in[k])}</span>
          <span class="dim mono" title="Selisih xPts sampai akhir rencana">${sg(d)}</span></div>`;
      }).join('');
      const chip = S.chips[use[i]];
      return `<div class="pl-card">
        <div class="pl-gw"><b>GW${use[i]}</b>${chip ? ` ${chip === 'bboost' ? '💺 BB' : '👑 TC'}` : ''}<span class="mono">${f1(g.pts - 4 * g.hits)} xPts</span></div>
        ${mv || `<div class="dim">${g.ft ? 'Simpan free transfer' : 'Tidak ada transfer'}</div>`}
        ${g.hits ? `<div style="color:var(--red)">Hit −${4 * g.hits}</div>` : ''}
        <div class="dim pl-foot">👑 ${nm(g.cap)} ${f1(xp(g.cap, i))} · bank £${(g.bank/10).toFixed(1)}m · FT ${g.ft} → ${Math.max(0, g.ft - g.in.length)}</div>
        <details><summary>Susunan</summary><div>${g.xi.map(id => `${nm(id)} <span class="mono dim">${f1(xp(id, i))}</span>`).join(', ')}</div>
          <div class="dim">Bench: ${g.bench.map(id => `${nm(id)} ${f1(xp(id, i))}`).join(', ')}</div></details>
      </div>`;
    }).join('');
    const squad = st.squad.map(els).sort((a, b) => a.element_type - b.element_type || byName(a, b)).map(e => {
      const on = S.locked.includes(e.id);
      return `<button class="filter-btn ${on ? 'active' : ''}" aria-pressed="${on}" onclick="UI.plLock(${e.id})">${on ? '🔒 ' : ''}${esc(e.web_name)}</button>`;
    }).join('');
    return `${title}
      ${H.info('Mencari urutan transfer dengan total xPts tertinggi, termasuk kapten, sisa FT, batas 3 pemain per klub, dan hit −4. Rencana adalah perkiraan: hitung ulang tiap GW sebelum deadline.')}
      ${controls}${doneHtml}${bad}${info}
      <div class="stat-strip">
        <div class="stat-box"><div class="stat-label">Tanpa Transfer</div><div class="stat-val dim">${f1(base)}</div></div>
        <div class="stat-box"><div class="stat-label">Rencana Ini</div><div class="stat-val">${f1(P.pts)}</div></div>
        <div class="stat-box"><div class="stat-label">Selisih ${n} GW</div><div class="stat-val" style="color:${P.pts > base ? 'var(--green)' : 'var(--text3)'}">${sg(P.pts - base)}</div></div>
        <div class="stat-box"><div class="stat-label">Transfer / Hit</div><div class="stat-val">${P.moves} / ${P.hits ? '−' + 4 * P.hits : 0}</div></div>
      </div>
      <div class="pl-tabs">${tabs}</div>
      <div class="pl-cards">${cards}</div>
      <div class="section-title" style="margin-top:20px">Kunci pemain yang tidak ingin dijual</div>
      <div class="filters">${squad}</div>
      <div class="info-box" style="margin-top:12px;font-size:12px">Angka di samping tiap transfer adalah selisih xPts kedua pemain; dampaknya ke tim lebih kecil bila salah satunya di bench. Selisih rencana di bawah 2-3 poin praktis setara, jadi pilih sesuai pertimbangan Anda. Wildcard dan Free Hit belum didukung.</div>`;
  },

  // ── Chip Recommendation ────────────────────────────────
  otherChip() {
    // Try sheets first
    const sd = Store.sheetsData?.chipRec || [];
    if (sd.length) return this._chipRecFromSheets(sd);
    // Generate from FPL API
    return this._chipRecFromAPI();
  },

  _chipRecFromSheets(sd) {
    const currentGW = Store.currentGW||0;
    const cards = sd.map(r=>{
      const gw=r.GW||0, isActive=gw===currentGW;
      return `<div class="chip-card ${isActive?'active-gw':''}">
        ${isActive?'<div style="position:absolute;top:10px;right:12px;font-size:10px;background:var(--green);color:#000;padding:2px 7px;border-radius:3px;font-weight:700;letter-spacing:1px">CURRENT GW</div>':''}
        <div class="chip-gw">GW ${gw} — Paruh ${r.Paruh||'?'}</div>
        <div class="chip-best">${r['Chip Terbaik']||'?'}</div>
        <div class="chip-alasan">${r['Alasan']||''}</div>
        <div class="chip-scores">
          <div class="chip-score-item"><div class="csi-label">WC</div><div class="csi-val csi-wc">${H.numFmt(r['Skor WC'],1)}</div></div>
          <div class="chip-score-item"><div class="csi-label">FH</div><div class="csi-val csi-fh">${H.numFmt(r['Skor FH'],1)}</div></div>
          <div class="chip-score-item"><div class="csi-label">BB</div><div class="csi-val csi-bb">${H.numFmt(r['Skor BB'],1)}</div></div>
          <div class="chip-score-item"><div class="csi-label">TC</div><div class="csi-val csi-tc">${H.numFmt(r['Skor TC'],1)}</div></div>
        </div>
      </div>`;
    }).join('');
    return `<div class="section-title">Chip Recommendation (Google Sheets)</div><div class="chip-grid">${cards}</div>`;
  },

  _chipRecFromAPI() {
    if (!Store.bootstrap || !Store.fixtures) return H.info('Data FPL belum dimuat. Klik Refresh.');
    const gw = Store.currentGW || 1;
    const totalGW = Store.bootstrap.events.length;
    const midSeason = Math.ceil(totalGW / 2);
    const currentHalf = gw <= midSeason ? 'H1' : 'H2';

    // Detect chips already used (from history) — filter by CURRENT half only
    const myId = CFG.myTeamId;
    const hist = Store.managerHistory[myId] || Store.managerHistory[String(myId)] || Store.managerHistory[Number(myId)];
    const allChipEntries = hist?.chips || [];
    // Filter to current half: H1 chips have event <= midSeason, H2 > midSeason
    const halfChips = allChipEntries.filter(c => {
      const ev = Number(c.event) || 0;
      return currentHalf === 'H1' ? ev <= midSeason : ev > midSeason;
    });
    console.log(`[ChipRec] myId=${myId}, hist found=${!!hist}, all chips=${allChipEntries.length}, half ${currentHalf} chips=${halfChips.length}:`, halfChips.map(c=>`${c.name}@GW${c.event}`));

    const usedChips = new Set(halfChips.map(c => (c.name||'').toLowerCase().replace(/[_ ]/g,'')));

    const allChips = [
      { key:'wildcard',  label:'🃏 Wildcard',       short:'WC',  used: usedChips.has('wildcard') },
      { key:'freehit',   label:'🎯 Free Hit',       short:'FH',  used: usedChips.has('freehit') },
      { key:'bboost',    label:'💺 Bench Boost',    short:'BB',  used: usedChips.has('bboost') || usedChips.has('benchboost') },
      { key:'3xc',       label:'👑 Triple Captain',  short:'TC',  used: usedChips.has('3xc') || usedChips.has('triplecaptain') },
    ];
    const remaining = allChips.filter(c => !c.used);

    // Squad analysis
    const squad = Store.mySquadData || [];
    const squadAvg = squad.length ? +(squad.reduce((s,p)=>(s+(p.ScoutScore||p.GWScore||0)),0)/squad.length).toFixed(1) : 0;
    const benchPlayers = squad.filter(p=>p.squad_role==='Bench');
    const benchAvg = benchPlayers.length ? +(benchPlayers.reduce((s,p)=>(s+(p.ScoutScore||p.GWScore||0)),0)/benchPlayers.length).toFixed(1) : 0;
    const bestPlayer = squad.length ? squad.reduce((b,p)=>(p.ScoutScore||p.GWScore||0)>(b.ScoutScore||b.GWScore||0)?p:b,squad[0]) : null;
    // Ambang mengikuti skala skor: xPts berskala poin (starter biasa ±3-3,5), bobot berskala 0-10.
    const TH = Store.usingXpts ? { low: 2.2, bench: [4, 3.3, 2.6], benchLate: 3, cap: [6.5, 5.5] }
                               : { low: 3,   bench: [5.5, 4.5, 3.5], benchLate: 4, cap: [9, 7] };
    const lowScorers = squad.filter(p=>p.squad_role!=='Bench'&&(p.ScoutScore||p.GWScore||0)<TH.low).length;

    // Analyze upcoming GWs
    const upcoming = (Store.fixtures||[]).filter(f=>!f.finished_provisional&&f.event>gw).sort((a,b)=>a.event-b.event);
    const gwRange = [...new Set(upcoming.map(f=>f.event))].sort((a,b)=>a-b).slice(0,8);

    const gwAnalysis = gwRange.map(gwNum => {
      const gwFixes = upcoming.filter(f => f.event === gwNum);
      const teamCounts = {};
      gwFixes.forEach(f => { teamCounts[f.team_h]=(teamCounts[f.team_h]||0)+1; teamCounts[f.team_a]=(teamCounts[f.team_a]||0)+1; });
      const dgwTeams = Object.entries(teamCounts).filter(([_,c])=>c>1).length;
      const isHalf = gwNum <= midSeason ? 'H1' : 'H2';
      const myBlanks = squad.filter(p => {
        const teamId = Store.bootstrap?.teams?.find(t=>t.short_name===p.Team)?.id;
        return teamId && !teamCounts[teamId];
      }).length;

      // Find best captain candidate for THIS specific GW
      const bs = Store.bootstrap;
      const teamMap = {};
      bs.teams.forEach(t => { teamMap[t.id] = t; });
      const fc = Process.fdrCalc(bs);
      const xf = Store.usingXpts ? Process.xptsFor(gwNum) : null;   // xPts khusus GW ini
      const benchGW = xf && benchPlayers.length ? benchPlayers.reduce((s,p)=>s+xf(p),0)/benchPlayers.length : benchAvg;

      // Find best captain for THIS GW from ALL available players (user can transfer 1 in)
      let bestCap = null, bestCapFDR = 5, bestCapScore = 0;
      const allOutfield = Store.scoredPlayers.filter(p => p.Position !== 'GK' && !p.isBlank);
      allOutfield.forEach(p => {
        const teamId = bs.teams.find(t=>t.short_name===p.Team)?.id;
        if (!teamId) return;
        const fixes = gwFixes.filter(f=>f.team_h===teamId||f.team_a===teamId);
        if (!fixes.length) return;
        const fix = fixes[0];
        const isHome = fix.team_h === teamId;
        const opp = teamMap[isHome?fix.team_a:fix.team_h];
        if (!opp) return;
        const fdr = fc.fdrAtk(opp, isHome);
        // xPts sudah memuat lawan, kandang, dan jumlah laga
        const capS = xf ? xf(p) : (p.GWScore||0) + (isHome?1.5:0) + (fdr<2.0?3:fdr<2.5?1.5:0) + (p.Form||0)*0.3;
        if (capS > bestCapScore || (capS === bestCapScore && fdr < bestCapFDR)) {
          bestCap = { Player:p.Player, Team:p.Team, Position:p.Position, oppName:opp.short_name, isHome, GWScore:xf?xf(p):p.GWScore, Form:p.Form };
          bestCapFDR = fdr;
          bestCapScore = capS;
        }
      });

      return { gw:gwNum, matches:gwFixes.length, dgwTeams, isHalf, myBlanks,
               bestCap, bestCapFDR, bestCapScore, benchGW };
    });

    // Score each chip per GW (raw scores)
    const scoreMatrix = {}; // {chipKey: {gwNum: score}}
    const remainingGWs = totalGW - gw; // GWs left in season
    const isLateseason = remainingGWs <= 6;
    const isMidseason = remainingGWs > 6 && remainingGWs <= 15;

    remaining.forEach(chip => {
      scoreMatrix[chip.key] = {};
      gwAnalysis.forEach(ga => {
        let score = 0;

        if (chip.key === 'freehit') {
          // FH best for BGW (few matches) or many blanks in squad
          if (ga.matches < 8) score += 5;
          if (ga.matches < 6) score += 4;
          if (ga.myBlanks >= 4) score += 4;
          if (ga.myBlanks >= 6) score += 3;
          // Penalize using FH on normal GWs
          if (ga.matches >= 9 && ga.myBlanks <= 1) score = Math.max(0, score - 3);
        }

        if (chip.key === 'bboost') {
          // BB ONLY valuable when bench is genuinely strong
          if (ga.benchGW >= TH.bench[0]) score += 6;
          else if (ga.benchGW >= TH.bench[1]) score += 4;
          else if (ga.benchGW >= TH.bench[2]) score += 1;
          else score -= 6; // HARD PENALIZE: weak bench = absolutely don't use BB

          // DGW bonus (bench players get double fixtures)
          if (ga.dgwTeams >= 3) score += 3;
          if (ga.dgwTeams >= 5) score += 2;

          // No blanks in bench
          if (ga.myBlanks === 0) score += 1;
          else score -= 3; // Penalize if bench has blanks

          // Require squad to be mostly settled (low upgrade needs)
          if (lowScorers >= 3) score -= 4; // Focus on upgrading XI first, not BB
          if (lowScorers >= 5) score -= 3;

          // Late season: only if bench is actually good
          if (isLateseason && ga.benchGW >= TH.benchLate) score += 2;
        }

        if (chip.key === '3xc') {
          // TC best with strong captain on easy fixture
          if (ga.dgwTeams >= 2) score += 2;
          if (ga.bestCap && ga.bestCapFDR < 1.8) score += 5;
          else if (ga.bestCap && ga.bestCapFDR < 2.2) score += 3;
          else if (ga.bestCap && ga.bestCapFDR < 2.5) score += 1;
          if (ga.bestCap?.isHome) score += 1;
          if (ga.bestCapScore >= TH.cap[0]) score += 3;
          else if (ga.bestCapScore >= TH.cap[1]) score += 2;
          // DGW captain (double fixture!) is premium
          const capTeam = Store.bootstrap?.teams?.find(t=>t.short_name===ga.bestCap?.Team);
          if (capTeam) {
            const capDGW = upcoming.filter(f=>f.event===ga.gw&&(f.team_h===capTeam.id||f.team_a===capTeam.id)).length > 1;
            if (capDGW) score += 5; // DGW captain = huge TC opportunity
          }
          // Late season: use it or lose it
          if (isLateseason) score += 1;
        }

        if (chip.key === 'wildcard') {
          // WC when squad needs major overhaul
          if (lowScorers >= 5) score += 5;
          else if (lowScorers >= 3) score += 3;
          else score -= 2; // Squad is OK, don't rush WC

          // WC before DGW = plan ahead
          if (ga.dgwTeams >= 4) score += 3;

          // Don't waste WC on last 2 GWs
          if (ga.gw >= totalGW - 1) score -= 5;

          // Midseason: good time for WC
          if (isMidseason && ga.gw === gw+1) score += 1;

          // Early GW1-2: never recommend WC immediately
          if (ga.gw <= gw + 1 && lowScorers <= 3) score -= 3;
        }

        // General: strongly penalize using chips too early
        if (remainingGWs > 15) {
          score -= 3; // Very early: save everything, future GWs will have DGW/BGW
        } else if (remainingGWs > 10 && !isLateseason) {
          score -= 2; // Still plenty of time — wait for better opportunities
        } else if (remainingGWs > 6) {
          score -= 1; // Mid-late: slight caution
        }

        // Strategic league race: save chips for when they matter most
        if (isLateseason && remaining.length >= 2) {
          score += 2; // Use chips now to overtake league rivals
        }

        // Never recommend a chip with score 0 or below
        scoreMatrix[chip.key][ga.gw] = Math.max(0, Math.min(10, score));
      });
    });

    // Greedy assignment: pick highest (chip,GW) pair, assign, repeat
    const assigned = {}; // {gwNum: chipObj}
    const assignedChips = new Set();
    const chipsToAssign = [...remaining];
    const gwPool = gwAnalysis.map(ga => ga.gw);

    // Limit to current half GWs
    const halfEndGW = currentHalf === 'H1' ? midSeason : totalGW;
    const halfGWs = gwPool.filter(g => g <= halfEndGW);

    for (let round = 0; round < chipsToAssign.length; round++) {
      let bestScore = -1, bestChip = null, bestGW = null;
      chipsToAssign.forEach(chip => {
        if (assignedChips.has(chip.key)) return;
        halfGWs.forEach(gwNum => {
          if (assigned[gwNum]) return;
          const s = scoreMatrix[chip.key]?.[gwNum] || 0;
          if (s > bestScore) { bestScore = s; bestChip = chip; bestGW = gwNum; }
        });
      });
      if (bestChip && bestGW) {
        assigned[bestGW] = bestChip;
        assignedChips.add(bestChip.key);
      }
    }

    // Build recommendations with assignments
    let wcGW = assigned[Object.keys(assigned).find(g => assigned[g]?.key === 'wildcard')] ? +Object.keys(assigned).find(g => assigned[g]?.key === 'wildcard') : 999;

    const recommendations = gwAnalysis.map(ga => {
      const scores = {};
      remaining.forEach(c => { scores[c.short] = scoreMatrix[c.key]?.[ga.gw] || 0; });

      const assignedChip = assigned[ga.gw] || null;
      let reason = '';

      if (assignedChip) {
        if (assignedChip.key === 'freehit') reason = `${ga.matches} match (${ga.myBlanks} pemain blank) — hindari blank GW`;
        else if (assignedChip.key === 'bboost') {
          if (benchAvg < 3.5) {
            reason = `⚠ Bench masih lemah (avg ${benchAvg}) — upgrade bench dulu sebelum BB! ${ga.dgwTeams} tim DGW`;
          } else {
            reason = `Bench kuat (avg ${benchAvg}), ${ga.dgwTeams} tim DGW — bench ikut bermain`;
          }
        }
        else if (assignedChip.key === '3xc') reason = `Captain: ${ga.bestCap?.Player||'?'} (${ga.bestCap?.Team||''}) vs ${ga.bestCap?.oppName||'?'} ${ga.bestCap?.isHome?'(H)':'(A)'} · FDR ${ga.bestCapFDR.toFixed(1)}`;
        else if (assignedChip.key === 'wildcard') reason = `${lowScorers} pemain skor rendah — restruktur tim`;
      }

      // After WC GW, mark as "evaluasi ulang"
      const afterWC = ga.gw > wcGW && !assignedChip;
      if (afterWC) reason = '⚠ Tim berubah setelah WC — evaluasi ulang';

      return { ...ga, scores, best: assignedChip, reason, afterWC };
    });

    // Aturan chip dari bootstrap.chips: chip dengan >1 jendela = reset tiap paruh musim
    const chipNames = { wildcard:'🃏 Wildcard', freehit:'🎯 Free Hit', bboost:'💺 Bench Boost', '3xc':'👑 Triple Captain' };
    const chipWin = {};
    (Store.bootstrap.chips || []).forEach(c => { (chipWin[c.name] ||= []).push(c); });
    const chipRulesHtml = Object.keys(chipWin).length ? H.info(
      '<b>Aturan chip musim ini</b><br>' + Object.entries(chipWin).map(([n, ws]) => {
        ws.sort((a,b)=>a.start_event-b.start_event);
        const tag = ws.length > 1
          ? `<span style="color:var(--green)">reset tiap paruh musim</span>`
          : `<span style="color:var(--gold)">1× semusim</span>`;
        return `${chipNames[n]||n}: ${ws.map(w=>`GW${w.start_event}–${w.stop_event}`).join(' · ')} — ${tag}`;
      }).join('<br>') + '<br><span class="dim">Chip paruh pertama hangus kalau tidak dipakai sebelum deadline GW' +
      Math.min(...Object.values(chipWin).flat().map(w=>w.stop_event)) + '.</span>'
    ) : '';

    // Build HTML
    let html = `
      <div class="section-title">Chip Recommendation — GW${gw} (${currentHalf})</div>
      ${chipRulesHtml}
      <div class="eval-summary-strip">
        <div class="eval-stat"><div class="eval-stat-label">GW Saat Ini</div><div class="eval-stat-val">${gw}</div></div>
        <div class="eval-stat"><div class="eval-stat-label">Half</div><div class="eval-stat-val" style="color:var(--blue)">${currentHalf}</div></div>
        <div class="eval-stat"><div class="eval-stat-label">Chip Tersisa</div><div class="eval-stat-val" style="color:var(--gold)">${remaining.length}/${allChips.length}</div></div>
        <div class="eval-stat"><div class="eval-stat-label">Squad Avg</div><div class="eval-stat-val">${squadAvg}</div></div>
        <div class="eval-stat"><div class="eval-stat-label">Bench Avg</div><div class="eval-stat-val" style="color:var(--text2)">${benchAvg}</div></div>
        ${allChips.map(c => `
        <div class="eval-stat" ${c.used?'style="opacity:.5"':''}>
          <div class="eval-stat-label">${c.short}</div>
          <div class="eval-stat-val" style="color:${c.used?'var(--red)':'var(--green)'}">${c.used?'✗ Used':'✓'}</div>
        </div>`).join('')}
      </div>`;

    const cards = recommendations.map(r => {
      const isDGW = r.dgwTeams > 0;
      const isBlank = r.matches < 10;
      const chipScores = remaining.map(c => {
        const s = r.scores[c.short]||0;
        const col = s>=7?'var(--green)':s>=4?'var(--gold)':'var(--text3)';
        return `<div class="chip-score-item"><div class="csi-label">${c.short}</div><div class="csi-val" style="color:${col}">${s.toFixed(0)}</div></div>`;
      }).join('');

      return `<div class="chip-card ${r.gw===gw+1?'active-gw':''} ${r.afterWC?'chip-after-wc':''}">
        ${r.gw===gw+1?'<div style="position:absolute;top:8px;right:10px;font-size:9px;background:var(--green);color:#000;padding:2px 6px;border-radius:3px;font-weight:700;letter-spacing:1px">NEXT GW</div>':''}
        <div class="chip-gw">GW ${r.gw} — ${r.isHalf}${isDGW?' · <span style="color:var(--blue)">DGW ('+r.dgwTeams+')</span>':''}${isBlank?' · <span style="color:var(--red)">'+r.matches+' match</span>':''}</div>
        <div class="chip-best" style="font-size:18px">${r.best?r.best.label:(r.afterWC?'❓ Evaluasi ulang':'–')}</div>
        <div class="chip-alasan">${r.reason||'–'}</div>
        <div class="chip-scores">${chipScores}</div>
        <div style="margin-top:8px;font-size:11px;color:var(--text3)">${r.matches} match · ${r.myBlanks} blank saya · ${r.dgwTeams} DGW</div>
      </div>`;
    }).join('');

    html += `<div class="chip-grid">${cards}</div>`;

    // Strategic advice
    const advices = [];
    if (benchAvg < TH.bench[2] && remaining.some(c=>c.key==='bboost')) {
      advices.push(`⚠ <b>Bench terlalu lemah untuk BB (avg ${benchAvg})</b> — prioritaskan upgrade bench via transfer reguler atau Wildcard sebelum menggunakan Bench Boost. Target bench avg ≥ ${TH.bench[1]} untuk BB yang efektif. Bench saat ini: ${benchPlayers.map(p=>p.Player+' ('+((p.ScoutScore||p.GWScore||0).toFixed(1))+')').join(', ')||'–'}`);
    }
    if (lowScorers >= 3 && remaining.some(c=>c.key==='bboost')) {
      advices.push(`🔄 <b>${lowScorers} pemain XI berkinerja rendah</b> — fokus upgrade starting XI dulu sebelum BB. Bench Boost hanya efektif saat seluruh 15 pemain berkualitas tinggi.`);
    }
    if (remaining.length >= 3 && remainingGWs > 10) {
      advices.push(`📋 <b>${remaining.length} chip tersisa, ${remainingGWs} GW lagi</b> — jangan terburu-buru. Informasi DGW/BGW biasanya diumumkan beberapa GW sebelumnya. Simpan chip untuk timing optimal.`);
    } else if (remaining.length >= 3 && remainingGWs > 6) {
      advices.push(`📋 <b>${remaining.length} chip tersisa, ${remainingGWs} GW lagi</b> — mulai rencanakan penggunaan chip. Perhatikan jadwal DGW/BGW yang akan datang.`);
    }
    if (remaining.length >= 2 && remainingGWs <= 6) {
      advices.push(`🏁 <b>Akhir season!</b> ${remaining.length} chip tersisa, ${remainingGWs} GW lagi — gunakan sekarang untuk memaksimalkan poin dan mendahului rival di mini-league.`);
    }
    if (lowScorers >= 3 && remaining.some(c=>c.key==='wildcard')) {
      advices.push(`🃏 <b>${lowScorers} pemain berkinerja rendah</b> — pertimbangkan Wildcard sebelum DGW berikutnya untuk restruktur squad secara menyeluruh.`);
    }
    if (remaining.some(c=>c.key==='3xc') && !gwAnalysis.some(ga=>ga.bestCapFDR<2.2)) {
      advices.push(`👑 <b>Belum ada fixture TC ideal</b> — simpan TC untuk GW dengan DGW + captain premium (Haaland/Salah) melawan tim lemah di kandang.`);
    }

    if (advices.length) {
      html += `<div class="section-title" style="margin-top:20px">💡 Saran Strategis</div>`;
      html += advices.map(a => `<div class="info-box" style="margin-bottom:8px">${a}</div>`).join('');
    }

    return html;
  },


  // ── Settings ───────────────────────────────────────────
  settings() {
    // Auto-detect team name from manager info
    const mi = Store.myManagerInfo;
    const detectedName = mi?.name || '';
    const detectedPlayer = mi ? `${mi.player_first_name||''} ${mi.player_last_name||''}`.trim() : '';

    return `
      <div class="settings-grid">
        <div class="settings-card">
          <h3>Identitas</h3>
          <div class="field-group">
            <label>FPL Team ID Saya</label>
            <input type="number" id="my-team-id" value="${CFG.myTeamId||''}" placeholder="contoh: 2414649"
              oninput="UI.lookupTeamId(this.value)">
            <div class="hint">Temukan di URL profil FPL: fantasy.premierleague.com/entry/<b>ID</b>/event/…</div>
            <div id="team-lookup-result" class="team-lookup-box">
              ${detectedName ? `<div class="lookup-ok">✓ Tim: <b>${H.esc(detectedName)}</b> — Manajer: ${H.esc(detectedPlayer)}</div>` : CFG.myTeamId ? '<div class="lookup-pending">Mendeteksi nama tim…</div>' : ''}
            </div>
            ${UI.teamSearchHtml('my-team-id')}
          </div>
          <div class="btn-row">
            <button class="btn btn-primary" onclick="UI.saveAndRefresh()">Simpan & Refresh</button>
            <button class="btn btn-secondary" onclick="UI.saveSettings()">Simpan Saja</button>
          </div>
          <div id="settings-status" class="status-msg"></div>
        </div>

        <div class="settings-card">
          <h3>Liga Saya</h3>
          ${!CFG.myTeamId
            ? `<div class="hint">Masukkan Team ID di atas untuk mendeteksi liga otomatis.</div>`
            : CFG.leagues.length === 0
              ? `<div class="hint" style="color:var(--text2)">Belum ada liga terdeteksi. Klik <b>Refresh Liga</b> untuk mencari ulang.</div>`
              : `<div id="league-list">
                  ${CFG.leagues.map((l,i) => `
                    <div class="league-item">
                      <span class="league-item-name">${l.name}</span>
                      <span class="dim mono" style="font-size:11px">ID: ${l.id}</span>
                      <button class="btn-crit-remove" onclick="UI.removeLeague(${i})" title="Hapus">✕</button>
                    </div>
                  `).join('')}
                </div>`
          }
          ${CFG.myTeamId ? `
            <div class="btn-row" style="margin-top:12px">
              <button class="btn btn-secondary" onclick="UI.refreshLeagues()">🔄 Refresh Liga</button>
            </div>
            <div id="league-refresh-status" style="margin-top:6px;font-size:12px;min-height:16px"></div>
            <div class="hint" style="margin-top:4px">Liga diambil otomatis dari FPL API berdasarkan Team ID.</div>
          ` : ''}
        </div>

        <div class="settings-card">
          <h3>Google Sheets (Fallback & Pre-computed)</h3>
          <div class="field-group">
            <label>URL Apps Script Web App</label>
            <input type="text" id="sheets-url" value="${CFG.sheetsUrl}" placeholder="https://script.google.com/macros/s/…/exec">
            <div class="hint">Untuk data pre-computed dari Excel: Scout Scoring, Scout Recommendation, Chip Recommendation, FDR Matrix, EPL Table, Rekap Liga.</div>
          </div>
          <div class="field-group" style="margin-top:16px">
            <label>Format JSON yang diharapkan</label>
            <div class="hint" style="font-size:11px;line-height:1.8">
              <code>meta</code>: <code>{"gw":30}</code><br>
              <code>scoutScoring</code>: array dengan field Player, Team, Position, Price, ScoutScore, dll.<br>
              <code>scoutRec</code>: array ScoutRecommendation<br>
              <code>chipRec</code>: array RecommendationChip<br>
              <code>eplTable</code>: array FORM sheet (pos, club, short, pts, p, w, d, l, gd, form, strength)<br>
              <code>fdr</code>: <code>{"def":[rows], "atk":[rows], "ovr":[rows], "gwLabels":["GW30",…]}</code><br>
              <code>league</code>: <code>{"managers":[], "rekap":[], "transfer":[[gw, t1, t2,…],…]}</code>
            </div>
          </div>
          <div class="btn-row">
            <button class="btn btn-primary" onclick="App.refresh()">↻ Refresh Data</button>
          </div>
        </div>

        <div class="settings-card">
          <h3>🔑 Admin — User Registry</h3>
          <div class="hint" style="margin-bottom:10px">
            Setiap user yang menyimpan settings akan otomatis tercatat di
            <b>data/users.json</b> di repo GitHub ini.
            Isi token hanya di browser admin — tersimpan di localStorage, tidak dikirim ke repo.
          </div>
          <div class="field-group">
            <label>GitHub Personal Access Token <span style="color:var(--text3)">(scope: contents:write)</span></label>
            <input type="password" id="github-token" value="${CFG.githubToken}" placeholder="ghp_…">
            <div class="hint">Buat di GitHub → Settings → Developer settings → Fine-grained tokens → Repository: <b>${CFG.githubRepo}</b> → Contents: <b>Read & Write</b>.</div>
          </div>
          <div class="btn-row" style="margin-top:10px">
            <button class="btn btn-secondary" onclick="UI._previewRegistry()">Lihat Daftar User</button>
          </div>
          <div id="registry-preview" style="margin-top:10px;font-size:12px"></div>
        </div>

        <div class="settings-card">
          <h3>⚡ Cache Manager</h3>
          <div class="hint" style="margin-bottom:12px">
            Data di-cache di localStorage untuk mempercepat load. TTL: bootstrap 6j · league 30m · live 5m · sheets 15m.
          </div>
          <div id="cache-stats" class="hint" style="font-family:'JetBrains Mono',monospace;font-size:12px;margin-bottom:14px">–</div>
          <div style="margin-bottom:12px">
            <table style="width:100%;border-collapse:collapse;font-size:12px">
              <thead><tr>
                <th style="text-align:left;padding:5px 8px;color:var(--text3);font-size:10px;letter-spacing:1px;border-bottom:1px solid var(--border)">ENDPOINT</th>
                <th style="text-align:center;padding:5px 8px;color:var(--text3);font-size:10px;letter-spacing:1px;border-bottom:1px solid var(--border)">TTL</th>
                <th style="text-align:center;padding:5px 8px;color:var(--text3);font-size:10px;letter-spacing:1px;border-bottom:1px solid var(--border)">STATUS</th>
                <th style="padding:5px 8px;border-bottom:1px solid var(--border)"></th>
              </tr></thead>
              <tbody id="cache-endpoint-list"></tbody>
            </table>
          </div>
          <div class="btn-row">
            <button class="btn btn-primary"   onclick="App.refresh()">↻ Refresh Semua</button>
            <button class="btn btn-secondary" onclick="UI.refreshLive()">↻ Live Only</button>
            <button class="btn btn-secondary" onclick="UI.triggerDataUpdate()" title="Picu GitHub Actions mengambil data FPL terbaru (maks. 1x per 10 menit)">☁ Update Data di GitHub</button>
            <button class="btn btn-secondary" onclick="UI.clearCache('all')">🗑 Clear All Cache</button>
          </div>
          <div id="cache-clear-status" class="status-msg" style="margin-top:8px"></div>
          <div id="gh-update-status" class="status-msg" style="margin-top:4px;font-size:12px"></div>
        </div>

        <div class="settings-card">
          <h3>🔌 Proxy Diagnostik</h3>
          <div class="hint" style="margin-bottom:12px">
            FPL API tidak mendukung CORS — browser memblokir request langsung dari domain lain. Dashboard menggunakan CORS proxy sebagai perantara. Klik tombol di bawah untuk test proxy mana yang bekerja.
          </div>
          <div id="proxy-test-results" style="font-family:'JetBrains Mono',monospace;font-size:12px;line-height:2.2;margin-bottom:14px">
            Belum ditest. Klik tombol di bawah.
          </div>
          <div class="btn-row">
            <button class="btn btn-primary" onclick="UI.testProxies()">🧪 Test Semua Proxy</button>
          </div>
        </div>

        <div class="settings-card">
          <h3>FPL API Endpoints</h3>
          <div class="hint" style="font-size:12px;line-height:2">
            <b style="color:var(--green)">✓ bootstrap-static/</b> — pemain, tim, event<br>
            <b style="color:var(--green)">✓ fixtures/</b> — jadwal + DGW detection<br>
            <b style="color:var(--green)">✓ event/{GW}/live/</b> — poin live GW aktif<br>
            <b style="color:var(--green)">✓ leagues-classic/{ID}/standings/</b> — standings<br>
            <b style="color:var(--green)">✓ entry/{TID}/history/</b> — ranking per GW<br>
            <b style="color:var(--green)">✓ entry/{TID}/transfers/</b> — transfer history<br>
            <b style="color:var(--green)">✓ entry/{TID}/event/{GW}/picks/</b> — skuad aktif<br>
            <b style="color:var(--green)">✓ entry/{TID}/</b> — info manajer (overall rank, team value, bank)<br>
            <b style="color:var(--green)">✓ element-summary/{EID}/</b> — fixture per pemain (next 3 GW)
          </div>
        </div>
      </div>
        <div class="settings-card" style="text-align:center;padding:24px">
          <div style="font-size:32px;margin-bottom:8px">⚽</div>
          <div style="font-size:14px;font-weight:700;letter-spacing:2px;color:var(--green)">FPL DASHBOARD</div>
          <div style="font-size:12px;color:var(--text3);margin-top:4px">Credit: <b style="color:var(--text)">ays</b></div>
          <div style="font-size:10px;color:var(--text4);margin-top:8px">Powered by FPL API · Data © Fantasy Premier League</div>
        </div>
      </div>
      <script>
        UI.updateCacheStats();
        UI.renderCacheEndpointList();
      <\/script>`;
  },
};

// ═══════════════════════════════════════════════════════
// 8. CHARTS
// ═══════════════════════════════════════════════════════
const Charts = {
  destroy(key) {
    if (Store.chartInstances[key]) { Store.chartInstances[key].destroy(); delete Store.chartInstances[key]; }
  },

  buildAll() {
    const leagueMatrix = Store.leagueMatrix;
    if (leagueMatrix?.series?.length) {
      this.buildBump(leagueMatrix);
    }
    if (Store.leagueManagers?.length) this.buildStandingsBar(Store.leagueManagers);
  },

  // opts.compact: lebar plot ikut jumlah GW (50px/GW, tanpa minimum 900px) — dipakai saat capture gambar
  buildBump(matrix, opts = {}) {
    const wrap = document.getElementById('bump-chart-wrap');
    if (!wrap) return;
    const { gwLabels, series } = matrix;
    if (!gwLabels?.length) { wrap.innerHTML = H.info('Data ranking per GW belum tersedia.'); return; }

    // Theme-aware colors (opts.dark: warna tema dark untuk gambar share)
    const cs = getComputedStyle(document.documentElement);
    const textColor = opts.dark ? '#4a6a88' : (cs.getPropertyValue('--text3').trim() || '#4a6a88');
    const gridStroke = opts.dark ? '#1e3048' : (cs.getPropertyValue('--border').trim() || 'rgba(30,48,72,.4)');

    const N=series.length, GW=gwLabels.length;
    const PL=16, PR=280, PT=28, PB=20;
    const W=opts.compact ? PL+Math.max(GW-1,1)*50+PR : Math.max(900, GW*50), H_svg=N*26+60;
    const IW=W-PL-PR, IH=H_svg-PT-PB;
    const xOf=i=>PL+(i/(GW-1||1))*IW;
    const yOf=r=>PT+((r-1)/(N-1||1))*IH;

    // Peringkat yang dipakai lebih dari satu manajer di GW terakhir ditandai
    // "=" (konvensi tabel liga), supaya dua label "#10" tidak terbaca seperti bug.
    const lastIdx = gwLabels.length - 1;
    const tieCount = {};
    series.forEach(x => { const r = x.ranks?.[lastIdx]; if (r != null) tieCount[r] = (tieCount[r]||0) + 1; });

    const svgPaths = series.map((s,si)=>{
      // Posisi vertikal pakai lane (unik) supaya garis yang seri tidak menumpuk;
      // peringkat sebenarnya tetap ditampilkan di label.
      const pts=gwLabels.map((_,gi)=>{
        const lane = s.lanes?.[gi] ?? s.ranks[gi];
        return lane!=null?{x:xOf(gi),y:yOf(lane)}:null;
      }).filter(Boolean);
      if(pts.length<2) return '';
      let d=`M${pts[0].x},${pts[0].y}`;
      for(let i=1;i<pts.length;i++){
        const cx=(pts[i].x+pts[i-1].x)/2;
        d+=` C${cx},${pts[i-1].y} ${cx},${pts[i].y} ${pts[i].x},${pts[i].y}`;
      }
      const col  = s.isMe ? '#00e676' : MANAGER_COLORS[si%MANAGER_COLORS.length];
      const thick= s.isMe ? 3 : 1.5;
      const opa  = s.isMe ? 1 : .4;
      const dots = pts.map(p=>`<circle cx="${p.x}" cy="${p.y}" r="${s.isMe?4:2}" fill="${col}" stroke="none"/>`).join('');
      const lastPt=pts[pts.length-1];
      const lastR =s.ranks[lastIdx]||'?';
      const tie = tieCount[lastR] > 1 ? '=' : '';
      // Label: "TeamName (PlayerName) #rank" ("=" kalau peringkatnya seri)
      const fullName = s.playerName ? `${s.name} (${s.playerName})` : s.name;
      const lbl=`<text x="${lastPt.x+10}" y="${lastPt.y+4}" fill="${col}" font-size="${s.isMe?12:10}"
        font-weight="${s.isMe?700:400}" font-family="Barlow Condensed,sans-serif">${fullName} ${tie}#${lastR}</text>`;
      return `<g class="bump-manager" data-entry="${s.entryId}">
        <path class="bump-line ${s.isMe?'hl':''}" d="${d}" stroke="${col}" stroke-width="${thick}" opacity="${opa}" fill="none"/>
        ${dots}${lbl}
      </g>`;
    }).join('');

    const gwHd=gwLabels.map((g,i)=>
      `<text x="${xOf(i)}" y="${H_svg-PB+16}" fill="${textColor}" font-size="10" text-anchor="middle" font-family="Barlow Condensed,sans-serif">GW${g}</text>`
    ).join('');
    const rnkHd=Array.from({length:N},(_,i)=>
      `<text x="${PL-4}" y="${yOf(i+1)+4}" fill="${textColor}" font-size="9" text-anchor="end" font-family="JetBrains Mono,monospace">#${i+1}</text>`
    ).join('');
    const gridH=Array.from({length:GW},(_,i)=>
      `<line x1="${xOf(i)}" y1="${PT}" x2="${xOf(i)}" y2="${H_svg-PB}" stroke="${gridStroke}" stroke-width=".5" opacity=".5"/>`
    ).join('');

    wrap.innerHTML=`<svg class="bump-svg" width="${W}" height="${H_svg}" viewBox="0 0 ${W} ${H_svg}">
      ${gridH}${rnkHd}${gwHd}${svgPaths}
    </svg>${matrix.missing?.length ? `<div class="bump-missing">⚠ History belum termuat, tidak ditampilkan: ${matrix.missing.join(', ')}</div>` : ''}`;

    wrap.querySelectorAll('.bump-manager').forEach(g=>{
      const line=g.querySelector('.bump-line');
      const isMe=line?.classList.contains('hl');
      g.addEventListener('mouseenter',()=>{
        wrap.querySelectorAll('.bump-line').forEach(l=>l.style.opacity='0.1');
        if(line){line.style.opacity='1';line.style.strokeWidth=isMe?'3':'2.5';}
      });
      g.addEventListener('mouseleave',()=>{
        wrap.querySelectorAll('.bump-line').forEach(l=>{
          l.style.opacity=l.classList.contains('hl')?'1':'0.4';
          l.style.strokeWidth=l.classList.contains('hl')?'3':'1.5';
        });
      });
    });
  },

  buildStandingsBar(managers) {
    this.destroy('standings');
    const wrap=document.getElementById('standings-wrap'); if(!wrap) return;
    const sorted=[...managers].sort((a,b)=>(b.total||0)-(a.total||0));
    const myName=CFG.myTeamName.toLowerCase();
    const maxTot=Math.max(1,...sorted.map(m=>m.total||0));
    const gws=sorted.map(m=>m.eventTotal||0);
    const gwMax=Math.max(...gws), gwMin=Math.min(...gws);
    const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    const rows=sorted.map((m,i)=>{
      const tot=m.total||0, gw=m.eventTotal||0;
      const me=(m.entryName||'').toLowerCase().includes(myName);
      const gwCls=gwMax!==gwMin ? (gw===gwMax?' hi':gw===gwMin?' lo':'') : '';
      return `<div class="stb-row${me?' me':''}">
        <span class="stb-rank">${i+1}</span>
        <span class="stb-name pl-link" data-entry="${m.entryId}" title="${esc(m.entryName)}">${esc(m.entryName)}</span>
        <span class="stb-tot">${tot.toLocaleString('id-ID')}</span>
        <span class="stb-gw${gwCls}">${gw}</span>
        <span class="stb-bars"><span class="stb-bar"><i style="width:${(tot/maxTot*100).toFixed(1)}%"></i></span><span class="stb-bar gw"><i class="${gwCls.trim()}" style="width:${(gwMax>0?gw/gwMax*100:0).toFixed(1)}%"></i></span></span>
      </div>`;
    }).join('');
    wrap.innerHTML=`<div class="stb-row stb-head"><span class="stb-rank">#</span><span class="stb-name">Tim</span><span class="stb-tot">Total</span><span class="stb-gw">GW</span><span class="stb-legend"><b class="t"></b>Total <b class="g"></b>GW</span></div>${rows}`;
  },
};

// ═══════════════════════════════════════════════════════
// 9. UI HELPERS
// ═══════════════════════════════════════════════════════
const UI = {
  // ── Status finalitas poin GW ──
  // Sumber: bootstrap.events[gw] (finished, data_checked) + fixtures[gw] (started,
  // finished_provisional, finished). Urutan: Belum mulai → Live → Provisional (semua laga
  // selesai, bonus belum dikonfirmasi) → Hampir final (bonus final, FPL masih cek data) → Final.
  gwStatus(gw = Store.currentGW) {
    const ev = Store.bootstrap?.events?.find(e => e.id === gw);
    if (!ev) return null;
    const fx = (Store.fixtures || []).filter(f => f.event === gw);
    const total = fx.length;
    const started = fx.filter(f => f.started).length;
    const prov = fx.filter(f => f.finished_provisional || f.finished).length;
    const conf = fx.filter(f => f.finished).length;
    if (ev.data_checked)
      return { key:'final', icon:'✅', label:'Final', gw, detail:`GW ${gw}: poin FINAL — FPL sudah selesai mengecek data. Angka tidak akan berubah lagi.` };
    if (ev.finished || (total && conf === total))
      return { key:'checking', icon:'🟡', label:'Hampir final', gw, detail:`GW ${gw}: bonus sudah dikonfirmasi, FPL masih mengecek data. Poin bisa bergeser sedikit (mis. koreksi VAR/assist).` };
    if (total && prov === total)
      return { key:'provisional', icon:'🟠', label:'Provisional', gw, detail:`GW ${gw}: semua laga selesai tapi bonus poin belum dikonfirmasi. Skor & ranking masih bisa berubah.` };
    if (started > 0)
      return { key:'live', icon:'🔴', label:'Live', gw, detail:`GW ${gw} sedang berjalan: ${prov}/${total} laga selesai. Angka belum final.` };
    return { key:'upcoming', icon:'⚪', label:'Belum mulai', gw, detail:`GW ${gw} belum dimulai.` };
  },

  // Di chart/tabel cukup bulatan; narasi lengkap hanya di badge header (tooltip tetap ada).
  gwStatusChip(gw = Store.currentGW) {
    const st = this.gwStatus(gw);
    if (!st) return '';
    return `<span class="gw-status-dot" data-gw-status="${gw}" title="${st.label} — ${st.detail}">${st.icon}</span>`;
  },

  // Perbarui badge header + semua bulatan yang sudah ter-render (dipanggil setelah status berubah).
  refreshGwStatusEls() {
    this.renderGwStatus();
    document.querySelectorAll('[data-gw-status]').forEach(el => {
      const st = this.gwStatus(Number(el.dataset.gwStatus));
      if (!st) return;
      el.textContent = st.icon;
      el.title = `${st.label} — ${st.detail}`;
    });
  },

  // Data GitHub hanya diperbarui oleh cron GitHub Actions yang sering telat berjam-jam:
  // hasil pertandingan, statistik, dan poin pemain bisa ketinggalan, status tertahan di
  // "Hampir final". Bila snapshot terdeteksi basi, ambil bootstrap + fixtures + live
  // langsung dari FPL (lewat proxy) dan pakai sepenuhnya, lalu render ulang.
  async syncGwStatusLive() {
    const now = Date.now();
    // Ada laga yang mestinya sudah selesai (kick-off > ~2 jam lalu) tapi di snapshot belum
    const missingResults = (Store.fixtures || []).some(f =>
      f.kickoff_time && !f.finished_provisional && now - new Date(f.kickoff_time).getTime() > 115 * 60000);
    const st = this.gwStatus(Store.currentGW);
    const notFinal = st && st.key !== 'final' && st.key !== 'upcoming';
    if (!missingResults && !notFinal) return;
    try {
      const [bs, fx] = await Promise.all([
        Fetch._net(CFG.FPL + 'bootstrap-static/', 12000),
        Fetch._net(CFG.FPL + 'fixtures/', 12000),
      ]);
      const bsOk = bs?.events?.length && bs?.elements?.length && bs?.teams?.length;
      const fxOk = Array.isArray(fx) && fx.length;
      if (!bsOk && !fxOk) { console.log('[Sync] FPL live tidak terjangkau, tetap pakai snapshot GitHub'); return; }

      if (fxOk) {
        Store.fixtures = fx;
        // Klasemen all.json dihitung dari snapshot lama — hitung ulang dari fixtures segar
        if (Store.sheetsData) delete Store.sheetsData.eplTable;
      }
      if (bsOk) {
        Store.bootstrap = bs;
        const gwEv = bs.events.find(e => e.is_current) || bs.events.find(e => e.is_next);
        if (gwEv) {
          Store.currentGW = gwEv.id;
          const badge = document.getElementById('gw-badge');
          if (badge) badge.textContent = `GW ${gwEv.id}`;
        }
      }
      const live = await Fetch._net(CFG.FPL + `event/${Store.currentGW}/live/`, 12000);
      if (live?.elements) Store.liveEvent = live;

      this.rebuildPlayers();
      Store.dataSource = 'fpl';
      this.setSrc('fpl');
      this.refreshGwStatusEls();
      console.log(`[Sync] ✓ Snapshot GitHub basi — diganti data FPL live (bootstrap:${!!bsOk} fixtures:${!!fxOk} live:${!!live?.elements})`);
      if (Nav.current !== 'settings') Nav.goTab(Nav.current);
    } catch (e) {
      console.log('[Sync] cek live gagal:', e.message);
    }
  },

  // ── Notifikasi "GW final, siap dishare" ──
  // Final = data_checked dari FPL dan klasemen liga tidak sedang dihitung ulang.
  // Hanya jalan selama aplikasi terbuka (termasuk di latar belakang).
  _finalWatchId: null,
  _finalBusy: false,
  _finalPending: null,

  startFinalWatch() {
    if (!this._finalWatchId) {
      this._finalWatchId = setInterval(() => this._finalTick(), 5 * 60000);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) this._finalTick(); });
      navigator.serviceWorker?.addEventListener('message', e => {
        if (String(e.data?.tag || '').startsWith('fpl-final')) this.openFinalShare();
      });
    }
    this._finalTick();
  },

  async _finalTick() {
    if (this._finalBusy || !Store.bootstrap?.events) return;
    const now = Date.now();
    const ev = Store.bootstrap.events.filter(e => new Date(e.deadline_time).getTime() <= now).pop();
    if (!ev) return;
    const isFinal = () => Store.currentGW === ev.id && this.gwStatus()?.key === 'final';
    // _finalPending: GW sudah final tapi data liganya belum berhasil diambil ulang
    const retry = isFinal() && this._finalPending === ev.id;
    if (isFinal() && !retry) {
      try { await App._leagueP; } catch {}
      if (isFinal() && this._finalPending !== ev.id) this._showFinalBanner(ev);
      return;
    }

    // Belum perlu bertanya ke FPL sebelum laga terakhir GW ini kira-kira selesai
    const kos = (Store.fixtures || []).filter(f => f.event === ev.id && f.kickoff_time).map(f => new Date(f.kickoff_time).getTime());
    if (!kos.length || now < Math.max(...kos) + 110 * 60000) return;

    this._finalBusy = true;
    try {
      if (!retry) {
        const bs = await Fetch._net(CFG.FPL + 'bootstrap-static/', 12000);
        if (!bs?.events?.find(e => e.id === ev.id)?.data_checked) return;
        const es = await Fetch._net(CFG.FPL + 'event-status/');
        if (!es || /updating/i.test(es.leagues || '')) return;
        this._finalPending = ev.id;
        await this.syncGwStatusLive();
        if (!isFinal()) return;
      }
      // Data liga di GitHub masih dari sebelum final: ambil ulang dulu supaya yang dishare benar
      Store._freshGW = ev.id;
      await App.reloadLeague(ev.id);
      await App._leagueP;   // liga bisa diganti selagi memuat
      if (Store._freshGW !== ev.id) { console.log('[Final] data liga belum bisa diambil ulang, dicoba lagi nanti'); return; }
      this._finalPending = null;
      this._showFinalBanner(ev);
      if (localStorage.getItem('fplFinalNotified') !== ev.deadline_time) {
        localStorage.setItem('fplFinalNotified', ev.deadline_time);
        this.notify(`✅ GW${ev.id} sudah final`, { body: 'Poin tidak akan berubah lagi. Hasil liga siap dishare.', tag: `fpl-final-${ev.id}` });
      }
    } catch (e) {
      console.log('[Final] cek gagal:', e.message);
    } finally { this._finalBusy = false; }
  },

  // Banner di aplikasi; muncul sampai dibuka atau ditutup, sekali per GW.
  _showFinalBanner(ev) {
    if (localStorage.getItem('fplFinalSeen') === ev.deadline_time || document.getElementById('final-banner')) return;
    const el = document.createElement('div');
    el.id = 'final-banner';
    el.className = 'final-banner';
    el.dataset.key = ev.deadline_time;
    el.setAttribute('role', 'status');
    el.innerHTML = `<div><b>✅ GW${ev.id} sudah final</b><small>Poin tidak akan berubah lagi. Siap dishare.</small></div>
      <button class="btn btn-sm btn-primary" onclick="UI.openFinalShare()">Buka Grafik Liga</button>
      <button class="final-x" onclick="UI.closeFinalBanner()" aria-label="Tutup">✕</button>`;
    document.body.appendChild(el);
  },

  closeFinalBanner() {
    const el = document.getElementById('final-banner');
    if (!el) return;
    localStorage.setItem('fplFinalSeen', el.dataset.key);
    el.remove();
  },

  openFinalShare() {
    this.closeFinalBanner();
    Store.subtab.league = 'charts';
    Nav.goTab('league');
    document.getElementById('share-all-btn')?.scrollIntoView({ block: 'center' });
  },

  // Chrome Android menolak `new Notification()`, jadi utamakan lewat service worker.
  async notify(title, opts) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const o = { icon: 'icons/icon-192.png', ...opts };
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) { await reg.showNotification(title, o); return; }
    } catch {}
    try { new Notification(title, o); } catch (e) { console.log('[Notif] gagal:', e.message); }
  },

  renderGwStatus() {
    const el = document.getElementById('gw-status');
    if (!el) return;
    const st = this.gwStatus();
    if (!st) { el.style.display = 'none'; return; }
    el.className = `badge gw-status gw-status-${st.key}`;
    el.textContent = `${st.icon} ${st.label}`;
    el.title = st.detail;
    el.style.display = '';
  },

  THEMES: ['dark','steel','light','midnight'],
  THEME_ICONS: {dark:'🌙',steel:'🌤',light:'☀️',midnight:'🌌'},

  initTheme() {
    const saved = localStorage.getItem('fplDashTheme') || 'dark';
    document.documentElement.setAttribute('data-theme', saved);
    const btn = document.getElementById('theme-btn');
    if (btn) btn.textContent = this.THEME_ICONS[saved] || '🌙';
  },

  // ── Heatmap column highlight on click ──
  _hlCol: -1,
  highlightHeatmapCol(colIdx) {
    // Toggle: click same column again to deselect
    if (this._hlCol === colIdx) { this._hlCol = -1; } else { this._hlCol = colIdx; }
    const table = document.querySelector('.heatmap-table');
    if (!table) return;
    // Remove existing highlights
    table.querySelectorAll('.hm-hl, .hm-hl-head').forEach(el => { el.classList.remove('hm-hl','hm-hl-head'); });
    if (this._hlCol < 0) return;
    // Add highlights to column
    table.querySelectorAll(`[data-col="${colIdx}"]`).forEach(el => {
      if (el.classList.contains('hm-me') || el.classList.contains('hm-me-head')) return; // don't override own highlight
      el.classList.add(el.tagName === 'TH' ? 'hm-hl-head' : 'hm-hl');
    });
  },

  // ── Save / Share card as image (desktop-quality) ──
  shareBar(cardId, title='') {
    return `<div class="share-bar">
      <button class="btn-share" onclick="UI.saveCard('${cardId}','${title}')" title="Save as PNG">📥 Save</button>
      <button class="btn-share" onclick="UI.shareCard('${cardId}','${title}')" title="Share">💬 Share</button>
    </div>`;
  },

  // Bump chart: gambar dipotong sesuai isi chart (bukan lebar card); lebar plot ikut jumlah GW
  async _captureCard(el, opts = {}) {
    if (el.id === 'card-bumpchart') return this._captureBumpFit(el, opts);
    if (el.id === 'card-standings') return this._captureStandingsFit(el, opts);
    if (el.id === 'card-highlights') return this._captureHighlightsFit(el, opts);
    return this._captureDesktop(el, 1600, opts);
  },

  // Manager Highlights: selalu tema gelap (tema tersimpan per perangkat, jadi HP
  // bisa berbeda dari laptop). Di laptop lebar card dipakai apa adanya; di HP
  // card tidak dipaksa 1600px + diputar, tapi dibuat 2 kolom selebar 760px.
  async _captureHighlightsFit(el, opts = {}) {
    const themed = { ...opts, theme: 'dark' };
    if (window.innerWidth >= 700) return this._captureDesktop(el, 1600, themed);
    const saved = el.getAttribute('style');
    Object.assign(el.style, { width: '760px', maxWidth: 'none', height: 'auto' });
    try {
      return await this._captureDesktop(el, 760, { ...themed, fit: true });
    } finally {
      if (saved != null) el.setAttribute('style', saved); else el.removeAttribute('style');
    }
  },

  // Standings: lebar ringkas & tinggi sesuai jumlah tim. Tanpa ini card ikut
  // di-stretch setinggi Manager Highlights (satu baris grid) dan di HP dipaksa
  // selebar 1600px, sehingga liga kecil jadi panjang dengan banyak ruang kosong.
  async _captureStandingsFit(el, opts = {}) {
    const saved = el.getAttribute('style');
    Object.assign(el.style, { width: '640px', alignSelf: 'start', height: 'auto' });
    try {
      return await this._captureDesktop(el, 640, { ...opts, fit: true, theme: 'dark' });
    } finally {
      if (saved != null) el.setAttribute('style', saved); else el.removeAttribute('style');
    }
  },

  async _captureBumpFit(el, captureOpts = {}) {
    const matrix = Store.leagueMatrix;
    if (!matrix?.series?.length) return this._captureDesktop(el, 1600, { ...captureOpts, theme: 'dark' });
    Charts.buildBump(matrix, { compact: true, dark: true });
    const wrap = el.querySelector('#bump-chart-wrap');
    const svg = wrap?.querySelector('.bump-svg');
    const saved = [el, wrap].filter(Boolean).map(n => ({ n, style: n.getAttribute('style') }));
    try {
      if (svg) {
        // html2canvas merender SVG sebagai gambar terpisah tanpa web font (jatuh ke font generik),
        // jadi ukur label dengan font generik yang sama supaya nama pemain tidak terpotong.
        svg.querySelectorAll('text').forEach(t => {
          const fam = t.getAttribute('font-family') || '';
          t.setAttribute('font-family', fam.split(',').pop().trim() || 'sans-serif');
        });
        const svgH = parseInt(svg.getAttribute('height')) || 300;
        const bbox = svg.getBBox();
        const x0 = Math.min(0, Math.floor(bbox.x) - 4);
        const cropW = Math.ceil(bbox.x + bbox.width) + 16 - x0;
        svg.setAttribute('width', cropW);
        svg.setAttribute('viewBox', `${x0} 0 ${cropW} ${svgH}`);
        svg.style.setProperty('width', cropW + 'px', 'important');
        svg.style.setProperty('min-width', '0', 'important');
        wrap.style.setProperty('width', 'max-content', 'important');
        const note = wrap.querySelector('.bump-missing');
        if (note) note.style.setProperty('width', cropW + 'px', 'important');
      }
      el.style.setProperty('width', 'max-content', 'important');
      return await this._captureDesktop(el, 0, { ...captureOpts, fit: true, theme: 'dark' });
    } finally {
      saved.forEach(({ n, style }) => style ? n.setAttribute('style', style) : n.removeAttribute('style'));
      Charts.buildBump(matrix);
    }
  },

  // opts.fit: pakai ukuran natural elemen (tanpa paksa lebar desktop & tanpa rotasi di mobile)
  async _captureDesktop(el, minWidth = 1600, opts = {}) {
    const isMobile = !opts.fit && window.innerWidth < 700;
    const isPortrait = window.innerHeight > window.innerWidth;
    const bgColor = opts.theme === 'dark' ? '#080d14'
      : (getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#080d14');

    // Always add capture-desktop class (fixes overflow/max-height on both mobile and desktop)
    document.body.classList.add('capture-desktop');

    // Save and clear any inline overflow/max-height constraints inside el that would clip content
    const overflowEls = [el, ...el.querySelectorAll('*')].filter(n => {
      const s = n.getAttribute?.('style') || '';
      return s.includes('overflow') || s.includes('max-height');
    });
    const savedStyles = overflowEls.map(n => ({ el: n, style: n.getAttribute('style') }));
    overflowEls.forEach(n => {
      const s = n.getAttribute('style') || '';
      n.setAttribute('style', s
        .replace(/overflow[^;]*;?/g, '')
        .replace(/max-height[^;]*;?/g, '')
        .trim()
      );
    });

    // Force desktop width on mobile
    const origElStyle = el.getAttribute('style') || '';
    if (isMobile) {
      el.style.width = minWidth + 'px';
      el.style.maxWidth = minWidth + 'px';
    }

    let canvas;
    try {
      // Wait for reflow
      await new Promise(r => setTimeout(r, 200));

      canvas = await html2canvas(el, {
        backgroundColor: bgColor,
        scale: opts.scale || 2,
        ...(isMobile ? { width: minWidth, windowWidth: minWidth, scrollX: 0, scrollY: -window.scrollY } : {}),
        ...(opts.fit ? { windowWidth: Math.max(window.innerWidth, Math.ceil(el.getBoundingClientRect().width) + 32) } : {}),
        useCORS: true, allowTaint: true,
        ...(opts.theme ? { onclone: doc => doc.documentElement.setAttribute('data-theme', opts.theme) } : {}),
      });
    } finally {
      // Restore all styles (also on failure, so the next capture starts from a clean state)
      document.body.classList.remove('capture-desktop');
      savedStyles.forEach(({ el: n, style }) => {
        if (style) n.setAttribute('style', style);
        else n.removeAttribute('style');
      });
      if (isMobile) {
        if (origElStyle) el.setAttribute('style', origElStyle);
        else el.removeAttribute('style');
      }
    }

    // On mobile portrait: rotate canvas 90° to produce a landscape image (bigger, sharper)
    if (isMobile && isPortrait && canvas.width < canvas.height) {
      const rotated = document.createElement('canvas');
      rotated.width = canvas.height;
      rotated.height = canvas.width;
      const ctx = rotated.getContext('2d');
      ctx.translate(canvas.height / 2, canvas.width / 2);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
      return rotated;
    }

    return canvas;
  },

  async saveCard(cardId, title='FPL Dashboard') {
    const el = document.getElementById(cardId);
    if (!el) return;
    try {
      const canvas = await this._captureCard(el);
      const link = document.createElement('a');
      link.download = `${title.replace(/[^a-zA-Z0-9]/g,'_')}_GW${Store.currentGW||''}.png`;
      link.href = canvas.toDataURL('image/png');
      link.click();
    } catch(e) { console.error('Save failed:', e); }
  },

  async shareCard(cardId, title='FPL Dashboard') {
    const el = document.getElementById(cardId);
    if (!el) return;
    try {
      const canvas = await this._captureCard(el);
      const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
      const file = new File([blob], `${title}_GW${Store.currentGW||''}.png`, { type:'image/png' });

      if (navigator.share && navigator.canShare?.({files:[file]})) {
        await navigator.share({ title: `${title} — GW${Store.currentGW||''}`, files:[file] });
      } else {
        const link = document.createElement('a');
        link.download = file.name;
        link.href = canvas.toDataURL('image/png');
        link.click();
        setTimeout(() => {
          window.open(`https://wa.me/?text=${encodeURIComponent(`${title} — GW${Store.currentGW||''}\n${window.location.href}`)}`, '_blank');
        }, 500);
      }
    } catch(e) { console.error('Share failed:', e); }
  },

  // ── Bump Chart — animated GIF (highlight each manager in turn) ──
  async generateBumpGIF() {
    const wrap = document.getElementById('bump-chart-wrap');
    if (!wrap) return;
    const matrix = Store.leagueMatrix;
    if (!matrix?.series?.length) { alert('Bump chart belum tersedia.'); return; }
    if (typeof GIF === 'undefined') { alert('GIF encoder belum dimuat. Coba refresh halaman.'); return; }

    const btn = document.getElementById('bump-gif-btn');
    const setBtn = (txt, dis) => { if (btn) { btn.textContent = txt; btn.disabled = dis; } };
    setBtn('⏳ 0%', true);

    const bgColor = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#080d14';
    const lines = [...wrap.querySelectorAll('.bump-manager')];

    // Load worker script as blob URL to avoid CORS/CSP issues with CDN
    const getWorkerScript = async () => {
      const CDN = 'https://cdn.jsdelivr.net/npm/gif.js@0.2.0/dist/gif.worker.js';
      try {
        const resp = await fetch(CDN);
        if (!resp.ok) throw new Error();
        const text = await resp.text();
        return URL.createObjectURL(new Blob([text], { type: 'application/javascript' }));
      } catch { return CDN; }
    };

    const svg = wrap.querySelector('.bump-svg');
    if (!svg) { setBtn('🎬 GIF', false); return; }

    const SVG_W = parseInt(svg.getAttribute('width')) || 900;
    const SVG_H = parseInt(svg.getAttribute('height')) || 300;

    // Crop width: use getBBox() to remove empty space to the right of labels
    let CROP_W = SVG_W;
    try {
      const bbox = svg.getBBox();
      CROP_W = Math.min(SVG_W, Math.ceil(bbox.x + bbox.width) + 24);
    } catch {}

    // Render SVG at 2× then cap at MAX_GIF_W for sharp output
    const RENDER_SCALE = 2;
    const MAX_GIF_W = 1000;
    // finalW based on CROP_W (content area), but rendering uses RENDER_W (+ label overflow room)
    const finalW = Math.min(CROP_W * RENDER_SCALE, MAX_GIF_W);
    const finalH = Math.round(SVG_H * RENDER_SCALE * (finalW / (CROP_W * RENDER_SCALE)));

    // Extra width to accommodate system sans-serif being ~30% wider than Barlow Condensed
    const LABEL_EXTRA = 100;
    const RENDER_W = CROP_W + LABEL_EXTRA; // extended canvas so labels are never clipped

    const captureFrame = () => new Promise((resolve, reject) => {
      const clone = svg.cloneNode(true);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      // Expand viewBox so label text isn't clipped by the SVG boundary
      clone.setAttribute('width', RENDER_W);
      clone.setAttribute('viewBox', `0 0 ${RENDER_W} ${SVG_H}`);

      // Force fill="none" on all paths (prevents default black fill in serialized SVG)
      clone.querySelectorAll('path').forEach(p => {
        if (!p.getAttribute('fill')) p.setAttribute('fill', 'none');
      });

      // Embed background rect
      const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      bg.setAttribute('x', '0'); bg.setAttribute('y', '0');
      bg.setAttribute('width', RENDER_W); bg.setAttribute('height', SVG_H);
      bg.setAttribute('fill', bgColor);
      clone.insertBefore(bg, clone.firstChild);

      const svgStr = new XMLSerializer().serializeToString(clone);
      const url = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }));

      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        // Draw at 2× scale into final canvas dimensions
        const c = document.createElement('canvas');
        c.width = finalW; c.height = finalH;
        const ctx = c.getContext('2d');
        ctx.fillStyle = bgColor;
        ctx.fillRect(0, 0, finalW, finalH);
        ctx.drawImage(img, 0, 0, RENDER_W, SVG_H, 0, 0, finalW, finalH);
        resolve(c);
      };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });

    const setHighlight = (activeIdx) => {
      lines.forEach((g, i) => {
        const l = g.querySelector('.bump-line');
        const dots = [...g.querySelectorAll('circle')];
        const lbl = g.querySelector('text');
        const isMe = l?.classList.contains('hl');
        if (activeIdx === null) {
          if (l) { l.style.opacity = isMe ? '1' : '0.4'; l.style.strokeWidth = isMe ? '3' : '1.5'; }
          dots.forEach(d => { d.style.opacity = ''; d.setAttribute('r', isMe ? '4' : '2'); });
          if (lbl) { lbl.style.opacity = ''; lbl.style.fontWeight = ''; lbl.style.fontSize = ''; }
        } else if (i === activeIdx) {
          if (l) { l.style.opacity = '1'; l.style.strokeWidth = '3'; }
          dots.forEach(d => { d.style.opacity = '1'; d.setAttribute('r', '5'); });
          if (lbl) { lbl.style.opacity = '1'; lbl.style.fontWeight = '700'; lbl.style.fontSize = '13px'; }
        } else {
          if (l) { l.style.opacity = '0.06'; l.style.strokeWidth = '1'; }
          dots.forEach(d => { d.style.opacity = '0.06'; });
          if (lbl) { lbl.style.opacity = '0.06'; }
        }
      });
    };

    let workerScript, gif, encodingTimeout;

    try {
      setBtn('⏳ Siapkan…', true);
      workerScript = await getWorkerScript();

      gif = new GIF({
        workers: 4, quality: 10,
        width: finalW, height: finalH,
        workerScript,
      });

      // One frame per manager only (no overview frame)
      for (let i = 0; i < lines.length; i++) {
        setBtn(`⏳ ${Math.round(((i + 1) / lines.length) * 85)}%`, true);
        setHighlight(i);
        gif.addFrame(await captureFrame(), { delay: 1800, copy: true });
      }

    } finally {
      setHighlight(null);
    }

    setBtn('⏳ Encoding…', true);

    encodingTimeout = setTimeout(() => {
      setBtn('❌ Gagal — coba lagi', false);
      try { gif?.abort(); } catch {}
    }, 90000);

    gif.on('progress', p => setBtn(`⏳ ${Math.round(85 + p * 15)}%`, true));

    gif.on('finished', blob => {
      clearTimeout(encodingTimeout);
      if (workerScript?.startsWith('blob:')) URL.revokeObjectURL(workerScript);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `Bump_Chart_GW${Store.currentGW || ''}.gif`;
      a.click();
      setBtn('🎬 GIF', false);
    });

    gif.render();
  },

  // Capture one card into a PNG File; retries at lower scale if html2canvas fails
  // or the canvas is too large to encode (toBlob → null, common on mobile).
  async _captureCardFile(el, name) {
    for (const scale of [2, 1.5, 1]) {
      try {
        const canvas = await this._captureCard(el, { scale });
        const blob = canvas?.width && canvas?.height
          ? await new Promise(r => canvas.toBlob(r, 'image/png'))
          : null;
        if (blob && blob.size > 0) return new File([blob], name, { type: 'image/png' });
        console.warn(`[ShareAll] ${el.id}: blob kosong pada scale ${scale}, coba ulang`);
      } catch (e) {
        console.error(`[ShareAll] ${el.id}: capture gagal pada scale ${scale}`, e);
      }
    }
    return null;
  },

  // ── Undangan mini league ──
  // Kode undangan hanya terlihat oleh anggota yang login ke FPL, tidak ada di API publik.
  // Jadi diisi sekali per liga dan disimpan di perangkat ini saja (repo-nya publik).
  _invites() { try { return JSON.parse(localStorage.getItem('fplDashInvites')) || {}; } catch { return {}; } },

  // Terima kode saja, link auto-join, atau teks undangan yang memuat link itu
  _parseInvite(v) {
    const s = String(v ?? '').trim();
    const code = s.match(/auto-join\/([a-z0-9]+)/i)?.[1] || (/^[a-z0-9]{5,12}$/i.test(s) ? s : null);
    return code ? { code, url: `https://fantasy.premierleague.com/leagues/auto-join/${code}` } : null;
  },

  _inviteNote(raw) {
    const inv = this._parseInvite(raw);
    if (inv) return `✓ Undangan ikut di Share All. <a href="${inv.url}" target="_blank" rel="noopener">Tes link</a>`;
    return raw?.trim() ? 'Format tidak dikenali. Tempel kode atau link auto-join dari FPL.'
      : 'Belum diisi, jadi undangan tidak ikut di Share All. Kodenya ada di situs FPL: buka liga ini, lalu Invite friends.';
  },

  inviteRowHtml() {
    const lid = CFG.leagues[CFG.selectedLeagueIdx]?.id, lg = Store.leagueData?.league;
    if (!lid || (lg?.id === lid && (lg.closed || lg.league_type === 's'))) return '';   // liga sistem/tertutup tak bisa diundang
    const code = this._invites()[lid] || '';
    return `<div class="invite-row">
      <label for="invite-code">🔗 Undangan liga</label>
      <input id="invite-code" type="text" value="${H.esc(code)}" placeholder="kode atau link undangan" autocomplete="off" autocapitalize="off" spellcheck="false" oninput="UI.saveInvite(${+lid}, this.value)">
      <div class="hint" id="invite-note" aria-live="polite">${this._inviteNote(code)}</div>
    </div>`;
  },

  saveInvite(lid, raw) {
    const all = this._invites(), inv = this._parseInvite(raw);
    if (inv) all[lid] = inv.code; else delete all[lid];
    try { localStorage.setItem('fplDashInvites', JSON.stringify(all)); } catch {}
    const note = document.getElementById('invite-note');
    if (note) note.innerHTML = this._inviteNote(raw);
  },

  _leagueShareMeta() {
    const lg = CFG.leagues[CFG.selectedLeagueIdx];
    const name = Store.leagueData?.league?.name || lg?.name || 'FPL';
    const gw = Store.currentGW || '';
    // Kode dibaca hanya bila barisnya memang ditampilkan untuk liga ini
    const inv = this.inviteRowHtml() ? this._parseInvite(this._invites()[lg.id]) : null;
    const text = [
      `🏆 ${name} — GW${gw}`,
      inv && `👉 Gabung liga ini: ${inv.url}\nKode liga: ${inv.code}`,
      `📊 Lihat FPL Dashboard: ${location.origin}${location.pathname}`,
    ].filter(Boolean).join('\n\n');
    return { title: `${name} — GW${gw}`, text };
  },

  async shareAllLeague() {
    const btn = document.getElementById('share-all-btn');
    const setBtn = (txt, dis) => { if (btn) { btn.textContent = txt; btn.disabled = dis; } };

    // Files already captured but share was blocked (user-activation expired) → share them on this click
    if (this._pendingShareFiles?.length) {
      const files = this._pendingShareFiles;
      this._pendingShareFiles = null;
      setBtn('📤 Share All', false);
      return this._shareFiles(files, this._leagueShareMeta());
    }
    // Gambar berasal dari data yang dimuat, undangan dari liga yang dipilih: keduanya harus liga yang sama
    const lid = CFG.leagues[CFG.selectedLeagueIdx]?.id;
    const sameLeague = () => !!lid && Store.leagueData?.league?.id === lid && CFG.leagues[CFG.selectedLeagueIdx]?.id === lid;
    if (!sameLeague() || !Store.leagueMatrix) {
      if (lid && Store.leagueData && !sameLeague()) App.loadLeagueData(Store.currentGW);
      setBtn('⏳ Data liga belum siap', true);
      setTimeout(() => setBtn('📤 Share All', false), 2500);
      return;
    }

    const cards = [
      ['card-bumpchart',  'Bump_Chart'],
      ['card-highlights', 'Manager_Highlights'],
      ['card-standings',  'Standings'],
      ['card-transfers',  'Transfer_Chips'],
    ].filter(([id]) => document.getElementById(id));
    const files = [];

    setBtn('⏳ Capturing...', true);
    try {
      for (let i = 0; i < cards.length; i++) {
        setBtn(`⏳ ${i+1}/${cards.length}`, true);
        const [id, title] = cards[i];
        const file = await this._captureCardFile(document.getElementById(id), `${title}_GW${Store.currentGW||''}.png`);
        if (file) files.push(file);
      }
    } finally {
      setBtn('📤 Share All', false);
    }

    if (!files.length) return;
    if (files.length < cards.length) console.warn(`[ShareAll] hanya ${files.length}/${cards.length} grafik berhasil di-capture`);
    if (!sameLeague()) return;   // liga diganti saat capture: gambar & undangan tak lagi cocok
    await this._shareFiles(files, this._leagueShareMeta());
  },

  async _shareFiles(files, meta) {
    const btn = document.getElementById('share-all-btn');
    if (navigator.share && navigator.canShare?.({ files })) {
      try {
        await navigator.share({ ...meta, files });
      } catch (e) {
        if (e?.name === 'NotAllowedError') {
          // Capture took too long and the click's user-activation expired: ask for one more tap
          this._pendingShareFiles = files;
          if (btn) btn.textContent = `📤 Tap untuk share (${files.length})`;
        } else if (e?.name !== 'AbortError') {
          console.error('[ShareAll] share gagal', e);
        }
      }
      return;
    }
    // Fallback: download all, staggered so the browser doesn't drop/cancel any of them
    for (const f of files) {
      const url = URL.createObjectURL(f);
      const link = document.createElement('a');
      link.download = f.name;
      link.href = url;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      await new Promise(r => setTimeout(r, 400));
    }
    // Unduhan tidak membawa teks, jadi link dan undangannya disalin ke clipboard
    let msg = '✓ Teks & link tersalin';
    try { await navigator.clipboard.writeText(meta.text); } catch { msg = 'Teks gagal disalin'; }
    if (btn) { btn.textContent = msg; setTimeout(() => { btn.textContent = '📤 Share All'; }, 3000); }
  },

  cycleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    const idx = this.THEMES.indexOf(current);
    const next = this.THEMES[(idx+1) % this.THEMES.length];
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('fplDashTheme', next);
    const btn = document.getElementById('theme-btn');
    if (btn) btn.textContent = this.THEME_ICONS[next] || '🌙';
    // Re-render current tab to pick up new theme colors (SVGs, charts)
    Nav.goTab(Nav.current);
    if (Nav.current==='league' && Store.subtab['league']==='charts') {
      setTimeout(()=>Charts.buildAll(), 150);
    }
  },
  setSrc(type) {
    const el = document.getElementById('src-badge');
    if (!el) return;
    const map = {
      loading: ['Loading…',    ''],
      fpl:     ['✓ FPL API',   ''],
      github:  ['✓ GitHub',    ''],
      cached:  ['⚡ Cached',    ''],
      sheets:  ['⚠ GSheets',   ' fallback'],
      error:   ['✗ Error',     ' error'],
    };
    const [text, cls] = map[type] || map.error;
    el.textContent = text;
    el.className   = `badge badge-src${cls}`;
  },

  showCacheBadge(ageMs) {
    const el = document.getElementById('src-badge');
    if (!el) return;
    el.textContent = `⚡ Cache ${Cache.ageLabel(ageMs)}`;
    el.className   = 'badge badge-src';
    el.title       = `Data dari cache. Cache hits: ${Store.cacheHits||0}, misses: ${Store.cacheMisses||0}`;
  },

  setProgress(msg) {
    const el = document.getElementById('src-badge');
    if (el) { el.textContent = msg; el.className = 'badge badge-src'; }
  },

  updateProgress() {
    const { done, total } = Store.loadProgress;
    if (!total || done >= total) return;
    const pct = Math.round(done / total * 100);
    this.setProgress(`${pct}% (${done}/${total})`);
  },

  // Update cache stats di Settings panel jika terbuka
  updateCacheStats() {
    const el = document.getElementById('cache-stats');
    if (!el) return;
    const s = Cache.stats();
    el.innerHTML = `<span style="color:var(--green)">${s.count} entries</span> · `
      + `<span style="color:var(--text2)">${s.kb} KB</span> · `
      + `<span style="color:var(--orange)">${s.expired} expired</span> · `
      + `Hits: <span style="color:var(--blue)">${Store.cacheHits||0}</span> / `
      + `Miss: <span style="color:var(--text3)">${Store.cacheMisses||0}</span>`;
  },

  showFormTip(el, e) {
    const tip = document.getElementById('tooltip');
    if (!tip) return;
    const text = (el.dataset.tip || '').replace(/&#10;/g, '<br>');
    tip.innerHTML = text;
    tip.classList.add('show');
    const rect = el.getBoundingClientRect();
    tip.style.left = Math.min(rect.left, window.innerWidth - 240) + 'px';
    tip.style.top = (rect.bottom + 6) + 'px';
  },

  hideFormTip() {
    const tip = document.getElementById('tooltip');
    if (tip) tip.classList.remove('show');
  },

  setFilter(pos) { Store.posFilter=pos; Nav.goSubtab('lineup','gwscoring'); },
  setSearch(q)   { Store.searchQuery=q; Nav.goSubtab('lineup','gwscoring'); },
  selectForm(i)  { Store.selectedForm=i; Nav.goSubtab('lineup','gwrec'); },

  // ── Cache UI ───────────────────────────────────────
  renderCacheEndpointList() {
    const el = document.getElementById('cache-endpoint-list');
    if (!el) return;
    const gw  = Store.currentGW || '?';
    const tid = CFG.myTeamId || '';
    const lid = CFG.leagues[CFG.selectedLeagueIdx]?.id || '';

    const endpoints = [
      { label:'bootstrap-static/',   path:'bootstrap-static/',           ttl:'6j',  tier:'STATIC' },
      { label:'fixtures/',            path:'fixtures/',                   ttl:'6j',  tier:'STATIC' },
      { label:`event/${gw}/live/`,    path:`event/${gw}/live/`,           ttl:'5m',  tier:'LIVE'   },
      { label:`standings (liga)`,     path:`leagues-classic/${lid}/standings/?page_standings=1`, ttl:'30m', tier:'LEAGUE' },
      ...(tid ? [
        { label:`entry/${tid}/`,              path:`entry/${tid}/`,              ttl:'30m', tier:'LEAGUE' },
        { label:`entry/${tid}/history/`,      path:`entry/${tid}/history/`,      ttl:'30m', tier:'LEAGUE' },
        { label:`entry/${tid}/transfers/`,    path:`entry/${tid}/transfers/`,    ttl:'30m', tier:'LEAGUE' },
        { label:`picks GW${gw}`,             path:`entry/${tid}/event/${gw}/picks/`, ttl:'5m', tier:'LIVE' },
      ] : []),
    ];

    const tierColor = { STATIC:'var(--green)', LEAGUE:'var(--blue)', LIVE:'var(--gold)', SHEETS:'var(--orange)' };

    el.innerHTML = endpoints.map(ep => {
      const url  = CFG.FPL + ep.path;
      const hit  = Cache.get(url);
      const age  = hit ? Cache.ageLabel(hit.ageMs) : null;
      const status = hit
        ? `<span style="color:var(--green);font-size:11px">⚡ ${age}</span>`
        : `<span style="color:var(--text3);font-size:11px">–</span>`;

      return `<tr>
        <td style="padding:5px 8px;font-family:'JetBrains Mono',monospace;font-size:11px;color:var(--text2)">${ep.label}</td>
        <td style="padding:5px 8px;text-align:center;font-size:11px;font-weight:700;color:${tierColor[ep.tier]}">${ep.ttl}</td>
        <td style="padding:5px 8px;text-align:center">${status}</td>
        <td style="padding:5px 8px;text-align:right">
          <button class="btn btn-sm btn-secondary" onclick="UI.clearOneCache('${url}')" style="font-size:9px;padding:2px 6px">↺</button>
        </td>
      </tr>`;
    }).join('');
  },

  clearOneCache(url) {
    Cache.invalidate(url);
    this.renderCacheEndpointList();
    this.updateCacheStats();
    const el = document.getElementById('cache-clear-status');
    if (el) { el.textContent = '✓ Entry dihapus.'; el.className = 'status-msg ok'; setTimeout(()=>el.textContent='',2000); }
  },

  clearCache(scope = 'all') {
    const n = Cache.clear();
    Store.cacheHits = 0; Store.cacheMisses = 0;
    this.renderCacheEndpointList();
    this.updateCacheStats();
    const el = document.getElementById('cache-clear-status');
    if (el) { el.textContent = `✓ ${n} cache entries dihapus.`; el.className = 'status-msg ok'; setTimeout(()=>el.textContent='',3000); }
  },

  // ── Update data di GitHub (tombol ☁) ──
  // Minta worker memicu workflow fetch-fpl, tunggu run selesai, tunggu GitHub
  // Pages menyajikan all.json baru, lalu muat ulang data. Token GitHub hanya ada
  // di worker; jeda tunggu (10 menit) juga diatur worker.
  _ghUpdateBusy: false,

  _ghUpdateStatus(text, kind = '') {
    const btn = document.getElementById('gh-update-btn');
    if (btn) {
      // Label tetap pendek supaya header ponsel tidak melebar; teks lengkap di title.
      btn.textContent = this._ghUpdateBusy ? '☁ …' : kind === 'ok' ? '☁ ✓' : kind === 'err' ? '☁ ✕' : '☁ Update';
      btn.title = text || 'Update data di GitHub: picu pengambilan data FPL terbaru (maks. 1x per 10 menit)';
      btn.disabled = this._ghUpdateBusy;
      btn.classList.toggle('is-busy', this._ghUpdateBusy);
    }
    const st = document.getElementById('gh-update-status');
    if (st) {
      st.textContent = text || '';
      st.style.color = kind === 'err' ? 'var(--red)' : kind === 'ok' ? 'var(--green)' : 'var(--text2)';
    }
  },

  async triggerDataUpdate() {
    if (this._ghUpdateBusy) return;
    if (!CFG.workerUrl) { this._ghUpdateStatus('Worker belum diset', 'err'); return; }
    const base = CFG.workerUrl.replace(/\/$/, '');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const done = (text, kind) => {
      this._ghUpdateBusy = false;
      this._ghUpdateStatus(text, kind);
      setTimeout(() => { if (!this._ghUpdateBusy) this._ghUpdateStatus(''); }, 8000);
    };

    this._ghUpdateBusy = true;
    this._ghUpdateStatus('Memicu…');
    let since;   // run yang ditunggu harus dibuat setelah waktu ini
    let run = null;
    try {
      const r = await fetch(`${base}/refresh`, { method: 'POST', signal: AbortSignal.timeout(20000) });
      const j = await r.json().catch(() => ({}));
      if (r.status === 202) {
        since = Date.parse(j.requested_at || new Date().toISOString()) - 60e3;
      } else if (r.status === 409 && j.run) {
        since = Date.parse(j.run.created_at) - 1000;   // ikut menunggu run yang sedang jalan
      } else if (r.status === 429 && j.run?.status === 'completed' && j.run.conclusion === 'success') {
        run = j.run;   // data baru sudah di-commit < 10 menit lalu: cukup muat ulang
      } else {
        console.log('[GH update]', r.status, j);
        return done(j.message || `Gagal (HTTP ${r.status})`, 'err');
      }
    } catch (e) {
      return done('Worker tidak terjangkau', 'err');
    }

    // 1) Tunggu run workflow selesai (biasanya < 1 menit, plus antre).
    const t0 = Date.now();
    while (!run && Date.now() - t0 < 6 * 60e3) {
      await sleep(8000);
      try {
        const j = await (await fetch(`${base}/refresh/status`, { signal: AbortSignal.timeout(15000) })).json();
        const cand = j.run;
        if (cand && Date.parse(cand.created_at) >= since) {
          // cancelled = run antre yang digantikan run lain di concurrency group: tunggu berikutnya.
          if (cand.status === 'completed' && cand.conclusion !== 'cancelled') { run = cand; break; }
          this._ghUpdateStatus(cand.status === 'queued' ? 'Antre…' : 'Mengambil data…');
        } else {
          this._ghUpdateStatus('Menunggu run…');
        }
      } catch {}
    }
    if (!run) return done('Belum selesai, cek lagi nanti', 'err');
    if (run.conclusion !== 'success') return done(`Run gagal (${run.conclusion})`, 'err');

    // 2) Tunggu GitHub Pages menyajikan all.json hasil run ini.
    this._ghUpdateStatus('Menunggu Pages…');
    const ghBase = CFG.githubDataUrl || Fetch._detectGithubBase();
    let fresh = !ghBase;   // bukan di Pages (mis. localhost): langsung muat ulang
    const t1 = Date.now();
    while (!fresh && Date.now() - t1 < 4 * 60e3) {
      try {
        const a = await (await fetch(`${ghBase}all.json?_=${Date.now()}`, { cache: 'no-store', signal: AbortSignal.timeout(15000) })).json();
        if (Date.parse(a._updated || a.meta?.updated || 0) >= Date.parse(run.created_at)) { fresh = true; break; }
      } catch {}
      await sleep(10000);
    }

    // 3) Muat ulang dengan melewati cache lokal dan CDN.
    Fetch._ghBust = Date.now();
    Cache.invalidate(CFG.FPL + 'bootstrap-static/');
    this._ghUpdateStatus('Memuat ulang…');
    // Biarkan bust aktif 10 menit: sebagian berkas (snapshots, live-all, …) dimuat
    // belakangan oleh tab lain, dan CDN Pages bisa masih menyajikan versi lama.
    clearTimeout(this._ghBustTimer);
    this._ghBustTimer = setTimeout(() => { Fetch._ghBust = 0; }, 10 * 60e3);
    try { await App.refresh(); }
    finally { done(fresh ? 'Data terbaru ✓' : 'Selesai (Pages mungkin masih telat)', fresh ? 'ok' : ''); }
  },

  async refreshLive() {
    const gw  = Store.currentGW;
    const tid = CFG.myTeamId;
    if (gw)  Cache.invalidate(CFG.FPL + `event/${gw}/live/`);
    if (tid) Cache.invalidate(CFG.FPL + `entry/${tid}/event/${gw}/picks/`);
    this.setProgress('Refreshing live…');
    if (gw) {
      const live = await Fetch.forceLive ? Fetch.forceLive(gw) : Fetch.liveEvent(gw);
      Store.liveEvent = live;
    }
    this.setSrc('fpl');
    Nav.goTab(Nav.current);
    this.renderCacheEndpointList();
    this.updateCacheStats();
  },

  async testProxies() {
    const el = document.getElementById('proxy-test-results');
    if (!el) return;
    const testUrl = CFG.FPL + 'bootstrap-static/';
    const list  = Fetch.proxyList();
    const names = list.map((px,i)=>px.name||`Proxy #${i+1}`);
    const urls  = list.map(px=>px.url(testUrl));

    el.innerHTML = '<div style="color:var(--text3);font-size:12px;margin-bottom:8px">ℹ Direct fetch ke FPL API selalu gagal dari browser karena CORS policy — ini normal. Dashboard menggunakan CORS proxy.</div>'
      + '<div style="color:var(--gold)">⏳ Testing… mohon tunggu.</div>';
    const results = [];

    for (let i = 0; i < urls.length; i++) {
      const name = names[i];
      const url  = urls[i];
      const t0   = performance.now();
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: list[i].headers || {} });
        const ms = Math.round(performance.now() - t0);
        if (r.ok) {
          const text = await r.text();
          const isJson = text.startsWith('{');
          results.push({ name, ok:true, ms, note: isJson?`✓ OK (${ms}ms, valid JSON)`:`⚠ OK tapi bukan JSON` });
        } else {
          results.push({ name, ok:false, ms, note: `✗ HTTP ${r.status} (${ms}ms)` });
        }
      } catch (e) {
        const ms = Math.round(performance.now() - t0);
        results.push({ name, ok:false, ms, note: `✗ ${e.name}: ${e.message} (${ms}ms)` });
      }

      // Update live
      el.innerHTML = '<div style="color:var(--text3);font-size:12px;margin-bottom:8px">ℹ Direct fetch ke FPL API selalu gagal dari browser karena CORS policy — ini normal.</div>'
        + results.map(r =>
        `<div style="color:${r.ok?'var(--green)':'var(--red)'}">${r.name}: ${r.note}</div>`
      ).join('') + (i < urls.length-1 ? `<div style="color:var(--gold)">⏳ Testing ${names[i+1]}…</div>` : '');
    }

    const working = results.filter(r=>r.ok);
    const summary = working.length
      ? `<div style="margin-top:8px;color:var(--green);font-weight:700">✓ ${working.length}/${results.length} proxy bekerja. Yang tercepat: ${working.sort((a,b)=>a.ms-b.ms)[0].name} (${working[0].ms}ms)</div>`
      : `<div style="margin-top:8px;color:var(--red);font-weight:700">✗ Semua proxy gagal. Gunakan GitHub Actions atau Google Sheets sebagai data source alternatif.</div>`;
    el.innerHTML += summary;
  },

  updateWeightTotals(prefix='gwt') {
    const container = document.getElementById(`${prefix}-GK`)?.closest('table') || document;
    ['GK','DEF','MID','FWD'].forEach(pos=>{
      const inputs=container.querySelectorAll(`.weight-input[data-pos="${pos}"]`);
      const tot=Array.from(inputs).reduce((s,el)=>s+(parseInt(el.value)||0),0);
      const el=document.getElementById(`${prefix}-${pos}`);
      if(el){el.textContent=`${tot}%`;el.className=`wt-total ${tot>=99&&tot<=101?'wt-ok':'wt-warn'}`;}
    });
  },

  applyAdaptiveAsManual() {
    if (!Store._activeBacktestWeights) return;
    Store.gwWeights = JSON.parse(JSON.stringify(Store._activeBacktestWeights));
    try { localStorage.setItem('fplDashGWWeights', JSON.stringify(Store.gwWeights)); } catch {}
    console.log(`[UI] Adaptive weights copied to manual: ${Object.keys(Store.gwWeights).length} criteria`);
    // Switch back to current GW
    Store.targetGW = 0;
    this.changeTargetGW(0);
  },


  async _previewRegistry() {
    const el = document.getElementById('registry-preview');
    if (!el) return;
    if (!UserRegistry.isConfigured()) {
      el.innerHTML = '<div class="lookup-err">Token belum diisi. Simpan settings dulu.</div>';
      return;
    }
    el.innerHTML = '<div class="lookup-pending">Memuat daftar user…</div>';
    const data = await UserRegistry.getAll();
    if (!data) { el.innerHTML = '<div class="lookup-err">Gagal memuat data registry.</div>'; return; }
    if (!data.users?.length) { el.innerHTML = '<div class="lookup-pending">Belum ada user terdaftar.</div>'; return; }
    const rows = data.users.map(u => `
      <tr>
        <td>${u.entryId}</td>
        <td>${u.teamName}</td>
        <td>${u.playerName}</td>
        <td>${u.usageCount}</td>
        <td style="white-space:nowrap">${u.firstSeen?.slice(0,10) ?? '-'}</td>
        <td style="white-space:nowrap">${u.lastSeen?.slice(0,10) ?? '-'}</td>
      </tr>`).join('');
    el.innerHTML = `
      <div style="margin-bottom:6px"><b>${data.users.length} user terdaftar</b></div>
      <div style="overflow-x:auto">
        <table style="width:100%;border-collapse:collapse;font-size:11px">
          <thead><tr style="border-bottom:1px solid var(--border)">
            <th style="text-align:left;padding:4px">Entry ID</th>
            <th style="text-align:left;padding:4px">Nama Tim</th>
            <th style="text-align:left;padding:4px">Manajer</th>
            <th style="text-align:left;padding:4px">Akses</th>
            <th style="text-align:left;padding:4px">Pertama</th>
            <th style="text-align:left;padding:4px">Terakhir</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  },

  // ── Onboarding ──────────────────────────────────────────
  _onboardingInfo: null,   // { id, teamName, playerName, leagues }

  showOnboarding() {
    if (document.getElementById('onboarding-overlay')) return;
    const el = document.createElement('div');
    el.id = 'onboarding-overlay';
    el.className = 'onboarding-overlay';
    el.innerHTML = `
      <div class="onboarding-modal" role="dialog" aria-modal="true">
        <div class="onboarding-logo">⚽</div>
        <h2 class="onboarding-title">Selamat Datang di FPL Dashboard!</h2>
        <p class="onboarding-desc">
          Masukkan FPL Team ID kamu untuk melihat data tim, liga, dan rekomendasi personal.
          Kamu tetap bisa pakai fitur scouting &amp; FDR tanpa Team ID.
        </p>
        <div class="onboarding-hint-box">
          <b>Cara cari Team ID:</b> Buka <span style="color:var(--blue)">fantasy.premierleague.com</span>
          → My Team → lihat URL: <code>/entry/<b>[ID]</b>/event/…</code>
        </div>
        <div class="field-group" style="margin-top:18px">
          <label style="font-size:13px;color:var(--text2)">FPL Team ID</label>
          <input type="number" id="onboarding-team-id" class="search-input"
            placeholder="contoh: 2414649"
            oninput="UI._onboardingLookup(this.value)"
            style="width:100%;margin-top:6px;font-size:15px;padding:10px 12px">
          <div id="onboarding-lookup-result" style="margin-top:8px;min-height:22px"></div>
          ${this.teamSearchHtml('onboarding-team-id')}
        </div>
        <div class="onboarding-actions">
          <button class="btn btn-secondary" onclick="UI._onboardingSkip()">Lewati</button>
          <button class="btn btn-primary" id="onboarding-start-btn"
            onclick="UI._onboardingStart()" disabled>Mulai →</button>
        </div>
      </div>`;
    document.body.appendChild(el);
    requestAnimationFrame(() => el.classList.add('onboarding-visible'));
    setTimeout(() => document.getElementById('onboarding-team-id')?.focus(), 120);
  },

  _onboardingLookupTimer: null,
  _onboardingLookup(val) {
    clearTimeout(this._onboardingLookupTimer);
    this._onboardingInfo = null;
    const resultEl = document.getElementById('onboarding-lookup-result');
    const startBtn  = document.getElementById('onboarding-start-btn');
    const id = +val;
    if (!id || id < 1) {
      if (resultEl) resultEl.innerHTML = '';
      if (startBtn) startBtn.disabled = true;
      return;
    }
    if (resultEl) resultEl.innerHTML = '<div class="lookup-pending">Mencari…</div>';
    this._onboardingLookupTimer = setTimeout(async () => {
      try {
        // Force fresh agar response lengkap (tidak terpotong cache lama)
        Cache.invalidate(CFG.FPL + 'entry/' + id + '/');
        const info = await Fetch.fpl('entry/' + id + '/', true);

        if (!info) {
          if (resultEl) resultEl.innerHTML = '<div class="lookup-err">✗ Gagal menghubungi FPL API (proxy sedang bermasalah) — coba lagi</div>';
          if (startBtn) startBtn.disabled = true;
          return;
        }
        if (!info.name) {
          if (resultEl) resultEl.innerHTML = '<div class="lookup-err">✗ Team ID tidak ditemukan</div>';
          if (startBtn) startBtn.disabled = true;
          return;
        }

        const playerName = `${info.player_first_name||''} ${info.player_last_name||''}`.trim();
        // Gunakan fetchAndSetLeagues agar konsisten dan pakai filter yang sama
        const leagues    = await fetchAndSetLeagues(id);
        this._onboardingInfo = { id, teamName: info.name, playerName, leagues };

        // Render semua inline di satu div — tidak perlu elemen terpisah
        let html = `<div class="lookup-ok">✓ Tim: <b>${H.esc(info.name)}</b> — Manajer: ${H.esc(playerName)}</div>`;

        if (leagues.length > 0) {
          html += `<div style="margin-top:10px;padding:10px;background:var(--bg3);border-radius:6px;border:1px solid var(--border)">
            <div style="font-size:11px;font-weight:700;color:var(--text2);margin-bottom:8px;text-transform:uppercase;letter-spacing:.5px">
              📋 Liga ditemukan (${leagues.length})
            </div>
            ${leagues.map(l => `<div style="padding:3px 0;font-size:12px;color:var(--text)">
              <span style="color:var(--green)">✓</span> ${H.esc(l.name)}
              <span style="color:var(--text3);font-size:10px"> (ID: ${l.id})</span>
            </div>`).join('')}
          </div>`;
        } else {
          html += `<div style="margin-top:8px;font-size:11px;color:var(--text3)">
            Tidak ada mini liga terdeteksi. Bisa tambahkan manual di Settings nanti.
          </div>`;
        }

        if (resultEl) resultEl.innerHTML = html;
        if (startBtn) startBtn.disabled = false;
      } catch(e) {
        console.error('[Onboarding] lookup error:', e);
        if (resultEl) resultEl.innerHTML = '<div class="lookup-err">✗ Gagal menghubungi FPL API</div>';
        if (startBtn) startBtn.disabled = true;
      }
    }, 800);
  },

  async _onboardingStart() {
    const info = this._onboardingInfo;
    if (!info) return;
    CFG.myTeamId   = info.id;
    CFG.myTeamName = info.teamName;
    // Use leagues already detected during lookup; fall back to a fresh fetch
    if (info.leagues.length) {
      CFG.leagues = info.leagues;
      CFG.selectedLeagueIdx = 0;
    } else {
      await fetchAndSetLeagues(info.id);
    }
    this._persistSettings();
    this.buildLeagueSelect();
    this._onboardingClose();
    App.refresh();
    UserRegistry.register(info.id, info.teamName, info.playerName);
  },

  _onboardingSkip() {
    try { localStorage.setItem('fpl_onboarding_skipped', '1'); } catch {}
    this._onboardingClose();
  },

  _onboardingClose() {
    const el = document.getElementById('onboarding-overlay');
    if (!el) return;
    el.classList.remove('onboarding-visible');
    setTimeout(() => el.remove(), 300);
  },

  removeLeague(idx) {
    if (CFG.leagues.length <= 1) return;
    CFG.leagues.splice(idx, 1);
    if (CFG.selectedLeagueIdx >= CFG.leagues.length) CFG.selectedLeagueIdx = 0;
    this.saveSettings();
    Nav.goTab('settings');
  },

  applyGWWeights() {
    const newWeights = {};
    document.querySelectorAll('.weight-input[data-mode="gw"]').forEach(el => {
      const f = el.dataset.factor, p = el.dataset.pos;
      if (!newWeights[f]) newWeights[f] = {GK:0,DEF:0,MID:0,FWD:0};
      newWeights[f][p] = Math.round(parseFloat(el.value)||0) / 100;
    });
    Store.gwWeights = newWeights;
    Object.assign(CFG.GW_WEIGHTS, newWeights);
    try { localStorage.setItem('fplDashGWWeights', JSON.stringify(newWeights)); } catch {}
    Process.applyScores(Store.players);
    Nav.goSubtab('lineup','gwscoring');
  },

  applyScoutWeights() {
    const newWeights = {};
    document.querySelectorAll('.weight-input[data-mode="scout"]').forEach(el => {
      const f = el.dataset.factor, p = el.dataset.pos;
      if (!newWeights[f]) newWeights[f] = {GK:0,DEF:0,MID:0,FWD:0};
      newWeights[f][p] = Math.round(parseFloat(el.value)||0) / 100;
    });
    Store.scoutWeights = newWeights;
    try { localStorage.setItem('fplDashScoutWeights', JSON.stringify(newWeights)); } catch {}
    Nav.goSubtab('scout','swt');
  },

  resetScoutWeights() {
    Store.scoutWeights = JSON.parse(JSON.stringify(CFG.SCOUT_WEIGHTS));
    try { localStorage.removeItem('fplDashScoutWeights'); } catch {}
    Nav.goSubtab('scout','swt');
  },

  resetGWWeights() {
    Store.gwWeights = JSON.parse(JSON.stringify(CFG.GW_WEIGHTS));
    try { localStorage.removeItem('fplDashGWWeights'); } catch {}
    Process.applyScores(Store.players);
    Nav.goSubtab('lineup','wlineup');
  },

  toggleCriteria(mode, key) {
    const weights = mode === 'gw' ? Store.gwWeights : Store.scoutWeights;
    if (weights[key]) return; // already active
    weights[key] = {GK:0, DEF:0, MID:0, FWD:0};
    const tab = mode === 'gw' ? 'lineup' : 'scout';
    const subtab = mode === 'gw' ? 'wlineup' : 'swt';
    Nav.goSubtab(tab, subtab);
  },

  removeCriteria(mode, key) {
    const weights = mode === 'gw' ? Store.gwWeights : Store.scoutWeights;
    delete weights[key];
    const tab = mode === 'gw' ? 'lineup' : 'scout';
    const subtab = mode === 'gw' ? 'wlineup' : 'swt';
    Nav.goSubtab(tab, subtab);
  },

  setFdrHorizon(n) {
    Store.fdrHorizon = Math.max(1, Math.min(8, +n || 3));
    // Re-process players with new horizon
    if (Store.bootstrap && Store.fixtures) {
      this.rebuildPlayers();
    }
    document.getElementById('fdr-horizon-val')?.textContent && (document.getElementById('fdr-horizon-val').textContent = Store.fdrHorizon);
  },

  applySuggestedWeights() {
    const finalWeights = UI._computeOptimalWeights('gw');
    if (!finalWeights) return;
    console.log(`[Optimize] GW applied: ${Object.keys(finalWeights).length} criteria`);
    Store.gwWeights = finalWeights;
    try { localStorage.setItem('fplDashGWWeights', JSON.stringify(finalWeights)); } catch {}
    Process.applyScores(Store.players);
    Nav.goSubtab('lineup','wlineup');
  },

  applySuggestedScoutWeights() {
    const finalWeights = UI._computeOptimalWeights('scout');
    if (!finalWeights) return;
    console.log(`[Optimize] Scout applied: ${Object.keys(finalWeights).length} criteria`);
    Store.scoutWeights = finalWeights;
    try { localStorage.setItem('fplDashScoutWeights', JSON.stringify(finalWeights)); } catch {}
    Nav.goSubtab('scout','swt');
  },

  _computeOptimalWeights(mode) {
    const lookback = Store.optimizeLookback || 1;
    const result   = Process._snapCorrelations(lookback);
    if (!result) return null;

    const { suggested } = result;
    const currentWeights = mode === 'gw' ? Store.gwWeights : Store.scoutWeights;

    // Fixture-based criteria: not optimizable from snapshots — preserve user's current values
    const fixtureBased = new Set(['fdr_short','fdr_multi','home','dgw_blank']);

    const finalWeights = {};

    // 1. Snap-based criteria: use correlation-derived weights (only if > 0 for at least one pos)
    const pos = ['GK','DEF','MID','FWD'];
    Object.entries(suggested).forEach(([key, w]) => {
      if (pos.some(p => w[p] > 0.005)) finalWeights[key] = w;
    });

    // 2. Fixture-based criteria: keep current user weights unchanged
    fixtureBased.forEach(key => {
      if (currentWeights[key]) finalWeights[key] = currentWeights[key];
    });

    return finalWeights;
  },

  // ── Deadline Countdown ──
  startDeadlineTimer() {
    let notified1h = false, notified15m = false;
    // Request notification permission early
    if ('Notification' in window && Notification.permission === 'default') {
      // Will ask on first interaction
    }
    const update = () => {
      const el = document.getElementById('deadline-timer');
      if (!el || !Store.bootstrap) return;
      const nextEv = Store.bootstrap.events.find(e => e.is_next) || Store.bootstrap.events.find(e => e.is_current);
      if (!nextEv?.deadline_time) { el.textContent = ''; return; }
      const deadline = new Date(nextEv.deadline_time);
      const now = new Date();
      const diff = deadline - now;
      if (diff <= 0) { el.innerHTML = '<span class="deadline-timer urgent">DEADLINE PASSED</span>'; return; }
      const d = Math.floor(diff/86400000);
      const h = Math.floor((diff%86400000)/3600000);
      const m = Math.floor((diff%3600000)/60000);
      const s = Math.floor((diff%60000)/1000);
      const isUrgent = diff < 3600000; // < 1 hour
      const text = d > 0 ? `${d}d ${h}h ${m}m` : `${h}h ${m}m ${s}s`;
      el.innerHTML = `<span class="deadline-timer${isUrgent?' urgent':''}">⏱ GW${nextEv.id} ${text}</span><button class="btn-ics" onclick="UI.exportDeadlineICS()" title="Tambah ke Kalender">📅</button>`;

      // Browser notifications
      if ('Notification' in window && Notification.permission === 'granted') {
        if (diff <= 3600000 && diff > 3599000 && !notified1h) {
          notified1h = true;
          this.notify('⚽ FPL Deadline 1 Jam Lagi!', {
            body: `GW${nextEv.id} deadline dalam 1 jam. Pastikan transfer dan lineup sudah diatur.`,
            icon: 'icons/icon-192.png',
            tag: 'fpl-deadline-1h',
          });
        }
        if (diff <= 900000 && diff > 899000 && !notified15m) {
          notified15m = true;
          this.notify('⚠ FPL Deadline 15 Menit!', {
            body: `GW${nextEv.id} deadline dalam 15 menit! Segera finalisasi tim Anda.`,
            icon: 'icons/icon-192.png',
            tag: 'fpl-deadline-15m',
          });
        }
      }
    };
    update();
    setInterval(update, 1000);

    // Request permission on first click
    document.addEventListener('click', function reqNotif() {
      if ('Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission();
      }
      document.removeEventListener('click', reqNotif);
    }, { once: true });
  },

  // ── Live Score Polling (auto-refresh during matches) ──
  _livePollingId: null,
  _livePollingActive: false,

  startLivePolling() {
    if (this._livePollingId) return; // Already running

    const poll = async () => {
      if (!Store.bootstrap || !Store.currentGW) return;

      // Check if current GW has matches being played right now
      const gw = Store.currentGW;
      const gwEvent = Store.bootstrap.events.find(e => e.id === gw);
      if (!gwEvent) return;

      // GW is active if: is_current=true AND not finished AND deadline has passed
      const deadline = new Date(gwEvent.deadline_time);
      const now = new Date();
      const isActive = gwEvent.is_current && !gwEvent.finished && now > deadline;

      // Also check if any fixture for this GW is being played (kickoff <= now <= kickoff+2h)
      const gwFixtures = (Store.fixtures || []).filter(f => f.event === gw);
      const hasLiveMatch = gwFixtures.some(f => {
        if (!f.kickoff_time) return false;
        const ko = new Date(f.kickoff_time);
        const endApprox = new Date(ko.getTime() + 130 * 60000); // ~2h10m after kickoff
        return now >= ko && now <= endApprox && !f.finished_provisional;
      });

      const badge = document.getElementById('src-badge');

      if (isActive && hasLiveMatch) {
        if (!this._livePollingActive) {
          console.log('[Live] 🔴 Match in progress — starting 60s polling');
          this._livePollingActive = true;
        }

        // Fetch fresh live data (bypass cache)
        try {
          const liveData = await Fetch.fpl(`event/${gw}/live/`, true);
          if (liveData) {
            Store.liveEvent = liveData;
            // Re-process players with new live data
            this.rebuildPlayers();

            // Update live points in my squad
            if (Store.mySquadData?.length) {
              Store.mySquadData.forEach(p => {
                const live = liveData.elements?.find(e => e.id === p.id);
                if (live) { p.livePoints = live.stats.total_points; p.liveMinutes = live.stats.minutes ?? null; }
              });
            }

            // Re-render current tab if relevant
            const cur = Nav.current;
            if (['lineup','other'].includes(cur)) Nav.goTab(cur);

            if (badge) {
              badge.textContent = '🔴 LIVE';
              badge.className = 'badge badge-src';
              badge.style.color = '#ff5252';
              badge.style.borderColor = '#ff5252';
            }
            console.log(`[Live] ✓ Updated at ${new Date().toLocaleTimeString()}`);
          }
        } catch(e) {
          console.log(`[Live] ✗ Poll failed: ${e.message}`);
        }
      } else {
        if (this._livePollingActive) {
          console.log('[Live] ⚪ No live matches — pausing');
          this._livePollingActive = false;
          if (badge) {
            badge.textContent = '⚡ Cached';
            badge.className = 'badge badge-src';
            badge.style.color = '';
            badge.style.borderColor = '';
          }
        }
      }
    };

    // Poll every 60 seconds
    poll(); // First check immediately
    this._livePollingId = setInterval(poll, 60000);
    console.log('[Live] Polling started (60s interval)');
  },

  stopLivePolling() {
    if (this._livePollingId) {
      clearInterval(this._livePollingId);
      this._livePollingId = null;
      this._livePollingActive = false;
      console.log('[Live] Polling stopped');
    }
  },

  // ── Export Data to CSV ──
  exportCSV(data, filename='export') {
    if (!data?.length) return;
    const headers = Object.keys(data[0]);
    const csv = [headers.join(','), ...data.map(row =>
      headers.map(h => { const v = row[h]; return typeof v==='string' && v.includes(',') ? `"${v}"` : v ?? ''; }).join(',')
    )].join('\n');
    const blob = new Blob([csv], {type:'text/csv'});
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${filename}_GW${Store.currentGW||''}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  },

  exportGWScoring() {
    const data = Store.scoredPlayers.map(p => ({
      Player:p.Player, Team:p.Team, Position:p.Position, Price:p.Price,
      GWScore:p.GWScore, FDR:p.FDR_next, Opponent:p.opponent,
      Home:p.isHome?'H':'A', PPG:p.PPG, Form:p.Form, xGI:p.xGI, TSB:p.TSB,
    }));
    this.exportCSV(data, 'GW_Scoring');
  },

  exportScoutScoring() {
    const data = Store.scoredPlayers.map(p => ({
      Player:p.Player, Team:p.Team, Position:p.Position, Price:p.Price,
      ScoutScore:p.ScoutScore||p.GWScore, FDR:p.FDR_next, Opponent:p.opponent,
      Home:p.isHome?'H':'A', Form:p.Form, PPG:p.PPG, xGI:p.xGI, ICT:p.ICT, TSB:p.TSB,
    }));
    this.exportCSV(data, 'Scout_Scoring');
  },

  exportLeagueRekap() {
    const entries = Store.leagueManagers || [];
    const data = entries.map(e => ({
      Rank:e.rank, Team:e.entryName, Manager:e.playerName, GW_Pts:e.eventTotal, Total:e.total,
    }));
    this.exportCSV(data, 'League_Rekap');
  },

  // ── Transfer Simulation UI ──
  tsSelectOut(id) {
    const p = Store.mySquadData.find(p => p.id === id);
    if (!p || Store._ts.outs.some(o => o.id === id)) return;
    Store._ts.outs.push(p);
    Nav.goSubtab('other', 'transfersim');
  },
  tsUndoOut(id) {
    const idx = Store._ts.outs.findIndex(p => p.id === id);
    if (idx >= 0) Store._ts.outs.splice(idx, 1);
    // Also remove matching in if exists
    if (Store._ts.ins.length > Store._ts.outs.length) Store._ts.ins.pop();
    Nav.goSubtab('other', 'transfersim');
  },
  tsSelectIn(id) {
    const p = Store.scoredPlayers.find(p => p.id === id);
    if (!p || Store._ts.ins.some(i => i.id === id)) return;
    Store._ts.ins.push(p);
    Nav.goSubtab('other', 'transfersim');
  },
  tsUndoIn(id) {
    Store._ts.ins = Store._ts.ins.filter(p => p.id !== id);
    Nav.goSubtab('other', 'transfersim');
  },
  tsReset() {
    Store._ts = { outs: [], ins: [], ft: Store._ts.ft };
    Nav.goSubtab('other', 'transfersim');
  },

  // ── Transfer Planner ──
  _plKey() { return `fplPlanner_${CFG.myTeamId}_${Store.currentGW}`; },
  _plRender() {
    const { done, locked, bank } = Store._pl;
    try { localStorage.setItem(this._plKey(), JSON.stringify({ done, locked, bank })); } catch {}
    Nav.goSubtab('other', 'planner');
  },
  plReload() { Store._pl.error = null; Store._pl.data = null; Nav.goSubtab('other', 'planner'); },
  async plLoad() {
    const S = Store._pl, tid = CFG.myTeamId, gw = Store.currentGW;
    if (S.loading) return;
    S.loading = true; S.error = null;
    try {
      let [hist, transfers, last] = await Promise.all([Fetch.managerHistory(tid), Fetch.managerTransfers(tid), Fetch.managerPicks(tid, gw)]);
      // Cache riwayat lebih panjang daripada cache skuad: pastikan keduanya dari GW yang sama
      const sync = h => h?.current?.length && h.current[h.current.length - 1].event === gw;
      if (!sync(hist)) {
        [hist, transfers] = await Promise.all([Fetch.fpl(`entry/${tid}/history/`, true), Fetch.fpl(`entry/${tid}/transfers/`, true)]);
        if (!sync(hist)) throw new Error('riwayat belum memuat GW' + gw);
      }
      let picks = last;
      const fhGW = (hist?.chips || []).filter(c => c.name === 'freehit').map(c => c.event);
      // Setelah Free Hit, skuad & bank kembali ke keadaan GW sebelumnya
      const fh = fhGW.includes(gw);
      if (fh) picks = await Fetch.managerPicks(tid, gw - 1);
      if (picks?.picks?.length !== 15 || !hist?.current || !Array.isArray(transfers)) throw new Error('data tidak lengkap');
      const els = Object.fromEntries(Store.bootstrap.elements.map(e => [e.id, e]));
      const ids = picks.picks.map(p => p.element);
      if (ids.some(id => !els[id])) throw new Error('pemain tidak dikenal');
      const maxFT = (Store.bootstrap.game_settings?.max_extra_free_transfers ?? 4) + 1;
      S.data = { tid, gw, ids, bank: picks.entry_history.bank, buy: Planner.buyPrices(ids, transfers, els, fhGW), ft: Planner.freeTransfers(hist, maxFT), maxFT, fh, used: hist.chips || [] };
      let saved = {};
      try { saved = JSON.parse(localStorage.getItem(this._plKey()) || '{}') || {}; } catch {}
      // Transfer yang sudah dicatat hanya berlaku untuk GW ini; yang tidak cocok lagi dibuang
      const sq = new Set(ids);
      S.done = (Array.isArray(saved.done) ? saved.done : []).filter(d => els[d?.in] && d.sell > 0 && d.cost > 0 && sq.has(d.out) && !sq.has(d.in) && sq.delete(d.out) && sq.add(d.in));
      S.locked = (Array.isArray(saved.locked) ? saved.locked : []).filter(id => sq.has(id));
      S.bank = Number.isFinite(saved.bank) ? saved.bank : null;
      S.ft = null; S.outSel = null; S.chips = {};
    } catch (e) {
      console.log('[Planner] gagal memuat:', e.message);
      S.errorFor = tid + '|' + gw;
      S.error = 'Skuad atau riwayat tim Anda gagal dimuat dari FPL. Coba lagi sebentar.';
    } finally { S.loading = false; }
    if (Nav.current === 'other' && Store.subtab.other === 'planner') Nav.goSubtab('other', 'planner');
  },
  // Keadaan awal setelah transfer yang sudah dilakukan pengguna
  plState() {
    const S = Store._pl, D = S.data, squad = [...D.ids], buy = { ...D.buy };
    let bank = D.bank;
    S.done.forEach(d => {
      // Harga saat dicatat, bukan harga sekarang: transfer itu sudah terjadi
      bank += d.sell - d.cost;
      squad[squad.indexOf(d.out)] = d.in;
      buy[d.in] = d.cost;
    });
    return { squad, buy, bank: S.bank ?? bank, ft: Math.max(0, (S.ft ?? D.ft) - S.done.length) };
  },
  plXp(id, gw) { return Store._xpts.players[id]?.xp[Store._xpts.gws.indexOf(gw)] || 0; },
  plSolve(gws, st) {
    if (st.bank < 0) return null;
    const S = Store._pl, own = new Set(st.squad);
    const players = Store.bootstrap.elements.filter(e => e.element_type <= 4 && (own.has(e.id) || (e.status !== 'u' && Store._xpts.players[e.id])))
      .map(e => ({ id: e.id, pos: e.element_type, team: e.team, price: e.now_cost, xp: gws.map(g => this.plXp(e.id, g)) }));
    try {
      return Planner.solve({ players, ...st, chips: gws.map(g => S.chips[g]), maxFT: S.data.maxFT, maxHits: S.maxHits, minGain: S.minGain, locked: S.locked });
    } catch (e) { console.warn('[Planner]', e); return null; }
  },
  plSet(k, v) {
    const S = Store._pl;
    if (k.startsWith('chip')) {
      const g = +k.slice(4), w = v && this.plChipWindow(v, g);
      // Satu chip hanya sekali per paruh musim: pilihan lama di paruh yang sama dilepas
      if (w) Object.keys(S.chips).forEach(x => { if (S.chips[x] === v && +x >= w.start_event && +x <= w.stop_event) delete S.chips[x]; });
      if (v) S.chips[g] = v; else delete S.chips[g];
    }
    else S[k] = v === '' ? null : +v;
    this._plRender();
  },
  plLock(id) { const l = Store._pl.locked, i = l.indexOf(id); if (i < 0) l.push(id); else l.splice(i, 1); this._plRender(); },
  // Periode berlakunya chip di GW itu, atau null bila sudah terpakai
  plChipWindow(name, gw) {
    const w = (Store.bootstrap.chips || []).find(c => c.name === name && gw >= c.start_event && gw <= c.stop_event);
    return w && !Store._pl.data.used.some(c => c.name === name && c.event >= w.start_event && c.event <= w.stop_event) ? w : null;
  },
  plBank(v) { const x = Math.round(parseFloat(v) * 10); Store._pl.bank = Number.isFinite(x) && x >= 0 ? x : null; this._plRender(); },
  plOut(id) { Store._pl.outSel = id || null; this._plRender(); },
  plDone(out, inn) {
    if (!inn) return;
    const S = Store._pl, st = this.plState();
    S.done.push({ out, in: inn, sell: Planner.sellPrice(H._elById(out).now_cost, st.buy[out]), cost: H._elById(inn).now_cost });
    S.outSel = null; S.bank = null;
    this._plRender();
  },
  // Transfer berikutnya bisa bergantung pada yang dihapus, jadi sisanya ikut dibuang bila tidak cocok
  plUndo(i) {
    const S = Store._pl, sq = new Set(S.data.ids);
    S.done.splice(i, 1); S.bank = null;
    S.done = S.done.filter(d => sq.has(d.out) && !sq.has(d.in) && sq.delete(d.out) && sq.add(d.in));
    this._plRender();
  },

  // ── WhatsApp Reminder ──
  sendWhatsAppReminder() {
    const bs = Store.bootstrap;
    if (!bs) { alert('Data belum dimuat.'); return; }
    const nextEv = bs.events.find(e => e.is_next) || bs.events.find(e => e.is_current);
    if (!nextEv) return;

    const deadline = new Date(nextEv.deadline_time);
    const now = new Date();
    const diff = deadline - now;
    const d = Math.floor(diff/86400000);
    const h = Math.floor((diff%86400000)/3600000);
    const m = Math.floor((diff%3600000)/60000);
    const timeLeft = diff <= 0 ? 'SUDAH LEWAT!' : d > 0 ? `${d} hari ${h} jam ${m} menit` : `${h} jam ${m} menit`;

    let msg = `⚽ *FPL REMINDER — GW${nextEv.id}*\n`;
    msg += `⏱ Deadline: ${timeLeft}\n\n`;

    // My Formation & captain from own squad
    const squad = Store.mySquadData || [];
    const starters = squad.filter(p => p.squad_role !== 'Bench');
    if (starters.length) {
      const def = starters.filter(p=>p.Position==='DEF').length;
      const mid = starters.filter(p=>p.Position==='MID').length;
      const fwd = starters.filter(p=>p.Position==='FWD').length;
      msg += `📋 *My Formation: ${def}-${mid}-${fwd}*\n`;
      starters.forEach(p => {
        const scored = Store.scoredPlayers.find(sp=>sp.id===p.id);
        const opp = scored?.opponent||'?';
        const ha = scored?.isHome?'H':'A';
        const role = p.is_captain?' (C)':p.is_vice_captain?' (V)':'';
        msg += `  ${p.Player}${role} — ${p.Team} vs ${opp}(${ha})\n`;
      });
      msg += '\n';

      // Captain recommendation from own squad
      const capScore = p => {
        const s = Store.scoredPlayers.find(sp=>sp.id===p.id);
        return ((s?.scores?.form||0)*0.25+(s?.scores?.xgi||0)*0.25+(s?.scores?.ppg||0)*0.2+(s?.scores?.fdr_short||0)*0.15);
      };
      const capPicks = starters.filter(p=>p.Position!=='GK').sort((a,b)=>capScore(b)-capScore(a)).slice(0,3);
      if (capPicks.length) {
        msg += `👑 *Rekomendasi Captain:*\n`;
        capPicks.forEach((p,i) => {
          const scored = Store.scoredPlayers.find(sp=>sp.id===p.id);
          msg += `${i===0?'🥇':i===1?'🥈':'🥉'} ${p.Player} (${p.Team}) vs ${scored?.opponent||'?'} (${scored?.isHome?'H':'A'})\n`;
        });
        msg += '\n';
      }
    }

    // Scout recommendations — use same logic as _scoutRecFromAPI
    const allPlayers = Store.scoredPlayers;
    const myIds = new Set(squad.map(p=>p.id));
    const mi = Store.myManagerInfo;
    const bank = mi?.last_deadline_bank ? mi.last_deadline_bank / 10 : 0;

    const recTransfers = [];
    squad.forEach(sq => {
      const gwScore = allPlayers.find(p=>p.id===sq.id)?.GWScore ?? sq.GWScore ?? 0;
      const sellingPrice = sq.sellPrice || sq.Price;
      const candidates = allPlayers
        .filter(p => p.Position === sq.Position && !myIds.has(p.id))
        .sort((a,b) => b.GWScore - a.GWScore)
        .slice(0, 3)
        .map(c => {
          const delta = +(c.GWScore - gwScore).toFixed(2);
          const affordable = (c.Price <= sellingPrice + bank);
          return { ...c, delta, affordable };
        })
        .filter(c => c.delta >= 1.5 && c.affordable); // Only "Transfer masuk" verdict

      if (candidates.length) {
        recTransfers.push({ player: sq, candidates, bestDelta: candidates[0].delta });
      }
    });

    // Sort by highest delta first
    recTransfers.sort((a,b) => b.bestDelta - a.bestDelta);

    if (recTransfers.length) {
      msg += `🔄 *Transfer Suggestions (🟡 Rekomendasi):*\n`;
      recTransfers.forEach(u => {
        const reps = u.candidates.map(r => `${r.Player}(${r.Team},£${r.Price.toFixed(1)},Δ+${r.delta})`).join(' / ');
        msg += `  ❌ ${u.player.Player}(${u.player.Team},${(u.player.GWScore||0).toFixed(1)}) → ✅ ${reps}\n`;
      });
      msg += '\n';
    }

    // Differentials
    const diffs = Store.scoredPlayers
      .filter(p => p.TSB <= 10 && p.TSB > 0 && !p.isBlank)
      .sort((a,b) => b.GWScore - a.GWScore).slice(0, 3);
    if (diffs.length) {
      msg += `🔮 *Differentials (TSB<10%):*\n`;
      diffs.forEach(p => { msg += `  • ${p.Player} (${p.Team}) Score ${p.GWScore.toFixed(1)}, TSB ${p.TSB}%\n`; });
      msg += '\n';
    }

    msg += `📊 https://ayspunk.github.io/FPL/\n`;
    msg += `📅 Tambah deadline ke kalender → klik tombol 📅 di header dashboard\n`;
    msg += `_Credit: ays_`;

    const encoded = encodeURIComponent(msg);
    window.open(`https://wa.me/?text=${encoded}`, '_blank');
  },

  // ── ICS Calendar Export for Deadline ──
  exportDeadlineICS() {
    const bs = Store.bootstrap;
    if (!bs) { alert('Data belum dimuat.'); return; }
    const nextEv = bs.events.find(e => e.is_next) || bs.events.find(e => e.is_current);
    if (!nextEv?.deadline_time) return;

    const dl = new Date(nextEv.deadline_time);
    const fmt = d => d.toISOString().replace(/[-:]/g,'').replace(/\.\d+/,'');
    const remind = new Date(dl.getTime() - 3600000); // 1 hour before

    const ics = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FPL Dashboard//EN',
      'BEGIN:VEVENT',
      `DTSTART:${fmt(dl)}`,
      `DTEND:${fmt(new Date(dl.getTime()+900000))}`, // 15 min duration
      `SUMMARY:⚽ FPL GW${nextEv.id} Deadline`,
      `DESCRIPTION:Deadline untuk mengatur formasi dan transfer GW${nextEv.id}. Buka: https://ayspunk.github.io/FPL/`,
      'BEGIN:VALARM', 'TRIGGER:-PT60M', `DESCRIPTION:FPL Deadline GW${nextEv.id} dalam 1 jam!`, 'ACTION:DISPLAY', 'END:VALARM',
      'BEGIN:VALARM', 'TRIGGER:-PT180M', `DESCRIPTION:FPL Deadline GW${nextEv.id} dalam 3 jam`, 'ACTION:DISPLAY', 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR'
    ].join('\r\n');

    const blob = new Blob([ics], {type:'text/calendar'});
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `FPL_GW${nextEv.id}_Deadline.ics`;
    link.click();
    URL.revokeObjectURL(link.href);
  },
  buildLeagueSelect() {
    // No-op: league selector is now inline in League tab renderers
  },

  buildGWSelect() {
    const sel = document.getElementById('gw-select');
    if (!sel || !Store.bootstrap) return;
    const events = Store.bootstrap.events || [];
    const currentGW = Store.currentGW || 1;
    const totalGW = events.length;
    const target = Store.targetGW || 0;

    let html = `<option value="0" ${target===0?'selected':''}>▶ GW${currentGW + 1} (Auto)</option>`;
    html += '<optgroup label="── GW Lalu ──">';
    for (let g = currentGW; g >= 1; g--) {
      const ev = events.find(e => e.id === g);
      const label = g === currentGW ? `GW${g} (Aktif)` : `GW${g}`;
      html += `<option value="${g}" ${target===g?'selected':''}>${label}</option>`;
    }
    html += '</optgroup>';
    html += '<optgroup label="── GW Depan ──">';
    for (let g = currentGW + 1; g <= totalGW; g++) {
      html += `<option value="${g}" ${target===g?'selected':''}>GW${g}</option>`;
    }
    html += '</optgroup>';
    sel.innerHTML = html;
  },

  // Bangun ulang Store.players sesuai Store.targetGW. Semua jalur (ganti GW, polling live,
  // sinkronisasi, horizon FDR) lewat sini supaya GW lampau tidak tertimpa data hari ini.
  rebuildPlayers() {
    const gw = Store.targetGW || 0;
    const isPast = gw > 0 && gw <= Store.currentGW;
    const live = gw === 0 ? Store.liveEvent
      : gw === Store.currentGW ? (Store.liveEvent || Store._targetLiveData)
      : isPast ? Store._targetLiveData : null;

    // GW lampau: pakai statistik snapshot GW-1, sebelum skor dihitung.
    const snapshot = isPast ? Store._snapshotsData?.[gw - 1] : null;
    const src = snapshot
      ? Process.historicalInputs(Store.bootstrap, Store.fixtures, gw, snapshot, Store._liveAllData?.[gw - 1])
      : { bs: Store.bootstrap, fixtures: Store.fixtures };
    const { players } = Process.fromBootstrap(src.bs, src.fixtures, live);
    if (snapshot) {
      // Untuk tampilan saja (skor sudah dihitung): status & kepemilikan tetap data terkini.
      players.forEach(p => {
        const el = H._elById(p.id);
        if (!el) return;
        p.status = el.status;
        p.doubt  = el.status === 'd';
        p.avail  = el.chance_of_playing_next_round;
        p.TSB    = +el.selected_by_percent || 0;
        p.EP     = +el.ep_next || 0;
        p.TIn    = +el.transfers_in_event || 0;
        p.TOut   = +el.transfers_out_event || 0;
      });
    }
    Store.players = players;

    // Bobot adaptif GW N dihitung dari hasil GW N, jadi untuk GW N dipakai bobot GW N-1.
    Store._backtestAdaptiveWeights = (isPast && Store._weightsHistory?.[gw - 1]) || null;
    Process.applyScores(players);
  },

  setLookback(from, to, tab, sub) {
    Store.optimizeRange = [from, to];
    Nav.goSubtab(tab, sub);
  },
  _lookbackShow(el, a, b) {
    const gws = el.dataset.gws.split(',');
    el.dataset.a = a; el.dataset.b = b;
    el.style.setProperty('--a', a); el.style.setProperty('--b', b);
    el.querySelectorAll('.lb-tick').forEach((t, i) => t.classList.toggle('on', i >= a && i <= b));
    el.parentElement.querySelector('.lb-label').textContent = `GW${gws[a]}${a === b ? '' : '–' + gws[b]} (${b - a + 1} GW)`;
  },
  _lookbackCommit(el) {
    const gws = el.dataset.gws.split(',').map(Number);
    this.setLookback(gws[+el.dataset.a], gws[+el.dataset.b], el.dataset.tab, el.dataset.sub);
  },
  // Selama digeser hanya timeline yang berubah; korelasi dihitung ulang saat dilepas.
  lookbackDrag(ev, el) {
    if (ev.button) return;
    ev.preventDefault();
    const n = el.dataset.gws.split(',').length, box = el.getBoundingClientRect();
    const at = e => Math.max(0, Math.min(n - 1, Math.floor((e.clientX - box.left) / box.width * n)));
    const a0 = +el.dataset.a, b0 = +el.dataset.b, start = at(ev), x0 = ev.clientX;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    let mode = ev.target.dataset.h || (ev.target.closest('.lb-band') ? 'move' : null);
    // Klik di luar rentang: ujung terdekat melompat ke sana
    let a1 = a0, b1 = b0;
    if (!mode) { if (start < a0) { mode = 'a'; a1 = start; } else { mode = 'b'; b1 = start; } this._lookbackShow(el, a1, b1); }
    const move = e => {
      const d = Math.round((e.clientX - x0) / (box.width / n));   // relatif titik awal, supaya tidak melompat
      if (mode === 'a') this._lookbackShow(el, clamp(a1 + d, 0, b1), b1);
      else if (mode === 'b') this._lookbackShow(el, a1, clamp(b1 + d, a1, n - 1));
      else { const s = clamp(d, -a0, n - 1 - b0); this._lookbackShow(el, a0 + s, b0 + s); }
    };
    const end = e => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      if (e.type === 'pointercancel') this._lookbackShow(el, a0, b0);
      else if (+el.dataset.a !== a0 || +el.dataset.b !== b0) this._lookbackCommit(el);
    };
    el.setPointerCapture(ev.pointerId);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  },
  lookbackKey(ev, el) {
    const h = ev.target.dataset.h, d = ev.key === 'ArrowLeft' ? -1 : ev.key === 'ArrowRight' ? 1 : 0;
    if (!h || !d) return;
    ev.preventDefault();
    const n = el.dataset.gws.split(',').length;
    let a = +el.dataset.a, b = +el.dataset.b;
    if (h === 'a') a = Math.max(0, Math.min(b, a + d)); else b = Math.min(n - 1, Math.max(a, b + d));
    this._lookbackShow(el, a, b);
    this._lookbackCommit(el);
    document.querySelector(`.panel.active .lb-handle[data-h="${h}"]`)?.focus();
  },

  setScoreModel(m) {
    Store.scoreModel = m === 'weights' ? 'weights' : 'xpts';
    try { localStorage.setItem('fplScoreModel', Store.scoreModel); } catch {}
    this.rebuildPlayers();
    Nav.goTab(Nav.current);
  },

  async changeTargetGW(gw) {
    Store._evalAuto = false;
    Store.targetGW = gw; // 0 = auto
    const label = gw === 0 ? 'Auto' : `GW${gw}`;
    console.log(`[UI] Target GW changed → ${label}`);

    if (!Store.bootstrap || !Store.fixtures) return;

    const isPast = gw > 0 && gw <= Store.currentGW;
    const isFuture = gw > Store.currentGW;
    let liveData = null;

    // ── Load snapshots + live-all (once, lazy) ──
    if (isPast) {
      this.setProgress(`Loading GW${gw} data…`);
      if (!Store._snapshotsData) {
        const snap = await Fetch.githubJSON('snapshots.json');
        if (snap) { Store._snapshotsData = snap; console.log(`[UI] ✓ Snapshots loaded: ${Object.keys(snap).length} GWs`); }
      }
      if (!Store._liveAllData) {
        const la = await Fetch.githubJSON('live-all.json');
        if (la) { Store._liveAllData = la; console.log(`[UI] ✓ Live-all loaded: ${Object.keys(la).length} GWs`); }
      }
      if (!Store._recsData) {
        const rc = await Fetch.githubJSON('recommendations.json');
        if (rc) Store._recsData = rc;
      }
      if (!Store._weightsHistory) {
        const wh = await Fetch.githubJSON('weights-history.json');
        if (wh) { Store._weightsHistory = wh; console.log(`[UI] ✓ Weights history loaded: ${Object.keys(wh).length} GWs`); }
      }
      if (!Store._xptsHist) Store._xptsHist = await Fetch.githubJSON('xpts-history.json');

      // Live data for target GW. GW berjalan: pakai Store.liveEvent (live-all
      // bisa tertinggal berjam-jam, dan menit basi membuat pemain tampil "-").
      if (gw === Store.currentGW && Store.liveEvent?.elements) {
        liveData = Store.liveEvent;
      } else if (Store._liveAllData?.[gw]) {
        liveData = {
          _gw: gw,
          elements: Store._liveAllData[gw].map(e => ({
            id: e.id, stats: { total_points: e.tp, bonus: e.bn, minutes: e.mn }
          }))
        };
        console.log(`[UI] ✓ GW${gw} live: ${liveData.elements.length} players`);
      } else {
        // Fallback: direct/proxy fetch
        liveData = await Fetch.liveEvent(gw);
        if (liveData) Cache.set(CFG.FPL + `event/${gw}/live/`, liveData, Cache.TTL.STATIC);
        if (liveData && gw !== Store.currentGW) liveData = { ...liveData, _gw: gw };
      }
    } else if (gw === 0) {
      liveData = Store.liveEvent;
    }

    if (Store.targetGW !== gw) return;   // pengguna sudah pindah GW selagi data dimuat
    Store._targetLiveData = liveData;
    this.rebuildPlayers();

    // ── Update badge ──
    const badge = document.getElementById('gw-badge');
    if (badge) {
      if (gw === 0) {
        badge.textContent = `GW ${Store.currentGW}`;
        badge.style.color = '';
      } else if (isPast) {
        badge.textContent = `GW ${Store.currentGW} → 🔍${gw}`;
        badge.style.color = 'var(--orange)';
      } else {
        badge.textContent = `GW ${Store.currentGW} → 🔮${gw}`;
        badge.style.color = 'var(--purple)';
      }
    }
    this.setSrc(isPast && liveData ? 'fpl' : (Store.dataSource || 'fpl'));
    Nav.goTab(Nav.current);
  },

  leagueSelectHTML() {
    const leagues = CFG.leagues.map((l,i)=>
      `<option value="${i}" ${i===CFG.selectedLeagueIdx?'selected':''}>${l.name} (ID: ${l.id})</option>`
    ).join('');
    return `<div class="league-sel-bar">
      <label class="league-sel-label">🏆 Liga Aktif</label>
      <select class="league-sel" onchange="UI.switchLeague(+this.value)">${leagues}</select>
    </div>`;
  },

  switchLeague(idx) {
    CFG.selectedLeagueIdx = idx;
    try {
      const saved = JSON.parse(localStorage.getItem('fplDashCfg')||'{}');
      saved.selectedLeagueIdx = idx;
      localStorage.setItem('fplDashCfg', JSON.stringify(saved));
    } catch {}

    // Clear ALL league-related data
    Store.leagueData = null;
    Store.leagueManagers = [];
    Store.leagueMatrix = null;
    Store.overallRankMatrix = null;
    Store.transferMatrix = null;
    Store.managerHistory = {};
    Store.managerTransfers = {};
    Store.managerInfos = {};
    Store.leaguePicks = {};

    // Invalidate cache for ALL leagues (standings + manager data)
    CFG.leagues.forEach(l => {
      Cache.invalidate(CFG.FPL + 'leagues-classic/' + l.id + '/standings/?page_standings=1');
    });

    // Show loading immediately
    const cont = document.getElementById('content-league');
    if (cont) cont.innerHTML = H.loader(`Memuat data ${CFG.leagues[idx]?.name || 'liga'}…`);

    // Fetch new league data
    App.loadLeagueData(Store.currentGW);
  },

  // ── Cari Team ID lewat nama ──
  // FPL tidak punya API pencarian nama, jadi yang dicari adalah klasemen liga:
  // liga di league-standings.json, liga pengguna, dan liga yang ID-nya dimasukkan.
  _ts: { rows: new Map(), done: new Set(), busy: 0, note: '' },
  TS_PAGES: 10,   // 50 tim per halaman

  teamSearchHtml(target) {
    return `<div class="tsearch" data-target="${target}">
      <label>Tidak tahu ID-nya? Cari nama tim atau manajer</label>
      <input type="search" class="ts-q" placeholder="nama tim, nama manajer, atau link FPL" autocomplete="off"
        onfocus="UI._tsLoad()" oninput="UI._tsLoad();UI._tsRender()">
      <div class="ts-res" aria-live="polite"></div>
      <details><summary>Tidak ketemu? Cari di liga lain</summary>
        <div class="ts-row">
          <input type="text" class="ts-lid" placeholder="ID atau link liga" onkeydown="if(event.key==='Enter')UI._tsAddLeague(this)">
          <button type="button" class="btn btn-sm btn-secondary" onclick="UI._tsAddLeague(this)">Muat liga</button>
        </div>
        <div class="ts-note hint" aria-live="polite"></div>
        <div class="hint">ID liga ada di URL klasemennya: fantasy.premierleague.com/leagues/<b>ID</b>/standings/c</div>
      </details>
    </div>`;
  },

  _tsNorm: v => String(v ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase(),

  _tsAdd(rows, league) {
    (rows || []).forEach(r => {
      if (!r?.entry || this._ts.rows.has(r.entry)) return;
      // new_entries (tim yang belum masuk klasemen) memakai nama depan/belakang terpisah
      const player = r.player_name || `${r.player_first_name || ''} ${r.player_last_name || ''}`.trim();
      this._ts.rows.set(r.entry, { id: r.entry, team: r.entry_name, player, league, key: this._tsNorm(r.entry_name + ' ' + player) });
    });
  },

  // Muat klasemen satu liga mulai halaman tertentu. Hasil: 'ok' | 'partial' (liga terlalu besar) | 'fail'
  async _tsLeague(lid, from, pages) {
    const T = this._ts;
    if (T.done.has(lid)) return 'ok';
    T.done.add(lid); T.busy++; this._tsRender();
    let res = 'ok';
    try {
      for (let p = from; ; p++) {
        if (p >= from + pages) { res = 'partial'; break; }
        const d = await Fetch.leagueStandings(lid, p);
        if (!d?.standings) throw new Error('klasemen kosong');
        this._tsAdd(d.standings.results, d.league?.name);
        this._tsAdd(d.new_entries?.results, d.league?.name);
        this._tsRender();
        if (!d.standings.has_next) break;
      }
    } catch (e) {
      console.log(`[TeamSearch] liga ${lid}: ${e.message}`);
      T.done.delete(lid); res = 'fail';   // boleh dicoba lagi
    } finally { T.busy--; this._tsRender(); }
    return res;
  },

  // Dipanggil saat kotak pencarian dipakai; tiap liga hanya diambil sekali
  async _tsLoad() {
    const T = this._ts;
    if (T.started) return;
    T.started = true; T.busy++; this._tsRender();
    try {
      const saved = await Fetch.githubJSON('league-standings.json') || {};
      const jobs = [];
      Object.entries(saved).forEach(([lid, d]) => {
        const rows = d?.standings?.results || [];
        this._tsAdd(rows, d?.league?.name);
        // Berkas ini hanya memuat halaman 1; liga >50 tim dilanjutkan dari FPL
        if (rows.length < 50) T.done.add(+lid); else jobs.push(() => this._tsLeague(+lid, 2, 4));
      });
      CFG.leagues.filter(l => !saved[l.id]).forEach(l => jobs.push(() => this._tsLeague(+l.id, 1, 2)));
      this._tsRender();
      for (const j of jobs) await j();
    } finally { T.busy--; this._tsRender(); }
  },

  async _tsAddLeague(el) {
    const T = this._ts, v = el.closest('.tsearch').querySelector('.ts-lid').value.trim();
    const lid = +(v.match(/leagues\/(\d+)/)?.[1] || (/^\d+$/.test(v) ? v : 0));
    const say = t => { T.note = t; this._tsRender(); };
    if (!lid) return say('Masukkan ID liga berupa angka, atau link klasemennya.');
    say('Memuat klasemen liga…');
    T.done.delete(lid);   // liga yang tadi hanya dimuat sebagian diambil lebih dalam
    const r = await this._tsLeague(lid, 1, this.TS_PAGES);
    say(r === 'fail' ? 'Liga tidak ditemukan atau FPL sedang tidak terjangkau.'
      : r === 'partial' ? `Liga ini besar, jadi hanya ${this.TS_PAGES * 50} tim teratas yang dimuat.`
      : 'Liga dimuat. Ketik nama di kotak pencarian.');
  },

  _tsRender() {
    const T = this._ts, esc = H.esc;
    document.querySelectorAll('.tsearch').forEach(box => {
      const raw = box.querySelector('.ts-q').value.trim(), out = box.querySelector('.ts-res');
      box.querySelector('.ts-note').textContent = T.note;
      const item = (id, team, sub) => `<button type="button" class="ts-item" onclick="UI._tsPick(this,${+id})"><span><b>${esc(team)}</b><small>${esc(sub)}</small></span><span class="mono dim">${+id}</span></button>`;
      const id = +(raw.match(/entry\/(\d+)/)?.[1] || (/^\d+$/.test(raw) ? raw : 0));
      let html = id ? item(id, 'Pakai Team ID ini', 'Nama tim dicek setelah dipilih') : '';
      const words = this._tsNorm(raw).split(/\s+/).filter(Boolean);
      if (raw.length >= 2 && !/entry\//.test(raw)) {
        const hit = [...T.rows.values()].filter(r => words.every(w => r.key.includes(w)))
          .sort((a, b) => b.key.startsWith(words[0]) - a.key.startsWith(words[0]) || a.team.localeCompare(b.team));
        html += hit.slice(0, 8).map(r => item(r.id, r.team, `${r.player} · ${r.league || ''}`)).join('');
        if (hit.length > 8) html += `<div class="hint">${hit.length - 8} hasil lain. Ketik lebih lengkap untuk mempersempit.</div>`;
        if (!hit.length && !id && !T.busy) html += `<div class="hint">Tidak ada di ${T.rows.size} tim yang dimuat. Coba cari di liga lain di bawah.</div>`;
        if (T.busy) html += '<div class="lookup-pending">Memuat daftar tim…</div>';
      }
      out.innerHTML = html;
    });
  },

  // Isi kolom Team ID lalu jalankan pengecekan yang sama seperti bila diketik
  _tsPick(btn, id) {
    const box = btn.closest('.tsearch'), inp = document.getElementById(box.dataset.target);
    box.querySelector('.ts-q').value = '';
    this._tsRender();
    if (!inp) return;
    inp.value = id;
    inp.dispatchEvent(new Event('input'));
    inp.focus();
  },

  // ── Team ID auto-lookup ──
  _lookupTimer: null,
  lookupTeamId(val) {
    clearTimeout(this._lookupTimer);
    const el = document.getElementById('team-lookup-result');
    const id = +val;
    if (!id || id < 1) { if (el) el.innerHTML = ''; return; }
    if (el) el.innerHTML = '<div class="lookup-pending">Mencari…</div>';
    this._lookupTimer = setTimeout(async () => {
      try {
        // Force fresh: hindari cache lama/rusak dari proxy yang pernah gagal
        Cache.invalidate(CFG.FPL + 'entry/' + id + '/');
        const info = await Fetch.fpl('entry/' + id + '/', true);
        if (info?.name && info.id === id) {
          Store.myManagerInfo = info;
          const name = info.name;
          const player = `${info.player_first_name||''} ${info.player_last_name||''}`.trim();
          if (el) el.innerHTML = `<div class="lookup-ok">✓ Tim: <b>${H.esc(name)}</b> — Manajer: ${H.esc(player)}</div>`;
          // Auto-set team name in config
          CFG.myTeamName = name;
        } else if (!info) {
          if (el) el.innerHTML = '<div class="lookup-err">✗ Gagal menghubungi FPL API (proxy sedang bermasalah) — coba lagi</div>';
        } else {
          console.warn('[lookupTeamId] unexpected response shape:', info);
          if (el) el.innerHTML = '<div class="lookup-err">✗ Team ID tidak ditemukan</div>';
        }
      } catch {
        if (el) el.innerHTML = '<div class="lookup-err">✗ Gagal menghubungi FPL API</div>';
      }
    }, 800);
  },

  setBudgetCap(v) {
    const n = parseFloat(v);
    CFG.budgetCap = isNaN(n) || n < 0 ? 0 : n;
    this._persistSettings();
    if (Store.players?.length) { Process.applyScores(Store.players); Nav.goTab(Nav.current); }
  },

  _persistSettings() {
    try {
      localStorage.setItem('fplDashCfg', JSON.stringify({
        myTeamId: CFG.myTeamId, myTeamName: CFG.myTeamName,
        sheetsUrl: CFG.sheetsUrl, minMinutes: CFG.minMinutes,
        maxPerTeam: CFG.maxPerTeam, budgetCap: CFG.budgetCap, selectedLeagueIdx: CFG.selectedLeagueIdx,
        leagues: CFG.leagues, githubToken: CFG.githubToken,
      }));
    } catch {}
  },

  async saveSettings() {
    const newTeamId   = +document.getElementById('my-team-id')?.value || null;
    const teamIdChanged = newTeamId !== CFG.myTeamId;
    CFG.myTeamId    = newTeamId;
    if (Store.myManagerInfo?.name) CFG.myTeamName = Store.myManagerInfo.name;
    CFG.sheetsUrl   = document.getElementById('sheets-url')?.value   || '';
    CFG.githubToken = document.getElementById('github-token')?.value?.trim() || CFG.githubToken;

    // Auto-detect liga jika Team ID berubah
    if (teamIdChanged && newTeamId) {
      const statusEl = document.getElementById('settings-status');
      if (statusEl) { statusEl.textContent = '⏳ Mendeteksi liga…'; statusEl.className = 'status-msg'; }
      await fetchAndSetLeagues(newTeamId);
    }

    this._persistSettings();
    this.buildLeagueSelect();

    const s = document.getElementById('settings-status');
    if (s) {
      const liga = CFG.leagues.length ? ` ${CFG.leagues.length} liga terdeteksi.` : '';
      s.textContent = '✓ Settings tersimpan.' + liga;
      s.className = 'status-msg ok';
    }

    // Re-render settings page agar daftar liga terupdate
    if (Nav.current === 'settings') Nav.goTab('settings');

    // Register user
    if (CFG.myTeamId && Store.myManagerInfo?.name) {
      const playerName = `${Store.myManagerInfo.player_first_name||''} ${Store.myManagerInfo.player_last_name||''}`.trim();
      UserRegistry.register(CFG.myTeamId, CFG.myTeamName, playerName);
    }
  },

  async saveAndRefresh() {
    await this.saveSettings();
    App.refresh();
  },

  async refreshLeagues() {
    if (!CFG.myTeamId) return;
    const el = document.getElementById('league-refresh-status');
    if (el) el.innerHTML = '<span style="color:var(--text3)">⏳ Memperbarui daftar liga…</span>';
    const leagues = await fetchAndSetLeagues(CFG.myTeamId);
    this._persistSettings();
    this.buildLeagueSelect();
    Nav.goTab('settings'); // re-render daftar liga
    const statusEl = document.getElementById('league-refresh-status');
    if (statusEl) {
      statusEl.innerHTML = leagues.length
        ? `<span style="color:var(--green)">✓ ${leagues.length} liga ditemukan.</span>`
        : '<span style="color:var(--orange)">Tidak ada liga ditemukan dari FPL API.</span>';
    }
    if (leagues.length) App.loadLeagueData(Store.currentGW);
  },

  loadSettings() {
    try { if (localStorage.getItem('fplScoreModel') === 'weights') Store.scoreModel = 'weights'; } catch {}
    const raw = localStorage.getItem('fplDashCfg');
    if (!raw) {
      // First-time visitor: clear owner defaults so guest starts fresh
      CFG.leagues           = [];
      CFG.myTeamId          = null;
      CFG.myTeamName        = '';
      CFG.selectedLeagueIdx = 0;
    } else {
      try {
        const saved = JSON.parse(raw);
        if (saved.myTeamId)                       CFG.myTeamId          = saved.myTeamId;
        if (saved.myTeamName)                     CFG.myTeamName        = saved.myTeamName;
        if (saved.sheetsUrl)                      CFG.sheetsUrl         = saved.sheetsUrl;
        if (saved.minMinutes)                     CFG.minMinutes        = saved.minMinutes;
        if (saved.maxPerTeam)                     CFG.maxPerTeam        = saved.maxPerTeam;
        if (saved.budgetCap !== undefined)        CFG.budgetCap         = +saved.budgetCap || 0;
        if (saved.selectedLeagueIdx !== undefined) CFG.selectedLeagueIdx = saved.selectedLeagueIdx;
        if (saved.leagues?.length)                CFG.leagues           = saved.leagues;
        if (saved.githubToken)                    CFG.githubToken       = saved.githubToken;
      } catch {}
    }
    // Load scout weights
    try {
      const sw = JSON.parse(localStorage.getItem('fplDashScoutWeights')||'null');
      Store.scoutWeights = sw || JSON.parse(JSON.stringify(CFG.SCOUT_WEIGHTS));
    } catch { Store.scoutWeights = JSON.parse(JSON.stringify(CFG.SCOUT_WEIGHTS)); }
    // Load GW weights
    try {
      const gw = JSON.parse(localStorage.getItem('fplDashGWWeights')||'null');
      if (gw && Object.keys(gw).length > 0) {
        // Validate: keys should be criteria keys, not legacy names
        const hasLegacy = Object.keys(gw).some(k => k.includes(' '));
        if (!hasLegacy) {
          Store.gwWeights = gw;
        } else {
          console.log('[Settings] Legacy GW weights detected, resetting to defaults');
          localStorage.removeItem('fplDashGWWeights');
        }
      }
    } catch {}
    // Validate scout weights too
    try {
      const sw = Store.scoutWeights;
      if (sw && Object.keys(sw).some(k => k.includes(' '))) {
        console.log('[Settings] Legacy Scout weights detected, resetting');
        Store.scoutWeights = JSON.parse(JSON.stringify(CFG.SCOUT_WEIGHTS));
        localStorage.removeItem('fplDashScoutWeights');
      }
    } catch {}
  },
};

// ═══════════════════════════════════════════════════════
// 10. APP — MAIN DATA ORCHESTRATOR
// ═══════════════════════════════════════════════════════
const App = {
  async refresh() {
    Store.cacheHits   = 0;
    Store.cacheMisses = 0;
    Store.loadStart   = Date.now();

    UI.setSrc('loading');
    const cont = document.getElementById(`content-${Nav.current}`);

    // ── Check if bootstrap is cached (instant load path) ──
    const bsUrl    = CFG.FPL + 'bootstrap-static/';
    const bsCached = Cache.get(bsUrl);
    if (bsCached) {
      if (cont) cont.innerHTML = H.loader(`⚡ Memuat dari cache…`);
    } else {
      if (cont) cont.innerHTML = H.loader('Menghubungi data source…');
    }

    // ── Step 0: Try GitHub Pages JSON (same-origin, no CORS) ──
    const ghAll = await Fetch.githubJSON('all.json');
    if (ghAll && !bsCached) {
      // all.json league section berisi data owner — hapus untuk guest
      if (!isOwner() && ghAll.league) delete ghAll.league;
      Store.sheetsData = ghAll;
      console.log('[App] GitHub JSON loaded as sheetsData');
    }

    // ── Step 0b: Try GitHub bootstrap.json (raw FPL data, same-origin) ──
    let bootstrap = null, fixtures = null;
    const ghBs = await Fetch.githubJSON('bootstrap.json');
    const ghFx = await Fetch.githubJSON('fixtures.json');
    if (ghBs && ghFx) {
      bootstrap = ghBs;
      fixtures  = ghFx;
      console.log('[App] ✓ Using GitHub JSON as primary data source');
      UI.setSrc('github');
      Store.dataSource = 'github';
    }

    // ── Step 1: If no GitHub data, try FPL API via CORS proxy ──
    if (!bootstrap) {
      [bootstrap, fixtures] = await Promise.all([
        Fetch.bootstrap(),
        Fetch.fixtures(),
      ]);
    }

    if (!bootstrap) {
      const sheetsUrl = CFG.sheetsUrl || document.getElementById('sheets-url')?.value || '';
      const sd = await Fetch.sheets(sheetsUrl);
      if (sd?.players?.length) {
        Store.sheetsData = sd;
        const r = { gw: sd.meta?.gw||'?', players: sd.players.map(p=>({...p,GWScore:0,doubt:p.status==='d'})) };
        Store.players   = r.players;
        Store.currentGW = r.gw;
        Store.dataSource= 'sheets';
        UI.setSrc('sheets');
        document.getElementById('gw-badge').textContent = `GW ${r.gw}`;
        Process.applyScores(Store.players);
        Nav.goTab(Nav.current);
        return;
      }
      UI.setSrc('error');
      const errs = Store._lastFetchErrors || [];
      const errDetail = errs.length
        ? `<br><br><b style="color:var(--text2)">Detail kegagalan:</b><br><span style="font-family:'JetBrains Mono',monospace;font-size:11px;line-height:2">${errs.map(e=>`• ${e}`).join('<br>')}</span>`
        : '';
      const sheetsNote = sheetsUrl
        ? `<br><br><b style="color:var(--text2)">Google Sheets fallback:</b> URL ditemukan tapi ${sd===null?'gagal fetch/parse — pastikan format output JSON (Apps Script Web App) atau CSV (gviz export).':'tidak ada data player di response.'}`
        : '<br><br><b style="color:var(--orange)">Google Sheets URL kosong.</b> Tambahkan di Settings sebagai fallback.';
      if (cont) cont.innerHTML = H.error(
        `FPL API tidak dapat diakses melalui semua CORS proxy.${errDetail}${sheetsNote}`
        + `<br><br><b>Solusi:</b>`
        + `<br>1. Buka <a href="https://fantasy.premierleague.com/api/bootstrap-static/" target="_blank" style="color:var(--blue)">FPL API langsung</a> — jika bisa dibuka, berarti CORS proxy yang bermasalah.`
        + `<br>2. Coba lagi dalam beberapa menit (proxy sering pulih sendiri).`
        + `<br>3. Buka Console browser (F12) untuk detail error.`
        + `<br>4. Gunakan Google Sheets sebagai alternatif data source.`
      );
      return;
    }

    // ── FPL OK ──
    Store.bootstrap  = bootstrap;
    Store.fixtures   = fixtures;
    Store.dataSource = 'fpl';

    const gwEv = bootstrap.events.find(e=>e.is_current) || bootstrap.events.find(e=>e.is_next);
    const gw   = gwEv?.id || 1;
    Store.currentGW = gw;
    document.getElementById('gw-badge').textContent = `GW ${gw}`;
    UI.renderGwStatus();

    // ── Step 2: Live event (try GitHub first, then CORS proxy) ──
    let [liveData, xpts] = await Promise.all([Fetch.githubJSON('live.json'), Fetch.githubJSON('xpts.json')]);
    if (xpts) Store._xpts = xpts;
    if (!liveData) liveData = await Fetch.liveEvent(gw);
    Store.liveEvent = liveData;

    // ── Step 3: Process players ──
    UI.rebuildPlayers();

    const elapsed = Date.now() - Store.loadStart;
    const srcLabel = Store.dataSource === 'github' ? 'github' : Store.cacheMisses === 0 ? 'cached' : 'fpl';
    UI.setSrc(srcLabel);

    // Render immediately
    Nav.goTab(Nav.current);
    UI.buildGWSelect();
    if (!this._hashDone) { this._hashDone = true; Modal.handleHash(true); }
    UI.startDeadlineTimer();
    UI.startLivePolling();
    if (Store.dataSource === 'github') UI.syncGwStatusLive();

    // ── Step 4: League data (background, concurrency=5) ──
    this.loadLeagueData(gw);
    UI.startFinalWatch();

    // ── Step 5: My Squad (background) ──
    if (CFG.myTeamId) this.loadMySquad(gw);

    // ── Step 7: Set & Forget data (background) ──
    this.loadSetForget();

    // ── Step 6: Sheets pre-computed (background) ──
    const sheetsUrl = CFG.sheetsUrl || document.getElementById('sheets-url')?.value || '';
    if (sheetsUrl) this.loadSheets(sheetsUrl);

    // ── Step 7: Player fixtures for recommended lineup (background) ──
    const recPlayerIds = new Set();
    Store.formations.forEach(fm => (fm.all||[]).forEach(p => recPlayerIds.add(p.id)));
    this.loadPlayerFixtures([...recPlayerIds]);

    console.log(`[FPL] Load ${elapsed}ms | hits:${Store.cacheHits} miss:${Store.cacheMisses}`);
  },

  loadLeagueData(gw) { return this._leagueP = this._loadLeague(gw); },

  // Muat ulang dari nol setelah GW final (Store._freshGW membuat JSON GitHub dilewati)
  async reloadLeague(gw) {
    try { await this._leagueP; } catch {}
    Object.assign(Store, { leagueManagers: [], managerHistory: {}, leaguePicks: {}, managerTransfers: {}, leagueMatrix: null, overallRankMatrix: null });
    await this.loadLeagueData(gw);
  },

  async _loadLeague(gw) {
    const lid = CFG.leagues[CFG.selectedLeagueIdx]?.id;
    if (!lid) return;
    const fresh = Store._freshGW === gw;
    const switched = () => CFG.leagues[CFG.selectedLeagueIdx]?.id !== lid;   // pemuatan liga lama tidak boleh menimpa yang baru
    UI._pendingShareFiles = null;   // gambar dari data sebelumnya

    // Show loading
    if (Nav.current === 'league') {
      const cont = document.getElementById('content-league');
      if (cont && !Store.leagueManagers?.length) cont.innerHTML = H.loader('Memuat data liga…');
    }

    // Fetch standings (force fresh if league was switched)
    let ls = null;
    const forceFresh = !Store.leagueManagers?.length;
    try {
      ls = forceFresh
        ? await Fetch.fpl('leagues-classic/' + lid + '/standings/?page_standings=1', true)
        : await Fetch.leagueStandings(lid);
    } catch(e) { console.warn('[League] standings error:', e); }

    // Fallback: FPL & proxy bisa tak terjangkau dari jaringan tertentu — pakai standings
    // yang disimpan bot di GitHub (hanya untuk liga di LEAGUE_IDS scripts/fetch-fpl.js).
    if (!ls?.standings?.results) {
      const ghStd = await Fetch.githubJSON('league-standings.json');
      const hit = ghStd?.[lid] || ghStd?.[String(lid)];
      if (hit?.standings?.results?.length) {
        ls = hit;
        if (fresh) Store._freshGW = null;   // klasemen ini belum tentu final
        console.log(`[League] ✓ Standings dari GitHub (fallback): ${hit.standings.results.length} manajer`);
      } else {
        console.warn(`[League] ✗ Standings gagal: proxy tak terjangkau dan liga ${lid} tidak ada di league-standings.json`);
      }
    }

    if (switched()) return;
    if (!ls) {
      if (fresh) Store._freshGW = null;
      if (Nav.current === 'league') Nav.goTab('league');
      return;
    }
    Store.leagueData = ls;
    const managers = Process.processLeague(ls);
    Store.leagueManagers = managers;
    console.log(`[League] Standings OK: ${managers.length} managers in ${ls.league?.name||'?'}`);

    // Quick render rekap + show history loading indicator
    if (Nav.current === 'league') {
      Nav.goTab('league');
      const cont = document.getElementById('content-league');
      if (cont && managers.length > 0) {
        cont.insertAdjacentHTML('beforeend',
          `<div class="loader-wrap" id="hist-loader" style="padding:20px 0"><div class="spinner"></div><div class="loader-text">Memuat history 0/${managers.length} manajer…</div></div>`);
      }
    }

    // ── Load GitHub data FIRST (instant, no proxy needed) ──
    // Picks
    console.log('[League] Loading GitHub JSON data…');
    let histOK = 0;

    // ── GitHub Picks ──
    const ghPicks = fresh ? null : await Fetch.githubJSON('league-picks.json');
    if (ghPicks && typeof ghPicks === 'object' && !Array.isArray(ghPicks)) {
      const keys = Object.keys(ghPicks);
      const firstKey = keys[0];
      const firstVal = ghPicks[firstKey];
      console.log(`[League] GitHub picks: ${keys.length} keys, first="${firstKey}", firstHasPicks=${!!firstVal?.picks}`);

      // Validate format: {entryId: {picks:[...], ...}} not {elements:[...]}
      if (firstVal?.picks && Array.isArray(firstVal.picks)) {
        keys.forEach(eid => {
          const entry = ghPicks[eid];
          if (entry?.picks && Array.isArray(entry.picks)) {
            Store.leaguePicks[eid] = entry;
            Store.leaguePicks[Number(eid)] = entry;
          }
        });
        console.log(`[League] ✓ GitHub picks: ${keys.length} managers`);
      } else {
        console.warn(`[League] ✗ GitHub picks: wrong format. Expected {id:{picks:[...]}}, got key="${firstKey}". File may be stale — re-run GitHub Actions.`);
      }
    } else {
      console.log(`[League] GitHub picks: file not found or empty`);
    }

    // ── GitHub History ──
    const ghHist = fresh ? null : await Fetch.githubJSON('history.json');
    if (ghHist && Array.isArray(ghHist) && ghHist.length > 0) {
      const entryIds = new Set(managers.map(m => m.entryId));
      ghHist.forEach(row => {
        const eid = row.entry_id;
        const key = entryIds.has(eid) ? eid : (entryIds.has(Number(eid)) ? Number(eid) : null);
        if (!key) return;
        if (!Store.managerHistory[key]) Store.managerHistory[key] = { current: [], chips: [] };
        // Ganti baris GW yang sama, jangan push buta: history tim sendiri bisa sudah
        // diisi dari API (loadMySquad), dan loader liga bisa jalan lebih dari sekali
        // (ganti liga / retry) — dulu tiap GW jadi muncul dobel di Transfer Impact.
        const cur = Store.managerHistory[key].current;
        const i = cur.findIndex(r => Number(r.event) === Number(row.event));
        if (i >= 0) cur[i] = row; else cur.push(row);
      });
      histOK = Object.keys(Store.managerHistory).length;
      console.log(`[League] GitHub history: ${histOK} managers`);
    }

    // ── GitHub Chips ──
    const ghChips = await Fetch.githubJSON('chips.json');
    if (ghChips && Array.isArray(ghChips) && ghChips.length > 0) {
      ghChips.forEach(chip => {
        const eid = chip.entry_id;
        const key = Store.managerHistory[eid] ? eid : (Store.managerHistory[Number(eid)] ? Number(eid) : null);
        if (!key) return;
        if (!Store.managerHistory[key].chips) Store.managerHistory[key].chips = [];
        // Avoid duplicates
        const exists = Store.managerHistory[key].chips.some(c => c.event === chip.event && c.name === chip.name);
        if (!exists) Store.managerHistory[key].chips.push(chip);
      });
      console.log(`[League] GitHub chips: ${ghChips.length} usages loaded`);
    }

    // ── Proxy: only fetch what GitHub doesn't have ──
    const needProxy = histOK < managers.length;
    if (needProxy) {
      const missing = managers.filter(m => !Store.managerHistory[m.entryId] && !Store.managerHistory[String(m.entryId)]);
      console.log(`[League] Proxy: fetching ${missing.length} missing history…`);
      missing.forEach(m => Cache.invalidate(CFG.FPL + 'entry/' + m.entryId + '/history/'));

      const tasks = missing.map(m => async () => {
        try {
          let h = await Fetch.fpl('entry/' + m.entryId + '/history/', true);
          if (h && !h.current && h.contents) h = typeof h.contents === 'string' ? JSON.parse(h.contents) : h.contents;
          if (h?.current?.length) { Store.managerHistory[m.entryId] = h; histOK++; }
        } catch {}
        const lt = document.querySelector('#hist-loader .loader-text');
        if (lt) lt.textContent = `History: ${histOK}/${managers.length}`;
      });

      // Also fetch missing picks
      const missingPicks = managers.filter(m => !Store.leaguePicks[m.entryId] && !Store.leaguePicks[String(m.entryId)]);
      const pTasks = missingPicks.map(m => async () => {
        try {
          const p = await Fetch.fpl(`entry/${m.entryId}/event/${gw}/picks/`, fresh);
          if (p?.picks) { Store.leaguePicks[m.entryId] = p; Store.leaguePicks[String(m.entryId)] = p; }
        } catch {}
      });

      const allTasks = [];
      for (let i = 0; i < Math.max(tasks.length, pTasks.length); i++) {
        if (i < tasks.length) allTasks.push(tasks[i]);
        if (i < pTasks.length) allTasks.push(pTasks[i]);
      }
      const bo1 = Fetch.batchOpts();
      if (allTasks.length) {
        console.log(`[League] Proxy batch: ${allTasks.length} task, concurrency ${bo1.concurrency} (via ${Fetch._lastWorkingProxy||'?'})`);
        await Fetch.batch(allTasks, bo1.concurrency, bo1.delayMs);
      }
      // Proxy kadang gagal sesaat (rate limit) — ulangi history yang masih kosong,
      // pelan-pelan, supaya manajer tidak hilang dari grafik.
      for (let round = 1; round <= 3; round++) {
        const still = missing.filter(m => !Store.managerHistory[m.entryId] && !Store.managerHistory[String(m.entryId)]);
        if (!still.length) break;
        console.log(`[League] Retry history ${round}: ${still.length} manajer…`);
        const lt = document.querySelector('#hist-loader .loader-text');
        if (lt) lt.textContent = `Mengulang history yang gagal (${still.length})…`;
        await new Promise(r => setTimeout(r, 4000 * round));
        await Fetch.batch(still.map(m => tasks[missing.indexOf(m)]), 1, 800);
      }
      histOK = Object.keys(Store.managerHistory).length;
      console.log(`[League] After proxy: History ${histOK}, Picks ${Object.keys(Store.leaguePicks).length}`);
      if (fresh && !histOK && !switched()) { Store._freshGW = null; return this._loadLeague(gw); }   // FPL tak terjangkau: kembali ke data GitHub
    } else {
      console.log(`[League] GitHub had all data — skipping proxy`);
    }

    if (switched()) return;
    // Build matrices immediately after history (don't wait for transfers)
    if (histOK > 0) {
      Store.leagueMatrix      = Process.buildLeagueRankMatrix(managers, Store.managerHistory);
      Store.overallRankMatrix  = Process.buildRankingMatrix(managers, Store.managerHistory);
      console.log(`[League] Matrix built: ${Store.leagueMatrix?.gwLabels?.length} GWs, ${Store.leagueMatrix?.series?.length} series`);
    } else {
      console.warn(`[League] ⚠ No history data — charts will not render. Proxy may be rate-limiting.`);
    }

    // Re-render with chart + picks data
    if (Nav.current === 'league') {
      Nav.goTab('league');
      if (Store.subtab['league'] === 'charts') setTimeout(()=>Charts.buildAll(), 200);
    }
    ManagerModal.refresh();

    // ── Phase 2: Transfers + Info (try GitHub first) ──
    const ghTransfers = await Fetch.githubJSON('transfers.json');
    if (switched()) return;
    if (Array.isArray(ghTransfers) && ghTransfers.length > 0) {
      // Group by entry_id
      ghTransfers.forEach(t => {
        const eid = t.entry_id;
        if (!Store.managerTransfers[eid]) Store.managerTransfers[eid] = [];
        Store.managerTransfers[eid].push(t);
      });
      console.log(`[League] Transfers from GitHub: ${Object.keys(Store.managerTransfers).length} managers`);
    }

    // Proxy fetch for remaining transfers + info
    const bgTasks = [
      ...managers.filter(m => !Store.managerTransfers[m.entryId] && !Store.managerTransfers[String(m.entryId)])
        .map(m => async () => {
          try { const t = await Fetch.managerTransfers(m.entryId); if (t) Store.managerTransfers[m.entryId] = t; } catch {}
        }),
      ...managers.map(m => async () => {
        try { const i = await Fetch.managerInfo(m.entryId); if (i) Store.managerInfos[m.entryId] = i; } catch {}
      }),
    ];
    const bo2 = Fetch.batchOpts();
    const t0 = Date.now();
    if (bgTasks.length) {
      console.log(`[League] Transfers+Info batch: ${bgTasks.length} task, concurrency ${bo2.concurrency} (via ${Fetch._lastWorkingProxy||'?'})`);
      await Fetch.batch(bgTasks, bo2.concurrency, bo2.delayMs);
    }
    if (switched()) return;
    Store.transferMatrix = Process.buildTransferMatrix(managers, Store.managerTransfers);
    console.log(`[League] Transfers+Info done in ${((Date.now()-t0)/1000).toFixed(1)}s. Transfer matrix: ${Store.transferMatrix?.rows?.length||0} GWs`);

    // Final re-render
    if (Nav.current === 'league') Nav.goTab('league');
    ManagerModal.refresh();
  },

  // Wrapper — delegates to global fetchAndSetLeagues for onboarding preview
  autoDetectLeagues(managerInfo) {
    const classics = managerInfo?.leagues?.classic;
    if (!Array.isArray(classics)) return [];
    return classics
      .filter(l => {
        if (!l.name || !l.id) return false;
        if (l.name.toLowerCase().includes('overall')) return false;
        if (l.id <= 100) return false;
        if (l.entry_rank != null && l.entry_rank > 500000) return false;
        return true;
      })
      .map(l => ({ name: l.name, id: l.id }))
      .slice(0, 10);
  },

  // snapshots.json + live-all.json cuma dimuat lazily oleh UI.setTargetGW saat
  // user membuka GW Evaluation dan memilih GW lampau. Weight Optimizer butuh
  // keduanya, jadi dulu panelnya cuma menampilkan instruksi ritual itu dan
  // terlihat seperti fitur mati. Padahal ini file same-origin biasa — muat saja.
  async ensureHistoricalData() {
    if (Store._historicalLoading || Store._historicalTried) return;
    Store._historicalLoading = true;
    try {
      if (!Store._snapshotsData) {
        const snap = await Fetch.githubJSON('snapshots.json');
        if (snap) Store._snapshotsData = snap;
      }
      if (!Store._liveAllData) {
        const la = await Fetch.githubJSON('live-all.json');
        if (la) Store._liveAllData = la;
      }
      if (!Store._weightsHistory) {
        const wh = await Fetch.githubJSON('weights-history.json');
        if (wh) Store._weightsHistory = wh;
      }
      if (!Store._xptsHist) Store._xptsHist = await Fetch.githubJSON('xpts-history.json');
    } finally {
      Store._historicalLoading = false;
      Store._historicalTried   = true;   // sekali saja, supaya render ulang tidak jadi loop
    }
    console.log(`[App] Historical: snapshots=${Object.keys(Store._snapshotsData||{}).length} GW, live-all=${Object.keys(Store._liveAllData||{}).length} GW`);
    const sub = Store.subtab[Nav.current];
    if (sub === 'optimize' || sub === 'soptimize' || sub === 'backtest') Nav.goSubtab(Nav.current, sub);
  },

  // transfer-impact.json digenerate GitHub Actions dari CFG.MY_ENTRY_ID milik
  // PEMILIK repo, bukan milik pembacanya. Dulu dipakai tanpa cek isOwner(), jadi
  // setiap user non-owner melihat transfer orang lain disajikan sebagai miliknya
  // sendiri — persis seperti picks.json/manager.json yang sudah dijaga di
  // loadMySquad(), tapi yang satu ini kelewat.
  async loadSetForget() {
    if (isOwner()) {
      const sf = await Fetch.githubJSON('transfer-impact.json');
      if (sf?.impactData) {
        Store.setForgetData = sf;
        console.log(`[App] ✓ Transfer Impact dari GitHub (owner): ${sf.impactData.length} GW, net=${sf.totalImpact}`);
        this._rerenderSetForget();
        return;
      }
    }
    await this.buildTransferImpact();
  },

  // Hitung sendiri dari transfer tim SENDIRI. Struktur hasilnya sama dengan
  // transfer-impact.json supaya renderer-nya tidak perlu tahu bedanya.
  async buildTransferImpact() {
    const tid = CFG.myTeamId;
    if (!tid || !Store.bootstrap) return;

    let tr = null;
    try { tr = await Fetch.managerTransfers(tid); } catch {}
    Store.myTransfers = tr || [];
    if (!tr?.length) { console.log('[App] Transfer Impact: belum ada transfer'); return; }

    const nm = {};
    Store.bootstrap.elements.forEach(p => { nm[p.id] = p.web_name; });

    // Poin per GW tiap pemain yang terlibat, dari element-summary
    const ids = [...new Set(tr.flatMap(t => [t.element_in, t.element_out]))];
    const need = ids.filter(id => !Store.playerFixtures[id]);
    if (need.length) {
      const bo = Fetch.batchOpts();
      await Fetch.batch(need.map(id => async () => {
        const d = await Fetch.playerSummary(id);
        if (d) Store.playerFixtures[id] = d;
      }), bo.concurrency, bo.delayMs);
    }

    // Dijumlah, bukan ditimpa: kalau pemain punya dua laga di GW yang sama (DGW)
    // keduanya ikut dihitung.
    const ptsOf = (id, gw) => (Store.playerFixtures[id]?.history || [])
      .filter(h => h.round === gw)
      .reduce((s, h) => s + (h.total_points || 0), 0);

    const imp = [];
    for (let g = 1; g <= (Store.currentGW || 0); g++) {
      const gt = tr.filter(t => t.event === g);
      if (!gt.length) { imp.push({ gw: g, impact: 0, transfers: [] }); continue; }
      let ti = 0;
      const det = gt.map(t => {
        const ip = ptsOf(t.element_in, g), op = ptsOf(t.element_out, g), d = ip - op;
        ti += d;
        return { playerIn: nm[t.element_in]||'?', playerOut: nm[t.element_out]||'?', inPts: ip, outPts: op, impact: d };
      });
      imp.push({ gw: g, impact: ti, transfers: det });
    }

    Store.setForgetData = {
      impactData: imp,
      totalImpact: imp.reduce((s, d) => s + d.impact, 0),
      generated: new Date().toISOString(),
    };
    console.log(`[App] ✓ Transfer Impact dihitung untuk ${tid}: ${imp.length} GW, net=${Store.setForgetData.totalImpact}`);
    this._rerenderSetForget();
  },

  _rerenderSetForget() {
    if (Nav.current==='other' && Store.subtab['other']==='setforget') Nav.goSubtab('other','setforget');
  },

  async loadMySquad(gw) {
    const tid = CFG.myTeamId;
    if (!tid) return;

    // GitHub JSON hanya untuk owner (berisi data milik owner)
    let picks = null, info = null;
    if (isOwner()) {
      picks = await Fetch.githubJSON('picks.json');
      if (picks) console.log('[App] ✓ My picks from GitHub (owner)');
      info = await Fetch.githubJSON('manager.json');
      if (info) console.log('[App] ✓ My manager info from GitHub (owner)');
    }

    // Proxy fallback only if GitHub didn't have it
    if (!picks) {
      try { picks = await Fetch.managerPicks(tid, gw); } catch {}
    }
    if (!info) {
      try { info = await Fetch.managerInfo(tid); } catch {}
    }

    if (info) Store.myManagerInfo = info;

    // Catat pemakaian ke D1 saat aplikasi dibuka, dengan nama manajer bila ada
    // (dibatasi 1x per 6 jam di klien).
    const pName = info ? `${info.player_first_name||''} ${info.player_last_name||''}`.trim() : '';
    UserRegistry._track(tid, CFG.myTeamName || info?.name || '', pName);

    // History tim SENDIRI. Selama ini Store.managerHistory hanya diisi oleh
    // loader liga (50 manajer teratas), jadi kalau kamu tidak masuk top-50 liga
    // sendiri, history-mu tidak pernah terambil dan Set & Forget selamanya
    // bilang "Memerlukan data history. Pastikan Team ID benar." — padahal Team
    // ID-nya benar.
    if (!Store.managerHistory[tid] && !Store.managerHistory[String(tid)]) {
      try {
        const mh = await Fetch.managerHistory(tid);
        if (mh?.current?.length) {
          Store.managerHistory[tid] = mh;
          console.log(`[App] ✓ My history: ${mh.current.length} GWs`);
          if (Nav.current==='other' && Store.subtab['other']==='setforget') Nav.goSubtab('other','setforget');
        }
      } catch {}
    }

    if (!picks) { console.warn('[App] My picks: not available'); return; }
    Store.myPicks    = picks;
    Store.mySquadData= Process.buildMySquad(picks, Store.bootstrap);
    console.log(`[App] My squad built: ${Store.mySquadData?.length||0} players`);

    // Load element-summary for squad players (background)
    this.loadPlayerFixtures((Store.mySquadData||[]).map(p=>p.id).slice(0,15));

    // Re-render if on other tab / mysquad
    if (Nav.current==='other' && Store.subtab['other']==='mysquad') Nav.goSubtab('other','mysquad');
  },

  async loadPlayerFixtures(playerIds) {
    if (!playerIds?.length) return;
    const tasks = playerIds.filter(id=>!Store.playerFixtures[id]).map(id => async () => {
      const data = await Fetch.playerSummary(id);
      if (data) Store.playerFixtures[id] = data;
      return data;
    });
    if (tasks.length) await Fetch.batch(tasks, 4);
  },

  async loadSheets(url) {
    const sd = await Fetch.sheets(url);
    if (!sd) return;
    Store.sheetsData = sd;
    // Trigger re-render of currently visible panel if it uses sheets data
    const cur = Nav.current;
    if (['scout','other'].includes(cur)) Nav.goTab(cur);
    if (cur==='league' && Store.subtab['league']==='transfer') Nav.goSubtab('league','transfer');
    if (cur==='epl') Nav.goTab('epl');
  },

  async init() {
    Cache.purgeLegacy();
    UI.loadSettings();
    UI.initTheme();
    UI.buildLeagueSelect();
    Nav.init();
    // Tunggu refresh selesai agar CORS proxy sudah terdeteksi sebelum onboarding lookup
    await this.refresh();
    const neverSetup = !localStorage.getItem('fplDashCfg');
    const skipped    = !!localStorage.getItem('fpl_onboarding_skipped');
    if (!CFG.myTeamId && neverSetup && !skipped) UI.showOnboarding();
  },
};

// ─── Start ───────────────────────────────────────────
App.init();
