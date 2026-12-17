/* Burn Rate engine: pure math, no page code.
   - replay(): a line-by-line port of the live runner's v5 "1-3-5 confluence" rules, run over stored 1m candles.
   - pathOutcome(): what one trade would have done under other exits (autopsy counterfactuals).
   - runway(): Monte Carlo of the paper balance from its own daily results and token burn.
   Paper only. Nothing here can place a trade or move money. */
(function (root) {
  "use strict";

  // ---------- indicators (same formulas as supabase/functions/runner/index.ts) ----------
  function emaLast(vals, n) { const k = 2 / (n + 1); let e = vals[0]; for (let i = 1; i < vals.length; i++) e = vals[i] * k + e * (1 - k); return e; }
  function rsi(closes, n = 14) {
    let g = 0, l = 0;
    for (let i = closes.length - n; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
    return l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  function atr(c, n = 14) {
    let s = 0;
    for (let i = c.length - n; i < c.length; i++)
      s += Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
    return s / n;
  }

  // rows: [ts, open, high, low, close, volume] -> {ts,o,h,l,c,v}
  function toBars(rows) {
    return rows.map((r) => ({ ts: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] })).sort((a, b) => a.ts - b.ts);
  }

  // Rolling bucket builder: complete N-minute candles only (like the runner's aggregate()).
  function Agg(mins) { this.m = mins; this.span = mins * 60; this.done = []; this.cur = null; this.n = 0; }
  Agg.prototype.push = function (b) {
    const k = b.ts - (b.ts % this.span);
    if (!this.cur || this.cur.ts !== k) {
      this.cur = { ts: k, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }; this.n = 1;
    } else {
      this.cur.h = Math.max(this.cur.h, b.h); this.cur.l = Math.min(this.cur.l, b.l); this.cur.c = b.c; this.cur.v += b.v; this.n++;
    }
    if (this.n === this.m) { this.done.push(this.cur); this.cur = null; this.n = 0; }
  };

  // Incremental EMA keeps the replay fast (the runner recomputes from a 300-bar window; the difference is tiny).
  function Ema(n) { this.k = 2 / (n + 1); this.v = null; }
  Ema.prototype.next = function (x) { this.v = this.v === null ? x : x * this.k + this.v * (1 - this.k); return this.v; };

  const DEFAULT_RISK = { fee_per_side: 0.00045, slippage: 0.0002, risk_per_trade: 0.01, daily_loss_halt: 0.03 };
  const DEFAULT_PARAMS = { max_bars: 30, stop_atr3: 1.2, reward_risk: 2, min_target_cost_mult: 6 };
  const PARAM_RANGES = {
    max_bars: { min: 5, max: 90, step: 1, label: "Time stop (minutes)" },
    stop_atr3: { min: 0.5, max: 3, step: 0.1, label: "Stop size (x 3m ATR)" },
    reward_risk: { min: 0.8, max: 4, step: 0.1, label: "Target (x stop)" },
    min_target_cost_mult: { min: 1, max: 12, step: 0.5, label: "Fee gate (target vs cost)" },
  };
  function clampParams(p) {
    const out = Object.assign({}, DEFAULT_PARAMS);
    for (const k in PARAM_RANGES) {
      if (p && p[k] !== undefined && isFinite(+p[k])) out[k] = Math.min(PARAM_RANGES[k].max, Math.max(PARAM_RANGES[k].min, +p[k]));
    }
    return out;
  }

  /* replay(bars, opts)
     bars: {ts,o,h,l,c,v} 1m candles, oldest first (ts = candle open, seconds)
     opts: { params, risk, equity, from, to, warmup } (from/to in seconds; candles before `from` only warm up indicators)
     Returns { trades, equity:[[ts,eq]], stats, skipped } */
  function replay(bars, opts) {
    opts = opts || {};
    const P = clampParams(opts.params), R = Object.assign({}, DEFAULT_RISK, opts.risk || {});
    const FEE = +R.fee_per_side, SLIP = +R.slippage;
    const from = opts.from || 0, to = opts.to || Infinity;
    let cash = opts.equity || 10000;
    const a3 = new Agg(3), a5 = new Agg(5);
    const e9 = { 1: new Ema(9), 3: new Ema(9), 5: new Ema(9) }, e21 = { 1: new Ema(21), 3: new Ema(21), 5: new Ema(21) };
    const closes1 = [];
    let day = null, dayStartEq = cash, halted = false, pos = null, vwapDay = null, pv = 0, vv = 0;
    let last3 = 0, last5 = 0, s3 = null, s5 = null;
    const trades = [], curve = [], skips = { cost: 0, halted: 0 };

    function closePos(exit, at, why) {
      const gross = pos.side === "long" ? (exit - pos.entry) * pos.size : (pos.entry - exit) * pos.size;
      const fees = pos.entry_fee + exit * pos.size * FEE;
      const pnl = gross - fees;
      cash += gross - exit * pos.size * FEE; // entry fee was taken from cash at entry
      trades.push({ opened_at: pos.at, closed_at: at, side: pos.side, entry: pos.entry, exit, size: pos.size, stop: pos.stop, tp: pos.tp,
        stopDist: pos.stopDist, fees, pnl, exit_reason: why, sync: pos.sync, bars: Math.round((at - pos.at) / 60) });
      pos = null;
    }

    let lastI = bars.length - 1;
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      if (i > 0 && b.ts - bars[i - 1].ts > 600) { // data gap > 10 min: the runner would have missed runs; reset intraday state
        a3.cur = null; a3.n = 0; a5.cur = null; a5.n = 0;
      }
      a3.push(b); a5.push(b);
      closes1.push(b.c); if (closes1.length > 60) closes1.shift();
      e9[1].next(b.c); e21[1].next(b.c);
      if (a3.done.length > last3) { for (let j = last3; j < a3.done.length; j++) { e9[3].next(a3.done[j].c); e21[3].next(a3.done[j].c); } last3 = a3.done.length; }
      if (a5.done.length > last5) { for (let j = last5; j < a5.done.length; j++) { e9[5].next(a5.done[j].c); e21[5].next(a5.done[j].c); } last5 = a5.done.length; }
      if (a3.done.length > 400) { a3.done.splice(0, a3.done.length - 400); last3 = a3.done.length; }
      if (a5.done.length > 400) { a5.done.splice(0, a5.done.length - 400); last5 = a5.done.length; }

      const runAt = b.ts + 60; // the runner acts just after this candle closes
      const dayKey = Math.floor(runAt / 86400);
      // VWAP over today's (UTC day of the run) 1m candles up to this one
      if (vwapDay !== dayKey) { vwapDay = dayKey; pv = 0; vv = 0; }
      if (Math.floor(b.ts / 86400) === dayKey) { pv += ((b.h + b.l + b.c) / 3) * b.v; vv += b.v; }
      const vwap = vv > 0 ? pv / vv : b.c;
      if (b.ts < from - 0 || i < 60 || a3.done.length < 30 || a5.done.length < 30) continue;
      if (b.ts > to) { lastI = i - 1; break; }

      // 1) manage the open position with this candle
      if (pos) {
        if (b.ts >= pos.at) {
          const long = pos.side === "long";
          const hitStop = long ? b.l <= pos.stop : b.h >= pos.stop;
          const hitTp = long ? b.h >= pos.tp : b.l <= pos.tp;
          if (hitStop || hitTp) {
            const level = hitStop ? pos.stop : pos.tp;
            closePos(long ? level * (1 - SLIP) : level * (1 + SLIP), b.ts + 60, hitStop ? "stop" : "take_profit");
          }
        }
        if (pos && runAt - pos.at >= P.max_bars * 60) {
          closePos(pos.side === "long" ? b.c * (1 - SLIP) : b.c * (1 + SLIP), runAt, "time_stop");
        }
      }
      // 2) equity, daily halt
      const unreal = pos ? (pos.side === "long" ? (b.c - pos.entry) * pos.size : (pos.entry - b.c) * pos.size) : 0;
      const equity = cash + unreal;
      if (day !== dayKey) { day = dayKey; dayStartEq = equity; halted = false; }
      if (!halted && (dayStartEq - equity) / dayStartEq >= R.daily_loss_halt) halted = true;
      if (i % 15 === 0 || !curve.length) curve.push([runAt, +equity.toFixed(2)]);
      if (equity <= 0) break;

      // 3) entries
      if (pos) continue;
      const st = (k, close) => {
        const up = e9[k].v > e21[k].v && close > vwap, dn = e9[k].v < e21[k].v && close < vwap;
        return up ? 1 : dn ? -1 : 0;
      };
      const d1 = st(1, b.c), d3 = st(3, a3.done[a3.done.length - 1].c), d5 = st(5, a5.done[a5.done.length - 1].c);
      const aligned = d1 !== 0 && d1 === d3 && d3 === d5 ? d1 : 0;
      if (!aligned) continue;
      if (halted) { skips.halted++; continue; }
      const prev = bars[i - 1], prev2 = bars[i - 2];
      const counter = aligned > 0 ? (prev.c < prev.o || prev2.c < prev2.o) : (prev.c > prev.o || prev2.c > prev2.o);
      const resume = aligned > 0 ? b.c > b.o && b.c > prev.c : b.c < b.o && b.c < prev.c;
      const r1 = rsi(closes1);
      const rsiOk = aligned > 0 ? r1 > 45 && r1 < 78 : r1 < 55 && r1 > 22;
      if (!(counter && resume && rsiOk)) continue;
      const side = aligned > 0 ? "long" : "short";
      const entry = side === "long" ? b.c * (1 + SLIP) : b.c * (1 - SLIP);
      const cost = entry * (2 * FEE + 2 * SLIP);
      const at3 = atr(a3.done);
      const stopDist = Math.max(P.stop_atr3 * at3, 2 * cost);
      const tpDist = P.reward_risk * stopDist;
      if (tpDist < P.min_target_cost_mult * cost) { skips.cost++; continue; }
      let size = (equity * R.risk_per_trade) / (stopDist + cost);
      size = Math.min(size, Math.max(0, cash) / (entry * (1 + FEE)));
      if (size * entry < 10) continue;
      const fee = entry * size * FEE;
      cash -= fee;
      const minute = Math.floor(runAt / 60) % 60;
      pos = { at: runAt, side, entry, size, stopDist, entry_fee: fee, sync: minute % 15 === 0,
        stop: side === "long" ? entry - stopDist : entry + stopDist, tp: side === "long" ? entry + tpDist : entry - tpDist };
    }
    if (pos) { const b = bars[Math.max(0, lastI)]; closePos(pos.side === "long" ? b.c * (1 - SLIP) : b.c * (1 + SLIP), b.ts + 60, "end_of_data"); }
    if (bars.length) curve.push([bars[Math.max(0, lastI)].ts + 60, +cash.toFixed(2)]);
    return { trades, equity: curve, stats: stats(trades, opts.equity || 10000, cash), skipped: skips, params: P };
  }

  function stats(trades, start, end) {
    const n = trades.length, wins = trades.filter((t) => t.pnl > 0).length;
    const by = (r) => trades.filter((t) => t.exit_reason === r);
    const sum = (a, f) => a.reduce((s, t) => s + f(t), 0);
    let peak = start, eq = start, dd = 0;
    for (const t of trades) { eq += t.pnl; peak = Math.max(peak, eq); dd = Math.max(dd, (peak - eq) / peak); }
    return {
      n, wins, winRate: n ? wins / n : 0, net: sum(trades, (t) => t.pnl), fees: sum(trades, (t) => t.fees),
      end: end === undefined ? start + sum(trades, (t) => t.pnl) : end, maxDD: dd,
      stops: by("stop").length, targets: by("take_profit").length, timeStops: by("time_stop").length,
      avg: n ? sum(trades, (t) => t.pnl) / n : 0,
    };
  }

  // Compare replayed trades with the real ones: same side, entry within 2 minutes.
  function calibrate(replayed, real) {
    let hit = 0; const used = new Set();
    for (const r of real) {
      const ts = Math.floor(new Date(r.opened_at).getTime() / 1000);
      const m = replayed.findIndex((x, i) => !used.has(i) && x.side === r.side && Math.abs(x.opened_at - ts) <= 120);
      if (m >= 0) { used.add(m); hit++; }
    }
    return { real: real.length, matched: hit, extra: replayed.length - used.size };
  }

  /* pathOutcome(bars, t, variant): follow one trade from its entry under different exits.
     variant: { stopMult, rr, maxBars }  (stopMult scales the original stop distance)  */
  function pathOutcome(bars, t, v, risk) {
    const R = Object.assign({}, DEFAULT_RISK, risk || {});
    const at = typeof t.opened_at === "number" ? t.opened_at : Math.floor(new Date(t.opened_at).getTime() / 1000);
    const long = t.side === "long", entry = +t.entry, size = +t.size;
    const stopDist = (t.stopDist || Math.abs(+t.entry - (+t.stop || 0))) * (v.stopMult || 1);
    const tpDist = stopDist * (v.rr || 2);
    const stop = long ? entry - stopDist : entry + stopDist, tp = long ? entry + tpDist : entry - tpDist;
    const maxBars = v.maxBars || 30;
    let i = bars.findIndex((b) => b.ts >= at);
    if (i < 0) return null;
    let exit = null, why = "open", end = at, mfe = 0, mae = 0;
    for (; i < bars.length; i++) {
      const b = bars[i];
      mfe = Math.max(mfe, long ? b.h - entry : entry - b.l); mae = Math.max(mae, long ? entry - b.l : b.h - entry);
      const hitStop = long ? b.l <= stop : b.h >= stop, hitTp = long ? b.h >= tp : b.l <= tp;
      if (hitStop || hitTp) { const lv = hitStop ? stop : tp; exit = long ? lv * (1 - R.slippage) : lv * (1 + R.slippage); why = hitStop ? "stop" : "take_profit"; end = b.ts + 60; break; }
      if (b.ts + 60 - at >= maxBars * 60) { exit = long ? b.c * (1 - R.slippage) : b.c * (1 + R.slippage); why = "time_stop"; end = b.ts + 60; break; }
    }
    if (exit === null) return { why: "not enough candles", pnl: null };
    const fees = entry * size * R.fee_per_side + exit * size * R.fee_per_side;
    const pnl = (long ? exit - entry : entry - exit) * size - fees;
    return { why, exit, pnl, fees, minutes: Math.round((end - at) / 60), mfeR: mfe / stopDist, maeR: mae / stopDist };
  }

  // Excursion of a real trade (how far it went for and against us, in R), using its stop from the entry reason.
  function stopFromReason(t) { const m = /stop \$([\d.]+)/.exec(t.entry_reason || ""); return m ? +m[1] : null; }

  /* runway(): bootstrap whole days of results to simulate the balance forward.
     dayPnls: array of daily trading P&L (paper $), burnPerDay: average token cost per day. */
  function runway(dayPnls, opts) {
    opts = opts || {};
    const start = opts.balance, days = opts.days || 90, paths = opts.paths || 2000, burn = opts.burnPerDay || 0;
    let seed = opts.seed || 1234567;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const pool = dayPnls.length ? dayPnls : [0];
    const bands = []; for (let d = 0; d <= days; d++) bands.push([]);
    let dead = 0; const deathDays = [];
    for (let p = 0; p < paths; p++) {
      let b = start, died = false;
      bands[0].push(b);
      for (let d = 1; d <= days; d++) {
        if (!died) { b += pool[Math.floor(rnd() * pool.length)] - burn; if (b <= 0) { b = 0; died = true; dead++; deathDays.push(d); } }
        bands[d].push(b);
      }
    }
    const q = (a, x) => { const s = a.slice().sort((m, n) => m - n); return s[Math.min(s.length - 1, Math.floor(x * s.length))]; };
    const fan = bands.map((a, d) => ({ d, p10: q(a, 0.1), p50: q(a, 0.5), p90: q(a, 0.9) }));
    const alive = (d) => bands[d].filter((x) => x > 0).length / paths;
    deathDays.sort((a, b) => a - b);
    const mean = pool.reduce((s, x) => s + x, 0) / pool.length - burn;
    return { fan, survive: { 30: alive(Math.min(30, days)), 60: alive(Math.min(60, days)), 90: alive(days) },
      medianDeath: deathDays.length > paths / 2 ? deathDays[Math.floor(paths / 2)] : null, meanPerDay: mean,
      straightLineDays: mean < 0 ? Math.floor(start / -mean) : null };
  }

  // Daily P&L buckets (UTC days) between start and now, including quiet days as 0.
  function dailyPnl(trades, startIso, nowIso) {
    const s = Math.floor(new Date(startIso).getTime() / 86400000), e = Math.floor(new Date(nowIso).getTime() / 86400000);
    const m = new Map(); for (let d = s; d < e; d++) m.set(d, 0); // full days only
    for (const t of trades) { const d = Math.floor(new Date(t.closed_at).getTime() / 86400000); if (m.has(d)) m.set(d, m.get(d) + Number(t.pnl)); }
    return Array.from(m.values());
  }

  const api = { toBars, replay, stats, calibrate, pathOutcome, stopFromReason, runway, dailyPnl, clampParams, DEFAULT_PARAMS, DEFAULT_RISK, PARAM_RANGES, rsi, atr, emaLast };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.BREngine = api;
})(typeof window !== "undefined" ? window : globalThis);
