// Network (v0.8) helpers: pure functions, no DOM. A network is up to four junctions joined by link roads.
//
//   Network { name, junctions: [{ id, scenario, offset_s }], links: [{ id, a: {junction, arm}, b: {junction, arm} }],
//             inflows: { "J1:N": vph }, turns: { "J1:N": { left, through, right, u_turn } (percent) },
//             green_wave: { enabled, route: [ids], speed_kmh, direction: "forward"|"both" } }
//
// Traffic is entered as entry volumes at boundary arms plus turn percentages at every arm; the movement volumes inside each
// junction's Scenario are derived from them (`solveVolumes`, a JS mirror of imvt/network.py `solve_volumes`). A single junction is
// a one-junction network with no links, so every file and every saved state has the same shape.
import { cloneScenario, TURNS } from "./logic.js";
import { destinations } from "./destinations.js";
import { migrateNetwork } from "./parallel-groups.js";
import { buildGeometry, armPoint } from "./geom.js";
import { toLatLon, toXY, bearingOfXY } from "./geo.js";
import * as E from "./scenario-edit.js";

export const MAX_JUNCTIONS = 16;  // v0.14: drawn road networks
export const MAX_ENTRIES = 24;    // v0.17.1: + roads without junctions ("road" pseudo-junctions: 2 arms, uncontrolled), which do not count toward the 16
/** A "road" entry: a plain road that meets nothing at its level, modelled as a 2-arm through pseudo-junction (kind: "road"). */
export const isRoadJ = (j) => !!j && j.kind === "road";
/** v0.18: a merge / split point (where a ramp joins / leaves a road): a real junction shown in an accent colour. */
export const isRampJ = (j) => !!j && (j.kind === "merge" || j.kind === "split");
/** What the junction is called on the map and in the picker: its label ("M1", "S1") or its id. */
export const junctionTag = (j) => (j && j.label) || (j && j.id) || "";
/** Junctions the user sees and the 16-junction cap counts (everything but the "road" pseudo-junctions). */
export const realJunctions = (net) => (net && net.junctions ? net.junctions.filter((j) => !isRoadJ(j)) : []);
export const hasRoadJ = (net) => !!net && net.junctions.some(isRoadJ);
/** Runs as a network (net core, links, per-junction results)? More than one entry, or a road pseudo-junction (it needs the network's shared roads / entry boxes). */
export const isMulti = (net) => !!net && (net.junctions.length > 1 || hasRoadJ(net));
export const NETWORK_FILE_VERSION = 2;
export const DEFAULT_TURN_SPLIT = { left: 20, through: 60, right: 20, u_turn: 0 };
export const armKey = (junction, arm) => `${junction}:${arm}`;
export const splitKey = (key) => { const i = key.indexOf(":"); return [key.slice(0, i), key.slice(i + 1)]; };
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;

export const cloneNetwork = (n) => (n == null ? n : JSON.parse(JSON.stringify(n)));
export const defaultGreenWave = () => ({ enabled: false, route: [], speed_kmh: 30, direction: "both" });

/** Does this arm take traffic in (it can have an entry volume and turn percentages)? */
export const hasEntry = (a) => !!a && !a.exit_only && a.lanes > 0;
export const junctionOf = (net, id) => (net.junctions || []).find((j) => j.id === id) || null;
export const scenarioOf = (net, id) => { const j = junctionOf(net, id); return j ? j.scenario : null; };

/** Link joining this arm, or undefined. */
export const linkOfArm = (net, jid, arm) => (net.links || []).find((l) => (l.a.junction === jid && l.a.arm === arm) || (l.b.junction === jid && l.b.arm === arm));
/** The arm at the other end of the link that joins (jid, arm), or null. */
export function farEnd(net, jid, arm) {
  const l = linkOfArm(net, jid, arm);
  if (!l) return null;
  return l.a.junction === jid && l.a.arm === arm ? l.b : l.a;
}
export const linkedKeys = (net) => new Set((net.links || []).flatMap((l) => [armKey(l.a.junction, l.a.arm), armKey(l.b.junction, l.b.arm)]));
export const isBoundary = (net, jid, arm) => !linkOfArm(net, jid, arm);

