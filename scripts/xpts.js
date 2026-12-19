#!/usr/bin/env node
// ============================================================
// MODEL xPts — perkiraan poin FPL per pemain per GW
// Credit: ays
//
// xPts = Σ laga (peluang & lama bermain × perkiraan tiap sumber poin)
// Dasarnya menit bermain: semua sumber poin dikalikan peluang tampil, peluang main ≥60'
// atau perkiraan menit. Prediksi GW N hanya memakai laga di round < N, jadi fungsi yang
// sama dipakai untuk prediksi ke depan dan backtest.
//
// Keluaran: data/xpts.json         → GW depan s.d. HORIZON GW
//           data/xpts-history.json → prediksi GW lampau (untuk Backtest Report)
// ============================================================
const fs = require('fs'), path = require('path');
const DATA = path.join(__dirname, '..', 'data');

const P = {
  HORIZON: 6,        // jumlah GW ke depan
  HL_MIN: 3,         // paruh waktu (laga) untuk menit: susunan pemain cepat berubah
  HL_RATE: 12,       // paruh waktu (laga) untuk produktivitas: butuh sampel lebih panjang
  K_MIN: 0.5,        // bobot prior menit (laga)
  K_RATE: 5,         // bobot prior produktivitas (×90 menit)
  K_DC: 4,           // bobot prior DefCon (laga ≥60')
  K_TEAM: 5,         // bobot prior kekuatan tim (laga)
  XG_SHARE: 0.75,    // porsi xG terhadap gol aktual
};
const POS = { 1: 'GKP', 2: 'DEF', 3: 'MID', 4: 'FWD' };
const DC_MIN = { 2: 10, 3: 12, 4: 12 };   // ambang DefCon per laga
const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);

// Peluang Poisson sampai kMax
function poisson(l, kMax = 14) { const p = [Math.exp(-l)]; for (let k = 1; k <= kMax; k++) p.push(p[k-1] * l / k); return p; }
const eFloor = (l, d) => poisson(l).reduce((s, p, k) => s + p * Math.floor(k / d), 0);

// Riwayat → baris laga selesai, dengan klub saat laga itu (bukan klub sekarang)
function prepare(bs, fixtures, hist) {
  const fx = new Map(fixtures.map(f => [f.id, f]));
  const players = bs.elements.filter(e => POS[e.element_type]).map(e => ({
    id: e.id, pos: e.element_type, team: e.team, el: e,
    // Nomor laga dipakai ulang tiap musim: tanggalnya harus cocok supaya cache musim lalu tidak terbawa.
    rows: (hist[e.id] || []).filter(r => r.team_h_score != null && fx.has(r.fixture)
      && Math.abs(Date.parse(fx.get(r.fixture).kickoff_time) - Date.parse(r.kickoff_time)) < 30 * 864e5).map(r => {
      const f = fx.get(r.fixture);
      return { gw: r.round, fixture: r.fixture, home: r.was_home, team: r.was_home ? f.team_h : f.team_a,
        mn: r.minutes, xg: +r.expected_goals, xa: +r.expected_assists, g: r.goals_scored, a: r.assists, sv: r.saves, bn: r.bonus,
        dc: r.defensive_contribution || 0, price: r.value / 10, t: Date.parse(r.kickoff_time),
        neg: r.yellow_cards, red: r.red_cards, og: r.own_goals, pm: r.penalties_missed, ps: r.penalties_saved };
    }).sort((x, y) => x.t - y.t),
  }));
  return { bs, fixtures, players, scoring: bs.game_config.scoring };
}

// Kekuatan serang/bertahan tim dari xG (dicampur gol), relatif rata-rata liga = 1
function teamModel(ctx, gw) {
  const xg = {};
  ctx.players.forEach(p => p.rows.forEach(r => { if (r.gw < gw) { const k = r.fixture + (r.home ? 'h' : 'a'); xg[k] = (xg[k] || 0) + r.xg; } }));
  const done = ctx.fixtures.filter(f => f.event && f.event < gw && f.team_h_score != null && xg[f.id+'h'] != null && xg[f.id+'a'] != null);
  const mix = (x, g) => P.XG_SHARE * x + (1 - P.XG_SHARE) * g;
  const ms = done.map(f => ({ h: f.team_h, a: f.team_a, fh: mix(xg[f.id+'h'], f.team_h_score), fa: mix(xg[f.id+'a'], f.team_a_score) }));
  const avgH = (sum(ms, m => m.fh) + 1.5 * 10) / (ms.length + 10), avgA = (sum(ms, m => m.fa) + 1.2 * 10) / (ms.length + 10);
  const atk = {}, def = {};
  ctx.bs.teams.forEach(t => { atk[t.id] = def[t.id] = 1; });
  // Iterasi singkat supaya kekuatan sudah memperhitungkan mutu lawan yang dihadapi
  for (let it = 0; it < 8; it++) {
    const A = {}, D = {};
    ctx.bs.teams.forEach(t => { A[t.id] = [P.K_TEAM, P.K_TEAM]; D[t.id] = [P.K_TEAM, P.K_TEAM]; });
    ms.forEach(m => {
      A[m.h][0] += m.fh / avgH; A[m.h][1] += def[m.a]; A[m.a][0] += m.fa / avgA; A[m.a][1] += def[m.h];
      D[m.a][0] += m.fh / avgH; D[m.a][1] += atk[m.h]; D[m.h][0] += m.fa / avgA; D[m.h][1] += atk[m.a];
    });
    ctx.bs.teams.forEach(t => { atk[t.id] = A[t.id][0] / A[t.id][1]; def[t.id] = D[t.id][0] / D[t.id][1]; });
  }
  return { atk, def, avgH, avgA, avg: (avgH + avgA) / 2 };
}

