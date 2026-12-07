/**
 * IMVT live simulation view (canvas) + controls.
 *
 *   import { createSimView, createSimClock } from "./sim-view.js";
 *   const a = createSimView(elA, baselineScenario, geomA, { seed: 1, timing: resultsA.signal_timing, autoplay: true,
 *                                                          caption: "Baseline" });
 *   const b = createSimView(elB, proposedScenario, geomB, { timing: resultsB.signal_timing, linkedTo: a,
 *                                                          caption: "Proposed" });
 *
 * Returns { play, pause, toggle, setSpeed, reset(seed), setDemand(x), setTwoWheelerShare(f|null), setTheme(t),
 *           setHeat(bool), setCaption(str|false), onTick(fn), getStats(), destroy(), clock, get sim }.
 *
 * Options: { seed=1, timing=null, speed=1, autoplay=false, linkedTo=null, controls=true|false (default: true for the
 *            clock owner, false for linked views), theme="auto"|"light"|"dark", caption (string; default
 *            "<scenario name> . <n> veh/min"; false hides it), demand=1, twShare=null, heat=false, radius=58 (m shown) }
 *
 * LINKING TWO VIEWS (baseline vs proposed on one clock)
 *   Every view runs on a SimClock. A view created without `linkedTo` owns a clock (view.clock); passing
 *   `linkedTo: otherView` (or `linkedTo: someClock`) makes the new view join that clock. A clock owns ONE
 *   requestAnimationFrame loop and steps every attached sim with the same fixed dt (0.1 s), so the views stay in
 *   lock-step. play/pause/speed/reset(seed)/demand/two-wheeler share set on ANY attached view (or on the clock) apply to
 *   all of them: the demand slider drives both. Linked views get the same seed, so unchanged movements receive the
 *   same arrival stream (common random numbers). clock.onTick(fn) fires after every animation frame with the clock.
 *   Removing the owner with destroy() hands the loop to the remaining views; the loop stops when none are left.
 *
 *   createSimClock({ speed, seed, autoplay, demand, twShare }) -> { playing, speed, seed, demand, twShare, views,
 *      play(), pause(), setSpeed(x), reset(seed), setDemand(x), setTwoWheelerShare(f), onTick(fn)->off }
 */
import { createSim, VEHICLE_TYPES, laneMarkingAlpha } from "./sim.js";
import * as DR from "./draw-roads.js";
import { roadPalette, makeTransform, drawRoads, drawDeck, hasDecks, drawSignals as drawSignalsShared, drawVehicles, drawHeat as drawHeatShared, rrect, chipSpot, vehicleLod } from "./draw-roads.js";

const DT = 0.1;

const CSS = `
.simv{--bg:#0f141b;--panel:#161c25;--ink:#e6eaf0;--mut:#8b96a5;--line:#2a3340;--acc:#4c8dff;--stage:#0b0f14;
  font:12px/1.35 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden;position:relative}
.simv.simv-light{--bg:#f4f6fa;--panel:#ffffff;--ink:#1c2430;--mut:#667085;--line:#d5dbe4;--acc:#2563eb;--stage:#e9edf3}
.simv-stage{background:var(--stage);position:relative;line-height:0}
.simv canvas.simv-main{width:100%;display:block}
.simv-metrics{display:grid;grid-template-columns:repeat(5,1fr);gap:6px;padding:8px 10px 4px;background:var(--panel)}
.simv-tile{border:1px solid var(--line);border-radius:7px;padding:4px 8px;background:var(--bg);min-width:0}
.simv-tile .k{font-size:9px;letter-spacing:.08em;text-transform:uppercase;color:var(--acc);font-weight:700}
.simv-tile .v{font-size:16px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap}
.simv-tile .v small{font-size:10px;font-weight:500;color:var(--mut);margin-left:3px}
.simv-tile canvas{width:100%;height:22px;display:block}
.simv-controls{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;padding:6px 10px 8px;background:var(--panel);border-top:1px solid var(--line)}
.simv-controls button{font:inherit;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:6px;padding:3px 9px;cursor:pointer}
.simv-controls button:hover{border-color:var(--acc)}
.simv-controls button.on{background:var(--acc);border-color:var(--acc);color:#fff}
.simv-controls label{display:flex;align-items:center;gap:6px;color:var(--mut)}
.simv-controls label b{color:var(--ink);font-weight:600;min-width:34px;font-variant-numeric:tabular-nums}
.simv-controls input[type=range]{width:96px;accent-color:var(--acc)}
.simv-controls input[type=number]{width:52px;font:inherit;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:6px;padding:2px 4px}
.simv-legend{display:flex;flex-wrap:wrap;gap:4px 12px;padding:2px 10px 8px;color:var(--mut);font-size:11px;background:var(--panel)}
.simv-legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:4px;vertical-align:-1px}
@media (max-width:520px){.simv-metrics{grid-template-columns:repeat(2,1fr)}}
`;