/* ------------------------------------------------------------------------------------------------ construction + migration */
const turnsOfArm = (sc, armId) => (sc.movements || []).filter((m) => m.from_approach === armId && m.allowed !== false);

/** Percentages of an arm's allowed movements, from their current volumes (null when the arm carries nothing). */
export function sharesFromVolumes(sc, armId) {
  const ms = turnsOfArm(sc, armId);
  const total = ms.reduce((a, m) => a + (m.volume_vph || 0), 0);
  if (!(total > 0)) return null;
  const out = { left: 0, through: 0, right: 0, u_turn: 0 };
  for (const m of ms) out[m.turn] = round2(((m.volume_vph || 0) / total) * 100);
  return out;
}
/** Default shares for an arm that has no numbers yet: 60/20/20 over the allowed turns. */
export function defaultShares(sc, armId) {
  const ms = turnsOfArm(sc, armId);
  const out = { left: 0, through: 0, right: 0, u_turn: 0 };
  const turns = ms.length ? ms.map((m) => m.turn) : ["left", "through", "right"];
  const w = turns.reduce((a, t) => a + DEFAULT_TURN_SPLIT[t], 0) || 1;
  for (const t of turns) out[t] = round2((DEFAULT_TURN_SPLIT[t] / w) * 100);
  return out;
}

/**
 * Fill entry volumes (boundary arms) and turn percentages (every arm) of the given junctions from the movement volumes now in their
 * scenarios. This is how a single junction (or an imported one) becomes a network without changing a single number.
 * `only` limits it to one junction id; `force` overwrites values that already exist. Mutates `net`.
 */
export function syncFromVolumes(net, { only = null, force = true, arms = null } = {}) {
  net.inflows = net.inflows || {}; net.turns = net.turns || {};
  const linked = linkedKeys(net);
  for (const j of net.junctions) {
    if (only && j.id !== only) continue;
    const sc = j.scenario;
    for (const a of sc.approaches || []) {
      if (!hasEntry(a)) continue;
      const key = armKey(j.id, a.id);
      if (arms && !arms.includes(key)) continue;
      const total = turnsOfArm(sc, a.id).reduce((s, m) => s + (m.volume_vph || 0), 0);
      if (!linked.has(key) && (force || net.inflows[key] == null)) net.inflows[key] = Math.round(total);
      if (force || net.turns[key] == null) net.turns[key] = sharesFromVolumes(sc, a.id) || (net.turns[key] || defaultShares(sc, a.id));
    }
  }
  return net;
}

/** Wrap one Scenario as a one-junction network (the numbers do not change). */
export function scenarioToNetwork(sc, { name = null } = {}) {
  const scenario = cloneScenario(sc);
  scenario.movements = scenario.movements || [];
  const net = { name: name || scenario.name || "Network", junctions: [{ id: "J1", scenario, offset_s: 0 }], links: [], inflows: {}, turns: {}, green_wave: defaultGreenWave() };
  return syncFromVolumes(net);
}

const isScenario = (o) => !!o && typeof o === "object" && Array.isArray(o.approaches);
const isNetwork = (o) => !!o && typeof o === "object" && Array.isArray(o.junctions) && o.junctions.length > 0 && o.junctions.every((j) => j && isScenario(j.scenario));

