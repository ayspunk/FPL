/**
 * FPL CORS Proxy — Cloudflare Worker
 *
 * Kenapa ada: FPL API tidak mengirim header Access-Control-Allow-Origin, jadi
 * browser memblokir fetch langsung dari GitHub Pages. Worker ini jadi perantara
 * milik sendiri — menggantikan proxy publik gratisan yang sering mati/rate-limit.
 *
 * Pemakaian:  GET https://<worker>/?url=<FPL API url, URL-encoded>
 * Health:     GET https://<worker>/health
 * Update:     POST https://<worker>/refresh         → picu workflow fetch-fpl (ada jeda tunggu)
 *             GET  https://<worker>/refresh/status  → status run terakhir
 * Pengguna:   POST https://<worker>/track   {entryId, teamName, playerName} → D1 (binding DB)
 *
 * Credit: ays
 */

// Hanya origin ini yang boleh memakai worker. Tambah kalau punya domain lain.
const ALLOWED_ORIGINS = [
  'https://ayspunk.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
];

// Allowlist target. WAJIB — tanpa ini worker jadi open proxy dan bisa disalahgunakan.
const ALLOWED_PREFIX = 'https://fantasy.premierleague.com/api/';

// Endpoint yang berubah cepat di-cache lebih pendek.
const FAST_MOVING = ['/live/', '/event-status/', '/my-team/'];

function corsHeaders(origin) {
  const h = {
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
  }
  return h;
}

function json(body, status, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin), ...extra },
  });
}

// ── Pemicu GitHub Actions ──────────────────────────────────────────────
// Cron GitHub Actions ('0 */3 * * *') sering telat/terlewat berjam-jam di repo
// yang sepi. Worker ini memicu workflow lewat workflow_dispatch dengan jadwal
// yang tepat waktu, dan lebih rapat saat GW sedang berjalan / belum final.
// Secret yang dibutuhkan: GH_TOKEN (fine-grained PAT, repo ini saja, Actions: Read & write).
const GH_REPO     = 'ayspunk/FPL';
const GH_WORKFLOW = 'fetch-fpl.yml';
const GH_REF      = 'main';
const FPL_API     = 'https://fantasy.premierleague.com/api/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fplJSON(path) {
  const r = await fetch(FPL_API + path, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
  if (!r.ok) throw new Error(`FPL ${path}: HTTP ${r.status}`);
  return r.json();
}

// "Sibuk" = ada laga GW berjalan yang poinnya belum final, atau deadline GW
// berikutnya tinggal < 3 jam (supaya data harga/status pemain segar sebelum deadline).
async function isBusy(now) {
  const bs = await fplJSON('bootstrap-static/');
  const cur  = bs.events.find(e => e.is_current);
  const next = bs.events.find(e => e.is_next);
  if (next && Math.abs(new Date(next.deadline_time) - now) < 3 * 3600e3) return 'deadline dekat';
  if (cur && !cur.data_checked) {
    const fx = await fplJSON(`fixtures/?event=${cur.id}`);
    if (fx.some(f => f.started)) return `GW ${cur.id} belum final`;
  }
  return null;
}

function ghHeaders(env) {
  const h = {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'fpl-proxy-worker',
  };
  if (env.GH_TOKEN) h['Authorization'] = `Bearer ${env.GH_TOKEN.trim()}`;
  return h;
}

async function dispatchWorkflow(env, reason) {
  if (!env.GH_TOKEN) throw new Error('Secret GH_TOKEN belum diset (npx wrangler secret put GH_TOKEN)');
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/${GH_WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: ghHeaders(env),
    body: JSON.stringify({ ref: GH_REF }),
  });
  if (r.status !== 204) {
    const err = new Error(`GitHub dispatch: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    err.ghStatus = r.status;
    throw err;
  }
  console.log(`[dispatch] workflow dipicu (${reason})`);
}

// Run terakhir workflow fetch-fpl (repo publik, tapi pakai token kalau ada
// supaya tidak kena limit 60 req/jam per IP Cloudflare yang dipakai bersama).
// Memo singkat di memori isolate supaya polling /refresh/status tidak menghabiskan
// kuota API PAT (Cache API tidak berefek di *.workers.dev).
let runMemo = { at: 0, run: null };
async function latestRun(env, maxAgeMs = 5000) {
  if (Date.now() - runMemo.at < maxAgeMs) return runMemo.run;
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/${GH_WORKFLOW}/runs?per_page=1`, {
    headers: ghHeaders(env),
  });
  if (!r.ok) throw new Error(`GitHub runs: HTTP ${r.status}`);
  const run = (await r.json()).workflow_runs?.[0];
  runMemo = { at: Date.now(), run: run ? {
    id: run.id,
    event: run.event,
    status: run.status,            // queued | in_progress | completed | …
    conclusion: run.conclusion,    // success | failure | … (null saat belum selesai)
    created_at: run.created_at,
    updated_at: run.updated_at,
  } : null };
  return runMemo.run;
}