function injectCss() {
  if (typeof document === "undefined" || document.getElementById("imvt-simv-css")) return;
  const st = document.createElement("style");
  st.id = "imvt-simv-css"; st.textContent = CSS;
  document.head.appendChild(st);
}

/* ------------------------------------ clock ------------------------------------ */
export function createSimClock({ speed = 1, seed = 1, autoplay = false, demand = 1, twShare = null } = {}) {
  const clock = {
    playing: false, speed, seed, demand, twShare, views: new Set(), ticks: new Set(),
    _raf: 0, _last: 0, _acc: 0,
    play() { if (clock.playing) return; clock.playing = true; clock._last = 0; clock._kick(); clock._notify(); },
    pause() { clock.playing = false; if (clock._raf) cancelAnimationFrame(clock._raf); clock._raf = 0; clock._notify(); },
    setSpeed(x) { clock.speed = x; clock._notify(); },
    setDemand(x) { clock.demand = x; for (const v of clock.views) v._applyParams(); clock._notify(); },
    setTwoWheelerShare(f) { clock.twShare = f; for (const v of clock.views) v._applyParams(); clock._notify(); },
    reset(s) { if (s != null) clock.seed = s; clock._acc = 0; for (const v of clock.views) v._rebuild(); clock._notify(); },
    onTick(fn) { clock.ticks.add(fn); return () => clock.ticks.delete(fn); },
    _notify() { for (const v of clock.views) v._syncControls(); },
    _kick() {
      if (clock._raf || !clock.playing || typeof requestAnimationFrame === "undefined") return;
      clock._raf = requestAnimationFrame(clock._frame);
    },
    _frame: (now) => {
      clock._raf = 0;
      if (!clock.playing) return;
      if (typeof document !== "undefined" && document.hidden) { clock._last = 0; clock._kick(); return; }
      const dtReal = clock._last ? Math.min(0.1, (now - clock._last) / 1000) : 0;
      clock._last = now;
      clock._acc += dtReal * clock.speed;
      const t0 = performance.now();
      while (clock._acc >= DT) {
        for (const v of clock.views) v.sim.step(DT);
        clock._acc -= DT;
        if (performance.now() - t0 > 14) { clock._acc = Math.min(clock._acc, DT); break; } // never fall into a spiral
      }
      for (const v of clock.views) v._draw();
      for (const fn of clock.ticks) fn(clock);
      clock._kick();
    },
  };
  clock.autoplay = autoplay;
  return clock;
}