/** Make a parsed network object safe to use: defaults, ids, and a repair pass for stale links / traffic. Returns a new network. */
export function normalizeNetwork(obj) {
  const net = cloneNetwork(obj);
  net.name = net.name || "Network";
  net.junctions = net.junctions.slice(0, MAX_ENTRIES).map((j, i) => {
    const sc = j.scenario;
    sc.movements = Array.isArray(sc.movements) ? sc.movements : [];
    sc.control = sc.control || { type: "signal", phases: [] };
    sc.control.phases = Array.isArray(sc.control.phases) ? sc.control.phases : [];
    const out = { id: j.id || (j.kind === "road" ? `R${i + 1}` : `J${i + 1}`), scenario: sc, offset_s: Number.isFinite(j.offset_s) ? j.offset_s : 0 };
    if (j.kind === "road" || j.kind === "merge" || j.kind === "split") out.kind = j.kind;
    if (typeof j.label === "string" && j.label && out.kind !== "road") out.label = j.label.slice(0, 8);
    if (out.kind === "merge" && Number.isFinite(j.accel_m)) out.accel_m = Math.max(60, Math.min(250, Math.round(j.accel_m)));   // v0.18.1: acceleration lane length
    return out;
  });
  if (realJunctions(net).length > MAX_JUNCTIONS) { let n = 0; net.junctions = net.junctions.filter((j) => isRoadJ(j) || ++n <= MAX_JUNCTIONS); }
  const ids = new Set(net.junctions.map((j) => j.id));
  net.links = (net.links || []).filter((l) => l && l.a && l.b && ids.has(l.a.junction) && ids.has(l.b.junction));
  net.inflows = net.inflows || {}; net.turns = net.turns || {};
  net.green_wave = { ...defaultGreenWave(), ...(net.green_wave || {}) };
  net.green_wave.route = (net.green_wave.route || []).filter((id) => ids.has(id));
  const linked = linkedKeys(net);
  for (const k of Object.keys(net.inflows)) if (linked.has(k)) delete net.inflows[k];
  // anything the file left out is derived from the movement volumes
  syncFromVolumes(net, { force: false });
  return net;
}

/**
 * Accept every file format IMVT has written or read:
 *   { version: 2, baseline: Network, proposed: Network|null }   (v0.8 export)
 *   { baseline: Scenario, proposed: Scenario|null }             (v0.5 to v0.7 export)
 *   a bare Scenario, or a bare Network.
 * Returns { baseline: Network, proposed: Network|null }. Throws Error with a readable message when nothing usable is found.
 */
export function normalizeNetworkImport(obj) {
  if (!obj || typeof obj !== "object") throw new Error("File is not a JSON object.");
  const wrap = (x) => (isNetwork(x) ? normalizeNetwork(x) : isScenario(x) ? normalizeNetwork(scenarioToNetwork(x)) : null);
  let base, prop = null;
  if (isNetwork(obj)) base = wrap(obj);
  else if (isScenario(obj)) base = wrap(obj);
  else {
    base = wrap(obj.baseline);
    prop = obj.proposed ? wrap(obj.proposed) : null;
  }
  if (!base) throw new Error("No baseline scenario or network with approaches found.");
  // v0.9: older files have no explicit parallel groups: convert them once, here (every load and import passes through)
  migrateNetwork(base); if (prop) migrateNetwork(prop);
  return { baseline: base, proposed: prop };
}

/** The saved v0.8 file: { version: 2, baseline, proposed }. */
export function exportNetworks(baseline, proposed) {
  return { version: NETWORK_FILE_VERSION, baseline, proposed: proposed || null };
}

/** Saved browser state (any version) -> { baseline: Network, proposed: Network|null } or null. */
export function migrateSaved(d) {
  if (!d || typeof d !== "object") return null;
  try {
    if (d.networks && d.networks.baseline) return normalizeNetworkImport({ baseline: d.networks.baseline, proposed: d.networks.proposed });
    if (d.scenarios && d.scenarios.baseline && d.scenarios.baseline.approaches) return normalizeNetworkImport({ baseline: d.scenarios.baseline, proposed: d.scenarios.proposed });
  } catch { return null; }
  return null;
}

/**
 * After any edit: drop links whose road was deleted (the other end becomes a boundary arm again), and entry volumes / turn percentages
 * of roads that no longer exist, no longer take traffic in, or became link roads. Mutates and returns `net`.
 */