// ── Catat pengguna PWA ke D1 (tabel users) ──────────────────────────────
// Dipanggil PWA saat Team ID pengguna diketahui (dibatasi klien 1x per 6 jam).
// Lihat isinya: npx wrangler d1 execute fpl-users --remote --command "SELECT * FROM users ORDER BY last_seen DESC"
async function onTrack(request, env, origin) {
  if (!env.DB) return json({ ok: false, error: 'D1 belum di-bind' }, 500, origin);
  let b;
  // Klien mengirim text/plain (simple request, tanpa preflight); isinya tetap JSON.
  try { b = JSON.parse(await request.text()); } catch { return json({ ok: false, error: 'JSON tidak valid' }, 400, origin); }
  const id = Number(b?.entryId);
  if (!Number.isInteger(id) || id <= 0 || id > 50_000_000) return json({ ok: false, error: 'entryId tidak valid' }, 400, origin);
  const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : null) || null;
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO users (entry_id, team_name, player_name, first_seen, last_seen, visits, last_ua)
     VALUES (?1, ?2, ?3, ?4, ?4, 1, ?5)
     ON CONFLICT(entry_id) DO UPDATE SET
       team_name   = COALESCE(excluded.team_name, team_name),
       player_name = COALESCE(excluded.player_name, player_name),
       -- kunjungan dihitung paling banyak 1x per 6 jam per Team ID (menahan inflasi dari skrip)
       visits      = visits + (last_seen < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 hours')),
       last_seen   = excluded.last_seen,
       last_ua     = excluded.last_ua`
  ).bind(id, clip(b.teamName, 80), clip(b.playerName, 80), now, clip(request.headers.get('User-Agent'), 200)).run();
  return json({ ok: true }, 200, origin);
}

// ── Tombol "Update data" di PWA ────────────────────────────────────────
// Jeda tunggu supaya tombol publik tidak bisa dipakai membanjiri Actions:
// tolak bila ada run yang masih antre/berjalan atau run terakhir dibuat < 10 menit lalu.
// Batas sebenarnya ada di GitHub: concurrency group fetch-fpl = maks. 1 jalan + 1 antre.
const MANUAL_COOLDOWN_MS = 10 * 60e3;
// Kunci per isolate (bukan global) untuk menahan klik beruntun sebelum run baru
// terlihat di API GitHub. Cache API tidak bisa dipakai: no-op di *.workers.dev.
let lastManualDispatch = 0;

async function onManualRefresh(env, origin) {
  if (Date.now() - lastManualDispatch < 90e3) {
    return json({ ok: false, reason: 'cooldown', message: 'Update baru saja dipicu. Tunggu sebentar.' }, 429, origin);
  }
  let run;
  try { run = await latestRun(env, 0); }
  catch (e) {
    // Gagal-tertutup: tanpa status run, cooldown tak bisa dicek → jangan dispatch.
    console.log('[refresh] cek run gagal:', e.message);
    return json({ ok: false, reason: 'github_unavailable', message: 'Status GitHub tidak terbaca. Coba lagi nanti.' }, 503, origin);
  }
  if (run && run.status !== 'completed') {
    return json({ ok: false, reason: 'running', message: 'Update sedang berjalan.', run }, 409, origin);
  }
  if (run) {
    const age = Date.now() - new Date(run.created_at).getTime();
    if (age < MANUAL_COOLDOWN_MS) {
      const wait = Math.ceil((MANUAL_COOLDOWN_MS - age) / 60e3);
      return json({ ok: false, reason: 'cooldown', message: `Data baru diperbarui. Coba lagi ${wait} menit lagi.`, run }, 429, origin);
    }
  }
  try {
    await dispatchWorkflow(env, 'tombol PWA');
  } catch (e) {
    console.log('[refresh] dispatch gagal:', e.message);
    // Hanya kode HTTP ke klien (cukup untuk diagnosis token), isi error di log.
    return json({ ok: false, reason: 'dispatch_failed', message: `Worker gagal memicu GitHub Actions${e.ghStatus ? ` (HTTP ${e.ghStatus})` : ''}.` }, 502, origin);
  }
  lastManualDispatch = Date.now();
  runMemo.at = 0;
  return json({ ok: true, requested_at: new Date().toISOString() }, 202, origin);
}

// Dipanggil tiap 30 menit (lihat wrangler.toml). Saat sibuk → picu tiap tick;
// saat sepi → hanya tiap 3 jam (menit 0, jam kelipatan 3 UTC).
async function onSchedule(controller, env) {
  const now = new Date(controller.scheduledTime);
  const regular = now.getUTCMinutes() < 5 && now.getUTCHours() % 3 === 0;
  let busy = null;
  try { busy = await isBusy(now); }
  catch (e) { console.log('[cron] cek FPL gagal, pakai jadwal reguler:', e.message); }
  if (busy || regular) await dispatchWorkflow(env, busy || 'jadwal 3 jam');
  else console.log('[cron] sepi, lewati');
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(onSchedule(controller, env));
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (url.pathname === '/health' && request.method === 'GET') {
      return json({ ok: true, ts: new Date().toISOString() }, 200, origin);
    }

    // Endpoint /track dan /refresh: origin wajib ada dan dikenal (bukan sekadar
    // "boleh kosong" seperti proxy). Bukan autentikasi; menahan pemakaian dari browser lain.
    if (url.pathname === '/track') {
      if (!origin || !ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Origin not allowed' }, 403, origin);
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, origin);
      try { return await onTrack(request, env, origin); }
      catch (e) { console.log('[track] gagal:', e.message); return json({ ok: false, error: 'Gagal menyimpan' }, 500, origin); }
    }

    if (url.pathname === '/refresh' || url.pathname === '/refresh/status') {
      if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
        return json({ error: 'Origin not allowed' }, 403, origin);
      }
      if (url.pathname === '/refresh' && request.method === 'POST') {
        return onManualRefresh(env, origin);
      }
      if (url.pathname === '/refresh/status' && request.method === 'GET') {
        try { return json({ ok: true, run: await latestRun(env) }, 200, origin, { 'Cache-Control': 'no-store' }); }
        catch (e) { return json({ ok: false, error: e.message }, 502, origin); }
      }
      return json({ error: 'Method not allowed' }, 405, origin);
    }

    if (request.method !== 'GET') {
      return json({ error: 'Method not allowed' }, 405, origin);
    }

    // Origin tak dikenal: browser akan memblokir responsnya karena header CORS
    // tidak diset, tapi tolak lebih awal supaya tidak membuang kuota upstream.
    if (origin && !ALLOWED_ORIGINS.includes(origin)) {
      return json({ error: 'Origin not allowed', origin }, 403, origin);
    }

    const target = url.searchParams.get('url');
    if (!target) {
      return json({ error: 'Parameter ?url= wajib diisi' }, 400, origin);
    }
    if (!target.startsWith(ALLOWED_PREFIX)) {
      return json({ error: 'URL target harus diawali ' + ALLOWED_PREFIX }, 400, origin);
    }

    const ttl = FAST_MOVING.some(p => target.includes(p)) ? 20 : 90;

    // Cache edge: hemat request ke FPL sekaligus mempercepat hit berikutnya.
    const cacheKey = new Request('https://cache.invalid/' + encodeURIComponent(target), request);
    const cache = caches.default;
    const cached = await cache.match(cacheKey);
    if (cached) {
      const r = new Response(cached.body, cached);
      Object.entries(corsHeaders(origin)).forEach(([k, v]) => r.headers.set(k, v));
      r.headers.set('X-Proxy-Cache', 'HIT');
      return r;
    }

    let upstream;
    try {
      upstream = await fetch(target, {
        headers: {
          // FPL kadang menolak User-Agent non-browser.
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept': 'application/json',
        },
        cf: { cacheTtl: ttl, cacheEverything: true },
      });
    } catch (e) {
      return json({ error: 'Upstream fetch gagal', detail: String(e) }, 502, origin);
    }

    if (!upstream.ok) {
      return json({ error: 'FPL API error', status: upstream.status }, upstream.status, origin);
    }

    const body = await upstream.text();
    const res = new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=${ttl}`,
        'X-Proxy-Cache': 'MISS',
        ...corsHeaders(origin),
      },
    });

    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  },
};
