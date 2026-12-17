/**
 * IMVT network simulation (v0.8): one sim.js instance per junction on a shared clock, joined by link roads. Pure (no DOM).
 *
 *   import { createNetworkSim } from "./network-sim.js";
 *   const net = createNetworkSim(network, geometries, { seed: 1, timing: { J1: results.junctions.J1.signal_timing } });
 *   for (let t = 0; t < 600; t += 0.1) net.step(0.1);
 *   net.stats()
 *
 * createNetworkSim(network, geometries?, { seed = 1, timing = null, demandScale = 1, twShare = null, warmupS = 0 })
 *   network     a Network ({ junctions:[{id, scenario, offset_s}], links, inflows, turns }); never mutated.
 *   geometries  { J1: geometry, ... } or an array in junction order (buildGeometry output); built when missing.
 *   timing      { J1: Results.signal_timing, ... } (optional greens per junction).
 *   Movement volumes come from solveVolumes (network-solve.js, the JS mirror of imvt/network.py). ONLY boundary arms spawn vehicles;
 *   a vehicle whose front reaches the end of its exit path on a linked arm is handed to the neighbour (same id, type, speed and
 *   accumulated delay), enters the nearest lane and picks its movement by that arm's turn shares. While the neighbour's entry lane has
 *   no room the vehicle follows the tail of that queue and stops at the exit end, so queues back up through the upstream junction
 *   (spillback). Each junction's signal clock is shifted by offset_s (cycle position = (t - offset) mod cycle).
 * Returned object:
 *   step(dt), time, ids (junction ids), sims { id: sim }, geometry(id), scenario(id), vehicles (flat list), signalState(id, key),
 *   setDemandScale(x), setTwoWheelerShare(f|null), getTwoWheelerShare(), setLaneDiscipline(x), setOffset(id, s), flows (solver output),
 *   stats() -> { time, spawned, exited, injected, transferred, inNetwork, queue, jammed, avg_delay_s, throughput_vpm, history,
 *                perApproach: {"J1:N": {queue, throughput_vph, avg_delay_s}}, junctions: { J1: sim.stats() },
 *                links: [{ id, a, b, length_m, volume_ab_vph, volume_ba_vph, flow_ab_vph, flow_ba_vph, vehicles_ab, vehicles_ba,
 *                          queue_ab_m, queue_ba_m, spillback_ab, spillback_ba, spillback_s_ab, spillback_s_ba }], spillback: ["L1:ab", ...] }
 *   (ab = traffic leaving junction/arm a of the link towards b.)
 *
 * createNetworkSimCore(opts) / createNetworkSimLayer(L, map, opts) are in network-sim-layer.js (also re-exported by it):
 *   createNetworkSimLayer(L, map, { network, geometries?, seed, linkedTo, asphaltOpacity, timing, debounceMs })
 *     same control API as sim-layer.js createSimLayer: play, pause, toggle, setSpeed, setDemand, setTwoWheelerShare, setLaneDiscipline,
 *     reset, stats(), onTick(fn), destroy(), setAsphaltOpacity, setHeat, setBadges, redraw, fit({radius, junction}), flush(), plus
 *     setNetwork(network, {immediate}) (debounced rebuild, clock/speed/demand kept) and setActiveJunction(id) (highlight ring).
 */
import { buildGeometry } from "./geom.js";
import { linkTapersFor } from "./lane-changes.js";
import { createSim, VEHICLE_TYPES } from "./sim.js";
import { toXY } from "./geo.js";
import { solveFlows, partners, armKey, linkLengthM, clone } from "./network-solve.js";
import { rampNetwork } from "./ramp-point.js";

const HIST_BIN = 10;
const LATSIGN = -1;