export function repairNetwork(net) {
  const arm = (jid, id) => { const sc = scenarioOf(net, jid); return sc ? sc.approaches.find((a) => a.id === id) : null; };
  const freed = [];
  net.links = (net.links || []).filter((l) => {
    const okA = !!arm(l.a.junction, l.a.arm), okB = !!arm(l.b.junction, l.b.arm);
    if (okA && okB) return true;
    if (okA) freed.push(armKey(l.a.junction, l.a.arm));
    if (okB) freed.push(armKey(l.b.junction, l.b.arm));
    return false;
  });
  net.inflows = net.inflows || {}; net.turns = net.turns || {};
  const linked = linkedKeys(net);
  const valid = (key) => { const [j, a] = splitKey(key); return hasEntry(arm(j, a)); };
  for (const k of Object.keys(net.inflows)) if (!valid(k) || linked.has(k)) delete net.inflows[k];
  for (const k of Object.keys(net.turns)) if (!valid(k)) delete net.turns[k];
  if (freed.length) syncFromVolumes(net, { arms: freed });
  const ids = new Set(net.junctions.map((j) => j.id));
  net.green_wave = net.green_wave || defaultGreenWave();
  net.green_wave.route = (net.green_wave.route || []).filter((i) => ids.has(i));
  if (net.green_wave.route.length < 2) net.green_wave.enabled = false;
  return net;
}

/* ------------------------------------------------------------------------------------------------ the solver (JS mirror) */
/** Turn shares (fractions summing to 1) of one entry arm over its allowed movements; see imvt/network.py. */
export function armShares(net, jid, armId) {
  const sc = scenarioOf(net, jid);
  const allowed = turnsOfArm(sc, armId).map((m) => m.turn);
  if (!allowed.length) return {};
  const key = armKey(jid, armId);
  const raw = (net.turns || {})[key];
  let w = null;
  if (raw) { const t = allowed.reduce((a, k) => a + Math.max(0, Number(raw[k]) || 0), 0); if (t > 0) w = Object.fromEntries(allowed.map((k) => [k, Math.max(0, Number(raw[k]) || 0) / t])); }
  if (!w) {
    const fromVol = sharesFromVolumes(sc, armId) || defaultShares(sc, armId);
    const t = allowed.reduce((a, k) => a + (fromVol[k] || 0), 0) || 1;
    w = Object.fromEntries(allowed.map((k) => [k, (fromVol[k] || 0) / t]));
  }
  return w;
}

/**
 * Derive every junction's movement volumes from the entry volumes and turn percentages: traffic leaving through a linked arm becomes
 * the neighbour's entry flow (fixed-point iteration; the 2x2 loop converges). Returns { network, linkFlows, entry, iterations,
 * converged, warnings }; `network` is a copy with `volume_vph` filled (the input is not changed). `entry` is the demand per entry arm.
 */
