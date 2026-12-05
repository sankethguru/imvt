// IMVT microsimulation engine. Pure (no DOM), deterministic for a given seed. See docs/SPEC-visuals.md.
//
// Model summary
//  * Poisson arrivals per movement (seeded per movement so baseline/proposed share the same arrival stream
//    for unchanged movements), mixed Indian traffic, IDM car following.
//  * Vehicles live on one lane of their movement's path; leaders are found per entry lane / exit lane list (sorted by
//    position, O(1) amortised) and by a short heading-aligned cone test for vehicles inside the junction box.
//  * Two-wheelers and bicycles carry a lateral offset and filter past stopped traffic when there is lateral room.
//  * Junction conflicts use a reservation rule: a vehicle may cross its stop line ("be granted") only when, for every
//    conflict zone on its path, no committed vehicle is predicted within the time window (about 1.5-2 s).
//  * Live-tunable: sim.setDemandScale(x), sim.setTwoWheelerShare(f|null) take effect from the next arrival.

export const VEHICLE_TYPES = {
  two_wheeler: { length: 2.0, width: 0.8, vmax: 11, color: "#ff8c1a" },
  auto: { length: 2.6, width: 1.4, vmax: 8.5, color: "#b6d62c" },
  car: { length: 4.3, width: 1.8, vmax: 11, color: "#3b82f6" },
  bus: { length: 11, width: 2.5, vmax: 9, color: "#d93636" },
  truck: { length: 9, width: 2.5, vmax: 8.5, color: "#7a5230" },
  bicycle: { length: 1.8, width: 0.6, vmax: 4.5, color: "#14b8a6" },
};

// IDM parameters per class: a (m/s2), b (m/s2), T (s), s0 (m)
const DYN = {
  two_wheeler: { a: 2.4, b: 2.5, T: 0.8, s0: 0.8 },
  auto: { a: 1.6, b: 2.0, T: 1.0, s0: 1.2 },
  car: { a: 1.5, b: 2.0, T: 1.2, s0: 1.5 },
  bus: { a: 0.8, b: 2.0, T: 1.4, s0: 2.0 },
  truck: { a: 0.8, b: 2.0, T: 1.4, s0: 2.0 },
  bicycle: { a: 1.0, b: 2.0, T: 1.0, s0: 0.8 },
};
const A_LAT = 2.3; // comfortable lateral acceleration for curve speed limits
const HIST_BIN = 10; // seconds per throughput history bin
const HIST_MAX = 36;

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
const RANK = { through: 3, left: 3, right: 2, u_turn: 1 };