function hash2(a, b) {
  let h = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; h = Math.imul(h, 2246822519); h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

export function createNetworkSim(network0, geometries = null, opts = {}) {
  const network = rampNetwork(network0);   // v0.18.1: merge / split points are real merges (an extra lane beside the host road), not junction boxes
  const o = { seed: 1, timing: null, demandScale: 1, twShare: null, warmupS: 0, ...opts };
  const flows = solveFlows(network);
  const partner = partners(network);
  const ids = network.junctions.map((j) => j.id);
  const geoOf = (j, i) => (geometries && (Array.isArray(geometries) ? geometries[i] : geometries[j.id])) || buildGeometry(j.scenario, { links: linkTapersFor(network, j.id) });

  let nextId = 1;
  const idGen = { next: () => nextId++, release: () => { nextId--; } };
  const netExit = { n: 0, delaySum: 0, times: [] };
  const hist = []; let binStart = 0, binCount = 0;
  const onExit = (v, dl) => { netExit.n++; netExit.delaySum += (v.carry || 0) + dl; netExit.times.push(sim_time()); binCount++; };
  let time = 0;
  const sim_time = () => time;

  const J = new Map(); // id -> { id, index, scenario, geometry, sim, armById }
  network.junctions.forEach((j, i) => {
    const sc = clone(j.scenario);
    for (const m of sc.movements || []) m.volume_vph = m.allowed !== false ? (flows.demand[`${j.id}:${m.from_approach}:${m.turn}`] || 0) : 0;
    const g = geoOf(j, i);
    const inbound = {};
    for (const a of sc.approaches) { const k = armKey(j.id, a.id); if (partner.has(k)) inbound[a.id] = { ...(flows.shares[k] || {}) }; }
    const timing = o.timing ? (o.timing[j.id] || (o.timing.greens_s ? o.timing : null)) : null;
    const sim = createSim(sc, g, {
      seed: o.seed + i * 101, timing, demandScale: o.demandScale, twShare: o.twShare, signalOffset: j.offset_s || 0,
      inbound: Object.keys(inbound).length ? inbound : null, idGen, onExit,
    });
    J.set(j.id, { id: j.id, index: i, scenario: sc, geometry: g, sim, armById: new Map(g.arms.map((a) => [a.id, a])) });
  });

  /* ---- link bookkeeping ---- */
  const dirs = []; // one per direction of every link: traffic leaving `from` arm and entering `to` arm
  const dirByArm = new Map();
  for (const l of network.links || []) {
    const mk = (src, dst, tag) => {
      const d = { link: l, tag, from: src, to: dst, blockedFor: 0, spillS: 0, xfer: [], vehicles: 0, queue_m: 0, spillback: false };
      dirs.push(d); dirByArm.set(armKey(src.junction, src.arm), d);
    };
    mk(l.a, l.b, "ab"); mk(l.b, l.a, "ba");
  }

  /** Where the two arms of a link really meet (v0.13): the far end of A's exit lane 0 against the far end of B's entry lane 0, in metres along and across A's heading
   *  (along < 0: the drawn roads overlap, > 0: there is a gap). A vehicle is handed over where B's road physically starts, and keeps its place across the road. */
  const origin = network.junctions.length ? network.junctions[0].scenario : null;
  const jointOf = (A, armA, B, armB) => {
    try {
      const aA = A.armById.get(armA), aB = B.armById.get(armB), eA = aA && aA.exit[0], eB = aB && aB.entry[0];
      if (!eA || !eB || !origin || !Number.isFinite(A.scenario.lat) || !Number.isFinite(B.scenario.lat)) return { dm: 0, lat: 0 };
      const c = eA.centre, pA = c[c.length - 1], qA = c[c.length - 2] || pA, pB = eB.centre[0];
      const oA = toXY(origin, A.scenario.lat, A.scenario.lon), oB = toXY(origin, B.scenario.lat, B.scenario.lon);
      let hx = pA[0] - qA[0], hy = pA[1] - qA[1];
      const hl = Math.hypot(hx, hy) || 1; hx /= hl; hy /= hl;
      const dx = pB[0] + oB[0] - (pA[0] + oA[0]), dy = pB[1] + oB[1] - (pA[1] + oA[1]);
      const along = dx * hx + dy * hy, lat = -dx * hy + dy * hx;
      if (Math.abs(along) > 40 || Math.abs(lat) > 8) return { dm: 0, lat: 0 };   // not the same point (a link drawn over a long way): leave it
      return { dm: Math.min(0, along), lat };
    } catch { return { dm: 0, lat: 0 }; }
  };

  // gates: exit onto a link road
  for (const d of dirs) {
    const A = J.get(d.from.junction), B = J.get(d.to.junction);
    const armA = d.from.arm, armB = d.to.arm;
    const jt = jointOf(A, armA, B, armB);
    // v0.18.1: where the two roads have different lane counts (only the automatic link taper changes them) lane k of A continues as lane k + (nB - nA) of B: the lanes are
    // anchored on the median side, so no two lanes of A are mapped onto one lane of B (that was a hard stop at the end of A); a dropped kerb lane merged on A already
    const noSteps = (arm, dir) => !arm || !arm.profile || !arm.profile[dir] || !(arm.profile[dir].steps || []).length;
    const aA0 = A.armById.get(armA), aB0 = B.armById.get(armB);
    const laneAdj = aA0 && aB0 && noSteps(aA0, "out") && noSteps(aB0, "in") && aA0.exit.length && aB0.entry.length ? aB0.entry.length - aA0.exit.length : 0;
    const planOf = (v) => {
      if (v.xfer !== undefined) return v.xfer;
      const idx = Number(String(v.li.exitKey).split("|")[1]);
      const k = Number.isFinite(idx) ? idx : 0;
      const plan = B.sim.planInbound(armB, v.id, Math.max(0, Math.min((aB0 ? aB0.entry.length : 1) - 1, k + laneAdj)));
      return (v.xfer = plan ? { plan, laneIdx: k } : null);
    };
    A.sim.setGate(armA, {
      dm: jt.dm,
      ahead(v) {
        const x = planOf(v);
        if (!x) return null;
        const r = B.sim.inboundLeader(x.plan, v.type);
        let best = r ? { gap: (v.m.L + jt.dm - v.s) + r.gap, v: r.v } : null;
        // v0.18.1: vehicles still on this road that are about to take the SAME lane of the neighbour (two exit lanes feeding fewer lanes) are leaders too, so the
        // merge at the joint is a zip (gradual slowing) and not a hard stop at the end of the road
        for (const o of A.sim.vehicles) {
          if (o === v || o.region !== 2 || o.m.to !== armA || o.s <= v.s || o.s - v.s > 80) continue;
          const ox = planOf(o);
          if (!ox || ox.plan.li !== x.plan.li) continue;
          const g = o.s - o.length - v.s;
          if (!best || g < best.gap) best = { gap: Math.max(0.05, g), v: o.v };
        }
        return best;
      },
      accept(v, delay) {
        const x = planOf(v);
        if (!x) { onExit(v, delay); return true; } // dead end: the vehicle leaves the network here
        const wA = (A.armById.get(armA).exit[x.laneIdx] || {}).width || 3.5, wB = x.plan.li.width || 3.5;
        const jB = typeof x.plan.li.lane === "number" ? x.plan.li.lane : 0;
        const nv = B.sim.inject(x.plan, {
          id: v.id, type: v.type, svf: v.svf, u1: hash2(v.id, 5), u3: ((v.variant || 0) + 0.5) / 4,
          carry: (v.carry || 0) + delay, v: v.v, s: Math.max(0, v.s - (v.m.L + jt.dm)),
          dev: v.lateral - v.li.exitOff, laneShift: jB * wB - x.laneIdx * wA + LATSIGN * jt.lat,
        });
        if (!nv) return false;
        d.xfer.push(time);
        return true;
      },
    });
  }

  // v0.18.1: the speed limit changes over the last 30 m of a road, not as a step where the neighbour's road starts
  for (const d of dirs) {
    const A = J.get(d.from.junction), B = J.get(d.to.junction);
    const lim = (B.armById.get(d.to.arm) || {}).speedKmh;
    if (Number.isFinite(lim) && A.sim.setExitLimit) A.sim.setExitLimit(d.from.arm, lim);
  }
  const sims = {}; for (const [id, j] of J) sims[id] = j.sim;

  function trackSpillback(dt) {
    for (const d of dirs) d.blocked = false;
    for (const j of J.values()) {
      for (const v of j.sim.vehicles) {
        if (v.region !== 2 || v.v >= 0.5) continue;
        const d = dirByArm.get(armKey(j.id, v.m.to));
        if (d && v.tpos - v.length < 15) d.blocked = true;
      }
    }
    for (const d of dirs) {
      d.blockedFor = d.blocked ? d.blockedFor + dt : 0;
      d.spillback = d.blockedFor >= 3;
      if (d.spillback) d.spillS += dt;
    }
  }

  const net = {
    network, ids, sims, flows,
    get time() { return time; },
    junction: (id) => J.get(id),
    geometry: (id) => J.get(id).geometry,
    scenario: (id) => J.get(id).scenario,
    get vehicles() { const out = []; for (const j of J.values()) for (const v of j.sim.vehicles) out.push(v); return out; },
    signalState: (id, key) => J.get(id).sim.signalState(key),
    step(dt) {
      if (dt > 0.2) dt = 0.2;
      time += dt;
      for (const j of J.values()) j.sim.step(dt);
      trackSpillback(dt);
      while (time - binStart >= HIST_BIN) {
        binStart += HIST_BIN; hist.push({ t: binStart, exited: binCount, vpm: binCount * (60 / HIST_BIN) }); binCount = 0;
        if (hist.length > 36) hist.shift();
      }
    },
    advance(seconds, dt = 0.1) { for (let t = 0; t < seconds - 1e-9; t += dt) net.step(dt); },
    setDemandScale(x) { for (const j of J.values()) j.sim.setDemandScale(x); },
    setTwoWheelerShare(f) { for (const j of J.values()) j.sim.setTwoWheelerShare(f); },
    getTwoWheelerShare() { return J.get(ids[0]).sim.getTwoWheelerShare(); },
    setLaneDiscipline(x) { for (const j of J.values()) { j.scenario.lane_discipline = x; j.sim.setLaneDiscipline(x); } },
    getLaneDiscipline() { return J.get(ids[0]).sim.getLaneDiscipline(); },
    setOffset(id, s) { J.get(id).sim.setSignalOffset(s); },
    /** Network totals; per-link figures need a scan of the vehicles, so call it at UI rate, not per step. */
    stats() {
      const per = {}, junctions = {};
      let busN = 0, busSum = 0, othN = 0, othSum = 0;
      let waiting = 0, spawned = 0, injected = 0, transferred = 0, inNet = 0, queue = 0, jammed = 0, dropped = 0, exited = 0;
      for (const [id, j] of J) {
        const st = j.sim.stats();
        junctions[id] = st;
        busN += st.busCount; busSum += st.busDelaySum; othN += st.otherCount; othSum += st.otherDelaySum;
        waiting += st.waiting; spawned += st.spawned; injected += st.injected; transferred += st.transferred; inNet += st.inNetwork; queue += st.queue; jammed += st.jammed; dropped += st.dropped; exited += st.exited;
        for (const a in st.perApproach) per[armKey(id, a)] = st.perApproach[a];
      }
      exited = netExit.n + 0 * exited;
      const lim = time - 300; let k = 0;
      while (k < netExit.times.length && netExit.times[k] < lim) k++;
      if (k > 0) netExit.times.splice(0, k);
      // per link direction: vehicles on the link, queue length back from the downstream stop line, spillback
      for (const d of dirs) { d.vehicles = 0; d.queue_m = 0; }
      for (const j of J.values()) for (const v of j.sim.vehicles) {
        if (v.region === 2) {
          const d = dirByArm.get(armKey(j.id, v.m.to));
          if (!d) continue;
          d.vehicles++;
          if (v.v < 1) { const B = J.get(d.to.junction); const gm = B.geometry.movements.find((q) => q.from === d.to.arm); d.queue_m = Math.max(d.queue_m, (gm ? gm.stopS : 0) + (v.m.L - v.s) + v.length); }
        } else if (v.region === 0) {
          const d = dirByArm.get(armKey(j.id, v.from)); // vehicles queueing on a linked arm belong to the link that feeds it (the partner direction)
          const feed = d ? dirByArm.get(armKey(d.to.junction, d.to.arm)) : null;
          void feed;
          const pk = partner.get(armKey(j.id, v.from));
          if (!pk) continue;
          const dd = dirByArm.get(pk);
          if (!dd) continue;
          dd.vehicles++;
          if (v.v < 1) dd.queue_m = Math.max(dd.queue_m, v.m.stopS - v.s + v.length);
        }
      }
      const win = Math.min(300, Math.max(time, 1));
      const links = (network.links || []).map((l) => {
        const ab = dirs.find((d) => d.link === l && d.tag === "ab"), ba = dirs.find((d) => d.link === l && d.tag === "ba");
        const fl = (d) => d.xfer.filter((t) => t >= time - win).length * 3600 / win;
        for (const d of [ab, ba]) { const c = d.xfer.findIndex((t) => t >= time - 300); if (c > 0) d.xfer.splice(0, c); }
        return {
          id: l.id, a: l.a, b: l.b, length_m: linkLengthM(network, l),
          volume_ab_vph: flows.exits[armKey(l.a.junction, l.a.arm)] || 0, volume_ba_vph: flows.exits[armKey(l.b.junction, l.b.arm)] || 0,
          flow_ab_vph: fl(ab), flow_ba_vph: fl(ba), vehicles_ab: ab.vehicles, vehicles_ba: ba.vehicles,
          queue_ab_m: ab.queue_m, queue_ba_m: ba.queue_m, spillback_ab: ab.spillback, spillback_ba: ba.spillback, spillback_s_ab: ab.spillS, spillback_s_ba: ba.spillS,
        };
      });
      const spill = [];
      for (const l of links) { if (l.spillback_ab) spill.push(`${l.id}:ab`); if (l.spillback_ba) spill.push(`${l.id}:ba`); }
      let last6 = 0; const bins = hist.slice(-6);
      for (const b of bins) last6 += b.exited;
      const span = bins.length * HIST_BIN + (time - binStart);
      return {
        time, spawned, exited, injected, transferred, dropped, inNetwork: inNet, onScreen: inNet, waiting, queue, jammed,
        avg_delay_s: netExit.n ? netExit.delaySum / netExit.n : 0,
        bus_delay_s: busN ? busSum / busN : null, other_delay_s: busN && othN ? othSum / othN : null, busCount: busN,
        throughput_vpm: span > 0 ? ((last6 + binCount) * 60) / span : 0, throughput_vph: (netExit.times.length * 3600) / win,
        perApproach: per, junctions, links, spillback: spill, history: hist.map((h) => ({ ...h })),
      };
    },
  };
  if (o.warmupS > 0) net.advance(o.warmupS);
  return net;
}
