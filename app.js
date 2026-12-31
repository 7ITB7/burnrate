/* Burn Rate app. Reads the live paper sim through a read-only feed; everything else runs in this browser. */
(function () {
  "use strict";
  const FEED = "https://cvvxeuloxmtttuvmispl.supabase.co/functions/v1/dash";
  const E = window.BREngine, AI = window.BRAI, LW = window.LightweightCharts;
  // Rule history. Older versions are fixed; newer ones are read from the strategy note ("v6 (Dec 18 4:30 PM ET ...").
  const HISTORY = [
    { v: 3, start: "2026-12-05T22:26:00Z", p: { max_bars: 15, stop_atr3: 1.2, reward_risk: 2, min_target_cost_mult: 2.5 } },
    { v: 4, start: "2026-12-06T21:35:00Z", p: { max_bars: 15, stop_atr3: 1.2, reward_risk: 2, min_target_cost_mult: 6 } },
    { v: 5, start: "2026-12-09T21:30:00Z", p: { max_bars: 30, stop_atr3: 1.2, reward_risk: 2, min_target_cost_mult: 6 } },
  ];
  const NOTE_SAFE = "Nothing here changes the live sim. Rule changes only happen in the 4:30 PM daily review, after you OK them.";

  const S = { feed: null, bars: null, barsP: null, lastOk: 0, eqHours: 0, tradeFilter: "all", rwBasis: "v5", charts: {} };
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (v, d = 2) => (v < 0 ? "-" : "") + "$" + Math.abs(+v || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const signed = (v, d = 2) => (v > 0 ? "+" : v < 0 ? "-" : "") + "$" + Math.abs(+v || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const pct = (v, d = 0) => (100 * (+v || 0)).toFixed(d) + "%";
  const cls = (v) => (v > 0 ? "up" : v < 0 ? "down" : "");
  const sec = (iso) => Math.floor(new Date(iso).getTime() / 1000);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function ago(iso) {
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 60) return "just now"; if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago"; return Math.floor(s / 86400) + "d ago";
  }
  const when = (iso) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const shortDay = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  function toast(t) { const el = $("#toast"); el.textContent = t; el.classList.add("on"); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove("on"), 2200); }
  async function copy(text) { try { await navigator.clipboard.writeText(text); toast("Copied"); } catch (e) { toast("Couldn't copy. Press and hold to select it."); } }

  /* ---------- data ---------- */
  async function loadFeed() {
    try {
      const r = await fetch(FEED, { cache: "no-store" });
      if (!r.ok) throw new Error(r.status);
      S.feed = await r.json(); S.lastOk = Date.now();
      renderAll();
    } catch (e) { setLive(); if (!S.feed) $("#bbox").innerHTML = `<span class="chip loss">offline</span><div>Couldn't reach the sim's feed. I'll keep trying every minute.</div>`; }
  }
  function loadBars() {
    if (!S.barsP) S.barsP = fetch(FEED + "?candles=14").then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then((rows) => (S.bars = E.toBars(rows))).catch((e) => { S.barsP = null; throw e; });
    return S.barsP;
  }
  function setLive() {
    const el = $("#live"), t = $("#liveTxt");
    const run = S.feed && S.feed.state && S.feed.state.last_run;
    const age = run ? (Date.now() - new Date(run).getTime()) / 60000 : Infinity;
    el.classList.toggle("stale", age > 5 && age < 60); el.classList.toggle("off", age >= 60);
    t.textContent = !S.feed ? "Connecting" : age > 60 ? "Sim stopped" : age > 5 ? "Sim quiet " + Math.round(age) + "m" : "Live · paper";
  }
  function equity() {
    const f = S.feed, a = f.account; let eq = +a.cash;
    const px = +f.state.last_price;
    for (const p of f.positions || []) eq += (p.side === "long" ? px - p.entry : p.entry - px) * p.size;
    return eq;
  }
  const fundedTotal = () => 10000 + (+S.feed.account.top_ups || 0);
  const trades = () => S.feed.trades || [];
  function timeline() {
    const out = HISTORY.map((x) => Object.assign({}, x)), st = (S.feed && S.feed.strategy) || {};
    const nowMs = new Date((S.feed && S.feed.now) || Date.now()).getTime(), months = "JanFebMarAprMayJunJulAugSepOctNovDec";
    const re = /v(\d+) \((\w{3}) (\d{1,2}) (\d{1,2}):(\d{2}) ([AP]M) ET/g; let m;
    while ((m = re.exec(st.note || ""))) {
      const v = +m[1], mo = months.indexOf(m[2]) / 3; if (out.some((x) => x.v === v) || mo % 1 || mo < 0) continue;
      const h = (+m[4] % 12) + (m[6] === "PM" ? 12 : 0), off = mo >= 3 && mo <= 9 ? 4 : 5;
      let yr = new Date(nowMs).getUTCFullYear(), d = Date.UTC(yr, mo, +m[3], h + off, +m[5]);
      if (d > nowMs) d = Date.UTC(yr - 1, mo, +m[3], h + off, +m[5]);
      out.push({ v, start: new Date(d).toISOString().replace(".000", ""), p: null });
    }
    out.sort((a, b) => a.v - b.v);
    const cur = out.find((x) => x.v === +st.version) || out[out.length - 1];
    if (st.params) cur.p = Object.assign({}, E.DEFAULT_PARAMS, st.params);
    for (let i = 0; i < out.length; i++) if (!out[i].p) out[i].p = Object.assign({}, i ? out[i - 1].p : E.DEFAULT_PARAMS);
    return out;
  }
  const curRules = () => { const tl = timeline(), v = +((S.feed && S.feed.strategy && S.feed.strategy.version) || 0); return tl.find((x) => x.v === v) || tl[tl.length - 1]; };
  const rulesAt = (iso) => { const tl = timeline(); let r = tl[0]; for (const x of tl) if (x.start <= iso) r = x; return r; };
  const curStart = () => curRules().start;
  const curTrades = () => trades().filter((t) => t.opened_at >= curStart());

  /* ---------- cockpit ---------- */
  function renderCockpit() {
    const f = S.feed, a = f.account, eq = equity(), total = fundedTotal();
    const [ei, ec] = Math.abs(eq).toFixed(2).split(".");
    $("#eq").innerHTML = `<small>${eq < 0 ? "-" : ""}$</small>${(+ei).toLocaleString("en-US")}<small style="vertical-align:0">.${ec}</small>`;
    const chg = eq - total;
    $("#eqChg").innerHTML = `<span class="${cls(chg)}">${signed(chg)} (${(100 * chg / total).toFixed(2)}%)</span> <span class="muted">since ${shortDay(f.started_at)} · ${money(total, 0)} start</span>`;
    const fees = trades().reduce((s, t) => s + +t.fees, 0);
    const tradingLoss = Math.max(0, -a.realized_pnl), tok = +a.token_costs;
    const w = (v) => Math.max(0, Math.min(100, (100 * v) / total));
    const bar = $("#fuelBar");
    bar.querySelector(".left").style.width = w(eq) + "%";
    const lost = bar.querySelector(".lost"); lost.style.left = w(eq) + "%"; lost.style.width = w(tradingLoss) + "%";
    const tk = bar.querySelector(".tok"); tk.style.left = w(eq + tradingLoss) + "%"; tk.style.width = Math.max(tok > 0 ? 0.6 : 0, w(tok)) + "%";
    bar.setAttribute("aria-label", `${pct(eq / total)} of the fuel left`);
    $("#fuelLegend").innerHTML =
      `<span><i style="background:var(--mint)"></i>Left <b>${money(eq, 0)}</b></span>` +
      `<span><i style="background:var(--ember)"></i>Trading <b>${signed(a.realized_pnl, 0)}</b></span>` +
      `<span><i style="background:var(--amber)"></i>AI thinking <b>${money(tok)}</b></span>`;
    const n = trades().length, wins = trades().filter((t) => t.pnl > 0).length;
    const days = (Date.now() - new Date(f.started_at)) / 864e5;
    const grossLoss = trades().filter((t) => t.pnl < 0).reduce((s, t) => s - t.pnl, 0);
    $("#stats").innerHTML = [
      ["Trades", `${wins}<span class="muted">/${n}</span>`, `${pct(n ? wins / n : 0)} won`],
      ["Fees paid", money(fees, 0), grossLoss ? `${pct(fees / grossLoss)} of all losses` : "simulated taker fees"],
      ["AI bill", money(tok), `${money(tok / Math.max(1, days))} a day`],
      ["Alive", `${Math.floor(days)}<span class="muted">d</span>`, `skipped ${(+f.state.skipped_signals || 0).toLocaleString()} setups`],
    ].map(([l, v, s]) => `<div><div class="lbl plain">${l}</div><div class="v">${v}</div><div class="s">${s}</div></div>`).join("");

    const th = (f.thoughts || [])[0];
    if (th) $("#bbox").innerHTML = `<span class="chip ${esc(th.verdict)}">${esc(th.verdict)}</span><div>${esc(th.text)}<div class="when">${ago(th.at)} · ETH ${money(f.state.last_price)}${f.state.halted ? ' · <span class="down">halted for the day</span>' : ""}</div></div>`;

    const p = (f.positions || [])[0];
    $("#posBlock").hidden = !p;
    if (p) {
      const px = +f.state.last_price, u = (p.side === "long" ? px - p.entry : p.entry - px) * p.size;
      $("#pos").innerHTML = `<div class="row"><span class="chip ${p.side === "long" ? "win" : "loss"}">${esc(p.side)}</span><span class="num">${(+p.size).toFixed(3)} ETH @ ${money(p.entry)}</span><span class="sp"></span><span class="num ${cls(u)}">${signed(u)}</span></div>
        <div class="when" style="margin-top:8px">Stop ${money(p.stop)} · target ${money(p.tp)} · opened ${ago(p.opened_at)}</div>`;
    }
    drawEquity();
    renderRunwayTeaser();
    renderFeed();
  }

  function lwBase(el, extra) {
    return LW.createChart(el, Object.assign({
      autoSize: true,
      layout: { background: { type: "solid", color: "transparent" }, textColor: "#8c8a85", fontFamily: "Martian, ui-monospace, monospace", fontSize: 10, attributionLogo: false },
      grid: { vertLines: { color: "rgba(255,255,255,.035)" }, horzLines: { color: "rgba(255,255,255,.035)" } },
      rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
      crosshair: { vertLine: { color: "rgba(255,255,255,.25)", labelBackgroundColor: "#24282d" }, horzLine: { color: "rgba(255,255,255,.25)", labelBackgroundColor: "#24282d" } },
      handleScroll: { vertTouchDrag: false }, localization: { priceFormatter: (v) => "$" + v.toLocaleString("en-US", { maximumFractionDigits: 2 }) },
    }, extra || {}));
  }
  const tz = -new Date().getTimezoneOffset() * 60; // show charts in local time
  function drawEquity() {
    if (!LW) return;
    if (!S.charts.eq) {
      const c = lwBase($("#eqChart"));
      const s = c.addSeries(LW.AreaSeries, { lineColor: "#ff6a3d", topColor: "rgba(255,106,61,.26)", bottomColor: "rgba(255,106,61,0)", lineWidth: 2, priceLineVisible: false });
      s.createPriceLine({ price: fundedTotal(), color: "rgba(236,232,225,.3)", lineStyle: 2, lineWidth: 1, title: "start", axisLabelVisible: false });
      S.charts.eq = { c, s };
    }
    const cut = S.eqHours ? Date.now() / 1000 - S.eqHours * 3600 : 0;
    const raw = (S.feed.snaps || []).filter((p) => p[0] >= cut);
    const span = raw.length ? raw[raw.length - 1][0] - raw[0][0] : 0, step = Math.max(60, span / 500);
    const pts = []; let last = -Infinity;
    raw.forEach(([t, v], i) => { if (t - last < step && i < raw.length - 1) return; const tt = Math.floor(t) + tz; if (pts.length && tt <= pts[pts.length - 1].time) return; pts.push({ time: tt, value: +v }); last = t; });
    S.charts.eq.s.setData(pts); S.charts.eq.c.timeScale().fitContent();
  }

  function renderFeed() {
    const f = S.feed, items = [];
    for (const r of f.reports || []) items.push({ at: r.at, k: "4-hour report", c: "note", text: r.headline });
    for (const j of f.journal || []) items.push({ at: j.at, k: j.kind === "good" ? "worked" : j.kind === "bad" ? "didn't work" : "note", c: j.kind === "good" ? "good" : j.kind === "bad" ? "bad" : "note", text: j.entry });
    for (const v of f.versions || []) items.push({ at: v.at, k: "rule change", c: "note", text: v.summary });
    items.sort((a, b) => (a.at < b.at ? 1 : -1));
    const all = S.feedAll ? items : items.slice(0, 8);
    $("#feed").innerHTML = all.map((i) => `<div class="feed-item"><div class="row"><span class="k ${i.c}">${esc(i.k)}</span><span class="sp"></span><span class="when" style="margin:0">${when(i.at)}</span></div><p>${esc(i.text)}</p></div>`).join("")
      + (items.length > 8 && !S.feedAll ? `<button class="link" id="feedMore">Show all ${items.length}</button>` : "")
      + (f.idea_stages ? `<div class="feed-item"><span class="k note">side income ideas</span><p>${Object.entries(f.idea_stages).map(([k, v]) => `${v} ${esc(k)}`).join(" · ")}. Ideas stay private; only the count shows here.</p></div>` : "");
    const m = $("#feedMore"); if (m) m.onclick = () => { S.feedAll = true; renderFeed(); };
  }

  /* ---------- runway ---------- */
  function runwayModel(basis) {
    const f = S.feed, now = f.now || new Date().toISOString();
    const start = basis === "v5" ? curStart() : f.started_at;
    const list = basis === "v5" ? curTrades() : trades();
    const days = E.dailyPnl(list, start, now);
    const alive = Math.max(1, (Date.now() - new Date(f.started_at)) / 864e5);
    const burn = +f.account.token_costs / alive;
    const rw = E.runway(days, { balance: equity(), burnPerDay: burn, days: 90, paths: 2000, seed: 42 });
    return Object.assign(rw, { days, burn, start });
  }
  function renderRunwayTeaser() {
    const m = runwayModel("v5");
    const t = $("#runwayTeaserTxt");
    if (m.days.length < 3) { t.textContent = "Not enough full days under the current rules yet."; return; }
    const s90 = m.survive[90];
    t.innerHTML = m.meanPerDay < 0
      ? `Burning about <b class="down num">${money(-m.meanPerDay, 0)}</b> a day. At that pace it reaches $0 in <b class="num">${m.straightLineDays}</b> days; <b class="num">${pct(s90)}</b> of simulated runs survive 90 days.`
      : `Gaining about <b class="up num">${money(m.meanPerDay, 0)}</b> a day after AI costs; <b class="num">${pct(s90)}</b> of simulated runs survive 90 days.`;
  }
  function renderRunway() {
    const m = runwayModel(S.rwBasis);
    $$("#rwBasis button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.b === S.rwBasis));
    const odd = (d) => { const v = m.survive[d]; const c = v >= 0.8 ? "up" : v >= 0.5 ? "warn" : "down"; return `<div class="odds"><div class="lbl plain">${d} days</div><div class="v ${c}">${pct(v)}</div><div class="s">still flying</div></div>`; };
    $("#rwOdds").innerHTML = odd(30) + odd(60) + odd(90);
    drawFan(m.fan);
    const best = Math.max(...m.days), worst = Math.min(...m.days);
    $("#rwFacts").innerHTML = m.days.length < 3 ? `<p class="note">Only ${m.days.length} full day(s) under this basis so far, so these odds are shaky.</p>` :
      `<div class="facts">
        <div>Days sampled</div><div class="num">${m.days.length} (since ${shortDay(m.start)})</div>
        <div>Average day, after AI cost</div><div class="num ${cls(m.meanPerDay)}">${signed(m.meanPerDay)}</div>
        <div>Best day</div><div class="num up">${signed(best)}</div>
        <div>Worst day</div><div class="num down">${signed(worst)}</div>
        <div>AI cost per day</div><div class="num warn">${money(m.burn)}</div>
        <div>Straight-line days to $0</div><div class="num">${m.straightLineDays ?? "never at this pace"}</div>
        <div>Typical day it hits $0</div><div class="num">${m.medianDeath ? "day " + m.medianDeath : "after day 90"}</div>
      </div><p class="note" style="margin-top:12px">Assumes future days look like past ones. Quiet days with no trades count as $0.</p>`;
  }
  function drawFan(fan) {
    const svg = $("#rwFan"), W = 340, H = 220, L = 6, R = 40, T = 10, B = 22;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const max = Math.max(fundedTotal(), ...fan.map((p) => p.p90)) * 1.05;
    const x = (d) => L + (d / (fan.length - 1)) * (W - L - R), y = (v) => T + (1 - v / max) * (H - T - B);
    const band = fan.map((p) => `${x(p.d)},${y(p.p90)}`).join(" ") + " " + fan.slice().reverse().map((p) => `${x(p.d)},${y(p.p10)}`).join(" ");
    const mid = fan.map((p, i) => `${i ? "L" : "M"}${x(p.d)},${y(p.p50)}`).join("");
    let g = "";
    for (const v of [0.25, 0.5, 0.75, 1].map((k) => k * max / 1.05)) g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="rgba(255,255,255,.05)"/><text x="${W - R + 4}" y="${y(v) + 3}">${(v / 1000).toFixed(1)}k</text>`;
    for (const d of [0, 30, 60, 90]) g += `<text x="${x(d)}" y="${H - 6}" text-anchor="${d ? "middle" : "start"}">${d ? "day " + d : "today"}</text>`;
    svg.innerHTML = g + `<polygon points="${band}" fill="rgba(242,179,61,.18)"/><path d="${mid}" fill="none" stroke="#f2b33d" stroke-width="2"/>
      <line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="#ff6a3d" stroke-dasharray="3 3"/><text x="${W - R + 4}" y="${y(0) + 3}" fill="#ff6a3d">$0</text>`;
  }

  /* ---------- tape ---------- */
  async function renderTape() {
    renderTrades();
    if (!LW) return;
    let bars;
    try { bars = await loadBars(); } catch (e) { $("#tapeChart").innerHTML = '<p class="note" style="padding:20px">Couldn\'t load candles right now.</p>'; return; }
    if (!S.charts.tape) {
      const c = lwBase($("#tapeChart"));
      const s = c.addSeries(LW.CandlestickSeries, { upColor: "#5bd6a0", downColor: "#ff6a3d", borderVisible: false, wickUpColor: "rgba(91,214,160,.7)", wickDownColor: "rgba(255,106,61,.7)" });
      S.charts.tape = { c, s, m: LW.createSeriesMarkers(s, []) };
    }
    const T = S.charts.tape;
    T.s.setData(bars.map((b) => ({ time: b.ts + tz, open: b.o, high: b.h, low: b.l, close: b.c })));
    const first = bars.length ? bars[0].ts : 0, mk = [];
    for (const t of trades().slice().reverse()) {
      const o = sec(t.opened_at), c = sec(t.closed_at); if (o < first) continue;
      mk.push({ time: Math.floor(o / 60) * 60 + tz, position: t.side === "long" ? "belowBar" : "aboveBar", shape: t.side === "long" ? "arrowUp" : "arrowDown", color: "#8fb6ff", size: 1 });
      mk.push({ time: Math.floor((c - 60) / 60) * 60 + tz, position: "inBar", shape: "circle", color: t.pnl > 0 ? "#5bd6a0" : "#ff6a3d", size: 0.6 });
    }
    mk.sort((a, b) => a.time - b.time); T.m.setMarkers(mk);
    T.c.timeScale().setVisibleLogicalRange({ from: bars.length - 360, to: bars.length + 4 });
  }
  function renderTrades() {
    const list = trades().filter((t) => S.tradeFilter === "all" || (S.tradeFilter === "win" ? t.pnl > 0 : t.pnl <= 0));
    $$("#tradeFilter button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.f === S.tradeFilter));
    const why = { stop: "hit stop", take_profit: "hit target", time_stop: "ran out of time", end_of_data: "closed" };
    $("#trades").innerHTML = list.length ? list.map((t) => {
      const mins = Math.round((sec(t.closed_at) - sec(t.opened_at)) / 60);
      return `<button class="trade" data-id="${t.id}"><span class="side ${t.side}">${t.side === "long" ? "L" : "S"}</span>
        <span><span class="t1">${t.side === "long" ? "Long" : "Short"} · ${why[t.exit_reason] || esc(t.exit_reason)}</span><br><span class="t2">${when(t.opened_at)} · ${mins}m · #${t.id}</span></span>
        <span class="pnl ${cls(t.pnl)}">${signed(t.pnl)}<small>fees ${money(t.fees)}</small></span></button>`;
    }).join("") : '<p class="note" style="padding:14px 0">No trades here yet.</p>';
  }

  /* ---------- autopsy ---------- */
  function realMaxBars(t) { return rulesAt(t.opened_at).p.max_bars; }
  async function openAutopsy(id) {
    const t = trades().find((x) => String(x.id) === String(id)); if (!t) return;
    const sh = $("#autopsy");
    const held = Math.round((sec(t.closed_at) - sec(t.opened_at)) / 60);
    const gross = +t.pnl + +t.fees;
    sh.innerHTML = `<div class="grab"></div><div class="head"><h3>Trade #${t.id} autopsy</h3><button class="icon-btn" data-close aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      <div class="row"><span class="chip ${t.side === "long" ? "win" : "loss"}">${t.side}</span><span class="num muted" style="font-size:12px">${when(t.opened_at)} · held ${held}m</span><span class="sp"></span><span class="num ${cls(t.pnl)}" style="font-size:20px;font-weight:700">${signed(t.pnl)}</span></div>
      <div class="stats" style="margin-top:12px">
        <div><div class="lbl plain">Entry → exit</div><div class="v" style="font-size:15px">${money(t.entry)} → ${money(t.exit)}</div><div class="s">${(+t.size).toFixed(3)} ETH</div></div>
        <div><div class="lbl plain">Before fees</div><div class="v ${cls(gross)}" style="font-size:15px">${signed(gross)}</div><div class="s">fees ${money(t.fees)}</div></div></div>
      <div class="card" style="margin-top:10px;padding:8px 8px 4px"><div class="chart" id="apChart"></div></div>
      <div class="block"><div class="lbl">Why it entered</div><p class="note" style="margin-top:8px">${esc(t.entry_reason)}</p></div>
      <div class="block"><div class="lbl">What-ifs on the same candles</div><div id="apCf"><p class="note" style="margin-top:8px"><span class="spin"></span> Replaying…</p></div></div>
      <div class="block"><div class="lbl">Verdict</div><div id="apRead" style="margin-top:10px"></div></div>`;
    openSheet(sh);
    let bars; try { bars = await loadBars(); } catch (e) { $("#apCf").innerHTML = '<p class="err">Couldn\'t load candles right now.</p>'; return; }
    const stopDist = E.stopFromReason(t) || Math.abs(t.entry - t.exit);
    const base = { opened_at: sec(t.opened_at), side: t.side, entry: +t.entry, size: +t.size, stopDist };
    const mb = realMaxBars(t);
    const variants = [
      ["Same rules, replayed", { stopMult: 1, rr: 2, maxBars: mb }, true],
      ["Stop 50% wider", { stopMult: 1.5, rr: 2 / 1.5, maxBars: mb }],
      ["Stop 25% tighter", { stopMult: 0.75, rr: 2 / 0.75, maxBars: mb }],
      ["Target 1.5R", { stopMult: 1, rr: 1.5, maxBars: mb }],
      ["Target 3R", { stopMult: 1, rr: 3, maxBars: mb }],
      ["Hold up to 15 min", { stopMult: 1, rr: 2, maxBars: 15 }],
      ["Hold up to 60 min", { stopMult: 1, rr: 2, maxBars: 60 }],
    ];
    const res = variants.map(([n, v, real]) => ({ n, v, real, o: E.pathOutcome(bars, base, v) }));
    const ok = res.filter((r) => r.o && r.o.pnl !== null);
    if (!ok.length) { $("#apCf").innerHTML = `<p class="note" style="margin-top:8px">The candles for this trade are older than two weeks, so I can't replay it.</p>`; renderRead(t, null, [], stopDist); return; }
    const W = { stop: "stop", take_profit: "target", time_stop: "time", "not enough candles": "—" };
    $("#apCf").innerHTML = `<table class="cf"><tr class="real"><td>What really happened</td><td>${W[t.exit_reason] || ""}</td><td class="${cls(t.pnl)}">${signed(t.pnl)}</td></tr>` +
      res.map((r) => `<tr><td>${r.n}</td><td class="muted">${r.o && r.o.pnl !== null ? W[r.o.why] + " · " + r.o.minutes + "m" : "—"}</td><td class="${r.o && r.o.pnl !== null ? cls(r.o.pnl) : ""}">${r.o && r.o.pnl !== null ? signed(r.o.pnl) : "—"}</td></tr>`).join("") + "</table>" +
      `<p class="note" style="margin-top:8px">Wider and tighter stops keep the same dollar target. Same fees, slippage and size as the real trade.</p>`;
    // mini chart around the trade
    if (LW) {
      const o = sec(t.opened_at), c = sec(t.closed_at);
      const win = bars.filter((b) => b.ts >= o - 45 * 60 && b.ts <= c + 30 * 60);
      const ch = lwBase($("#apChart"), { handleScroll: false, handleScale: false });
      const s = ch.addSeries(LW.CandlestickSeries, { upColor: "#5bd6a0", downColor: "#ff6a3d", borderVisible: false, wickUpColor: "#5bd6a0", wickDownColor: "#ff6a3d", priceLineVisible: false, lastValueVisible: false });
      s.setData(win.map((b) => ({ time: b.ts + tz, open: b.o, high: b.h, low: b.l, close: b.c })));
      const long = t.side === "long", stopPx = long ? t.entry - stopDist : +t.entry + stopDist, tpPx = long ? +t.entry + 2 * stopDist : t.entry - 2 * stopDist;
      s.createPriceLine({ price: +t.entry, color: "#8fb6ff", lineWidth: 1, lineStyle: 0, title: "entry" });
      s.createPriceLine({ price: stopPx, color: "#ff6a3d", lineWidth: 1, lineStyle: 2, title: "stop" });
      s.createPriceLine({ price: tpPx, color: "#5bd6a0", lineWidth: 1, lineStyle: 2, title: "target" });
      LW.createSeriesMarkers(s, [
        { time: Math.floor(o / 60) * 60 + tz, position: long ? "belowBar" : "aboveBar", shape: long ? "arrowUp" : "arrowDown", color: "#8fb6ff", text: "in" },
        { time: Math.floor((c - 60) / 60) * 60 + tz, position: "aboveBar", shape: "circle", color: t.pnl > 0 ? "#5bd6a0" : "#ff6a3d", text: "out" },
      ].sort((a, b) => a.time - b.time));
      ch.timeScale().fitContent();
      sh._chart = ch;
    }
    renderRead(t, res[0].o, res, stopDist);
  }
  function plainRead(t, real, res, stopDist) {
    const out = [];
    const held = Math.round((sec(t.closed_at) - sec(t.opened_at)) / 60);
    if (real) {
      const mfe = real.mfeR, mae = real.maeR;
      if (t.exit_reason === "stop" && mfe >= 1) out.push(`It was ${mfe.toFixed(1)}R in profit before it turned into a full stop.`);
      else if (t.exit_reason === "stop") out.push(`It went against the trade almost at once: never more than ${mfe.toFixed(1)}R in its favor.`);
      else if (t.exit_reason === "time_stop") out.push(`It ran out of time after ${held} minutes. Best point was ${mfe.toFixed(1)}R in its favor, worst ${mae.toFixed(1)}R against.`);
      else if (t.exit_reason === "take_profit") out.push(`It reached the 2R target in ${held} minutes, after dipping ${mae.toFixed(1)}R against.`);
    }
    const gross = +t.pnl + +t.fees;
    if (t.fees > Math.abs(gross)) out.push(`Fees (${money(t.fees)}) were bigger than the price move itself (${signed(gross)}).`);
    else out.push(`Fees took ${money(t.fees)}, ${pct(t.fees / (stopDist * t.size))} of the risk on this trade.`);
    const alt = res.slice(1).filter((r) => r.o && r.o.pnl !== null).sort((a, b) => b.o.pnl - a.o.pnl)[0];
    if (alt && alt.o.pnl > +t.pnl + 1) out.push(`Best what-if: “${alt.n}” would have made ${signed(alt.o.pnl)}.`);
    else if (alt) out.push(`None of the what-ifs would have done much better.`);
    return out;
  }
  function renderRead(t, real, res, stopDist) {
    const box = $("#apRead"); const lines = plainRead(t, real, res, stopDist);
    box.innerHTML = `<div class="card tight">${lines.map((l) => `<p style="margin:0 0 6px">${esc(l)}</p>`).join("")}</div>
      <div class="ai-box" style="margin-top:10px" id="apAi"><div class="lbl plain">Coach's read · AI</div>
        <p class="note" style="margin-top:8px">The AI reads the trade, its rules and every what-if above, then says whether the loss came from the rules, the market, the fees or bad timing, and what to change.</p>
        <button class="btn small" id="apAsk">${AI.hasKey() ? "Get the coach's read" : "Add your AI key to use this"}</button></div>`;
    $("#apAsk").onclick = () => (AI.hasKey() ? askCoach(t, real, res, stopDist) : openSettings());
    // show a cached answer without spending anything
    const cached = coachPrompt(t, real, res, stopDist);
    AI.ask(Object.assign({ peek: true }, cached)).then((r) => { if (r.cached) showCoach(r); }).catch(() => {});
  }
  function coachPrompt(t, real, res, stopDist) {
    const sys = `You are a blunt trading coach doing a post-mortem on ONE paper trade made by a rule-based ETH scalper (1-minute candles, 1x, simulated fees 0.045% per side plus 0.02% slippage). Use only the numbers given; never invent prices. Answer in plain English for someone with no trading background. Return JSON only: {"cause":"rules"|"market"|"fees"|"timing","headline":"max 12 words","story":"2-3 short sentences on what happened","lesson":"1 sentence","rule_change":"one concrete change to max_bars, stop_atr3, reward_risk or min_target_cost_mult, or 'none'"}`;
    const user = JSON.stringify({
      trade: { id: t.id, side: t.side, opened_at: t.opened_at, minutes_held: Math.round((sec(t.closed_at) - sec(t.opened_at)) / 60), entry: +(+t.entry).toFixed(2), exit: +(+t.exit).toFixed(2), size_eth: +(+t.size).toFixed(3), pnl: +(+t.pnl).toFixed(2), fees: +(+t.fees).toFixed(2), exit_reason: t.exit_reason, entry_reason: t.entry_reason, stop_distance_usd: +stopDist.toFixed(2) },
      rules_at_the_time: { max_minutes: realMaxBars(t), stop: "1.2x 3-minute ATR or 2x round-trip cost", target: "2x stop", fee_gate: `target must be >= ${rulesAt(t.opened_at).p.min_target_cost_mult}x round-trip cost`, rules_version: rulesAt(t.opened_at).v },
      excursion: real ? { best_R_in_favor: +real.mfeR.toFixed(2), worst_R_against: +real.maeR.toFixed(2) } : "unknown",
      what_ifs: res.filter((r) => r.o && r.o.pnl !== null).map((r) => ({ variant: r.n, result: r.o.why, minutes: r.o.minutes, pnl: +r.o.pnl.toFixed(2) })),
    });
    return { system: sys, user, json: true, maxTokens: 700, cacheId: "coach-" + t.id };
  }
  async function askCoach(t, real, res, stopDist) {
    const b = $("#apAsk"); b.disabled = true; b.innerHTML = '<span class="spin"></span> Thinking';
    try { showCoach(await AI.ask(coachPrompt(t, real, res, stopDist))); }
    catch (e) { b.disabled = false; b.textContent = "Try again"; $("#apAi").insertAdjacentHTML("beforeend", `<p class="err">${esc(e.message)}</p>`); }
  }
  function showCoach(r) {
    const d = r.data || {}; const box = $("#apAi"); if (!box) return;
    const cause = { rules: "The rules", market: "The market", fees: "The fees", timing: "Bad timing" }[d.cause] || "Mixed";
    box.innerHTML = `<div class="lbl plain">Coach's read · AI</div><div class="h">${esc(d.headline || "")}</div>
      <span class="stamp ${d.cause === "fees" ? "warn" : d.cause === "market" ? "muted" : "down"}">Blame: ${esc(cause)}</span>
      <p style="margin-top:12px">${esc(d.story || r.text || "")}</p>${d.lesson ? `<p class="note"><b style="color:var(--tx)">Lesson:</b> ${esc(d.lesson)}</p>` : ""}
      ${d.rule_change && d.rule_change !== "none" ? `<p class="note"><b style="color:var(--tx)">Try:</b> ${esc(d.rule_change)}</p>` : ""}
      <div class="meta">${esc(r.model || "")} · ${r.cached ? "saved answer, no charge" : "cost " + money(r.cost, 4)}</div>`;
  }

  /* ---------- replay lab ---------- */
  let draft = Object.assign({}, E.DEFAULT_PARAMS);
  function liveParams() { return Object.assign({}, E.DEFAULT_PARAMS, (S.feed && S.feed.strategy && S.feed.strategy.params) || {}); }
  function startEquity(iso) {
    const t = sec(iso); let best = null;
    for (const [ts, v] of (S.feed && S.feed.snaps) || []) { if (ts <= t) best = v; else break; }
    return best || 10000;
  }
  function renderSliders() {
    const live = liveParams();
    $("#sliders").innerHTML = Object.entries(E.PARAM_RANGES).map(([k, r]) => `<div class="ctl"><div class="row"><span class="name">${esc(r.label)}</span><span class="sp"></span><span class="was">live ${live[k]}</span><span class="val" id="val-${k}">${draft[k]}</span></div>
      <input type="range" min="${r.min}" max="${r.max}" step="${r.step}" value="${draft[k]}" data-k="${k}" aria-label="${esc(r.label)}"></div>`).join("") +
      `<p class="note" style="margin:8px 0 0">${esc(NOTE_SAFE)}</p>`;
    $$("#sliders input").forEach((i) => (i.oninput = () => { draft[i.dataset.k] = +i.value; $("#val-" + i.dataset.k).textContent = i.value; }));
  }
  async function enterReplay() {
    if (!$("#sliders").innerHTML) { draft = liveParams(); renderSliders(); }
    let bars; try { bars = await loadBars(); } catch (e) { $("#calib").innerHTML = '<p class="err">Couldn\'t load candles right now. Pull to refresh or try again in a minute.</p>'; return; }
    $("#runReplay").disabled = false;
    if (S.calibDone) return;
    await sleep(30);
    const cr = curRules(), fromS = Math.max(sec(cr.start), bars[Math.min(bars.length - 1, 240)].ts), fromIso = new Date(fromS * 1000).toISOString();
    const real = curTrades().filter((t) => t.opened_at >= fromIso);
    const r = E.replay(bars, { params: liveParams(), equity: startEquity(fromIso), from: fromS });
    const cal = E.calibrate(r.trades, real);
    S.calibDone = true;
    const realNet = real.reduce((s, t) => s + +t.pnl, 0);
    const since = fromS > sec(cr.start) ? `since ${shortDay(fromIso)}, the oldest candles I keep` : `since rules v${cr.v} began on ${shortDay(cr.start)}`;
    $("#calib").innerHTML = `<div class="lbl">Does the replay match reality?</div><p style="margin:10px 0 4px">${real.length ? `<b class="num">${cal.matched}</b> of the <b class="num">${cal.real}</b> real trades ${since} show up in the replay at the same minute and side.` : `No real trades ${since} to compare with yet.`}</p>
      <p class="note">Replay: ${r.stats.n} trades, ${signed(r.stats.net)}. Real: ${real.length} trades, ${signed(realNet)}. Small gaps come from minutes the live runner missed and from candle data that was patched later.</p>`;
  }
  async function runReplay() {
    const bars = await loadBars(); const b = $("#runReplay"); b.disabled = true; b.innerHTML = '<span class="spin"></span>'; await sleep(20);
    const from = Math.max(sec(curStart()), bars[Math.min(bars.length - 1, 240)].ts), eq0 = startEquity(new Date(from * 1000).toISOString());
    const base = E.replay(bars, { params: liveParams(), equity: eq0, from }), alt = E.replay(bars, { params: draft, equity: eq0, from });
    b.disabled = false; b.textContent = "Replay";
    const A = base.stats, B = alt.stats;
    const row = (n, a, bb, f, better) => `<div>${n}</div><div class="num muted">${f(a)}</div><div class="num ${better === undefined ? "" : better ? "up" : "down"}">${f(bb)}</div>`;
    const out = $("#replayOut"); out.hidden = false;
    out.innerHTML = `<div class="lbl">Since ${shortDay(from * 1000)} · rules v${curRules().v} vs your version</div>
      <svg class="eqc" id="eqc" style="margin-top:10px"></svg>
      <div class="legend"><span><i style="background:var(--dim)"></i>Live rules</span><span><i style="background:var(--amber)"></i>Your version</span></div>
      <div class="compare" style="margin-top:12px"><div>&nbsp;</div><div>Live</div><div>Yours</div>
      ${row("Net P&L", A.net, B.net, signed, B.net > A.net)}${row("Trades", A.n, B.n, (v) => v)}${row("Won", A.winRate, B.winRate, (v) => pct(v), B.winRate > A.winRate)}
      ${row("Fees", A.fees, B.fees, (v) => money(v, 0), B.fees < A.fees)}${row("Worst drop", A.maxDD, B.maxDD, (v) => pct(v, 1), B.maxDD < A.maxDD)}
      <div>Stops / targets / time</div><div class="num muted">${A.stops}/${A.targets}/${A.timeStops}</div><div class="num">${B.stops}/${B.targets}/${B.timeStops}</div>
      </div><p class="note" style="margin-top:12px">${B.net > A.net ? "Better on these two weeks. That alone doesn't prove it works going forward: the Board tab tests changes on a week the idea never saw." : "Not better than the live rules on these candles."}</p>
      <button class="btn small" id="copyDraft" style="margin-top:4px">Copy as a note for the 4:30 review</button>`;
    drawCompare($("#eqc"), base.equity, alt.equity);
    $("#copyDraft").onclick = () => copy(`Burn Rate replay test: ${Object.entries(draft).map(([k, v]) => `${k} ${v}`).join(", ")} (live: ${Object.entries(liveParams()).map(([k, v]) => `${k} ${v}`).join(", ")}). Since ${shortDay(from * 1000)}: ${B.n} trades, ${signed(B.net)} vs live ${signed(A.net)}. Please consider this in the daily review.`);
  }
  function drawCompare(svg, a, b) {
    const W = 340, H = 170, P = 8; svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const all = a.concat(b); if (!all.length) return;
    const t0 = Math.min(...all.map((p) => p[0])), t1 = Math.max(...all.map((p) => p[0]));
    const lo = Math.min(...all.map((p) => p[1])), hi = Math.max(...all.map((p) => p[1])), span = hi - lo || 1;
    const x = (t) => P + ((t - t0) / (t1 - t0 || 1)) * (W - 2 * P), y = (v) => P + (1 - (v - lo) / span) * (H - 2 * P);
    const path = (pts) => pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
    svg.innerHTML = `<path d="${path(a)}" fill="none" stroke="#5d5c59" stroke-width="1.6"/><path d="${path(b)}" fill="none" stroke="#f2b33d" stroke-width="2"/>`;
  }

  /* ---------- board meeting ---------- */
  function splitWindow(bars) {
    const start = bars[Math.min(bars.length - 1, 240)].ts, end = bars[bars.length - 1].ts, mid = Math.floor((start + end) / 2 / 60) * 60;
    return { start, mid, end };
  }
  function testParams(bars, w, params) {
    const p1 = E.replay(bars, { params, equity: 10000, from: w.start, to: w.mid - 60 }).stats;
    const p2 = E.replay(bars, { params, equity: 10000, from: w.mid, to: w.end }).stats;
    return { practice: p1, exam: p2 };
  }
  function gradeOf(r, base) {
    const pb = r.practice.net > base.practice.net, eb = r.exam.net > base.exam.net;
    return pb && eb ? { k: "pass", t: "Passed both", c: "up" } : pb && !eb ? { k: "overfit", t: "Fooled by the past", c: "warn" } : !pb && eb ? { k: "lucky", t: "Exam only", c: "warn" } : { k: "fail", t: "Failed", c: "down" };
  }
  async function enterBoard() {
    const intro = $("#boardIntro");
    if (S.boardReady) return;
    intro.innerHTML = '<p class="note"><span class="spin"></span> Loading two weeks of candles…</p>';
    let bars; try { bars = await loadBars(); } catch (e) { intro.innerHTML = '<p class="err">Couldn\'t load candles right now.</p>'; return; }
    S.boardReady = true;
    const w = splitWindow(bars); S.win = w;
    await sleep(20);
    S.baseRes = testParams(bars, w, liveParams());
    const B = S.baseRes;
    intro.innerHTML = `<div class="lbl">Live rules on the two test weeks</div>
      <div class="verdict" style="margin-top:10px"><div>Practice · ${shortDay(w.start * 1000)}–${shortDay(w.mid * 1000)}<b class="${cls(B.practice.net)}">${signed(B.practice.net)}</b>${B.practice.n} trade${B.practice.n === 1 ? "" : "s"}</div>
      <div>Exam · ${shortDay(w.mid * 1000)}–${shortDay(w.end * 1000)}<b class="${cls(B.exam.net)}">${signed(B.exam.net)}</b>${B.exam.n} trade${B.exam.n === 1 ? "" : "s"}</div></div>${B.practice.n + B.exam.n < 30 ? `<p class="note warn" style="margin-top:10px">Only ${B.practice.n + B.exam.n} trades across both weeks, so any winner here could easily be luck.</p>` : ""}
      <p class="note" style="margin-top:10px">Each week starts fresh at $10,000 so they compare fairly. The board only sees the practice week. ${esc(NOTE_SAFE)}</p>
      <div class="row" style="gap:8px;margin-top:6px;flex-wrap:wrap">
        <button class="btn primary" id="callMeeting" style="flex:1">${AI.hasKey() ? "Call the meeting" : "Add your AI key to call the meeting"}</button>
        <button class="btn" id="freeSweep" style="flex:1">Free rule sweep</button></div>`;
    $("#callMeeting").onclick = () => (AI.hasKey() ? callMeeting(S.met) : openSettings());
    $("#freeSweep").onclick = freeSweep;
  }
  function realSummary() {
    const list = curTrades(), by = (r) => list.filter((t) => t.exit_reason === r);
    const sum = (a) => +a.reduce((s, t) => s + +t.pnl, 0).toFixed(2);
    return { trades: list.length, net: sum(list), fees: +list.reduce((s, t) => s + +t.fees, 0).toFixed(2), stops: { n: by("stop").length, pnl: sum(by("stop")) }, targets: { n: by("take_profit").length, pnl: sum(by("take_profit")) }, time_stops: { n: by("time_stop").length, pnl: sum(by("time_stop")) } };
  }
  async function callMeeting(fresh) {
    const out = $("#boardOut"), btn = $("#callMeeting");
    btn.disabled = true; btn.innerHTML = '<span class="spin"></span> The board is talking';
    const live = liveParams(), B = S.baseRes;
    const sys = `You run a board meeting for "Burn Rate", a paper-money ETH scalping bot that must pay for its own AI costs. Three members each propose exactly ONE change to ONE rule. Members: "risk" (Risk Officer, protects the balance), "quant" (Quant, follows the numbers), "skeptic" (Skeptic, distrusts recent luck and over-fitting). Proposals must differ from each other and from the current value, and stay inside the allowed ranges. Each pitch is one or two plain-English sentences that a non-trader understands, with a testable reason. Return JSON only: {"members":[{"role":"risk","name":"a short first name","param":"<key>","value":<number>,"pitch":"..."}, ...3 items]}`;
    const user = JSON.stringify({
      current_rules: live,
      allowed: Object.fromEntries(Object.entries(E.PARAM_RANGES).map(([k, r]) => [k, { min: r.min, max: r.max, step: r.step, meaning: r.label }])),
      how_it_trades: "Enters when 1m, 3m and 5m trends agree and price resumes after one counter candle; stop = stop_atr3 x 3-min ATR (at least 2x round-trip cost); target = reward_risk x stop; skips setups where target < min_target_cost_mult x round-trip cost; exits at max_bars minutes if neither hit. Round-trip cost about 0.13%.",
      practice_week_results_with_current_rules: B.practice,
      real_results_since_rules_began: realSummary(),
      recent_notes: (S.feed.journal || []).slice(0, 4).map((j) => j.entry),
    });
    let r;
    try { r = await AI.ask({ system: sys, user, json: true, maxTokens: 900, temperature: 0.7, cacheId: "board-" + new Date().toISOString().slice(0, 10), fresh: !!fresh }); }
    catch (e) { btn.disabled = false; btn.textContent = "Try again"; out.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
    const ms = ((r.data && r.data.members) || []).filter((m) => E.PARAM_RANGES[m.param]).slice(0, 3);
    if (!ms.length) { btn.disabled = false; btn.textContent = "Try again"; out.innerHTML = `<p class="err">The board's answer didn't name a valid rule. Try again.</p>`; return; }
    btn.innerHTML = '<span class="spin"></span> Testing each pitch';
    const bars = await loadBars(); const tested = [];
    for (const m of ms) {
      const params = Object.assign({}, live, { [m.param]: +m.value }); const p = E.clampParams(params); m.value = p[m.param];
      await sleep(10); const res = testParams(bars, S.win, p); tested.push({ m, res, g: gradeOf(res, B) });
    }
    const roleName = { risk: "Risk officer", quant: "Quant", skeptic: "Skeptic" };
    out.innerHTML = `<div class="card block"><div class="lbl">The pitches, tested</div>${tested.map(({ m, res, g }) => `
      <div class="member"><div class="avatar ${esc(m.role)}">${esc((m.name || m.role || "?").slice(0, 2).toUpperCase())}</div><div>
        <div><span class="who">${esc(m.name || "")}</span><span class="role">${esc(roleName[m.role] || m.role)}</span></div>
        <div class="say">${esc(m.pitch)}</div>
        <div class="row" style="margin-bottom:8px"><span class="pill">${esc(E.PARAM_RANGES[m.param].label)}: ${live[m.param]} → <b>${m.value}</b></span><span class="sp"></span><span class="stamp ${g.c}">${g.t}</span></div>
        <div class="verdict"><div>Practice<b class="${cls(res.practice.net)}">${signed(res.practice.net)}</b>vs ${signed(B.practice.net)}</div><div>Exam<b class="${cls(res.exam.net)}">${signed(res.exam.net)}</b>vs ${signed(B.exam.net)}</div></div>
      </div></div>`).join("")}</div><div class="card block" id="chair"><div class="lbl">The chair</div><p class="note" style="margin-top:8px"><span class="spin"></span> Writing the motion…</p></div>`;
    btn.disabled = false; btn.textContent = "Call a new meeting"; S.met = true;
    try {
      const c = await AI.ask({
        system: `You chair the Burn Rate board. You see three rule-change pitches and how each did on a practice week and on a later exam week it was not designed on. Recommend at most ONE change, and only if it beat the current rules on the exam week; otherwise recommend keeping the rules. Be plain and short. Return JSON only: {"decision":"adopt"|"keep","param":"<key or null>","value":<number or null>,"motion":"<=70 words, written as a note to paste into the daily review, mentioning the test numbers"}`,
        user: JSON.stringify({ current_rules: live, baseline: { practice: B.practice.net.toFixed(2), exam: B.exam.net.toFixed(2) }, pitches: tested.map(({ m, res }) => ({ who: m.role, param: m.param, value: m.value, pitch: m.pitch, practice_net: +res.practice.net.toFixed(2), exam_net: +res.exam.net.toFixed(2), exam_trades: res.exam.n, exam_max_drop: +(100 * res.exam.maxDD).toFixed(1) + "%" })) }),
        json: true, maxTokens: 500, cacheId: "chair",
      });
      const d = c.data || {};
      $("#chair").innerHTML = `<div class="member" style="padding-top:0"><div class="avatar chair">CH</div><div><div><span class="who">The chair</span><span class="role">${d.decision === "adopt" ? "recommends a change" : "recommends no change"}</span></div>
        <div class="motion">${esc(d.motion || c.text)}</div><div class="row" style="margin-top:10px"><button class="btn small" id="copyMotion">Copy the motion</button><span class="sp"></span><span class="when">${esc(c.model || "")} · ${c.cached ? "saved" : money(c.cost, 4)}</span></div>
        <p class="note" style="margin-top:10px">Paste it to me in Claude Duet before 4:30 PM and the daily review will weigh it. ${esc(NOTE_SAFE)}</p></div></div>`;
      $("#copyMotion").onclick = () => copy("Burn Rate board motion: " + (d.motion || c.text));
    } catch (e) { $("#chair").innerHTML = `<div class="lbl">The chair</div><p class="err">${esc(e.message)}</p>`; }
  }
  async function freeSweep() {
    const out = $("#boardOut"), btn = $("#freeSweep"); btn.disabled = true;
    const bars = await loadBars(), live = liveParams(), B = S.baseRes, rows = [];
    const steps = { max_bars: [-15, -10, -5, 10, 20, 30], stop_atr3: [-0.4, -0.2, 0.2, 0.4, 0.8, 1.2], reward_risk: [-0.8, -0.5, -0.3, 0.5, 1, 1.5], min_target_cost_mult: [-3, -2, -1, 1, 2, 3] };
    const jobs = []; for (const [k, ds] of Object.entries(steps)) for (const d of ds) { const v = E.clampParams(Object.assign({}, live, { [k]: +(live[k] + d).toFixed(2) }))[k]; if (v !== live[k] && !jobs.some((j) => j.k === k && j.v === v)) jobs.push({ k, v }); }
    let i = 0;
    for (const j of jobs) { btn.innerHTML = `<span class="spin"></span> ${++i}/${jobs.length}`; await sleep(0); const res = testParams(bars, S.win, Object.assign({}, live, { [j.k]: j.v })); rows.push({ ...j, res, g: gradeOf(res, B) }); }
    rows.sort((a, b) => (b.g.k === "pass") - (a.g.k === "pass") || b.res.exam.net - a.res.exam.net);
    btn.disabled = false; btn.textContent = "Run the sweep again";
    const passed = rows.filter((r) => r.g.k === "pass").length;
    out.innerHTML = `<div class="card block"><div class="lbl">Free sweep · ${rows.length} one-rule changes</div>
      <p style="margin:10px 0">${passed ? `<b class="up">${passed}</b> beat the live rules on both weeks.` : "None beat the live rules on both weeks."} Sorted by the exam week.</p>
      <table class="lb"><tr><th>Change</th><th>Practice</th><th>Exam</th></tr>${rows.slice(0, 10).map((r) => `<tr><td>${esc(E.PARAM_RANGES[r.k].label.replace(/ \(.*\)/, ""))} <span class="muted">${live[r.k]}→</span>${r.v}</td><td class="${cls(r.res.practice.net - B.practice.net)}">${signed(r.res.practice.net, 0)}</td><td class="${cls(r.res.exam.net - B.exam.net)}">${signed(r.res.exam.net, 0)}</td></tr>`).join("")}</table>
      <p class="note" style="margin-top:10px">Live rules: practice ${signed(B.practice.net, 0)}, exam ${signed(B.exam.net, 0)}. Green means better than the live rules on that week. A change that only wins the practice week was probably luck.</p></div>`;
  }

  /* ---------- settings ---------- */
  function openSettings() {
    const sh = $("#settings"), cap = AI.cap(), sp = AI.spent();
    sh.innerHTML = `<div class="grab"></div><div class="head"><h3>Settings</h3><button class="icon-btn" data-close aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      <div class="lbl">AI</div>
      <p class="note" style="margin-top:8px">The coach and the board run on your own OpenRouter key. It stays in this browser and only goes to openrouter.ai. Everything else on this page works without it.</p>
      <label class="field"><span>OpenRouter key</span><input id="sKey" type="password" autocomplete="off" spellcheck="false" placeholder="sk-or-…" value="${AI.hasKey() ? "••••••••••••" : ""}"></label>
      <label class="field"><span>Model</span><select id="sModel"><option value="${esc(AI.model())}">${esc(AI.model())}</option></select></label>
      <button class="link" id="sLoad">Load the current model list</button>
      <label class="field"><span>Monthly spending cap (USD)</span><input id="sCap" type="number" min="0.1" step="0.5" value="${cap}"></label>
      <div class="row"><span class="note">Spent this month</span><span class="sp"></span><span class="num">${money(sp, 4)} of ${money(cap)}</span></div>
      <div class="meter"><i style="width:${Math.min(100, (100 * sp) / cap)}%"></i></div>
      <div class="row" style="gap:8px;margin-top:16px"><button class="btn primary" id="sSave" style="flex:1">Save</button><button class="btn" id="sForget">Remove key</button></div>
      <button class="link" id="sCache" style="margin-top:10px">Clear saved AI answers</button>
      <div class="lbl block">About</div>
      <p class="note" style="margin-top:8px">Burn Rate is a paper-money experiment: an AI trades a pretend $10,000 of ETH and pays for its own thinking. If the balance reaches $0, the run ends. No real trades are ever placed and no real money moves. The old dashboard still lives in your Claude artifact "Burn Rate live".</p>`;
    openSheet(sh);
    $("#sLoad").onclick = async () => {
      const sel = $("#sModel"), cur = AI.model(); $("#sLoad").textContent = "Loading…";
      try { const ms = await AI.models(); sel.innerHTML = ms.map((m) => `<option value="${esc(m.id)}" ${m.id === cur ? "selected" : ""}>${esc(m.name)} · $${m.inPerM.toFixed(2)}/$${m.outPerM.toFixed(2)} per M</option>`).join(""); if (!ms.some((m) => m.id === cur)) sel.insertAdjacentHTML("afterbegin", `<option value="${esc(cur)}" selected>${esc(cur)}</option>`); $("#sLoad").textContent = `${ms.length} models loaded, cheapest first`; }
      catch (e) { $("#sLoad").textContent = "Couldn't load the list. Try again."; }
    };
    $("#sSave").onclick = () => { const k = $("#sKey").value.trim(); if (k && !/^•+$/.test(k)) AI.setKey(k); AI.setModel($("#sModel").value); AI.setCap($("#sCap").value); toast("Saved"); closeSheets(); refreshAiButtons(); };
    $("#sForget").onclick = () => { AI.setKey(""); $("#sKey").value = ""; toast("Key removed"); refreshAiButtons(); };
    $("#sCache").onclick = () => { AI.clearCache(); toast("Saved answers cleared"); };
  }
  function refreshAiButtons() { S.boardReady = false; if (location.hash === "#board") enterBoard(); }

  /* ---------- sheets & nav ---------- */
  function openSheet(sh) { closeSheets(true); $("#scrim").classList.add("on"); sh.classList.add("on"); sh.scrollTop = 0; document.body.style.overflow = "hidden"; const c = sh.querySelector("[data-close]"); if (c) c.focus(); }
  function closeSheets(keep) {
    $$(".sheet.on").forEach((s) => { s.classList.remove("on"); if (s._chart) { try { s._chart.remove(); } catch (e) {} s._chart = null; } });
    if (!keep) { $("#scrim").classList.remove("on"); document.body.style.overflow = ""; }
  }
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-close]") || e.target.id === "scrim") return closeSheets();
    const tr = e.target.closest(".trade"); if (tr) return openAutopsy(tr.dataset.id);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheets(); });
  // swipe a sheet down to close it
  let y0 = null;
  document.addEventListener("touchstart", (e) => { const s = e.target.closest(".sheet"); y0 = s && s.scrollTop <= 0 ? e.touches[0].clientY : null; }, { passive: true });
  document.addEventListener("touchend", (e) => { if (y0 !== null && e.changedTouches[0].clientY - y0 > 110) closeSheets(); y0 = null; }, { passive: true });

  const VIEWS = ["cockpit", "tape", "runway", "replay", "board"];
  function go(v) {
    if (!VIEWS.includes(v)) v = "cockpit";
    $$(".view").forEach((s) => s.classList.toggle("on", s.id === "v-" + v));
    $$(".dock button").forEach((b) => (b.dataset.v === v ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
    window.scrollTo({ top: 0 });
    if (!S.feed) return;
    if (v === "tape") renderTape(); else if (v === "runway") renderRunway(); else if (v === "replay") enterReplay(); else if (v === "board") enterBoard();
  }
  $$(".dock button").forEach((b) => (b.onclick = () => { location.hash = b.dataset.v; }));
  window.addEventListener("hashchange", () => go(location.hash.slice(1)));
  $("#openSettings").onclick = openSettings;
  $("#runwayTeaser").onclick = () => (location.hash = "runway");
  $$("#eqRange button").forEach((b) => (b.onclick = () => { S.eqHours = +b.dataset.h; $$("#eqRange button").forEach((x) => x.setAttribute("aria-pressed", x === b)); drawEquity(); }));
  $$("#tradeFilter button").forEach((b) => (b.onclick = () => { S.tradeFilter = b.dataset.f; renderTrades(); }));
  $$("#rwBasis button").forEach((b) => (b.onclick = () => { S.rwBasis = b.dataset.b; renderRunway(); }));
  $("#runReplay").onclick = runReplay;
  $("#resetReplay").onclick = () => { draft = liveParams(); renderSliders(); $("#replayOut").hidden = true; };

  function renderAll() {
    setLive(); renderCockpit();
    const v = location.hash.slice(1);
    if (v === "tape") renderTrades(); else if (v === "runway") renderRunway();
    if (!renderAll.once) { renderAll.once = true; go(v); }
  }
  loadFeed();
  setInterval(() => { if (!document.hidden) loadFeed(); }, 60000);
  setInterval(setLive, 15000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - S.lastOk > 50000) loadFeed(); });
})();