export function solveVolumes(net, { maxIter = 50, tol = 1 } = {}) {
  const out = cloneNetwork(net);
  const warnings = [];
  const linked = linkedKeys(out);
  const entryArms = [];
  for (const j of out.junctions) for (const a of j.scenario.approaches) if (hasEntry(a)) entryArms.push([j, a]);
  const dests = new Map(); // "J:arm|turn" -> [{to, share}]
  for (const [j, a] of entryArms) for (const m of turnsOfArm(j.scenario, a.id)) dests.set(`${armKey(j.id, a.id)}|${m.turn}`, destinations(j.scenario, a.id, m.turn));
  let linkIn = {}; // demand arriving over a link, by entry arm key
  let entry = {};
  let iterations = 0, converged = false;
  for (let it = 0; it < maxIter; it++) {
    iterations = it + 1;
    const nextIn = {};
    entry = {};
    for (const [j, a] of entryArms) {
      const key = armKey(j.id, a.id);
      const demand = linked.has(key) ? linkIn[key] || 0 : Number(out.inflows[key]) || 0;
      entry[key] = demand;
      const sh = armShares(out, j.id, a.id);
      for (const [turn, share] of Object.entries(sh)) {
        const flow = demand * share;
        for (const d of dests.get(`${key}|${turn}`) || []) {
          const far = linked.has(armKey(j.id, d.to)) ? farEnd(out, j.id, d.to) : null;
          if (far) { const k2 = armKey(far.junction, far.arm); nextIn[k2] = (nextIn[k2] || 0) + flow * d.share; }
        }
      }
    }
    let diff = 0;
    for (const k of new Set([...Object.keys(nextIn), ...Object.keys(linkIn)])) diff = Math.max(diff, Math.abs((nextIn[k] || 0) - (linkIn[k] || 0)));
    linkIn = nextIn;
    if (diff < tol) { converged = true; break; }
  }
  if (!converged) warnings.push("The link flows did not settle after 50 passes; volumes are approximate.");
  // write the volumes from the last pass
  for (const [j, a] of entryArms) {
    const key = armKey(j.id, a.id);
    const demand = linked.has(key) ? linkIn[key] || 0 : Number(out.inflows[key]) || 0;
    entry[key] = demand;
    const sh = armShares(out, j.id, a.id);
    for (const m of j.scenario.movements) {
      if (m.from_approach !== a.id || m.allowed === false) continue;
      m.volume_vph = round1(demand * (sh[m.turn] || 0));
    }
  }
  const linkFlows = {};
  for (const l of out.links) linkFlows[l.id] = { ab: round1(linkIn[armKey(l.b.junction, l.b.arm)] || 0), ba: round1(linkIn[armKey(l.a.junction, l.a.arm)] || 0) };
  return { network: out, linkFlows, entry, iterations, converged, warnings };
}

/** In place: make `net`'s movement volumes the solved ones. Returns the solve result. */
export function applySolve(net) {
  const r = solveVolumes(net);
  for (const j of net.junctions) {
    const solved = scenarioOf(r.network, j.id);
    for (const m of j.scenario.movements) {
      const s = solved.movements.find((x) => x.from_approach === m.from_approach && x.turn === m.turn);
      if (s && m.allowed !== false) m.volume_vph = s.volume_vph;
    }
  }
  return r;
}

/** Total veh/h entering the network from outside. */
export const totalInflow = (net) => Object.entries(net.inflows || {}).reduce((a, [k, v]) => a + (linkedKeys(net).has(k) ? 0 : Number(v) || 0), 0);

/* ------------------------------------------------------------------------------------------------ editing the network */
export const nextJunctionId = (net) => { for (let i = 1; i <= MAX_ENTRIES; i++) if (!net.junctions.some((j) => j.id === `J${i}`)) return `J${i}`; return null; };
export const nextRoadId = (net) => { for (let i = 1; i <= MAX_ENTRIES; i++) if (!net.junctions.some((j) => j.id === `R${i}`)) return `R${i}`; return null; };
export const nextLinkId = (net) => { for (let i = 1; i < 99; i++) if (!(net.links || []).some((l) => l.id === `L${i}`)) return `L${i}`; return `L${Date.now() % 1000}`; };

/** Next free merge / split label: "M1", "M2"... (prefix "M") or "S1"... (prefix "S"). */
export function nextRampLabel(net, prefix) {
  for (let i = 1; i < 100; i++) if (!net.junctions.some((j) => j.label === `${prefix}${i}`)) return `${prefix}${i}`;
  return `${prefix}${net.junctions.length}`;
}

/** Add a junction (a Scenario). Returns { network, id } (a new object) or { error }. */
export function addJunction(net, scenario, { kind = null } = {}) {
  const road = kind === "road";
  if (!road && realJunctions(net).length >= MAX_JUNCTIONS) return { error: `A network can have up to ${MAX_JUNCTIONS} junctions.` };
  if (net.junctions.length >= MAX_ENTRIES) return { error: `A network can have up to ${MAX_ENTRIES} junctions and roads in all.` };
  const out = cloneNetwork(net);
  const id = road ? nextRoadId(out) : nextJunctionId(out);
  out.junctions.push({ id, scenario: cloneScenario(scenario), offset_s: 0, ...(road ? { kind: "road" } : {}) });
  syncFromVolumes(out, { only: id });
  if (out.name === "Network" || out.junctions.length === 2) out.name = out.name || "Network";
  return { network: out, id };
}

