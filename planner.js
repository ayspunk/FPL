/* ══════════════════════════════════════════════════════════════
   planner.js — Perencana transfer beberapa GW (murni hitungan, tanpa DOM)
   Mencari urutan transfer yang memaksimalkan total xPts:
     Σ GW (XI terbaik + kapten + sebagian bench) − 4 × hit − syarat untung per transfer
   Metode: beam search per GW. Harga dianggap tetap selama rencana.
   ══════════════════════════════════════════════════════════════ */
const Planner = {
  BEAM: 14,
  MAX_MOVES: 3,                     // transfer terbanyak dalam satu GW
  BENCH_W: [0.15, 0.08, 0.03],      // peluang kasar pemain bench terpakai lewat autosub
  BENCH_GK: 0.03,

  // Harga jual: kenaikan harga hanya dinikmati separuh, dibulatkan ke bawah per £0,1m.
  // buy = harga transfer masuk terakhir, atau harga awal musim bila dari skuad pertama.
  sellPrice(now, buy) { return now > buy ? buy + Math.floor((now - buy) / 2) : now; },
  // skipGW: transfer Free Hit hanya berlaku satu GW, jadi tidak mengubah harga beli.
  buyPrices(ids, transfers, els, skipGW = []) {
    const out = {};
    ids.forEach(id => {
      const t = (transfers || []).filter(x => x.element_in === id && !skipGW.includes(x.event)).sort((a, b) => a.time < b.time ? 1 : -1)[0];
      const e = els[id];
      out[id] = t ? t.element_in_cost : e.now_cost - (e.cost_change_start || 0);
    });
    return out;
  },

  // FT untuk GW berikutnya dari riwayat. Wildcard/Free Hit: jumlah FT tersimpan tidak berubah.
  freeTransfers(history, maxFT = 5) {
    const chip = {};
    (history?.chips || []).forEach(c => { chip[c.event] = c.name; });
    let ft = 1;
    (history?.current || []).forEach((g, i) => {
      if (i === 0 || ['wildcard', 'freehit'].includes(chip[g.event])) return;
      ft = Math.min(maxFT, Math.max(0, ft - g.event_transfers) + 1);
    });
    return ft;
  },

  // XI terbaik satu GW dari 15 pemain. chip: 'bboost' | '3xc' | undefined
  lineup(sq, i, chip) {
    const by = [null, [], [], [], []];
    for (const p of sq) by[p.pos].push(p);
    const cmp = (a, b) => b.xp[i] - a.xp[i];
    for (let k = 1; k < 5; k++) by[k].sort(cmp);
    const xi = [by[1][0], by[2][0], by[2][1], by[2][2], by[3][0], by[3][1], by[4][0]];
    const rest = [...by[2].slice(3), ...by[3].slice(2), ...by[4].slice(1)].sort(cmp);
    for (let k = 0; k < 4; k++) xi.push(rest[k]);
    const bench = rest.slice(4), gk2 = by[1][1];
    let pts = 0, cap = xi[0];
    for (const p of xi) { pts += p.xp[i]; if (p.xp[i] > cap.xp[i]) cap = p; }
    pts += cap.xp[i] * (chip === '3xc' ? 2 : 1);
    let extra = 0;
    if (chip === 'bboost') { pts += gk2.xp[i]; for (const p of bench) pts += p.xp[i]; }
    else { extra = gk2.xp[i] * this.BENCH_W[2]; bench.forEach((p, k) => { extra += p.xp[i] * this.BENCH_W[k]; }); }
    return { pts, value: pts + extra, xi, bench: [gk2, ...bench], cap };
  },

  // Nilai skuad dari GW ke-i sampai akhir bila tidak ada transfer lagi
  _hold(sq, i, ctx) { let v = 0; for (let k = i; k < ctx.n; k++) v += this.lineup(sq, k, ctx.chips[k]).value; return v; },

  // Kandidat masuk: unggul di total, unggul di 2 GW terdekat, atau terbaik di harganya
  _candidates(players, n) {
    const out = new Map(), tot = p => p.xp.reduce((s, v) => s + v, 0);
    for (let pos = 1; pos <= 4; pos++) {
      const l = players.filter(p => p.pos === pos && p.canBuy !== false).map(p => ({ p, t: tot(p), s: p.xp[0] + (p.xp[1] || 0) }));
      const add = x => out.set(x.p.id, x.p);
      l.sort((a, b) => b.s - a.s).slice(0, 8).forEach(add);
      l.sort((a, b) => b.t - a.t).slice(0, 14).forEach(add);
      let best = -1;
      [...l].sort((a, b) => a.p.price - b.p.price || b.t - a.t).forEach(x => { if (x.t > best) { best = x.t; add(x); } });
    }
    return [...out.values()];
  },

  // Semua pilihan transfer satu GW untuk satu keadaan
  _moves(st, i, ctx) {
    const { opt } = ctx, sq = st.sq, has = new Set(sq.map(p => p.id));
    const club = {}; sq.forEach(p => { club[p.team] = (club[p.team] || 0) + 1; });
    const base = this._hold(sq, i, ctx);
    const res = [{ m: [], sq, bank: st.bank, v: base }];
    const kMax = Math.min(this.MAX_MOVES, st.ft + opt.maxHits);
    if (!kMax) return res;

    // Nilai tiap tukar tunggal dihitung tepat; gabungan ditaksir dari jumlahnya lalu dihitung ulang
    const singles = [];
    sq.forEach((o, oi) => {
      if (opt.locked.has(o.id)) return;
      const t = sq.slice();
      ctx.cand.forEach(c => {
        if (c.pos !== o.pos || has.has(c.id)) return;
        t[oi] = c;
        singles.push({ oi, o, c, cash: ctx.sell(o, st) - c.price, d: this._hold(t, i, ctx) - base });
      });
    });
    singles.sort((a, b) => b.d - a.d);
    const ok = ms => {
      let cash = st.bank; const cl = {};
      for (let a = 0; a < ms.length; a++) {
        cash += ms[a].cash;
        for (let b = 0; b < a; b++) if (ms[a].oi === ms[b].oi || ms[a].c.id === ms[b].c.id) return false;
        cl[ms[a].o.team] = (cl[ms[a].o.team] || 0) - 1; cl[ms[a].c.team] = (cl[ms[a].c.team] || 0) + 1;
      }
      if (cash < 0) return false;
      for (const t in cl) if (cl[t] > 0 && (club[t] || 0) + cl[t] > 3) return false;
      return true;
    };
    const push = ms => {
      const t = sq.slice(); let bank = st.bank;
      ms.forEach(x => { t[x.oi] = x.c; bank += x.cash; });
      res.push({ m: ms, sq: t, bank, v: this._hold(t, i, ctx) });
    };
    singles.filter(s => ok([s])).slice(0, 14).forEach(s => push([s]));
    if (kMax >= 2) {
      // Pasangan boleh memuat satu langkah penghemat (nilai negatif) untuk mendanai langkah lain
      const pairs = [];
      let cut = -Infinity;
      for (let a = 0; a < singles.length; a++) {
        if (2 * singles[a].d <= cut) break;
        for (let b = a + 1; b < singles.length; b++) {
          const d = singles[a].d + singles[b].d;
          if (d <= cut || d <= 0) break;
          if (!ok([singles[a], singles[b]])) continue;
          pairs.push({ ms: [singles[a], singles[b]], d });
          if (pairs.length >= 120) { pairs.sort((x, y) => y.d - x.d); pairs.length = 40; cut = pairs[39].d; }
        }
      }
      pairs.sort((x, y) => y.d - x.d);
      pairs.slice(0, 24).forEach(p => push(p.ms));
      if (kMax >= 3) {
        const tri = [], seen = new Set();
        pairs.slice(0, 20).forEach(p => {
          let got = 0;
          for (const s of singles) {
            if (s.d <= 0 || got >= 3) break;
            const ms = [...p.ms, s];
            if (!ok(ms)) continue;
            got++;
            const k = ms.map(x => x.o.id + '>' + x.c.id).sort().join();
            if (!seen.has(k)) { seen.add(k); tri.push({ ms, d: p.d + s.d }); }
          }
        });
        tri.sort((x, y) => y.d - x.d).slice(0, 12).forEach(t => push(t.ms));
      }
    }
    return res;
  },

  // players: [{id,pos,team,price(0,1m),xp:[..],canBuy}]; squad: id; buy: {id: harga beli}
  solve({ players, squad, buy, bank, ft, chips = [], maxFT = 5, maxHits = 1, minGain = 1, locked = [] }) {
    const P = new Map(players.map(p => [p.id, p])), n = players[0].xp.length;
    const owned = new Set(squad);
    const ctx = {
      n, chips, opt: { maxHits, locked: new Set(locked) },
      cand: this._candidates(players, n),
      // Pemain yang dibeli di dalam rencana dijual lagi di harga belinya (harga tetap)
      sell: (p, st) => st.kept.has(p.id) ? this.sellPrice(p.price, buy[p.id]) : p.price,
    };
    const start = squad.map(id => P.get(id));
    let beam = [{ sq: start, bank, ft, done: 0, score: this._hold(start, 0, ctx), kept: owned, plan: [] }];
    for (let i = 0; i < n; i++) {
      const next = new Map();
      for (const st of beam) for (const r of this._moves(st, i, ctx)) {
        const k = r.m.length, hits = Math.max(0, k - st.ft);
        const L = this.lineup(r.sq, i, chips[i]);
        const done = st.done + L.value - 4 * hits - minGain * k;
        const s = {
          sq: r.sq, bank: r.bank, ft: Math.min(maxFT, Math.max(0, st.ft - k) + 1), done,
          score: st.done - 4 * hits - minGain * k + r.v,
          kept: k ? new Set([...st.kept].filter(id => !r.m.some(x => x.o.id === id))) : st.kept,
          plan: [...st.plan, { out: r.m.map(x => x.o.id), in: r.m.map(x => x.c.id), hits, ft: st.ft, bank: r.bank, pts: L.pts, value: L.value,
            cap: L.cap.id, xi: L.xi.map(p => p.id), bench: L.bench.map(p => p.id) }],
        };
        // Jalur tanpa transfer punya kunci sendiri supaya tidak tertimpa jalur "jual lalu beli lagi"
        const key = r.sq.map(p => p.id).sort((a, b) => a - b).join() + '|' + s.ft + '|' + s.bank + (s.plan.every(g => !g.out.length) ? '|idle' : '');
        const old = next.get(key);
        if (!old || s.score > old.score) next.set(key, s);
      }
      // Batasi tiap langkah pertama supaya ada alternatif, dan simpan jalur "tahan" + tiap jumlah FT
      const all = [...next.values()].sort((a, b) => b.score - a.score), per = {}, keep = new Set();
      const first = s => { const f = s.plan[0]; return f.out.join() + '>' + f.in.join(); };
      for (const s of all) { const f = first(s); if (keep.size < this.BEAM && (per[f] = (per[f] || 0) + 1) <= 4) keep.add(s); }
      const fts = {};
      for (const s of all) if ((fts[s.ft] = (fts[s.ft] || 0) + 1) <= 1) keep.add(s);
      const idle = all.find(s => s.plan.every(g => !g.out.length)); if (idle) keep.add(idle);
      beam = [...keep];
    }
    const fin = s => ({ plan: s.plan, score: s.score, pts: s.plan.reduce((t, g) => t + g.pts - 4 * g.hits, 0),
      moves: s.plan.reduce((t, g) => t + g.in.length, 0), hits: s.plan.reduce((t, g) => t + g.hits, 0), ft: s.ft, bank: s.bank });
    beam.sort((a, b) => b.score - a.score);
    const seen = new Set(), plans = [];
    for (const s of beam) { const f = s.plan[0], k = f.out.join() + '>' + f.in.join(); if (!seen.has(k)) { seen.add(k); plans.push(fin(s)); } }
    const idle = beam.find(s => s.plan.every(g => !g.out.length));
    return { plans: plans.slice(0, 4), hold: fin(idle) };
  },
};
if (typeof module !== 'undefined') module.exports = Planner;