// Prior per posisi: regresi linear tertimbang menit terhadap harga (pemain mahal lebih produktif)
function pricePrior(list, val) {
  const W = sum(list, x => x.w) || 1, mx = sum(list, x => x.w * x.price) / W, my = sum(list, x => x.w * val(x)) / W;
  const sxx = sum(list, x => x.w * (x.price - mx) ** 2), sxy = sum(list, x => x.w * (x.price - mx) * (val(x) - my));
  const b = sxx > 0 ? Math.max(0, sxy / sxx) : 0;
  return price => Math.max(0, my + b * (price - mx));
}

// Prediksi untuk daftar GW target memakai laga round < asOf.
// live=true memakai status cedera sekarang (tidak tersedia untuk GW lampau).
function predict(ctx, asOf, targets, live = false) {
  const S = ctx.scoring, T = teamModel(ctx, asOf);
  const agg = ctx.players.map(p => {
    const rows = p.rows.filter(r => r.gw < asOf), n = rows.length;
    const a = { p, n, w: 0, xg: 0, xa: 0, g: 0, a: 0, sv: 0, bn: 0, neg: 0, dcN: 0, dcHit: 0, mW: 0, play: 0, p60: 0, mFull: 0, mSub: 0, rawMn: 0 };
    rows.forEach((r, i) => {
      const wm = 0.5 ** ((n - 1 - i) / P.HL_MIN), wr = 0.5 ** ((n - 1 - i) / P.HL_RATE);
      a.mW += wm;
      if (r.mn > 0) a.play += wm;
      if (r.mn >= 60) { a.p60 += wm; a.mFull += wm * r.mn; a.dcN += wr; if (r.dc >= (DC_MIN[p.pos] || 1e9)) a.dcHit += wr; }
      else if (r.mn > 0) a.mSub += wm * r.mn;
      a.rawMn += r.mn; a.w += wr * r.mn / 90;
      // Produktivitas dinormalkan terhadap lawan & kandang supaya jadwal lampau tidak terhitung dua kali
      const f = r.fixtureRef || (r.fixtureRef = ctx.fixtures.find(x => x.id === r.fixture));
      const opp = f ? (r.home ? f.team_a : f.team_h) : null;
      const adj = opp ? Math.max(0.5, T.def[opp] * (r.home ? T.avgH : T.avgA) / T.avg) : 1;
      a.xg += wr * r.xg / adj; a.xa += wr * r.xa / adj; a.g += wr * r.g / adj; a.a += wr * r.a / adj;
      a.sv += wr * r.sv; a.bn += wr * r.bn;
      a.neg += wr * (r.neg * S.yellow_cards + r.red * S.red_cards + r.og * S.own_goals + r.pm * S.penalties_missed + r.ps * S.penalties_saved);
    });
    a.price = live || !n ? p.el.now_cost / 10 : rows[n-1].price;
    return a;
  });
  // FPL memberi assist lebih longgar daripada xA; skala disamakan di tingkat liga
  const tot = k => sum(agg, a => a[k]);
  const kG = tot('xg') > 20 ? tot('g') / tot('xg') : 1, kA = tot('xa') > 20 ? tot('a') / tot('xa') : 1.2;
  const prior = {};
  [1, 2, 3, 4].forEach(pos => {
    const l = agg.filter(a => a.p.pos === pos && a.w >= 1), W = sum(l, a => a.w) || 1, N = sum(l, a => a.dcN) || 1;
    prior[pos] = { xg: pricePrior(l, a => a.xg / a.w), xa: pricePrior(l, a => a.xa / a.w), bn: pricePrior(l, a => a.bn / a.w),
      sv: sum(l, a => a.sv) / W, neg: sum(l, a => a.neg) / W, dc: sum(l, a => a.dcHit) / N };
  });

  const out = {};
  agg.forEach(a => {
    const pos = a.p.pos, name = POS[pos], pr = prior[pos];
    if (!a.rawMn) return;   // belum pernah main musim ini: tidak ada dasar perkiraan
    const shr = (x, m) => (x + P.K_RATE * m) / (a.w + P.K_RATE);
    const X = P.XG_SHARE;
    const xg90 = shr(X * a.xg * kG + (1 - X) * a.g, pr.xg(a.price) * kG);
    const xa90 = shr(X * a.xa * kA + (1 - X) * a.a, pr.xa(a.price) * kA);
    const bn90 = shr(a.bn, pr.bn(a.price)), neg90 = shr(a.neg, pr.neg), sv90 = shr(a.sv, pr.sv);
    const dcP = (a.dcHit + P.K_DC * pr.dc) / (a.dcN + P.K_DC);
    const pPlay = (a.play + P.K_MIN * 0.3) / (a.mW + P.K_MIN), p60 = (a.p60 + P.K_MIN * 0.2) / (a.mW + P.K_MIN);
    const mFull = a.p60 ? a.mFull / a.p60 : 80, mSub = a.play - a.p60 > 1e-9 ? a.mSub / (a.play - a.p60) : 20;
    const xm = p60 * mFull + (pPlay - p60) * mSub;

    const res = targets.map((gw, i) => {
      let av = 1;
      if (live) {
        const e = a.p.el, c = e.chance_of_playing_next_round;
        if (e.status === 'u' || e.status === 'n') av = 0;
        else if (c != null) av = Math.min(1, c / 100 + i * 0.25);   // cedera: perkiraan pulih bertahap
        else if (e.status !== 'a') av = Math.min(1, i * 0.25);
      }
      const b = { main: 0, gol: 0, assist: 0, cs: 0, dc: 0, save: 0, bonus: 0, minus: 0 };
      ctx.fixtures.forEach(f => {
        if (f.event !== gw) return;
        const team = live ? a.p.team : (a.p.rows.find(r => r.gw >= gw) || a.p).team;
        const home = f.team_h === team;
        if (!home && f.team_a !== team) return;
        const opp = home ? f.team_a : f.team_h, m90 = av * xm / 90;
        const atkAdj = T.def[opp] * (home ? T.avgH : T.avgA) / T.avg;
        const lAg = (home ? T.avgA : T.avgH) * T.atk[opp] * T.def[team];   // perkiraan kebobolan
        b.main  += av * (pPlay * S.short_play + p60 * (S.long_play - S.short_play));
        b.gol   += m90 * xg90 * atkAdj * S.goals_scored[name];
        b.assist+= m90 * xa90 * atkAdj * S.assists;
        b.cs    += av * p60 * Math.exp(-lAg * mFull / 90) * S.clean_sheets[name];
        if (S.goals_conceded[name]) b.minus += av * p60 * eFloor(lAg * mFull / 90, 2) * S.goals_conceded[name];
        if (pos === 1) b.save += av * p60 * eFloor(sv90 * (lAg / T.avg) ** 0.5, 3) * S.saves;
        b.dc    += av * p60 * (pos === 1 ? 0 : dcP) * S.defensive_contribution[name];
        b.bonus += m90 * bn90;
        b.minus += m90 * neg90;
      });
      return { xp: sum(Object.values(b), v => v), b };
    });
    out[a.p.id] = { xm, p60, res };
  });
  return out;
}