/** Delete a junction with its links; arms that were linked become boundary arms and keep their traffic as entry volumes. */
export function removeJunction(net, id) {
  if (net.junctions.length <= 1) return { error: "A network needs at least one junction." };
  if (!junctionOf(net, id)) return { error: `No junction ${id}.` };
  const out = cloneNetwork(net);
  const freed = [];
  for (const l of out.links) {
    if (l.a.junction === id && l.b.junction !== id) freed.push(armKey(l.b.junction, l.b.arm));
    if (l.b.junction === id && l.a.junction !== id) freed.push(armKey(l.a.junction, l.a.arm));
  }
  out.links = out.links.filter((l) => l.a.junction !== id && l.b.junction !== id);
  out.junctions = out.junctions.filter((j) => j.id !== id);
  for (const k of Object.keys(out.inflows)) if (k.startsWith(`${id}:`)) delete out.inflows[k];
  for (const k of Object.keys(out.turns)) if (k.startsWith(`${id}:`)) delete out.turns[k];
  out.green_wave.route = (out.green_wave.route || []).filter((r) => r !== id);
  if (out.green_wave.route.length < 2) out.green_wave.enabled = false;
  syncFromVolumes(out, { arms: freed });
  return { network: out };
}

/** The far end of an arm (centre line, at its outer end) as lat/lon, from the junction's own geometry. */
export function armEnd(scenario, armId, geometry = null) {
  const g = geometry || buildGeometry(scenario);
  const a = g.arms.find((x) => x.id === armId);
  if (!a) return null;
  const [x, y] = armPoint(a, a.stopDist + a.length, 0);
  return { ...toLatLon({ lat: scenario.lat, lon: scenario.lon }, x, y), x, y, stopDist: a.stopDist, off: a.off || [0, 0] };
}

/** Re-aim arm `armId` of `scenario` so its far end lies at lat/lon `pt`. Returns the new scenario, or null when it cannot (too close, too far...). */
export function aimArmAt(scenario, armId, pt) {
  const def = scenario.approaches.find((a) => a.id === armId);
  const g = buildGeometry(scenario).arms.find((a) => a.id === armId);
  if (!def || !g) return { error: `No road ${armId}.` };
  const [px, py] = toXY({ lat: scenario.lat, lon: scenario.lon }, pt.lat, pt.lon);
  const off = g.off || [0, 0];
  const dx = px - off[0], dy = py - off[1];
  const dist = Math.hypot(dx, dy);
  const length = dist - g.stopDist;
  if (length > E.LIMITS.length[1] + 0.5) return { error: `Too far apart: a road can be at most ${E.LIMITS.length[1]} m long, so the two junctions must be closer.` };
  if (length < E.LIMITS.length[0] - 0.5) return { error: `Too close together to link: each road needs at least ${E.LIMITS.length[0]} m.` };
  if (def.shape && def.shape.length) {
    const tip = def.shape[def.shape.length - 1];
    if (Math.hypot(tip[0] - px, tip[1] - py) < 0.05) return { scenario };   // already ends there (a road drawn onto the point)
    const next = E.moveShapePoint(scenario, armId, def.shape.length - 1, [px, py], { free: true, stopDist: g.stopDist, followServices: true });
    return next === scenario ? { error: `Road ${armId} cannot reach that point (it is curved too tightly).` } : { scenario: next };
  }
  const bearing = bearingOfXY(dx, dy);
  const next = E.setArmBearing(scenario, armId, bearing, length);
  if (next === scenario) {
    const cur = def;
    if (Math.abs(((cur.bearing_deg - bearing + 540) % 360) - 180) < 0.1 && Math.abs(cur.length_m - length) < 1) return { scenario };
    return { error: `Road ${armId} would be too close to another road at that angle (keep at least ${E.MIN_ARM_GAP_DEG}° apart).` };
  }
  return { scenario: next };
}

