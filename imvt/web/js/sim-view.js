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
import { createSim, VEHICLE_TYPES } from "./sim.js";

const ARM_LEN = 120;
const MEDIAN_HALF = 0.75;
const DT = 0.1;

const CSS = `
.simv{--bg:#0f141b;--panel:#161c25;--ink:#e6eaf0;--mut:#8b96a5;--line:#2a3340;--acc:#4c8dff;--stage:#0b0f14;
  font:12px/1.35 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden;position:relative}
.simv.simv-light{--bg:#f4f6fa;--panel:#ffffff;--ink:#1c2430;--mut:#667085;--line:#d5dbe4;--acc:#2563eb;--stage:#e9edf3}
.simv-stage{background:var(--stage);position:relative;line-height:0}
.simv canvas.simv-main{width:100%;display:block}
.simv-metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;padding:8px 10px 4px;background:var(--panel)}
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
const CAR_COLOURS = ["#3b82f6", "#f1f5f9", "#9aa7b8", "#1d4ed8"];
function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function mix(h, to, k) {
  const a = hexToRgb(h), b = hexToRgb(to);
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * k)},${Math.round(a[1] + (b[1] - a[1]) * k)},${Math.round(a[2] + (b[2] - a[2]) * k)})`;
}
function rrect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r); ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h); ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r); ctx.arcTo(x, y, x + r, y, r); ctx.closePath();
}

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
    <div class="simv-legend">${[["two_wheeler", "2-wheeler"], ["auto", "Auto"], ["car", "Car"], ["bus", "Bus"], ["truck", "Truck"], ["bicycle", "Bicycle"]]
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

  const colours = () => (isDark() ? {
    bg: "#0b0f14", asphalt: "#2a2e35", box: "#2a2e35", kerb: "#555c66", lane: "rgba(226,230,236,.8)", edge: "rgba(226,230,236,.35)",
    median: "#e6b422", stop: "rgba(245,247,250,.95)", zebra: "rgba(235,238,244,.28)", island: "#26402f", islandEdge: "#4c6b56",
    text: "#e6eaf0", muted: "#8b96a5", hudBg: "rgba(15,20,27,.72)", vehStroke: "rgba(0,0,0,.55)", shadow: "rgba(0,0,0,.35)", ground: "#141a22",
  } : {
    bg: "#e9edf3", asphalt: "#b4bcc8", box: "#b4bcc8", kerb: "#6c7684", lane: "rgba(255,255,255,.95)", edge: "rgba(255,255,255,.6)",
    median: "#d49a00", stop: "#ffffff", zebra: "rgba(255,255,255,.55)", island: "#b6d3b0", islandEdge: "#6f8f68",
    text: "#1c2430", muted: "#667085", hudBg: "rgba(255,255,255,.82)", vehStroke: "rgba(15,23,42,.6)", shadow: "rgba(15,23,42,.25)", ground: "#e9edf3",
  });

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

  function worldTransform(c, d) {
    c.setTransform(d * scale, 0, 0, -d * scale, d * (W / 2 - wcx * scale), d * (H / 2 + wcy * scale));
  }

  /* ---- static layer ---- */
  function lineXY(c, a, bb) { c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(bb[0], bb[1]); c.stroke(); }
  function buildLayer() {
    const cl = colours();
    const off = document.createElement("canvas");
    off.width = canvas.width; off.height = canvas.height;
    const c = off.getContext("2d");
    c.fillStyle = cl.ground; c.fillRect(0, 0, off.width, off.height);
    worldTransform(c, dpr);
    const rb = geometry.roundabout;
    // asphalt arms
    for (const a of geometry.arms) {
      const far = (a.stopDist || 12) + ARM_LEN;
      const k = a.kerbOffset;
      c.fillStyle = cl.asphalt;
      if (rb) { // slightly flared entry/exit towards the ring
        const s0 = a.stopDist || 12, s1 = Math.max(2, rb.rOuter - 2), fl = 2.2;
        c.beginPath();
        c.moveTo(a.u[0] * s1 + a.p[0] * (k + fl), a.u[1] * s1 + a.p[1] * (k + fl));
        c.lineTo(a.u[0] * s0 + a.p[0] * k, a.u[1] * s0 + a.p[1] * k);
        c.lineTo(a.u[0] * s0 - a.p[0] * k, a.u[1] * s0 - a.p[1] * k);
        c.lineTo(a.u[0] * s1 - a.p[0] * (k + fl), a.u[1] * s1 - a.p[1] * (k + fl));
        c.closePath(); c.fill();
      }
      c.beginPath();
      c.moveTo(a.p[0] * k, a.p[1] * k);
      c.lineTo(a.p[0] * k + a.u[0] * far, a.p[1] * k + a.u[1] * far);
      c.lineTo(-a.p[0] * k + a.u[0] * far, -a.p[1] * k + a.u[1] * far);
      c.lineTo(-a.p[0] * k, -a.p[1] * k);
      c.closePath(); c.fill();
    }
    // junction box
    c.fillStyle = cl.box;
    c.beginPath();
    geometry.junction.polygon.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1])));
    c.closePath(); c.fill();
    if (rb) {
      c.strokeStyle = cl.lane; c.lineWidth = 0.18; c.setLineDash([2, 3]);
      const nl = Math.max(1, Math.round((rb.rOuter - rb.rInner) / 3.5));
      for (let i = 1; i < nl; i++) { c.beginPath(); c.arc(0, 0, rb.rInner + ((rb.rOuter - rb.rInner) * i) / nl, 0, Math.PI * 2); c.stroke(); }
      c.setLineDash([]);
      c.fillStyle = cl.island; c.strokeStyle = cl.islandEdge; c.lineWidth = 0.5;
      c.beginPath(); c.arc(0, 0, rb.rInner, 0, Math.PI * 2); c.fill(); c.stroke();
      // ring edge lines (outer solid, inner solid just outside the apron)
      c.strokeStyle = cl.edge; c.lineWidth = 0.14;
      c.beginPath(); c.arc(0, 0, rb.rOuter - 0.35, 0, Math.PI * 2); c.stroke();
      c.beginPath(); c.arc(0, 0, rb.rInner + 0.35, 0, Math.PI * 2); c.stroke();
      c.strokeStyle = cl.kerb; c.lineWidth = 0.4;
      c.beginPath(); c.arc(0, 0, rb.rOuter, 0, Math.PI * 2); c.stroke();
    }
    // free-left slip lanes: carriageway + triangular island + give-way marking
    for (const mv of geometry.movements) {
      if (!mv.freeLeft || !mv.allowed || !mv.path) continue;
      const seg = [];
      let acc = 0;
      for (let i = 0; i < mv.path.length; i++) {
        if (i) acc += Math.hypot(mv.path[i][0] - mv.path[i - 1][0], mv.path[i][1] - mv.path[i - 1][1]);
        seg.push({ p: mv.path[i], s: acc });
      }
      // trim to the part that leaves the entry lane and has not yet merged into the exit lane
      const dLine = (pt, L) => {
        const ax = L[0][0], ay = L[0][1], dx = L[1][0] - ax, dy = L[1][1] - ay, l = Math.hypot(dx, dy) || 1;
        return Math.abs((pt[0] - ax) * dy - (pt[1] - ay) * dx) / l;
      };
      const fromArm = geometry.arms.find((x) => x.id === mv.from), toArm = geometry.arms.find((x) => x.id === mv.to);
      let ia = 0, ib = seg.length - 1;
      if (fromArm && fromArm.entry[0]) { while (ia < seg.length - 1 && dLine(seg[ia].p, fromArm.entry[0].centre) < 0.4) ia++; ia = Math.max(0, ia - 6); }
      if (toArm && toArm.exit.length) {
        const endP = seg[seg.length - 1].p;
        let bestL = toArm.exit[0].centre, bd = Infinity;
        for (const e of toArm.exit) { const d = dLine(endP, e.centre); if (d < bd) { bd = d; bestL = e.centre; } }
        while (ib > 0 && dLine(seg[ib].p, bestL) > 0.4) ib--;
        ib = Math.min(seg.length - 1, ib + 4);
      }
      seg.splice(ib + 1); seg.splice(0, ia);
      if (seg.length < 3) continue;
      const trace = () => { c.beginPath(); seg.forEach((q, i) => (i ? c.lineTo(q.p[0], q.p[1]) : c.moveTo(q.p[0], q.p[1]))); };
      c.lineJoin = "round"; c.lineCap = "butt";
      c.strokeStyle = cl.kerb; c.lineWidth = 4.7; trace(); c.stroke();
      c.strokeStyle = cl.asphalt; c.lineWidth = 4.0; trace(); c.stroke();
      // island on the junction side of the slip lane
      const right = (i) => {
        const a = seg[Math.max(0, i - 1)].p, b = seg[Math.min(seg.length - 1, i + 1)].p;
        const tx = b[0] - a[0], ty = b[1] - a[1], l = Math.hypot(tx, ty) || 1;
        return [ty / l, -tx / l];
      };
      // lens-shaped island: inner edge = slip carriageway edge, outer edge bulges towards the junction
      let i0 = 0;
      if (fromArm && fromArm.entry[0]) while (i0 < seg.length - 1 && dLine(seg[i0].p, fromArm.entry[0].centre) < 4.4) i0++;
      let i1 = i0;
      while (i1 < seg.length - 1 && seg[i1].s < mv.stopS - 2) i1++;
      if (i1 - i0 < 4) { i0 = 0; i1 = seg.length - 1; }
      const inner = [], outer = [];
      for (let i = i0; i <= i1; i += 2) {
        const n = right(i), t = (i - i0) / (i1 - i0);
        const wdt = 4.5 * Math.pow(Math.sin(Math.PI * t), 0.8);
        inner.push([seg[i].p[0] + n[0] * 2.45, seg[i].p[1] + n[1] * 2.45]);
        outer.push([seg[i].p[0] + n[0] * (2.45 + wdt), seg[i].p[1] + n[1] * (2.45 + wdt)]);
      }
      const isl = [...inner, ...outer.reverse()];
      const nf = right(0), nl = nf;
      c.fillStyle = cl.island; c.strokeStyle = cl.kerb; c.lineWidth = 0.4;
      c.beginPath(); isl.forEach((q, i) => (i ? c.lineTo(q[0], q[1]) : c.moveTo(q[0], q[1]))); c.closePath(); c.fill(); c.stroke();
      // give-way line + teeth at the hold point (stopS)
      const hs = seg.reduce((b, q) => (Math.abs(q.s - mv.stopS) < Math.abs(b.s - mv.stopS) ? q : b), seg[0]);
      const hi = seg.indexOf(hs), n = right(hi);
      const A = [hs.p[0] + n[0] * 2.0, hs.p[1] + n[1] * 2.0], B = [hs.p[0] - n[0] * 2.0, hs.p[1] - n[1] * 2.0];
      c.strokeStyle = cl.stop; c.lineWidth = 0.35; c.setLineDash([0.7, 0.5]); lineXY(c, A, B); c.setLineDash([]);
      c.fillStyle = cl.stop;
      const tx = -n[1], ty = n[0]; // direction of travel (right-normal rotated)
      for (const d of [-1.2, 0, 1.2]) {
        const bx = hs.p[0] + n[0] * d - tx * 1.0, by = hs.p[1] + n[1] * d - ty * 1.0;
        c.beginPath(); c.moveTo(bx - n[0] * 0.45, by - n[1] * 0.45); c.lineTo(bx + n[0] * 0.45, by + n[1] * 0.45); c.lineTo(bx - tx * 0.9, by - ty * 0.9); c.closePath(); c.fill();
      }
      void nf;
    }
    // kerbs along arms
    c.strokeStyle = cl.kerb; c.lineWidth = 0.45; c.lineCap = "butt";
    for (const a of geometry.arms) {
      const far = (a.stopDist || 12) + ARM_LEN, k = a.kerbOffset, s0 = a.stopDist || 12;
      for (const sg of [1, -1]) {
        lineXY(c, [sg * a.p[0] * k + a.u[0] * s0, sg * a.p[1] * k + a.u[1] * s0], [sg * a.p[0] * k + a.u[0] * far, sg * a.p[1] * k + a.u[1] * far]);
      }
    }
    c.lineWidth = 0.45;
    c.beginPath();
    if (!rb) { geometry.junction.polygon.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]))); c.closePath(); c.globalAlpha = 0; c.stroke(); c.globalAlpha = 1; }
    // corner kerb arcs: stroke polygon pieces that are not on arm mouths
    if (!rb) {
      const poly = geometry.junction.polygon;
      c.strokeStyle = cl.kerb; c.lineWidth = 0.5;
      c.beginPath();
      for (let i = 0; i < poly.length; i++) {
        const p = poly[i], n = poly[(i + 1) % poly.length];
        if (Math.hypot(n[0] - p[0], n[1] - p[1]) > 4) continue; // mouth segments are long, corner samples are short
        c.moveTo(p[0], p[1]); c.lineTo(n[0], n[1]);
      }
      c.stroke();
    }
    // markings
    for (const a of geometry.arms) {
      const s0 = a.stopDist || 12, far = s0 + ARM_LEN;
      // centre line (double)
      c.strokeStyle = cl.median; c.lineWidth = 0.14; c.setLineDash([]);
      for (const sg of [1, -1]) lineXY(c, [a.u[0] * s0 + a.p[0] * 0.3 * sg, a.u[1] * s0 + a.p[1] * 0.3 * sg], [a.u[0] * far + a.p[0] * 0.3 * sg, a.u[1] * far + a.p[1] * 0.3 * sg]);
      // lane dashes
      c.strokeStyle = cl.lane; c.lineWidth = 0.13; c.setLineDash([3, 4.5]);
      for (let i = 0; i + 1 < a.entry.length; i++) {
        const A = a.entry[i].centre, B = a.entry[i + 1].centre;
        lineXY(c, [(A[0][0] + B[0][0]) / 2, (A[0][1] + B[0][1]) / 2], [(A[1][0] + B[1][0]) / 2, (A[1][1] + B[1][1]) / 2]);
      }
      for (let i = 0; i + 1 < a.exit.length; i++) {
        const A = a.exit[i].centre, B = a.exit[i + 1].centre;
        lineXY(c, [(A[0][0] + B[0][0]) / 2, (A[0][1] + B[0][1]) / 2], [(A[1][0] + B[1][0]) / 2, (A[1][1] + B[1][1]) / 2]);
      }
      c.setLineDash([]);
      // edge lines
      c.strokeStyle = cl.edge; c.lineWidth = 0.12;
      for (const sg of [1, -1]) {
        const k = (a.kerbOffset - 0.3) * sg;
        lineXY(c, [a.u[0] * s0 + a.p[0] * k, a.u[1] * s0 + a.p[1] * k], [a.u[0] * far + a.p[0] * k, a.u[1] * far + a.p[1] * k]);
      }
      if (rb) {
        // splitter island + dashed give-way line with shark-teeth triangles on entry lanes
        const r0 = rb.rOuter + 0.8, r1 = s0 + 9;
        c.fillStyle = cl.island; c.strokeStyle = cl.islandEdge; c.lineWidth = 0.2;
        c.beginPath();
        c.moveTo(a.u[0] * r0 + a.p[0] * 1.3, a.u[1] * r0 + a.p[1] * 1.3);
        c.lineTo(a.u[0] * r1, a.u[1] * r1);
        c.lineTo(a.u[0] * r0 - a.p[0] * 1.3, a.u[1] * r0 - a.p[1] * 1.3);
        c.closePath(); c.fill(); c.stroke();
        c.strokeStyle = cl.stop; c.lineWidth = 0.35; c.setLineDash([0.7, 0.5]);
        for (const e of a.entry) lineXY(c, e.stopLine[0], e.stopLine[1]);
        c.setLineDash([]);
        c.fillStyle = cl.stop;
        for (const e of a.entry) {
          const mx = (e.stopLine[0][0] + e.stopLine[1][0]) / 2 + a.u[0] * 1.0, my = (e.stopLine[0][1] + e.stopLine[1][1]) / 2 + a.u[1] * 1.0;
          for (const dx of [-1.0, 0, 1.0]) {
            const bx = mx + a.p[0] * dx, by = my + a.p[1] * dx;
            c.beginPath();
            c.moveTo(bx - a.p[0] * 0.4, by - a.p[1] * 0.4); c.lineTo(bx + a.p[0] * 0.4, by + a.p[1] * 0.4);
            c.lineTo(bx + a.u[0] * 0.8, by + a.u[1] * 0.8); c.closePath(); c.fill();
          }
        }
      } else {
        c.strokeStyle = cl.stop; c.lineWidth = 0.4; c.setLineDash([]);
        for (const e of a.entry) lineXY(c, e.stopLine[0], e.stopLine[1]);
      }
      // zebra just behind the stop line, inside the box mouth
      if (!rb) {
        c.fillStyle = cl.zebra;
        const k = a.kerbOffset;
        for (let x = -k + 0.5; x < k - 0.4; x += 1.1) {
          const cx = a.p[0] * (x + 0.3) + a.u[0] * (s0 - 3), cy = a.p[1] * (x + 0.3) + a.u[1] * (s0 - 3);
          c.save(); c.translate(cx, cy); c.rotate(Math.atan2(a.u[1], a.u[0]));
          c.fillRect(-1.5, -0.3, 3, 0.6); c.restore();
        }
      }
    }
    return off;
  }

  function buildDeckLayer() {
    const decks = geometry.movements.filter((m) => m.gradeSeparated && m.allowed && m.path && m.path.length > 1);
    if (!decks.length) return null;
    const cl = colours();
    const off = document.createElement("canvas");
    off.width = canvas.width; off.height = canvas.height;
    const c = off.getContext("2d");
    worldTransform(c, dpr);
    for (const m of decks) {
      // path portion from a little before the stop line to a little after the box
      const pts = [];
      let acc = 0;
      for (let i = 0; i < m.path.length; i++) {
        if (i) acc += Math.hypot(m.path[i][0] - m.path[i - 1][0], m.path[i][1] - m.path[i - 1][1]);
        if (acc >= m.stopS - 14 && acc <= m.exitS + 14) pts.push(m.path[i]);
      }
      if (pts.length < 2) continue;
      const trace = (dx, dy) => { c.beginPath(); pts.forEach((p, i) => (i ? c.lineTo(p[0] + dx, p[1] + dy) : c.moveTo(p[0] + dx, p[1] + dy))); };
      c.lineJoin = "round"; c.lineCap = "butt";
      const w = 3.5 * Math.max(1, m.lanes.length) + 0.4;
      c.strokeStyle = "rgba(0,0,0,.38)"; c.lineWidth = w + 1.4; trace(0.9, -0.9); c.stroke();
      c.strokeStyle = isDark() ? "#8e96a3" : "#d8dde5"; c.lineWidth = w; trace(0, 0); c.stroke();
      c.strokeStyle = isDark() ? "#4d5560" : "#7c8696"; c.lineWidth = 0.35;
      for (const sgn of [-1, 1]) { // parapets
        c.beginPath();
        pts.forEach((p, i) => {
          const q = pts[Math.min(pts.length - 1, i + 1)], r = pts[Math.max(0, i - 1)];
          const tx = q[0] - r[0], ty = q[1] - r[1], l = Math.hypot(tx, ty) || 1;
          const x = p[0] - (ty / l) * (w / 2 - 0.2) * sgn, y = p[1] + (tx / l) * (w / 2 - 0.2) * sgn;
          i ? c.lineTo(x, y) : c.moveTo(x, y);
        });
        c.stroke();
      }
      c.strokeStyle = "rgba(255,255,255,.55)"; c.lineWidth = 0.12; c.setLineDash([3, 4]); trace(0, 0); c.stroke(); c.setLineDash([]);
    }
    return off;
  }

  /* ---- dynamic drawing ---- */
  function laneStates() {
    // per arm per entry lane: green / amber / red / none (best of movements using that lane)
    const rank = { none: 0, red: 1, amber: 2, green: 3 };
    const res = [];
    for (const a of geometry.arms) {
      const st = a.entry.map(() => "none");
      for (const mv of geometry.movements) {
        if (mv.from !== a.id || !mv.allowed || mv.freeLeft || mv.gradeSeparated) continue;
        const s = sim.signalState(mv.key);
        if (s === "none") continue;
        for (const L of mv.lanes) if (rank[s] > rank[st[L]]) st[L] = s;
      }
      res.push(st);
    }
    return res;
  }
  const SIG = { green: "#22d36b", amber: "#ffb020", red: "#ff4040" };

  function drawSignals(c, cl) {
    if (!sim.phaseIndex || sim.phaseIndex() === null) return;
    const ls = laneStates();
    geometry.arms.forEach((a, ai) => {
      // stop-line colouring
      a.entry.forEach((e, i) => {
        const s = ls[ai][i];
        if (s === "none") return;
        c.save();
        c.strokeStyle = SIG[s]; c.lineWidth = 0.55; c.lineCap = "butt";
        c.shadowColor = SIG[s]; c.shadowBlur = 8 * dpr;
        lineXY(c, e.stopLine[0], e.stopLine[1]);
        c.restore();
      });
      // signal head beside the kerb
      const best = ls[ai].reduce((m, s) => (m === "green" || s === "green" ? "green" : m === "amber" || s === "amber" ? "amber" : s === "red" || m === "red" ? "red" : "none"), "none");
      const s0 = (a.stopDist || 12) + 3, k = a.kerbOffset + 1.3;
      const cx = a.u[0] * s0 + a.p[0] * k, cy = a.u[1] * s0 + a.p[1] * k;
      c.save(); c.translate(cx, cy); c.rotate(Math.atan2(a.u[1], a.u[0]));
      c.fillStyle = isDark() ? "#0a0d12" : "#1f2937";
      rrect(c, -1.9, -0.65, 3.8, 1.3, 0.5); c.fill();
      ["red", "amber", "green"].forEach((nm, i) => {
        const x = -1.2 + i * 1.2, lit = best === nm;
        c.beginPath(); c.arc(x, 0, 0.42, 0, Math.PI * 2);
        c.fillStyle = lit ? SIG[nm] : (isDark() ? "#222831" : "#3b4350");
        if (lit) { c.shadowColor = SIG[nm]; c.shadowBlur = 10 * dpr; }
        c.fill(); c.shadowBlur = 0;
      });
      c.restore();
    });
  }

  function drawVehicle(c, v, cl) {
    const T = VEHICLE_TYPES[v.type];
    const px = 1 / scale;
    const small = v.type === "two_wheeler" || v.type === "bicycle";
    const len = Math.max(v.length, 2.2 * px * 1.2) * (small ? 1.15 : 1), wid = Math.max(v.width * (small ? 1.3 : 1), 3.4 * px);
    c.save();
    c.translate(v.x, v.y); c.rotate(v.angle);
    // shadow
    c.fillStyle = cl.shadow;
    rrect(c, -len / 2 + 0.12, -wid / 2 - 0.12, len, wid, wid * 0.35); c.fill();
    let body = v.type === "car" ? CAR_COLOURS[v.variant % 4] : T.color;
    if (v.jam) body = mix(hexToRgbSafe(body), "#ef4444", 0.65);
    c.fillStyle = body;
    c.strokeStyle = cl.vehStroke; c.lineWidth = Math.max(0.06, 0.8 * px);
    if (v.type === "two_wheeler" || v.type === "bicycle") {
      rrect(c, -len / 2, -wid * 0.24, len, wid * 0.48, wid * 0.24); c.fill(); c.stroke();
      c.fillStyle = v.jam ? "#7f1d1d" : (v.type === "bicycle" ? "#0f766e" : "#3a2412");
      c.beginPath(); c.arc(-len * 0.05, 0, wid * 0.5, 0, Math.PI * 2); c.fill(); // rider
      c.fillStyle = isDark() ? "#e5e7eb" : "#111827";
      c.beginPath(); c.arc(len * 0.02, 0, wid * 0.24, 0, Math.PI * 2); c.fill(); // helmet
    } else {
      rrect(c, -len / 2, -wid / 2, len, wid, Math.min(wid * 0.3, 0.6)); c.fill(); c.stroke();
      c.fillStyle = "rgba(15,23,42,.7)";
      if (v.type === "bus") {
        c.fillRect(-len / 2 + len * 0.08, -wid / 2 + 0.2, len * 0.78, wid - 0.4);
        c.fillStyle = body; c.fillRect(-len / 2 + len * 0.08, -0.05, len * 0.78, 0.1);
      } else if (v.type === "truck") {
        c.fillRect(len * 0.28, -wid / 2 + 0.25, len * 0.14, wid - 0.5);
        c.fillStyle = "rgba(0,0,0,.18)"; c.fillRect(-len / 2 + 0.2, -wid / 2 + 0.2, len * 0.62, wid - 0.4);
      } else if (v.type === "auto") {
        c.fillRect(len * 0.18, -wid / 2 + 0.2, len * 0.2, wid - 0.4);
        c.fillStyle = "rgba(15,23,42,.35)"; c.fillRect(-len / 2 + 0.15, -wid / 2 + 0.15, len * 0.5, wid - 0.3);
      } else { // car
        c.fillRect(len * 0.12, -wid / 2 + 0.18, len * 0.2, wid - 0.36); // windscreen
        c.fillRect(-len * 0.4, -wid / 2 + 0.22, len * 0.1, wid - 0.44); // rear glass
      }
    }
    // brake light glow when decelerating hard / stopped
    if (v.acc < -1.2 || (v.stopped && v.region === 0)) {
      c.fillStyle = "rgba(255,60,60,.9)";
      c.fillRect(-len / 2 - 0.02, -wid * 0.42, 0.14, wid * 0.22); c.fillRect(-len / 2 - 0.02, wid * 0.2, 0.14, wid * 0.22);
    }
    c.restore();
  }
  function hexToRgbSafe(h) { return h.startsWith("#") ? h : "#3b82f6"; }

  function drawHeat(c) {
    for (const v of sim.vehicles) {
      if (!v.stopped || v.region !== 0) continue;
      const a = Math.min(0.35, 0.06 + v.stoppedT / 240);
      const g = c.createRadialGradient(v.x, v.y, 0, v.x, v.y, 5);
      g.addColorStop(0, `rgba(255,60,40,${a})`); g.addColorStop(1, "rgba(255,60,40,0)");
      c.fillStyle = g; c.beginPath(); c.arc(v.x, v.y, 5, 0, Math.PI * 2); c.fill();
    }
  }

  function drawHud(c, cl) {
    const st = sim.stats();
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
      const d = Math.min(R - 9, (a.stopDist || 12) + 45);
      const px = toX(a.u[0] * d + a.p[0] * (a.kerbOffset + 5)), py = toY(a.u[1] * d + a.p[1] * (a.kerbOffset + 5));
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
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(layer, 0, 0);
    worldTransform(ctx, dpr);
    drawSignals(ctx, cl);
    if (heat) drawHeat(ctx);
    // draw small vehicles last so two-wheelers show over cars
    const order = sim.vehicles;
    const pass = (gs) => {
      for (const v of order) if (!!v.gradeSeparated === gs && v.type !== "two_wheeler" && v.type !== "bicycle") drawVehicle(ctx, v, cl);
      for (const v of order) if (!!v.gradeSeparated === gs && (v.type === "two_wheeler" || v.type === "bicycle")) drawVehicle(ctx, v, cl);
    };
    pass(false);
    if (deckLayer === null) deckLayer = buildDeckLayer() || false;
    if (deckLayer) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(deckLayer, 0, 0); worldTransform(ctx, dpr); }
    pass(true);
    drawHud(ctx, cl);
    const now = performance.now();
    if (force === true || !clock.playing || now - lastFrameDraw > 100) { lastFrameDraw = now; updateMetrics(); }
  }

  function updateMetrics() {
    const st = sim.stats();
    q('[data-m="tp"]').innerHTML = `${Math.round(st.throughput_vpm)}<small>veh/min</small>`;
    q('[data-m="q"]').innerHTML = `${st.queue}<small>queued${st.jammed ? ` · ${st.jammed} jammed` : ""}</small>`;
    q('[data-m="d"]').innerHTML = `${st.avg_delay_s.toFixed(0)}<small>s</small>`;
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