module.exports = { P, prepare, predict, teamModel };

if (require.main === module) {
  const rd = f => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
  const r2 = v => +v.toFixed(2);
  const bs = rd('bootstrap.json'), ctx = prepare(bs, rd('fixtures.json'), rd('elem-hist.json'));
  const next = bs.events.find(e => e.is_next);
  if (!bs.events.some(e => e.finished)) {
    // Awal musim: belum ada dasar perkiraan. Kosongkan supaya aplikasi memakai bobot kriteria.
    fs.writeFileSync(path.join(DATA, 'xpts.json'), JSON.stringify({ gws: [], generated: new Date().toISOString(), players: {} }));
    console.log('Belum ada GW selesai — xPts dikosongkan');
  } else if (next) {
    const gws = bs.events.filter(e => e.id >= next.id).slice(0, P.HORIZON).map(e => e.id);
    const pr = predict(ctx, next.id, gws, true), players = {};
    Object.entries(pr).forEach(([id, p]) => {
      players[id] = { xm: Math.round(p.xm), p60: r2(p.p60), xp: p.res.map(x => r2(x.xp)),
        b: Object.fromEntries(Object.entries(p.res[0].b).filter(([, v]) => Math.abs(v) >= 0.005).map(([k, v]) => [k, r2(v)])) };
    });
    fs.writeFileSync(path.join(DATA, 'xpts.json'), JSON.stringify({ gws, generated: new Date().toISOString(), players }));
    console.log(`✅ xPts GW${gws[0]}-${gws[gws.length-1]}: ${Object.keys(players).length} pemain`);
  }
  const past = {};
  // GW berjalan ikut disertakan: prediksinya tetap hanya memakai round sebelumnya.
  bs.events.filter(e => (e.finished || e.is_current) && e.id > 1).forEach(e => {
    past[e.id] = Object.fromEntries(Object.entries(predict(ctx, e.id, [e.id])).map(([id, p]) => [id, r2(p.res[0].xp)]));
  });
  fs.writeFileSync(path.join(DATA, 'xpts-history.json'), JSON.stringify(past));
  console.log(`✅ xPts backtest: ${Object.keys(past).length} GW`);
}