/**
 * Plan a link from arm `a` ({junction, arm}) to arm `b`: both far ends snap to the midpoint between them, the arms' bearings and
 * lengths update. Returns { network, link, length_m } or { error } (arm already linked, same junction, too far...). No mutation.
 */
export function connectArms(net, a, b) {
  if (a.junction === b.junction) return { error: "Pick an arm of a different junction: a link joins two junctions." };
  const ja = junctionOf(net, a.junction), jb = junctionOf(net, b.junction);
  if (!ja || !jb) return { error: "That junction no longer exists." };
  for (const end of [a, b]) {
    const l = linkOfArm(net, end.junction, end.arm);
    if (l) return { error: `${armKey(end.junction, end.arm)} is already linked (${l.id}).` };
  }
  const ea = armEnd(ja.scenario, a.arm), eb = armEnd(jb.scenario, b.arm);
  if (!ea || !eb) return { error: "That road no longer exists." };
  const mid = { lat: (ea.lat + eb.lat) / 2, lon: (ea.lon + eb.lon) / 2 };
  const ra = aimArmAt(ja.scenario, a.arm, mid);
  if (ra.error) return { error: `${a.junction}: ${ra.error}` };
  const rb = aimArmAt(jb.scenario, b.arm, mid);
  if (rb.error) return { error: `${b.junction}: ${rb.error}` };
  const out = cloneNetwork(net);
  junctionOf(out, a.junction).scenario = ra.scenario;
  junctionOf(out, b.junction).scenario = rb.scenario;
  const link = { id: nextLinkId(out), a: { junction: a.junction, arm: a.arm }, b: { junction: b.junction, arm: b.arm } };
  out.links.push(link);
  // the arms are now link roads: their traffic comes from the neighbour, and what they carried becomes the first guess there
  for (const k of [armKey(a.junction, a.arm), armKey(b.junction, b.arm)]) delete out.inflows[k];
  const sa = junctionOf(out, a.junction).scenario.approaches.find((x) => x.id === a.arm);
  const sb = junctionOf(out, b.junction).scenario.approaches.find((x) => x.id === b.arm);
  return { network: out, link, length_m: Math.round((sa ? sa.length_m : 0) + (sb ? sb.length_m : 0)) };
}

/** Link length in metres: arm a's length plus arm b's length. */
export function linkLength(net, link) {
  const la = (scenarioOf(net, link.a.junction)?.approaches.find((x) => x.id === link.a.arm) || {}).length_m || 0;
  const lb = (scenarioOf(net, link.b.junction)?.approaches.find((x) => x.id === link.b.arm) || {}).length_m || 0;
  return la + lb;
}

/** Local offset of one junction's centre from another's in metres (east, north). */
export function centreOffset(net, fromId, toId) {
  const a = scenarioOf(net, fromId), b = scenarioOf(net, toId);
  if (!a || !b) return null;
  return toXY({ lat: a.lat, lon: a.lon }, b.lat, b.lon);
}

/** A straight line of 2 to 3 junctions along the links (the default green-wave route). */
export function defaultRoute(net, max = 3) {
  const ids = net.junctions.map((j) => j.id);
  if (ids.length < 2) return ids.slice();
  const nbr = new Map(ids.map((i) => [i, []]));
  for (const l of net.links) {
    const o = centreOffset(net, l.a.junction, l.b.junction);
    if (!o) continue;
    const brg = bearingOfXY(o[0], o[1]);
    nbr.get(l.a.junction).push({ to: l.b.junction, brg });
    nbr.get(l.b.junction).push({ to: l.a.junction, brg: (brg + 180) % 360 });
  }
  const angGap = (x, y) => { const d = Math.abs(x - y) % 360; return Math.min(d, 360 - d); };
  let best = [];
  for (const start of ids) {
    for (const first of nbr.get(start)) {
      const chain = [start, first.to];
      let brg = first.brg;
      while (chain.length < max) {
        const nx = nbr.get(chain[chain.length - 1]).find((n) => !chain.includes(n.to) && angGap(n.brg, brg) < 30);
        if (!nx) break;
        chain.push(nx.to); brg = nx.brg;
      }
      if (chain.length > best.length) best = chain;
    }
  }
  if (best.length >= 2) return best;
  return ids.slice(0, 2);
}