/* ------------------------------ path preparation ------------------------------ */
function resample(path) {
  // uniform 1 m resample with heading
  const n0 = path.length;
  const cum = new Float64Array(n0);
  for (let i = 1; i < n0; i++) cum[i] = cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
  const L = cum[n0 - 1];
  const N = Math.max(2, Math.floor(L) + 1);
  const px = new Float64Array(N), py = new Float64Array(N), ph = new Float64Array(N);
  let k = 0;
  for (let i = 0; i < N; i++) {
    const s = Math.min(i, L);
    while (k < n0 - 2 && cum[k + 1] < s) k++;
    const seg = cum[k + 1] - cum[k];
    const t = seg > 1e-9 ? (s - cum[k]) / seg : 0;
    px[i] = path[k][0] + (path[k + 1][0] - path[k][0]) * t;
    py[i] = path[k][1] + (path[k + 1][1] - path[k][1]) * t;
  }
  for (let i = 0; i < N; i++) {
    const a = Math.max(0, i - 1), b = Math.min(N - 1, i + 1);
    ph[i] = Math.atan2(py[b] - py[a], px[b] - px[a]);
  }
  return { px, py, ph, N, L };
}
function angDelta(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

function sampleAt(m, s, out) {
  const { px, py, ph, N } = m;
  if (s <= 0) {
    out.x = px[0] + Math.cos(ph[0]) * s; out.y = py[0] + Math.sin(ph[0]) * s; out.angle = ph[0]; return;
  }
  const last = N - 1;
  if (s >= last) {
    const e = s - last;
    out.x = px[last] + Math.cos(ph[last]) * e; out.y = py[last] + Math.sin(ph[last]) * e; out.angle = ph[last]; return;
  }
  const i = s | 0, t = s - i;
  out.x = px[i] + (px[i + 1] - px[i]) * t;
  out.y = py[i] + (py[i + 1] - py[i]) * t;
  out.angle = ph[i] + angDelta(ph[i + 1], ph[i]) * t;
}

/* ------------------------------------ engine ------------------------------------ */
export function createSim(scenario, geometry, { seed = 1, timing = null, demandScale = 1, twShare = null } = {}) {
  const ctrl = scenario.control || { type: "signal", phases: [] };
  const armById = new Map(geometry.arms.map((a) => [a.id, a]));

  /* ---- movements ---- */
  const volByKey = new Map();
  for (const mv of scenario.movements || []) {
    if (mv.allowed !== false) volByKey.set(`${mv.from_approach}:${mv.turn}`, mv.volume_vph || 0);
  }
  const baseMix = Object.entries(scenario.vehicle_mix && Object.keys(scenario.vehicle_mix).length
    ? scenario.vehicle_mix : { car: 0.5, two_wheeler: 0.5 }).filter(([k]) => VEHICLE_TYPES[k]);

  const movs = [];
  const movByKey = new Map();
  geometry.movements.forEach((g) => {
    if (!g.allowed || !g.path || g.path.length < 2) return;
    const rs = resample(g.path);
    const arm = armById.get(g.from), toArm = armById.get(g.to);
    const m = {
      idx: movs.length, key: g.key, from: g.from, to: g.to, turn: g.turn, gradeSep: !!g.gradeSeparated, freeLeft: !!g.freeLeft,
      px: rs.px, py: rs.py, ph: rs.ph, N: rs.N, L: rs.L,
      stopS: Math.min(rs.L, Math.max(0, g.stopS ?? 0)), exitS: Math.min(rs.L, Math.max(0, g.exitS ?? rs.L)),
      rank: ctrl.type === "roundabout" ? 0 : (RANK[g.turn] ?? 1),
      vol: volByKey.get(g.key) || 0, rng: mulberry32((seed * 2654435761 + hashStr(g.key)) >>> 0),
      acc: 0, nextE: 0, pending: [], phases: [], sig: "none", zones: [], lanes: [],
      exitKey: null, vlim: null, byVeh: [],
    };
    m.nextE = -Math.log(1 - m.rng());
    // curvature-limited speed profile (backward pass gives anticipatory braking)
    const vc = new Float64Array(m.N);
    for (let i = 0; i < m.N; i++) {
      const a = Math.max(0, i - 2), b = Math.min(m.N - 1, i + 2);
      const dth = Math.abs(angDelta(m.ph[b], m.ph[a]));
      const kappa = dth / Math.max(1, b - a);
      vc[i] = Math.min(20, Math.sqrt(A_LAT / Math.max(kappa, 1e-4)));
    }
    for (let i = m.N - 2; i >= 0; i--) vc[i] = Math.min(vc[i], Math.sqrt(vc[i + 1] * vc[i + 1] + 2 * 2.0));
    m.vlim = vc;
    // lane infos
    const p0 = { x: m.px[0], y: m.py[0] }, n0 = [-Math.sin(m.ph[0]), Math.cos(m.ph[0])];
    const pe = { x: m.px[m.N - 1], y: m.py[m.N - 1] }, ne = [-Math.sin(m.ph[m.N - 1]), Math.cos(m.ph[m.N - 1])];
    const lanes = m.freeLeft ? ["fl"] : (g.lanes && g.lanes.length ? g.lanes : [g.entryLane ?? 0]);
    for (const L of lanes) {
      let off = 0, width = arm?.entry?.[0]?.width || 3.5;
      if (L !== "fl") {
        const e = arm?.entry?.[L];
        if (!e) continue;
        width = e.width;
        off = (e.centre[0][0] - p0.x) * n0[0] + (e.centre[0][1] - p0.y) * n0[1];
        if (Math.abs(off) < 0.05) off = 0;
      }
      // exit lane: keep the lateral offset where possible
      let exitOff = 0, exitLane = g.exitLane ?? 0;
      const exits = toArm?.exit || [];
      if (exits.length) {
        let best = Infinity;
        exits.forEach((ex, i) => {
          const lat = (ex.centre[1][0] - pe.x) * ne[0] + (ex.centre[1][1] - pe.y) * ne[1];
          const dd = Math.abs(lat - off);
          if (dd < best - 1e-6) { best = dd; exitOff = lat; exitLane = i; }
        });
      }
      m.lanes.push({ lane: L, key: m.gradeSep ? `${m.from}|gs${L}` : L === "fl" ? `${m.from}|0` : `${m.from}|${L}`, off, exitOff, exitKey: `${m.to}|${exitLane}`, slipKey: `${m.to}|slip${m.from}`, width });
    }
    if (!m.lanes.length) m.lanes.push({ lane: 0, key: `${m.from}|0`, off: 0, exitOff: 0, exitKey: `${m.to}|0`, width: 3.5 });
    m.tBase = m.exitS; m.mergeS = 0;
    if (m.freeLeft && toArm && toArm.exit.length) {
      const dl = (i, L) => { const dx = L[1][0] - L[0][0], dy = L[1][1] - L[0][1]; return Math.abs((m.px[i] - L[0][0]) * dy - (m.py[i] - L[0][1]) * dx) / (Math.hypot(dx, dy) || 1); };
      const exL = toArm.exit[Number(m.lanes[0].exitKey.split("|")[1])] || toArm.exit[0];
      let i = m.N - 1;
      while (i > 0 && dl(i, exL.centre) < 0.5) i--;
      m.mergeS = Math.min(m.N - 1, i + 3);
      let r = 0;
      while (r < m.N - 1 && (m.px[r] * toArm.u[0] + m.py[r] * toArm.u[1]) < (toArm.stopDist || 12)) r++;
      m.tBase = r; m.axU = toArm.u; m.axD = toArm.stopDist || 12;
    }
    m.divS = 0;
    if (m.freeLeft) {
      const c0 = arm?.entry?.[0]?.centre;
      if (c0) {
        const dx = c0[1][0] - c0[0][0], dy = c0[1][1] - c0[0][1], l = Math.hypot(dx, dy) || 1;
        let i = 0;
        while (i < m.N - 1 && Math.abs((m.px[i] - c0[0][0]) * dy - (m.py[i] - c0[0][1]) * dx) / l < 2.0) i++;
        m.divS = i;
      }
    }
    movs.push(m); movByKey.set(m.key, m);
  });

  /* ---- conflict zones from path proximity inside the box ---- */
  const CELL = 2.0, ZR = 1.8;
  const wideCache = new Map();
  function wideGrid(m) {
    let g = wideCache.get(m.idx);
    if (g) return g;
    g = new Map();
    for (let i = Math.ceil(m.stopS); i < m.N; i++) {
      const k = Math.floor(m.px[i] / CELL) * 100003 + Math.floor(m.py[i] / CELL);
      let a = g.get(k); if (!a) g.set(k, (a = [])); a.push(i);
    }
    wideCache.set(m.idx, g);
    return g;
  }
  function buildZones() {
    const grids = movs.map((m) => {
      const g = new Map();
      for (let i = Math.ceil(m.stopS); i <= Math.floor(m.exitS) && i < m.N; i++) {
        const k = Math.floor(m.px[i] / CELL) * 100003 + Math.floor(m.py[i] / CELL);
        let a = g.get(k); if (!a) g.set(k, (a = [])); a.push(i);
      }
      return g;
    });
    for (const A of movs) {
      if (A.gradeSep) continue;
      for (const B of movs) {
        if (A === B || B.gradeSep || A.from === B.from) continue;
        if (A.freeLeft || B.freeLeft) {
          // prefer the geometry module's own conflict points for slip-lane merges
          const c = (geometry.conflicts || []).find((q) => (q.a === A.key && q.b === B.key) || (q.a === B.key && q.b === A.key));
          if (c) {
            const mine = c.a === A.key;
            A.zones.push({ o: B.idx, sMe: mine ? c.sA : c.sB, sOther: mine ? c.sB : c.sA, type: c.kind === "crossing" ? "cross" : "merge" });
            continue;
          }
        }
        const wide = A.freeLeft || B.freeLeft; // slip lanes merge beyond the junction box
        const gB = wide ? wideGrid(B) : grids[B.idx];
        const hits = [];
        for (let i = Math.ceil(A.stopS); i <= Math.floor(wide ? A.N - 1 : A.exitS) && i < A.N; i++) {
          const cx = Math.floor(A.px[i] / CELL), cy = Math.floor(A.py[i] / CELL);
          let bj = -1, bd = ZR * ZR;
          for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            const arr = gB.get((cx + dx) * 100003 + (cy + dy));
            if (!arr) continue;
            for (const j of arr) {
              const d2 = (A.px[i] - B.px[j]) ** 2 + (A.py[i] - B.py[j]) ** 2;
              if (d2 < bd) { bd = d2; bj = j; }
            }
          }
          if (bj >= 0) hits.push([i, bj]);
        }
        let k = 0;
        while (k < hits.length) {
          let e = k;
          while (e + 1 < hits.length && hits[e + 1][0] - hits[e][0] <= 3) e++;
          const mid = hits[(k + e) >> 1];
          const cosd = Math.cos(angDelta(A.ph[mid[0]], B.ph[mid[1]]));
          if (cosd > 0.6) {
            let jmin = Infinity;
            for (let q = k; q <= e; q++) jmin = Math.min(jmin, hits[q][1]);
            A.zones.push({ o: B.idx, sMe: hits[k][0], sOther: jmin, type: "merge" });
          } else {
            A.zones.push({ o: B.idx, sMe: mid[0], sOther: mid[1], type: "cross" });
          }
          k = e + 1;
        }
      }
    }
  }
  buildZones();

  /* ---- signal ---- */
  const isSignal = ctrl.type === "signal" && (ctrl.phases || []).length > 0;
  const phases = isSignal ? ctrl.phases : [];
  const amber = ctrl.amber_s ?? 3, allRed = ctrl.all_red_s ?? 2;
  const greens = phases.map((p, i) => (timing && timing.greens_s && timing.greens_s[i] != null ? timing.greens_s[i] : p.green_s));
  const cycle = greens.reduce((a, g) => a + g + amber + allRed, 0);
  phases.forEach((p, pi) => {
    for (const r of p.movements || []) {
      const m = movByKey.get(`${r.from_approach}:${r.turn}`);
      if (m && !m.phases.includes(pi)) m.phases.push(pi);
    }
  });
  let sigIdx = isSignal ? 0 : -1, sigSub = "green", sigRem = 0;
  const sigMap = new Map();
  function updateSignal(t) {
    if (!isSignal || cycle <= 0) { for (const m of movs) m.sig = "none"; return; }
    let tt = t % cycle;
    for (let i = 0; i < phases.length; i++) {
      const g = greens[i];
      if (tt < g) { sigIdx = i; sigSub = "green"; sigRem = g - tt; break; }
      tt -= g;
      if (tt < amber) { sigIdx = i; sigSub = "amber"; sigRem = amber - tt; break; }
      tt -= amber;
      if (tt < allRed) { sigIdx = i; sigSub = "allred"; sigRem = allRed - tt; break; }
      tt -= allRed;
    }
    for (const m of movs) {
      if (m.freeLeft || m.gradeSep || !m.phases.length) m.sig = "none";
      else if (m.phases.includes(sigIdx)) m.sig = sigSub === "green" ? "green" : sigSub === "amber" ? "amber" : "red";
      else m.sig = "red";
      sigMap.set(m.key, m.sig);
    }
  }

  /* ---- state ---- */
  let time = 0, nextId = 1;
  let demand = demandScale, twOverride = twShare;
  const vehicles = [];
  const entryLists = new Map(), exitLists = new Map();
  let boxList = [];
  let slipVeh = [];
  let spawned = 0, exited = 0, dropped = 0;
  const appr = {};
  for (const a of geometry.arms) appr[a.id] = { exits: [], delaySum: 0, count: 0, queue: 0 };
  const history = []; // per-HIST_BIN exits
  let binStart = 0, binCount = 0;
  const jamThresh = isSignal ? Math.max(60, cycle) : 60;

  function currentMix() {
    if (twOverride == null) return baseMix;
    const tw = Math.max(0, Math.min(0.95, twOverride));
    const rest = baseMix.filter(([k]) => k !== "two_wheeler");
    const sum = rest.reduce((a, [, f]) => a + f, 0);
    const out = rest.map(([k, f]) => [k, sum > 0 ? (f / sum) * (1 - tw) : (1 - tw) / Math.max(1, rest.length)]);
    out.push(["two_wheeler", tw]);
    return out;
  }
  function sampleType(u) {
    const mix = currentMix();
    let tot = 0; for (const [, f] of mix) tot += f;
    let acc = 0; const x = u * tot;
    for (const [k, f] of mix) { acc += f; if (x <= acc) return k; }
    return mix[mix.length - 1][0];
  }

  function listFor(map, key) {
    let a = map.get(key); if (!a) map.set(key, (a = [])); return a;
  }

  function makeVehicle(m, laneInfo, arr) {
    const T = VEHICLE_TYPES[arr.type], d = DYN[arr.type];
    const small = arr.type === "two_wheeler" || arr.type === "bicycle";
    const maxJit = small ? Math.max(0.1, (laneInfo.width - T.width) / 2 + 0.1) : arr.type === "auto" ? 0.15 : arr.type === "car" ? 0.12 : 0.05;
    const jit = (arr.u1 * 2 - 1) * maxJit;
    return {
      id: nextId++, type: arr.type, movement: m.key, s: T.length, v: 0, lateral: 0, x: 0, y: 0, angle: 0,
      length: T.length, width: T.width, stopped: false,
      gradeSeparated: m.gradeSep, lane: laneInfo.lane, from: m.from, to: m.to, variant: Math.floor(arr.u3 * 4),
      m, li: laneInfo, dyn: d, v0: T.vmax * arr.svf, maxJit, jit, jitT: jit, small,
      xKey: laneInfo.exitKey, eKey: laneInfo.key, granted: false, stopLine: false, region: 0, tpos: 0, idx: 0, tArr: arr.t, t0: time,
      stoppedT: 0, jam: false, acc: 0, tmp: null,
    };
  }

  const tmpPt = { x: 0, y: 0, angle: 0 };
  function place(v) {
    const m = v.m;
    sampleAt(m, v.s - v.length / 2, tmpPt);
    const w = m.exitS > m.stopS ? Math.max(0, Math.min(1, (v.s - m.stopS) / (m.exitS - m.stopS))) : (v.s >= m.exitS ? 1 : 0);
    const off = v.li.off * (1 - w) + v.li.exitOff * w + v.jit;
    v.lateral = off;
    v.x = tmpPt.x - Math.sin(tmpPt.angle) * off;
    v.y = tmpPt.y + Math.cos(tmpPt.angle) * off;
    v.angle = tmpPt.angle;
  }

  /* ---- spawning ---- */
  function spawnAll(dt) {
    for (const m of movs) {
      // arrivals (work accumulator so demand slider reacts immediately)
      if (m.vol > 0) {
        m.acc += (m.vol * demand / 3600) * dt;
        while (m.acc >= m.nextE) {
          m.acc -= m.nextE; m.nextE = -Math.log(1 - m.rng());
          const type = sampleType(m.rng());
          const arr = { t: time, type, svf: Math.max(0.8, Math.min(1.2, 1 + (m.rng() + m.rng() + m.rng() - 1.5) * 0.25)), u1: m.rng(), u3: m.rng() };
          if (m.pending.length < 40) m.pending.push(arr); else dropped++;
        }
      }
      if (!m.pending.length) continue;
      const arr = m.pending[0];
      const T = VEHICLE_TYPES[arr.type];
      // choose lane with most room
      let bestLane = null, bestRoom = -1e9, bestLead = null;
      for (const li of m.lanes) {
        const list = entryLists.get(li.key);  // slip vehicles spawn into the kerbside lane list
        let room = 1e9, lead = null;
        if (list) {
          for (let k = list.length - 1, c = 0; k >= 0 && c < 6; k--, c++) {
            const o = list[k];
            const g = o.s - o.length - T.length;
            if (g < room) { room = g; lead = o; }
          }
        }
        if (room > bestRoom) { bestRoom = room; bestLane = li; bestLead = lead; }
      }
      if (!bestLane) continue;
      const v0 = Math.min(0.85 * T.vmax * arr.svf, bestLead ? bestLead.v + Math.max(0, bestRoom - 2) * 0.6 : 99);
      if (bestRoom < 2.5 + 0.9 * v0 * 0.5 + (bestLead ? 0 : -99)) continue;
      m.pending.shift();
      const v = makeVehicle(m, bestLane, arr);
      v.v = Math.max(0, v0);
      v.t0 = time;
      place(v);
      vehicles.push(v);
      listFor(entryLists, bestLane.key).push(v);
      v.region = 0; v.tpos = v.s;
      spawned++;
    }
  }

  /* ---- bookkeeping lists ---- */
  function buildLists() {
    for (const l of entryLists.values()) l.length = 0;
    for (const l of exitLists.values()) l.length = 0;
    boxList = []; slipVeh = [];
    for (const m of movs) m.byVeh.length = 0;
    for (const v of vehicles) {
      const m = v.m;
      v.m.byVeh.push(v);
      if (m.freeLeft) slipVeh.push(v);
      if (v.s < m.stopS) { v.region = 0; v.tpos = v.s; v.eKey = m.freeLeft && v.s >= m.divS ? `${m.from}|fl` : v.li.key; listFor(entryLists, v.eKey).push(v); }
      else if (v.s < m.exitS) { v.region = 1; v.tpos = v.s; if (!m.gradeSep) boxList.push(v); }
      else { v.region = 2; v.tpos = m.axU ? (v.x + Math.cos(v.angle) * v.length / 2) * m.axU[0] + (v.y + Math.sin(v.angle) * v.length / 2) * m.axU[1] - m.axD : v.s - m.tBase; v.xKey = m.freeLeft && v.s < m.mergeS ? v.li.slipKey : v.li.exitKey; listFor(exitLists, v.xKey).push(v); }
    }
    const cmp = (a, b) => b.tpos - a.tpos;
    for (const l of entryLists.values()) { l.sort(cmp); for (let i = 0; i < l.length; i++) l[i].idx = i; }
    for (const l of exitLists.values()) { l.sort(cmp); for (let i = 0; i < l.length; i++) l[i].idx = i; }
  }

  /* ---- leader search ---- */
  let Lgap = 0, Lv = 0, Lo = null;
  const overlapLat = (a, b) => Math.abs(a.jit - b.jit) < (a.width + b.width) / 2 + 0.05;

  function scanList(list, v, base) {
    // list sorted front-first; vehicles before v.idx are ahead
    for (let k = v.idx - 1, c = 0; k >= 0 && c < 10; k--, c++) {
      const o = list[k];
      if (!overlapLat(v, o)) continue;
      const g = o.tpos - o.length - v.tpos + base;
      if (g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
      break;
    }
  }
  function findLeader(v) {
    Lgap = 1e9; Lv = 0; Lo = null;
    const m = v.m;
    if (v.region === 0) {
      scanList(entryLists.get(v.eKey), v, 0);
    } else if (v.region === 2) {
      scanList(exitLists.get(v.xKey), v, 0);
    } else {
      const list = exitLists.get(v.m.freeLeft ? v.li.slipKey : v.li.exitKey);
      if (list && list.length) {
        const o = list[list.length - 1];
        const g = (m.exitS - v.s) + o.tpos - o.length;
        if (g < 40 && Math.abs(v.jit - o.jit) < (v.width + o.width) / 2 + 0.3 && g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
      }
    }
    if (slipVeh.length && (v.region === 2 || m.freeLeft) && !m.gradeSep) {
      const ch0 = Math.cos(v.angle), sh0 = Math.sin(v.angle);
      for (const o of slipVeh) {
        if (o === v) continue;
        const dx = o.x - v.x, dy = o.y - v.y;
        const along = dx * ch0 + dy * sh0;
        if (along <= 0 || along > 30) continue;
        if (Math.abs(-dx * sh0 + dy * ch0) > (v.width + o.width) / 2 + 0.3) continue;
        if (Math.cos(angDelta(o.angle, v.angle)) < 0.7) continue;
        const g0 = along - (v.length + o.length) / 2;
        if (g0 < -0.3) continue;
        if (g0 < Lgap) { Lgap = g0; Lv = o.v; Lo = o; }
      }
    }
    if (m.gradeSep || v.region === 2) return;
    if (v.region === 0 && m.stopS - v.s > 30 && Lo) return;
    const ch = Math.cos(v.angle), sh = Math.sin(v.angle);
    for (const o of boxList) {
      if (o === v) continue;
      let g;
      if (o.m === m) {
        if (o.li !== v.li && o.m.exitS > o.m.stopS && Math.abs(o.li.off - v.li.off) > 1.2 && Math.abs(o.li.exitOff - v.li.exitOff) > 1.2) continue;
        if (o.li === v.li || true) {
          if (o.s <= v.s) continue;
          if (o.li !== v.li && !(Math.abs(o.lateral - v.lateral) < (v.width + o.width) / 2 + 0.2)) continue;
          g = o.s - o.length - v.s;
        }
      } else {
        const dx = o.x - v.x, dy = o.y - v.y;
        const along = dx * ch + dy * sh;
        if (along <= 0 || along > 30) continue;
        const cr = Math.abs(-dx * sh + dy * ch);
        if (cr > (v.width + o.width) / 2 + 0.3) continue;
        if (Math.cos(angDelta(o.angle, v.angle)) < 0.7) continue;
        g = along - (v.length + o.length) / 2;
        if (g < -0.3) continue; // already side by side: never let overlapping vehicles block each other
      }
      if (g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
    }
  }

  /* ---- reservation / grants ---- */
  function timeToCover(d, v0, a) {
    if (d <= 0) return 0;
    return (-v0 + Math.sqrt(v0 * v0 + 2 * a * d)) / a;
  }
  function zonesClear(v) {
    const m = v.m;
    for (const z of m.zones) {
      const distMe = z.sMe - v.s;
      const tIn = timeToCover(distMe, v.v, v.dyn.a);
      const tOut = tIn + (v.length + 1.5) / Math.max(3, v.v);
      const om = movs[z.o];
      for (const o of om.byVeh) {
        let committed = o.granted || o.s >= om.stopS;
        if (!committed) {
          if (om.rank <= m.rank || o.v < 3 || om.stopS - o.s > 45 || om.sig === "red" || o.stopLine) continue;
          if (om.sig === "amber" && o.v * o.v / (2 * o.dyn.b) < om.stopS - o.s) continue;
        }
        const dO = z.sOther - o.s;
        if (dO + o.length < -1.0) continue;
        const ve = Math.max(o.v, 2.0);
        const oIn = Math.max(0, dO) / ve, oOut = Math.max(0, dO + o.length) / ve;
        if (z.type === "merge") {
          if (dO < -0.3) continue;
          if (Math.abs(tIn - oIn) < 2.0) return false;
        } else {
          if (!(tOut + 1.2 <= oIn || tIn >= oOut + 1.5)) return false;
        }
      }
    }
    return true;
  }

  const requesters = [];
  function decideGrants() {
    requesters.length = 0;
    for (const v of vehicles) {
      if (v.granted || v.region !== 0) { v.stopLine = false; continue; }
      const m = v.m, d = m.stopS - v.s;
      const sig = m.sig;
      const brake = v.v * v.v / (2 * v.dyn.b);
      let go = true;
      if (sig === "red") go = false;
      else if (sig === "amber") go = !(brake < d - 0.3);
      if (!go && (m.turn === "right" || m.turn === "u_turn") && m.phases.includes(sigIdx) && v.v < 1.5 && d < 3.5 &&
          (sigSub === "amber" || (sigSub === "allred" && sigRem > 0.6))) go = true;
      if (!go) { v.stopLine = true; continue; }
      const horizon = Math.max(12, brake + 8);
      if (d > horizon) { v.stopLine = false; continue; }
      v.stopLine = true; // until granted
      requesters.push(v);
    }
    requesters.sort((a, b) => (a.m.stopS - a.s) - (b.m.stopS - b.s));
    for (const v of requesters) {
      // blocked by an ungranted leader in the same lane?
      const list = entryLists.get(v.eKey);
      let blocked = false;
      for (let k = v.idx - 1, c = 0; k >= 0 && c < 10; k--, c++) {
        const o = list[k];
        if (!overlapLat(v, o)) continue;
        if (!o.granted) blocked = true;
        break;
      }
      if (blocked) continue;
      const ex = exitLists.get(v.m.freeLeft ? v.li.slipKey : v.li.exitKey);
      if (ex && ex.length) { const o = ex[ex.length - 1]; if (o.tpos - o.length < 6) continue; }
      if (zonesClear(v)) { v.granted = true; v.stopLine = false; }
    }
  }

  /* ---- dynamics ---- */
  function idm(v, v0, gap, dv) {
    const d = v.dyn;
    const vr = v.v / v0;
    let acc = d.a * (1 - vr * vr * vr * vr);
    if (gap < 1e8) {
      const sStar = d.s0 + Math.max(0, v.v * d.T + (v.v * dv) / (2 * Math.sqrt(d.a * d.b)));
      const g = Math.max(0.1, gap);
      acc -= d.a * (sStar / g) * (sStar / g);
    }
    return Math.max(-9, acc);
  }

  function filterShift(v) {
    // two-wheeler: find lateral position that clears the blocking leader
    const o = Lo; if (!o) return;
    const list = v.region === 0 ? entryLists.get(v.eKey) : v.region === 2 ? exitLists.get(v.xKey) : null;
    if (!list) return;
    const clear = (c) => {
      if (Math.abs(c) > v.maxJit + 1e-6) return false;
      for (let k = v.idx - 1, n = 0; k >= 0 && n < 8; k--, n++) {
        const q = list[k];
        if (q.tpos - q.length - v.tpos > 12) continue;
        if (Math.abs(c - q.jit) < (v.width + q.width) / 2 + 0.05) return false;
      }
      return true;
    };
    const cands = [o.jit + (v.width + o.width) / 2 + 0.06, o.jit - (v.width + o.width) / 2 - 0.06];
    let best = null;
    for (const c of cands) if (clear(c) && (best == null || Math.abs(c - v.jit) < Math.abs(best - v.jit))) best = c;
    if (best != null) v.jitT = best;
  }

  function accelerate() {
    for (const v of vehicles) {
      const m = v.m;
      findLeader(v);
      let gap = Lgap, lv = Lv;
      if (v.small && Lo && Lgap < 8 && v.v < 5 && v.region !== 1) filterShift(v);
      if (v.stopLine && v.region === 0) {
        const g = m.stopS - v.s;
        if (g < gap) { gap = g; lv = 0; }
      }
      const vl = m.vlim[Math.min(m.N - 1, Math.max(0, Math.floor(v.s)))] ;
      const v0 = Math.min(v.v0, vl);
      v.acc = idm(v, Math.max(0.5, v0), gap, v.v - lv);
    }
  }

  function integrate(dt) {
    for (const v of vehicles) {
      const nv = Math.max(0, v.v + v.acc * dt);
      v.s += (v.v + nv) * 0.5 * dt;
      v.v = nv;
      v.stopped = nv < 0.5;
      if (nv < 0.5) { v.stoppedT += dt; if (v.stoppedT > jamThresh) v.jam = true; }
      else if (nv > 2) { v.stoppedT = 0; v.jam = false; }
      if (v.jit !== v.jitT) {
        const dj = v.jitT - v.jit, st = 1.0 * dt;
        v.jit = Math.abs(dj) <= st ? v.jitT : v.jit + Math.sign(dj) * st;
      }
      place(v);
    }
  }

  function cleanup() {
    let w = 0;
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (v.s - v.length / 2 >= v.m.L) {
        exited++;
        const a = appr[v.from];
        const tt = time - v.tArr;
        const dl = Math.max(0, tt - v.m.L / v.v0);
        a.delaySum += dl; a.count++; a.exits.push(time);
        binCount++;
      } else vehicles[w++] = v;
    }
    vehicles.length = w;
  }

  const sim = {
    get time() { return time; },
    vehicles,
    movements: movs.map((m) => ({ key: m.key, from: m.from, to: m.to, turn: m.turn, zones: m.zones.length })),
    cycle_s: isSignal ? cycle : null,
    step(dt) {
      if (dt > 0.2) dt = 0.2;
      time += dt;
      updateSignal(time);
      buildLists();
      spawnAll(dt);
      decideGrants();
      accelerate();
      integrate(dt);
      cleanup();
      while (time - binStart >= HIST_BIN) {
        binStart += HIST_BIN;
        history.push({ t: binStart, exited: binCount, vpm: binCount * (60 / HIST_BIN) });
        binCount = 0;
        if (history.length > HIST_MAX) history.shift();
      }
    },
    signalState(key) { return sigMap.get(key) || "none"; },
    phaseIndex() { return isSignal ? sigIdx : null; },
    phaseInfo() { return isSignal ? { index: sigIdx, sub: sigSub, remaining: sigRem } : null; },
    setDemandScale(x) { demand = Math.max(0, x); },
    getDemandScale() { return demand; },
    setTwoWheelerShare(f) { twOverride = f == null ? null : Math.max(0, Math.min(0.95, f)); },
    getTwoWheelerShare() {
      if (twOverride != null) return twOverride;
      const e = baseMix.find(([k]) => k === "two_wheeler");
      const tot = baseMix.reduce((a, [, f]) => a + f, 0) || 1;
      return e ? e[1] / tot : 0;
    },
    stats() {
      const per = {};
      let dsum = 0, dcnt = 0, queueTot = 0, jammed = 0;
      for (const id in appr) per[id] = { queue: 0, throughput_vph: 0, avg_delay_s: 0 };
      for (const v of vehicles) {
        if (v.region === 0 && v.v < 1) { per[v.from].queue++; queueTot++; }
        if (v.jam) jammed++;
      }
      const win = Math.min(300, Math.max(time, 1));
      for (const id in appr) {
        const a = appr[id];
        let k = 0;
        const lim = time - win;
        // prune old entries lazily
        while (k < a.exits.length && a.exits[k] < lim) k++;
        if (k > 0) a.exits.splice(0, k);
        per[id].throughput_vph = (a.exits.length * 3600) / win;
        per[id].avg_delay_s = a.count ? a.delaySum / a.count : 0;
        dsum += a.delaySum; dcnt += a.count;
      }
      // throughput over last 60 s from bins (+ partial)
      let last6 = 0; const bins = history.slice(-6);
      for (const b of bins) last6 += b.exited;
      const span = bins.length * HIST_BIN + (time - binStart);
      const vpm = span > 0 ? ((last6 + binCount) * 60) / span : 0;
      return {
        time, spawned, exited, dropped, inNetwork: vehicles.length, queue: queueTot, jammed,
        perApproach: per, avg_delay_s: dcnt ? dsum / dcnt : 0, throughput_vpm: vpm,
        history: history.map((h) => ({ ...h })),
      };
    },
  };
  return sim;
}