/* ------------------------------------ view ------------------------------------ */
export function createSimView(container, scenario, geometry, opts = {}) {
  injectCss();
  const o = { seed: 1, timing: null, speed: 1, autoplay: false, linkedTo: null, theme: "auto", demand: 1, twShare: null, heat: false, radius: 58, ...opts };
  const linked = !!o.linkedTo;
  const clock = linked ? (o.linkedTo.clock || o.linkedTo) : createSimClock({ speed: o.speed, seed: o.seed, autoplay: o.autoplay, demand: o.demand, twShare: o.twShare });
  const showControls = o.controls != null ? !!o.controls : !linked;

  let themeSetting = o.theme, heat = !!o.heat, caption = o.caption;
  const mq = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: dark)") : null;
  const isDark = () => (themeSetting === "auto" ? (mq ? mq.matches : true) : themeSetting === "dark");

  /* DOM */
  const root = document.createElement("div");
  root.className = "simv";
  root.innerHTML = `
    <div class="simv-stage"><canvas class="simv-main"></canvas></div>
    <div class="simv-metrics">
      <div class="simv-tile"><div class="k">Throughput</div><div class="v" data-m="tp">0<small>veh/min</small></div></div>
      <div class="simv-tile"><div class="k">Queue</div><div class="v" data-m="q">0<small>veh</small></div></div>
      <div class="simv-tile"><div class="k">Avg delay</div><div class="v" data-m="d">0<small>s</small></div></div>
      <div class="simv-tile"><div class="k">Vehicles</div><div class="v" data-m="veh">0<small>on screen \u00b7 0 waiting to enter</small></div></div>
      <div class="simv-tile"><div class="k">Last 60 s</div><canvas data-m="spark" width="120" height="44"></canvas></div>
    </div>
    ${showControls ? `<div class="simv-controls">
      <button data-a="play" title="Play / pause">Pause</button>
      <span data-a="speeds">${[1, 2, 5, 10].map((x) => `<button data-speed="${x}">${x}x</button>`).join(" ")}</span>
      <button data-a="reset">Reset</button>
      <label>Seed <input type="number" data-a="seed" min="1" step="1"></label>
      <label>Demand <input type="range" data-a="demand" min="0.25" max="2" step="0.05"><b data-l="demand"></b></label>
      <label>Two-wheelers <input type="range" data-a="tw" min="0" max="80" step="1"><b data-l="tw"></b></label>
      <label>Speed <input type="range" data-a="speed" min="0.5" max="10" step="0.5"><b data-l="speed"></b></label>
      <label><input type="checkbox" data-a="heat"> Heat</label>
      <button data-a="theme" title="Toggle light / dark">Theme</button>
    </div>` : ""}
    <div class="simv-legend">${[["two_wheeler", "2-wheeler"], ["auto", "Auto"], ["car", "Car"], ["taxi", "Taxi"], ["bus", "Bus"], ["truck", "Truck"], ["bicycle", "Bicycle"]]
      .map(([k, n]) => `<span><i style="background:${VEHICLE_TYPES[k].color}"></i>${n}</span>`).join("")}<span><i style="background:#ef4444"></i>Jammed</span></div>`;
  container.appendChild(root);
  const canvas = root.querySelector("canvas.simv-main");
  const ctx = canvas.getContext("2d");
  const spark = root.querySelector('canvas[data-m="spark"]');
  const q = (s) => root.querySelector(s);

  /* view window */
  const b = geometry.bounds || { minX: -60, maxX: 60, minY: -60, maxY: 60 };
  const R = Math.min(o.radius, Math.max(b.maxX - b.minX, b.maxY - b.minY) / 2);
  const wx0 = Math.max(b.minX, -R), wx1 = Math.min(b.maxX, R), wy0 = Math.max(b.minY, -R), wy1 = Math.min(b.maxY, R);
  const wcx = (wx0 + wx1) / 2, wcy = (wy0 + wy1) / 2, wW = wx1 - wx0, wH = wy1 - wy0;
  let W = 0, H = 0, dpr = 1, scale = 1;
  let layer = null, deckLayer = null; // static background caches
  let sim = null;
  let lastFrameDraw = 0;
  const state = { frameMs: 0, lod: false };   // level of detail: plain rectangles when frames are slow or there are > 800 vehicles

  const colours = () => roadPalette(isDark() ? "dark" : "light");

  function setupSize() {
    const cw = Math.max(240, canvas.parentElement.clientWidth || container.clientWidth || 600);
    dpr = Math.min(2, (typeof devicePixelRatio !== "undefined" && devicePixelRatio) || 1);
    const aspect = Math.min(1.1, Math.max(0.6, wH / wW));
    W = Math.round(cw); H = Math.round(cw * aspect);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    canvas.style.height = H + "px";
    scale = Math.min(W / wW, H / wH);
    layer = null; deckLayer = null;
  }
  const toX = (x) => W / 2 + (x - wcx) * scale;
  const toY = (y) => H / 2 - (y - wcy) * scale;

  /* ---- static layers (shared drawing in draw-roads.js) ---- */
  function newCanvas() { const off = document.createElement("canvas"); off.width = canvas.width; off.height = canvas.height; return off; }
  const frameTf = () => makeTransform({ width: canvas.width, height: canvas.height, dpr, scale: scale * dpr, cx: wcx, cy: wcy });
  function buildLayer() {
    const off = newCanvas();
    drawRoads(off.getContext("2d"), geometry, frameTf(), { palette: colours(), laneMarkingAlpha: laneMarkingAlpha(scenario.lane_discipline ?? 1) });
    if (hasObjects() && typeof DR.drawObjects === "function") DR.drawObjects(off.getContext("2d"), geometry, scenario, { tf: frameTf(), palette: colours(), layer: "static" });
    return off;
  }
  const hasObjects = () => Array.isArray(scenario.objects) && scenario.objects.length > 0;
  function buildDeckLayer() {
    if (!hasDecks(geometry)) return null;
    const off = newCanvas();
    drawDeck(off.getContext("2d"), geometry, frameTf(), { palette: colours() });
    return off;
  }


  let hudSt = null, hudAt = -1;
  function drawHud(c, cl) {
    const lv = sim.live();
    if (!hudSt || sim.time - hudAt > 0.5 || sim.time < hudAt) { hudSt = sim.stats(); hudAt = sim.time; }
    const st = { ...hudSt, time: sim.time, perApproach: lv.perApproach };
    c.save();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.font = "600 12px system-ui,Segoe UI,sans-serif"; c.textBaseline = "middle";
    // caption
    if (caption !== false) {
      const txt = typeof caption === "string" ? `${caption} · ${Math.round(st.throughput_vpm)} veh/min`
        : `${scenario.name || "Scenario"} · ${Math.round(st.throughput_vpm)} veh/min`;
      const w = c.measureText(txt).width + 18;
      c.fillStyle = cl.hudBg; rrect(c, 8, 8, w, 24, 6); c.fill();
      c.fillStyle = cl.text; c.fillText(txt, 17, 20.5);
    }
    // clock + phase (top right)
    const m = Math.floor(st.time / 60), s = Math.floor(st.time % 60);
    let right = `${m}:${String(s).padStart(2, "0")}  ${clock.speed}x`;
    const pi = sim.phaseInfo && sim.phaseInfo();
    if (pi) right += `  · phase ${pi.index + 1}/${(scenario.control.phases || []).length}`;
    c.textAlign = "right";
    const w2 = c.measureText(right).width + 18;
    c.fillStyle = cl.hudBg; rrect(c, W - 8 - w2, 8, w2, 24, 6); c.fill();
    c.fillStyle = cl.text; c.fillText(right, W - 17, 20.5);
    c.textAlign = "left";
    // per-approach queue bars
    c.font = "600 11px system-ui,sans-serif";
    for (const a of geometry.arms) {
      const [cx, cy] = chipSpot(geometry, a, 45, 5);
      const px = toX(cx), py = toY(cy);
      const qn = (st.perApproach[a.id] || { queue: 0 }).queue;
      const bw = 44;
      const x = Math.max(4, Math.min(W - bw - 28, px - bw / 2)), y = Math.max(40, Math.min(H - 22, py));
      c.fillStyle = cl.hudBg; rrect(c, x - 2, y - 9, bw + 30, 18, 5); c.fill();
      c.fillStyle = cl.muted; c.fillText(a.id, x + 2, y);
      const bx = x + 20;
      c.fillStyle = isDark() ? "#2a3340" : "#d5dbe4"; rrect(c, bx, y - 3, bw - 14, 6, 3); c.fill();
      const f = Math.min(1, qn / 25);
      c.fillStyle = f > 0.7 ? "#ef4444" : f > 0.35 ? "#ffb020" : "#22d36b";
      if (f > 0) { rrect(c, bx, y - 3, Math.max(4, (bw - 14) * f), 6, 3); c.fill(); }
      c.fillStyle = cl.text; c.fillText(String(qn), bx + bw - 10, y);
    }
    c.restore();
  }

  function draw(force) {
    if (!sim) return;
    if (!layer) layer = buildLayer();
    const cl = colours();
    const tf = frameTf();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(layer, 0, 0);
    if (hasObjects() && typeof DR.drawObjects === "function") DR.drawObjects(ctx, geometry, scenario, { tf, palette: cl, layer: "live", time: sim.time });
    drawSignalsShared(ctx, geometry, (k) => sim.signalState(k), tf, { palette: cl });
    if (heat) drawHeatShared(ctx, sim.vehicles, tf);
    const lod = state.lod || vehicleLod(sim.vehicles.length);
    const tv0 = performance.now();
    drawVehicles(ctx, sim.vehicles, tf, { palette: cl, gradeSeparated: false, geometry, lod });
    if (deckLayer === null) deckLayer = buildDeckLayer() || false;
    if (deckLayer) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(deckLayer, 0, 0); }
    drawVehicles(ctx, sim.vehicles, tf, { palette: cl, gradeSeparated: true, geometry, lod });
    state.frameMs = state.frameMs * 0.8 + (performance.now() - tv0) * 0.2;
    if (state.frameMs > 20) state.lod = true; else if (state.frameMs < 12 && sim.vehicles.length <= 800) state.lod = false;
    drawHud(ctx, cl);
    const now = performance.now();
    if (force === true || !clock.playing || now - lastFrameDraw > 100) { lastFrameDraw = now; updateMetrics(); }
  }

  function updateMetrics() {
    const st = sim.stats();
    q('[data-m="tp"]').innerHTML = `${Math.round(st.throughput_vpm)}<small>veh/min</small>`;
    q('[data-m="q"]').innerHTML = `${st.queue}<small>queued${st.jammed ? ` · ${st.jammed} jammed` : ""}</small>`;
    q('[data-m="d"]').innerHTML = `${st.avg_delay_s.toFixed(0)}<small>s</small>`;
    q('[data-m="veh"]').innerHTML = `${st.onScreen}<small>on screen \u00b7 ${st.waiting} waiting to enter</small>`;
    const sc = spark.getContext("2d");
    const w = spark.width, h = spark.height;
    sc.clearRect(0, 0, w, h);
    const hist = st.history.slice(-6).map((x) => x.vpm);
    hist.push(st.throughput_vpm);
    const mx = Math.max(10, ...hist);
    sc.strokeStyle = getComputedStyle(root).getPropertyValue("--acc").trim() || "#4c8dff"; sc.lineWidth = 2; sc.lineJoin = "round";
    sc.beginPath();
    hist.forEach((v, i) => {
      const x = 3 + (i * (w - 6)) / Math.max(1, hist.length - 1), y = h - 4 - (v / mx) * (h - 8);
      i ? sc.lineTo(x, y) : sc.moveTo(x, y);
    });
    sc.stroke();
    syncControls();
  }

  /* ---- controls ---- */
  function syncControls() {
    if (!showControls) return;
    q('[data-a="play"]').textContent = clock.playing ? "Pause" : "Play";
    root.querySelectorAll("[data-speed]").forEach((bt) => bt.classList.toggle("on", Math.abs(+bt.dataset.speed - clock.speed) < 1e-6));
    const set = (sel, val) => { const el = q(sel); if (el && document.activeElement !== el) el.value = val; };
    set('[data-a="seed"]', clock.seed);
    set('[data-a="demand"]', clock.demand);
    set('[data-a="speed"]', clock.speed);
    const tw = clock.twShare != null ? clock.twShare : (sim ? sim.getTwoWheelerShare() : 0);
    set('[data-a="tw"]', Math.round(tw * 100));
    q('[data-l="demand"]').textContent = clock.demand.toFixed(2) + "x";
    q('[data-l="tw"]').textContent = Math.round(tw * 100) + "%";
    q('[data-l="speed"]').textContent = clock.speed + "x";
    q('[data-a="heat"]').checked = heat;
  }
  if (showControls) {
    q('[data-a="play"]').onclick = () => (clock.playing ? clock.pause() : clock.play());
    root.querySelectorAll("[data-speed]").forEach((bt) => (bt.onclick = () => clock.setSpeed(+bt.dataset.speed)));
    q('[data-a="reset"]').onclick = () => clock.reset(Math.max(1, parseInt(q('[data-a="seed"]').value, 10) || clock.seed));
    q('[data-a="seed"]').onchange = () => clock.reset(Math.max(1, parseInt(q('[data-a="seed"]').value, 10) || 1));
    q('[data-a="demand"]').oninput = (e) => clock.setDemand(+e.target.value);
    q('[data-a="tw"]').oninput = (e) => clock.setTwoWheelerShare(+e.target.value / 100);
    q('[data-a="speed"]').oninput = (e) => clock.setSpeed(+e.target.value);
    q('[data-a="heat"]').onchange = (e) => { heat = e.target.checked; draw(); };
    q('[data-a="theme"]').onclick = () => api.setTheme(isDark() ? "light" : "dark");
  }

  function applyTheme() {
    root.classList.toggle("simv-light", !isDark());
    layer = null; deckLayer = null;
  }
  function rebuild() {
    sim = createSim(scenario, geometry, { seed: clock.seed, timing: o.timing, demandScale: clock.demand, twShare: clock.twShare });
    api.sim = sim;
    draw();
  }

  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { setupSize(); draw(); }) : null;
  if (ro) ro.observe(canvas.parentElement);
  const onMq = () => { if (themeSetting === "auto") { applyTheme(); draw(); } };
  if (mq && mq.addEventListener) mq.addEventListener("change", onMq);

  const api = {
    clock, sim: null,
    play() { clock.play(); }, pause() { clock.pause(); }, toggle() { clock.playing ? clock.pause() : clock.play(); },
    setSpeed(x) { clock.setSpeed(x); }, reset(seed) { clock.reset(seed); },
    setDemand(x) { clock.setDemand(x); }, setTwoWheelerShare(f) { clock.setTwoWheelerShare(f); },
    setTheme(t) { themeSetting = t; applyTheme(); draw(); },
    setHeat(h) { heat = !!h; draw(); },
    /** Lane discipline 0..1, live (no rebuild): vehicles spread across the carriageway as it falls; markings fade below 0.5. */
    setLaneDiscipline(x) { const d = Math.max(0, Math.min(1, x)); scenario.lane_discipline = d; if (sim) sim.setLaneDiscipline(d); layer = null; draw(); },
    setCaption(c) { caption = c; draw(); },
    onTick(fn) { return clock.onTick(fn); },
    getStats() { return sim.stats(); },
    redraw() { draw(true); },
    destroy() {
      clock.views.delete(view);
      if (ro) ro.disconnect();
      if (mq && mq.removeEventListener) mq.removeEventListener("change", onMq);
      if (!clock.views.size) clock.pause();
      root.remove();
    },
  };
  // the clock talks to views through this internal object
  const view = {
    get sim() { return sim; },
    _draw: () => draw(), _rebuild: rebuild, _syncControls: syncControls,
    _applyParams() { if (sim) { sim.setDemandScale(clock.demand); sim.setTwoWheelerShare(clock.twShare); } },
  };
  clock.views.add(view);

  applyTheme();
  setupSize();
  rebuild();
  syncControls();
  if (!linked && o.autoplay) clock.play();
  else if (linked && clock.playing) clock._kick();
  return api;
}