/** Apply a green-wave result ({ offsets, network }) to `net`: offsets, signal greens and the green-wave settings. Mutates and returns net. */
export function applyGreenWave(net, { offsets, network = null, settings = null }) {
  for (const j of net.junctions) {
    if (offsets && offsets[j.id] != null) j.offset_s = round1(Number(offsets[j.id]) || 0);
    const upd = network && network.junctions ? network.junctions.find((x) => x.id === j.id) : null;
    if (upd && upd.scenario && upd.scenario.control) j.scenario.control = cloneScenario(upd.scenario.control);
  }
  net.green_wave = { ...defaultGreenWave(), ...(net.green_wave || {}), ...(settings || {}), enabled: true };
  return net;
}
export function clearGreenWave(net) {
  net.green_wave = { ...defaultGreenWave(), ...(net.green_wave || {}), enabled: false };
  for (const j of net.junctions) j.offset_s = 0;
  return net;
}
export const toastOffsets = (net) => `Offsets set: ${net.junctions.map((j) => `${j.id} ${Math.round(j.offset_s || 0)} s`).join(", ")}`;

/** Links on the green-wave route (ids), in route order. */
export function routeLinks(net) {
  const r = net.green_wave && net.green_wave.enabled ? net.green_wave.route || [] : [];
  const out = [];
  for (let i = 0; i + 1 < r.length; i++) {
    const l = net.links.find((x) => (x.a.junction === r[i] && x.b.junction === r[i + 1]) || (x.b.junction === r[i] && x.a.junction === r[i + 1]));
    if (l) out.push(l.id);
  }
  return out;
}

/** Strip movements that carry nothing so the API accepts it (mirrors the single-junction `cleanCopy`). */
export function cleanNetwork(net) {
  const c = cloneNetwork(net);
  for (const j of c.junctions) for (const m of j.scenario.movements) if (m.allowed === false) m.volume_vph = 0;
  return c;
}

/** Whole-network stats from per-junction sim stats (used when the sim does not supply its own totals). */
export function mergeStats(list) {
  const sum = (k) => list.reduce((a, s) => a + (s[k] || 0), 0);
  const out = { ...list[0] };
  out.throughput_vpm = sum("throughput_vpm"); out.queue = sum("queue"); out.avgQueue = sum("avgQueue"); out.jammed = sum("jammed");
  out.inNetwork = sum("inNetwork");
  const done = list.reduce((a, s) => a + (s.completed || s.throughput_vpm || 0), 0) || 1;
  out.avg_delay_s = list.reduce((a, s) => a + (s.avg_delay_s || 0) * (s.completed || s.throughput_vpm || 0), 0) / done;
  const bN = sum("busCount"), oN = sum("otherCount");   // buses vs other traffic (v0.10), weighted by the vehicles counted
  out.busCount = bN; out.bus_delay_s = bN ? sum("busDelaySum") / bN : null;
  out.other_delay_s = bN && oN ? sum("otherDelaySum") / oN : null;
  out.simTime = Math.min(...list.map((s) => s.simTime));
  const n = Math.max(...list.map((s) => (s.series || []).length));
  out.series = Array.from({ length: n }, (_, i) => list.reduce((a, s) => a + ((s.series || [])[(s.series || []).length - n + i] || 0), 0));
  return out;
}

export { TURNS };
