// Pen creates junctions (v0.17): pure helpers, no DOM, no Leaflet. Builds on pen-road.js (snapping, extending, new arms).
//   * a drawn road that ENDS ON or CROSSES an existing road of the SAME level gets a new junction there: the hit road is split (an arm becomes
//     two arms of the new junction, a link is split into two links through it) and the drawn road becomes more arms of it;
//   * roads of different levels never make a junction (a ramp's middle is on no level);
//   * a flyover road that ends on / leaves another flyover road at <= 45 degrees is a merge / diverge: one-way, give way, attached at the
//     host's LEFT kerb edge for its direction of travel (road-levels.js mergeAttach, roadnet/compile.js kerbEdgeOffset);
//   * the road may START in empty space (an open end: boundary inflow).
// Every function returns new objects; the input network is never mutated.
import { buildGeometry, armLine, polylineLength } from "./geom.js";
import { toLatLon, toXY, bearingOfXY } from "./geo.js";
import * as E from "./scenario-edit.js";
import * as NE from "./network-edit.js";
import * as PR from "./pen-road.js";
import { simplifyShape } from "./simplify.js";
import { presetPhases } from "./signal-plan.js";
import { armLevels, levelAtFrac, levelsMeet, setArmLevels, mergeAttach, levelRank, isRaised, junctionLevel, MERGE_MAX_DEG, RAMP_RUN_M } from "./road-levels.js";

export const SNAP_PAD_M = 8;          // a road is hit within its half-width + this
export const NEAR_JUNCTION_M = 60;    // v0.18.1: a ramp that starts / ends within this distance of a junction's stop line becomes an arm (exit / entry) of that junction
export const NEAR_MERGE_M = 40;       // v0.18.1: a pen that starts this close to a merge / split point starts from it (they have no box to click on)
export const MIN_SIDE_M = 2 * E.LIMITS.length[0];   // a split road needs this much between a new junction's stop line and the next junction's, in total (two minimum-length arms, 30 m; v0.18.1: was 80)
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const r2 = (v) => Math.round(v * 100) / 100;
const len = (pts) => polylineLength(pts);
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];

/* ---------------------------------------------------------------------------------------------- polyline helpers */
/** Point at arc distance s along pts (clamped). */
export function pointAtS(pts, s) {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = dist(pts[i - 1], pts[i]);
    if (acc + l >= s) { const f = l > 0 ? (s - acc) / l : 0; return [pts[i - 1][0] + f * (pts[i][0] - pts[i - 1][0]), pts[i - 1][1] + f * (pts[i][1] - pts[i - 1][1])]; }
    acc += l;
  }
  return pts[pts.length - 1].slice();
}
/** pts from the start up to arc distance s (the cut point is the last one). */
export function cutHead(pts, s) {
  const out = [pts[0].slice()];
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = dist(pts[i - 1], pts[i]);
    if (acc + l >= s - 1e-9) { out.push(pointAtS(pts, s)); return dedupe(out); }
    acc += l; out.push(pts[i].slice());
  }
  return dedupe(out);
}
/** pts from arc distance s to the end (the cut point is the first one). */
export function cutTail(pts, s) {
  const out = [pointAtS(pts, s)];
  let acc = 0;
  for (let i = 1; i < pts.length; i++) { acc += dist(pts[i - 1], pts[i]); if (acc > s + 1e-6) out.push(pts[i].slice()); }
  return dedupe(out);
}
function dedupe(pts) { return pts.filter((p, i) => i === 0 || dist(p, pts[i - 1]) > 1e-6); }
/** Nearest point of a polyline to p: { s, d, pt, i }. */
export function nearestOnPath(pts, p) {
  let best = { s: 0, d: Infinity, pt: pts[0], i: 0 }, acc = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [a, b] = [pts[i], pts[i + 1]], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy, l = Math.sqrt(l2);
    const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
    const q = [a[0] + t * dx, a[1] + t * dy], d = dist(p, q);
    if (d < best.d) best = { s: acc + t * l, d, pt: q, i };
    acc += l;
  }
  return best;
}
/** Intersection of segments pq and rs: { t, u } (fractions along each) or null. */
function segHit(p, q, r, s) {
  const d1 = [q[0] - p[0], q[1] - p[1]], d2 = [s[0] - r[0], s[1] - r[1]], den = d1[0] * d2[1] - d1[1] * d2[0];
  if (Math.abs(den) < 1e-9) return null;
  const w = [r[0] - p[0], r[1] - p[1]];
  const t = (w[0] * d2[1] - w[1] * d2[0]) / den, u = (w[0] * d1[1] - w[1] * d1[0]) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? { t, u } : null;
}
const tangentAt = (pts, s, back = 12) => { const a = pointAtS(pts, Math.max(0, s - back)), b = pointAtS(pts, Math.min(len(pts), s + back)); return bearingOfXY(b[0] - a[0], b[1] - a[1]); };
const angGap = (a, b) => { const d = Math.abs((((a - b) % 360) + 540) % 360 - 180); return d; };
/**
 * v0.18.1: can a road end that travels in direction `heading` (deg; a ramp leaving / entering) rest on this road at arc s? A one-way carriageway only if its travel
 * direction is within 90 degrees of `heading`; a two-way road (or no heading) always. Picks the right carriageway where two one-way roads run side by side.
 */
export function carriageOk(b, s, heading) {
  if (heading == null) return true;
  const d = b.def || {};
  if ((d.lanes || 0) > 0 && (d.exit_lanes || 0) > 0) return true;
  const along = tangentAt(b.line, s);
  const travel = (d.exit_lanes || 0) > 0 ? along : (along + 180) % 360;   // an exit-only road carries traffic away from its stop line, an entry-only road toward it
  return angGap(travel, heading) <= 90;
}
/** Bearing (deg) of a path from its start (or into its end) over the first / last >= 10 m. */
function pathHeading(path, atEnd) {
  const pts = atEnd ? [...path].reverse() : path, a = pts[0];
  const b = pts.find((p) => dist(p, a) >= 10) || pts[pts.length - 1];
  const h = bearingOfXY(b[0] - a[0], b[1] - a[1]);
  return atEnd ? (h + 180) % 360 : h;
}

/* ---------------------------------------------------------------------------------------------- road bodies in one frame */
/** The common frame: local metres around the first junction's centre. */
export const toXYOf = (o, lat, lon) => toXY(o, lat, lon);
export const frameOf = (net) => ({ lat: net.junctions[0].scenario.lat, lon: net.junctions[0].scenario.lon });

/**
 * Every main road (arm) as a body in the common frame: { key, junction, arm, line (stop line -> far end, metres), halfW, def, link, L, levels }.
 * `halfW` is the half-width of the carriageway (kerb to axis, the wider side).
 */
export function roadBodies(net, o = frameOf(net)) {
  const out = [];
  for (const j of net.junctions) {
    const sc = j.scenario;
    if (!Number.isFinite(sc.lat) || !Number.isFinite(sc.lon)) continue;
    const c = toXY(o, sc.lat, sc.lon), g = buildGeometry(sc);
    for (const ga of g.arms) {
      if (ga.role === "service") continue;
      const def = sc.approaches.find((a) => a.id === ga.id);
      const line = armLine(ga, ga.stopDist, ga.stopDist + ga.length, 0).map((p) => [p[0] + c[0], p[1] + c[1]]);
      out.push({ key: NE.armKey(j.id, ga.id), junction: j.id, arm: ga.id, line, halfW: Math.max(ga.kerbPlus, ga.kerbMinus), def, link: NE.linkOfArm(net, j.id, ga.id) || null, L: len(line), levels: armLevels(def), centre: c, stopDist: ga.stopDist });
    }
  }
  return out;
}

/** The road whose body is within half-width + pad of p (metres, common frame): { body, s, d, pt, frac } or null. Used for snapping and the highlight. */
export function roadAt(bodies, p, { pad = SNAP_PAD_M, except = [], accept = null } = {}) {
  const skip = new Set(except);
  let best = null;
  for (const b of bodies) {
    if (skip.has(b.key)) continue;
    const n = nearestOnPath(b.line, p);
    if (n.d > b.halfW + pad) continue;
    if (accept && !accept(b, n.s, b.L > 0 ? n.s / b.L : 0)) continue;   // v0.18: e.g. only a road at the level the new road is at
    if (!best || n.d < best.d) best = { body: b, s: n.s, d: n.d, pt: n.pt, frac: b.L > 0 ? n.s / b.L : 0 };
  }
  return best;
}

/* ---------------------------------------------------------------------------------------------- building a junction */
/** A junction with NO roads, from a template scenario (api.template): same defaults (control, vehicle mix, analysis period); roads are added from the drawing. */
export function blankJunctionScenario(template, lat, lon, name) {
  const sc = JSON.parse(JSON.stringify(template));
  sc.lat = r2(lat * 1e6) / 1e6; sc.lon = r2(lon * 1e6) / 1e6;
  sc.lat = Number(lat.toFixed(6)); sc.lon = Number(lon.toFixed(6));
  sc.approaches = []; sc.movements = []; sc.objects = [];
  sc.control = { ...(sc.control || {}), type: "signal", phases: [] };
  if (name) sc.name = name;
  return sc;
}
/** After its roads exist: >= 3 roads = signal with automatic timing and one phase per road (the template's default); 2 roads run uncontrolled. */
export function applyDefaultControl(sc, { giveWay = false } = {}) {
  const roads = sc.approaches.filter((a) => a.role !== "service");
  if (giveWay || roads.length < 3) { sc.control.type = "uncontrolled"; sc.control.phases = []; sc.control.auto_timing = false; return sc; }
  sc.control.type = "signal"; sc.control.auto_timing = true;
  sc.control.phases = [];
  E.finalize(sc);
  sc.control.phases = presetPhases(sc, "one_road");
  return E.finalize(sc);
}

/** Add junction N (blank) at world point p. */
function addBlank(net, p, o, template, name) {
  const ll = toLatLon(o, p[0], p[1]);
  const sc = blankJunctionScenario(template, ll.lat, ll.lon, name);
  const r = NE.addJunction(net, sc);
  if (r.error) return { error: r.error };
  return { network: r.network, id: r.id };
}
const localPts = (net, jid, o, worldPts) => { const sc = NE.junctionOf(net, jid).scenario, c = toXY(o, sc.lat, sc.lon); return worldPts.map((p) => [r2(p[0] - c[0]), r2(p[1] - c[1])]); };

/** Sample points >= 11 m from the centre (a new road's first point must clear the junction centre). */
const clearOfCentre = (pts, c) => { const out = []; for (const p of pts) if (out.length || dist(p, c) >= 11) out.push(p); return out; };

/**
 * Put a road (world polyline `poly`, starting at the junction centre `spec.at` or at the free end of arm `spec.arm`) on junction `spec.junction` as a
 * new road / an extension. props: { lanes, exit_lanes, level, level_to, oneWay, speed_kmh, lane_width_m, median_m, offset (merge kerb attach) }.
 * Mutates `net`; returns { id } or { error }.
 */
function placeArm(net, o, spec, poly, props = {}) {
  const j = NE.junctionOf(net, spec.junction);
  let sc = j.scenario;
  const c = toXY(o, sc.lat, sc.lon);
  let id;
  if (spec.arm) {
    const r = PR.extendArm(sc, spec.arm, localPts(net, spec.junction, o, poly.slice(1)));
    if (r.error) return { error: r.error };
    sc = r.scenario; id = spec.arm;
  } else {
    const pts = clearOfCentre(poly.slice(1).concat([]).map((p) => p), c);
    if (!pts.length) return { error: "That road is too short: draw it further from the junction." };
    const local = pts.map((p) => [r2(p[0] - c[0]), r2(p[1] - c[1])]);
    const r = PR.newArmFromPoints(sc, local);
    if (r.error) return { error: r.error };
    sc = r.scenario; id = r.id;
  }
  sc = JSON.parse(JSON.stringify(sc));
  const a = sc.approaches.find((x) => x.id === id);
  if (props.lanes != null) a.lanes = props.lanes;
  if (props.exit_lanes != null) a.exit_lanes = props.exit_lanes;
  a.exit_only = a.lanes === 0;
  if (a.lanes === 0 || a.exit_lanes === 0) a.median_m = 0;
  if (props.speed_kmh != null) a.speed_kmh = props.speed_kmh;
  if (props.lane_width_m != null) a.lane_width_m = props.lane_width_m;
  if (props.median_m != null && a.lanes > 0 && a.exit_lanes > 0) a.median_m = props.median_m;
  if (props.level) { a.level = props.level; a.level_to = props.level_to && props.level_to !== props.level ? props.level_to : null; }
  E.finalize(sc);
  j.scenario = sc;
  return { id };
}
function setLevels(net, jid, armId, from, to) {
  const j = NE.junctionOf(net, jid);
  j.scenario = setArmLevels(j.scenario, armId, from, to);
}

/**
 * Cut the road under `hit` ({ body, s }) and make a new junction there. Returns { network, id, arms: { near: {junction,arm,link} | null, far: ... } } or { error }.
 * Layout: the host arm (and its partner arm, if the road is a link) is shortened to a join point halfway to the new junction; the new junction gets an arm
 * toward each side, joined by links. A boundary host keeps its open end on the new junction's far arm (its entry traffic moves with it).
 */
export function splitRoadAt(net, hit, { template, o = frameOf(net), longSide = null }) {
  if (NE.realJunctions(net).length >= NE.MAX_JUNCTIONS) return { error: `A network can have up to ${NE.MAX_JUNCTIONS} junctions.` };
  const body = hit.body;
  const bodies = hit.bodies || roadBodies(net, o);
  const out = NE.cloneNetwork(net);
  // the whole road as one polyline: first arm (stop line -> join) + second arm reversed
  let first = body, second = null;
  if (body.link) {
    const l = body.link;
    const other = l.a.junction === body.junction && l.a.arm === body.arm ? l.b : l.a;
    second = bodies.find((x) => x.junction === other.junction && x.arm === other.arm) || null;
    if (!second) return { error: "That road's other half could not be found." };
    if (l.b.junction === body.junction && l.b.arm === body.arm) { first = second; second = body; }
  }
  const W = second ? dedupe([...first.line, ...[...second.line].reverse()]) : first.line;
  const c = body === first ? hit.s : first.L + (second.L - hit.s);
  const P = pointAtS(W, c);
  const add = addBlank(out, P, o, template, null);
  if (add.error) return { error: add.error };
  const N = add.id, net2 = add.network;
  const stopN = 12 + 0;   // a new junction's roads start 12 m out until the box grows; the arm check below uses the real value
  const left = cutHead(W, c);                    // J stop line -> P
  const right = [...cutTail(W, c)];              // P -> far end of the second arm / the open end
  const Hl = len(left), Hr = len(right);
  const min = (MIN_SIDE_M + stopN);
  if (Hl < min) return { error: `Too close to ${first.junction}: a new junction needs at least ${Math.ceil(min)} m from its stop line (this spot is ${Math.floor(Hl)} m). Move it further along the road.` };
  if (second && Hr < min) return { error: `Too close to ${second.junction}: a new junction needs at least ${Math.ceil(min)} m from its stop line (this spot is ${Math.floor(Hr)} m). Move it further along the road.` };
  const copy = (b, swap) => ({ lanes: swap ? b.def.exit_lanes : b.def.lanes, exit_lanes: swap ? b.def.lanes : b.def.exit_lanes, speed_kmh: b.def.speed_kmh, lane_width_m: b.def.lane_width_m, median_m: b.def.median_m });
  const lv = armLevels(body.def);
  const here = levelAtFrac(body.def, hit.frac) || lv.from;
  const res = { network: net2, id: N, near: null, far: null };
  const oldLink = body.link;
  if (oldLink) net2.links = net2.links.filter((l) => l.id !== oldLink.id);
  else delete net2.inflows[body.key];
  // side 1: host `first` shortened to a join, new arm on N toward it
  const side = (host, pathFromHost, swap, isLong = false) => {
    // v0.18.1: toward the side that carries a merge's acceleration lane / a split's deceleration lane the new junction's arm takes nearly all of the distance
    const m = isLong ? E.LIMITS.length[0] + 1 : (len(pathFromHost) - stopN) / 2;
    const toJoin = cutHead(pathFromHost, m);
    const hjn = NE.junctionOf(net2, host.junction), hsc = hjn.scenario;
    const stopH = (buildGeometry(hsc).arms.find((x) => x.id === host.arm) || { stopDist: 12 }).stopDist;
    const hostPts = localPts(net2, host.junction, o, toJoin.slice(1));
    let nsc = E.setRoadShape(hsc, host.arm, hostPts, { stopDist: stopH, followServices: false });
    if (nsc === hsc && hostPts.length) return { error: `Could not shorten ${host.junction}:${host.arm} (it would be too close to another road).` };
    hjn.scenario = nsc;
    const back = [...cutTail(pathFromHost, m)].reverse();                // P -> join
    const r = placeArm(net2, o, { junction: N }, back, { ...copy(host, true), level: here, level_to: armLevels(host.def).from });
    if (r.error) return r;
    setLevels(net2, host.junction, host.arm, armLevels(host.def).from, here);
    const link = { id: NE.nextLinkId(net2), a: { junction: host.junction, arm: host.arm }, b: { junction: N, arm: r.id } };
    net2.links.push(link);
    return { arm: r.id, link, host };
  };
  const s1 = side(first, left, true, longSide === "near");
  if (s1.error) return s1;
  res.near = { junction: N, arm: s1.arm, link: s1.link };
  if (second) {
    const s2 = side(second, [...right].reverse(), true, longSide === "far");
    if (s2.error) return s2;
    res.far = { junction: N, arm: s2.arm, link: s2.link };
  } else {
    // open end: N's far arm carries the rest, at least 40 m beyond its stop line
    let rest = right;
    const need = stopN + 40;
    if (len(rest) < need) { const e = rest[rest.length - 1], p0 = rest[rest.length - 2] || P, d = dist(e, p0) || 1, k = (need - len(rest) + 2) / d; rest = [...rest, [e[0] + (e[0] - p0[0]) * k, e[1] + (e[1] - p0[1]) * k]]; }
    const r = placeArm(net2, o, { junction: N }, rest, { ...copy(first, false), level: here, level_to: lv.to });
    if (r.error) return r;
    res.far = { junction: N, arm: r.id, link: null };
    const old = net.inflows[body.key];
    if (old != null) net2.inflows[NE.armKey(N, r.id)] = old;
  }
  return res;
}


/* ---------------------------------------------------------------------------------------------- roads without junctions (v0.17.1) */
export const MIN_ROAD_M = 2 * (E.LIMITS.length[0] + 12);   // a lone road is two arms (a stop line's 12 m + at least 40 m each)
/**
 * A road that meets nothing at its level (a flyover over everything, or a lone road) is a 2-arm "through" pseudo-junction (`kind: "road"`) at the middle of
 * the drawn line: one arm toward each end, carrying the road's shape and level; uncontrolled, no zebra. Traffic enters at the far end(s) and leaves at the
 * other end, so every engine runs it like a junction with a single through movement (near-zero delay).
 * `poly` = world points (metres in frame `o`) from the road's start to its end. props: { lanes_fwd, lanes_back, level, level_to, speed_kmh, lane_width_m, median_m, name }.
 * Returns { network, id, arms: [startArmId, endArmId] } (a new network) or { error }.
 */
export function addRoadJunction(net, poly, { template, o = frameOf(net), lanes_fwd = 2, lanes_back = 2, level = "ground", level_to = null, speed_kmh = null, lane_width_m = null, median_m = null, name = "" } = {}) {
  const pts = dedupe(poly);
  if (pts.length < 2) return { error: "Click at least one more point, then double-click to finish." };
  const L = len(pts);
  if (L < MIN_ROAD_M) return { error: `That road is too short: draw it at least ${MIN_ROAD_M} m long.` };
  if (net.junctions.length >= NE.MAX_ENTRIES) return { error: `A network can have up to ${NE.MAX_ENTRIES} junctions and roads in all.` };
  if (!template) return { error: "A junction template is needed to add a road." };
  const out = NE.cloneNetwork(net);
  const P = pointAtS(pts, L / 2);
  const ll = toLatLon(o, P[0], P[1]);
  const sc0 = blankJunctionScenario(template, ll.lat, ll.lon, null);
  if (name) sc0.junction_name = name;
  const added = NE.addJunction(out, sc0, { kind: "road" });
  if (added.error) return { error: added.error };
  const net2 = added.network, id = added.id;
  const lvTo = level_to && level_to !== level ? level_to : level;
  const mid = level;                                      // a ramp road keeps its middle at the start level; its far arm climbs
  const common = { speed_kmh, lane_width_m, median_m };
  const thin = (a, n = E.MAX_SHAPE_POINTS - 2) => (a.length <= n ? a : simplifyShape(a, { max: n }));   // a road holds <= MAX_SHAPE_POINTS shape points
  const toStart = thin([...cutHead(pts, L / 2)].reverse()), toEnd = thin(cutTail(pts, L / 2));
  const a1 = placeArm(net2, o, { junction: id }, toStart, { ...common, lanes: lanes_fwd, exit_lanes: lanes_back, level: mid, level_to: level });
  if (a1.error) return a1;
  const a2 = placeArm(net2, o, { junction: id }, toEnd, { ...common, lanes: lanes_back, exit_lanes: lanes_fwd, level: mid, level_to: lvTo });
  if (a2.error) return a2;
  const jn = NE.junctionOf(net2, id);
  jn.scenario = JSON.parse(JSON.stringify(jn.scenario));
  for (const a of jn.scenario.approaches) a.zebra = false;
  applyDefaultControl(jn.scenario);
  jn.scenario.control.type = "uncontrolled"; jn.scenario.control.phases = []; jn.scenario.control.auto_timing = false;
  E.finalize(jn.scenario);
  NE.syncFromVolumes(net2, { only: id, force: false });
  return { network: net2, id, arms: [a1.id, a2.id] };
}

/* ---------------------------------------------------------------------------------------------- the pen planner */
const clamp01 = (v) => Math.max(0, Math.min(1, v));
/** Free arm number on a junction for a merge ramp: addArm refuses a bearing that is taken, so find any free one first. */
function freeBearing(sc) { for (let b = 7; b < 360; b += 15) if (E.bearingFree(sc, b)) return b; return null; }

/**
 * Add the ramp arm of a merge / diverge to junction `jid`: one-way, attached at the host's left kerb edge for its direction of travel, running alongside
 * for RAMP_RUN_M then following the drawn line. poly = world points from the junction centre outward along the ramp. Mutates `net`; returns { id } | { error }.
 */
function placeRamp(net, o, jid, poly, { merge, travel, host, level, lanes = 1 }) {
  const j = NE.junctionOf(net, jid), sc0 = j.scenario, c = toXY(o, sc0.lat, sc0.lon);
  const b = freeBearing(sc0);
  if (b == null) return { error: "That junction has no room for another road." };
  const ids = new Set(sc0.approaches.map((a) => a.id));
  let sc = E.addArm(sc0, b, { length_m: 60, lanes: merge ? lanes : 0, exit_lanes: merge ? 0 : lanes });
  const arm = sc.approaches.find((a) => !ids.has(a.id));
  if (!arm) return { error: "That junction has no room for another road." };
  sc = JSON.parse(JSON.stringify(sc));
  const a = sc.approaches.find((x) => x.id === arm.id);
  a.lanes = merge ? lanes : 0; a.exit_lanes = merge ? 0 : lanes; a.exit_only = !merge; a.median_m = 0; a.level = level; a.level_to = null;
  const att = mergeAttach(host, a, travel, travel, merge);
  const rad = (att.bearing_deg * Math.PI) / 180, dir = [Math.sin(rad), Math.cos(rad)];   // the arm points away from the junction: against the travel of a merge, with it for a diverge
  const k = att.offset;
  const run = Math.max(10, Math.min(RAMP_RUN_M, 60));
  const par = [run / 2, run].map((s) => [r2(k[0] + dir[0] * s), r2(k[1] + dir[1] * s)]);
  const rest = poly.slice(1).map((p) => [p[0] - c[0], p[1] - c[1]]).filter((p) => dist(p, [0, 0]) >= run + 12);
  const shape = [...par, ...rest.map((p) => [r2(p[0]), r2(p[1])])];
  const stop = (buildGeometry(sc).arms.find((x) => x.id === a.id) || { stopDist: 12 }).stopDist;
  const next = E.setRoadShape(sc, a.id, shape, { offset: k, stopDist: stop, followServices: false });
  if (next === sc) return { error: "That ramp does not fit there (too sharp a turn, or too close to another road)." };
  const done = JSON.parse(JSON.stringify(next));
  const d2 = done.approaches.find((x) => x.id === a.id);
  d2.bearing_deg = att.bearing_deg;
  E.finalize(done);
  j.scenario = done;
  return { id: a.id };
}

/** Which way the host carriageway runs near a shallow meeting: the bearing (deg) of travel within MERGE_MAX_DEG of `heading`, or null. */
export function hostTravel(hostLineBearing, heading) {
  for (const cand of [hostLineBearing, (hostLineBearing + 180) % 360]) if (angGap(cand, heading) <= MERGE_MAX_DEG) return cand;
  return null;
}

/**
 * Plan what a drawn polyline does to the network, creating junctions where it ends on or crosses a road of the same level. `points` = [{lat, lon}].
 * opts: { template (blank scenario from the API; required when a junction is made), startLevel, endLevel, endM, centreM, pad }.
 * Returns { error } or { network, kind: "junctions"|"extend"|"new-arm", junction, arm, link, created: [ids], notes }.
 * Without any same-level meeting it behaves like pen-road.js planDraw (the road extends / starts a road of a junction) and the levels are applied.
 */
export function planPenNetwork(net, points, opts = {}) {
  const { template = null, endM = 15, centreM = 15, pad = SNAP_PAD_M } = opts;
  let startLevel = opts.startLevel || "ground", endLevel = opts.endLevel || "ground";
  const pts = PR.dedupeLatLons(points || []);
  if (pts.length < 2) return { error: "Click at least one more point, then double-click to finish." };
  const o = frameOf(net);
  const targets = opts.noSnap ? [] : (opts.targets || PR.penTargets(net));   // v0.18: flyover / ramp blocks draw free-form (no snapping to road ends)
  const bodies = roadBodies(net, o);
  const notes = [];
  let sT = PR.findSnap(targets, pts[0].lat, pts[0].lon, { endM, centreM });
  if (sT && sT.kind === "end" && sT.linked) { const l = NE.linkOfArm(net, sT.junction, sT.arm); return { error: `${NE.armKey(sT.junction, sT.arm)} is already linked (${l ? l.id : "link"}): start from a free road end.` }; }
  const sKey = sT && sT.kind === "end" ? NE.armKey(sT.junction, sT.arm) : null;
  const eT = PR.findSnap(targets, pts[pts.length - 1].lat, pts[pts.length - 1].lon, { endM, centreM, kinds: ["end"], except: sKey ? [sKey] : [] });
  const joinTo = eT && !eT.linked && eT.junction !== (sT && sT.junction) ? eT : null;
  if (eT && !joinTo) notes.push(eT.linked ? `${NE.armKey(eT.junction, eT.arm)} is already linked, so the road ends open here.` : "A junction cannot be linked to itself, so the road ends open here.");
  const armDef = (jid, id) => NE.junctionOf(net, jid).scenario.approaches.find((a) => a.id === id);
  if (sT && sT.kind === "end") startLevel = armLevels(armDef(sT.junction, sT.arm)).to;
  if (joinTo) endLevel = armLevels(armDef(joinTo.junction, joinTo.arm)).to;

  let path = simplifyShape(pts.map((p) => toXY(o, p.lat, p.lon)));   // v0.18: a drawn road is thinned (1 m, ends kept) so it never hits the shape-point cap
  if (sT) path[0] = sT.kind === "end" ? toXY(o, sT.lat, sT.lon) : toXY(o, sT.lat, sT.lon);
  if (joinTo) path[path.length - 1] = toXY(o, joinTo.lat, joinTo.lon);
  const total0 = len(path);
  let nearStart = null, nearEnd = null;          // v0.18.1: junction a ramp / pen start (end) was moved onto
  const nearOf = (h, kind) => {
    if (!h) return null;
    const ms = NE.isRampJ(NE.junctionOf(net, h.body.junction));
    return (opts.ramp ? h.s <= NEAR_JUNCTION_M : kind === "start" && ms && h.s <= NEAR_MERGE_M) ? h.body.junction : null;
  };
  const levelAtT = (t, total = len(path)) => (total > 0 ? levelAtFrac({ level: startLevel, level_to: endLevel }, t / total) : startLevel);
  const levelNear = (t, total = len(path)) => (t / (total || 1) < 0.5 ? startLevel : endLevel);

  // --- where does the road meet a road of the same level?
  const nodes = [];
  const skipJ = new Set(sT ? [sT.junction] : []);
  const exceptKeys = new Set(joinTo ? [NE.armKey(joinTo.junction, joinTo.arm)] : []);
  const meets = (b, s, t, total) => levelsMeet(levelAtT(t, total), levelAtFrac(b.def, b.L ? s / b.L : 0));
  // start on a road body
  if (!sT) {
    const hd = opts.ramp ? pathHeading(path, false) : null;
    let h = roadAt(bodies, path[0], { pad, accept: (b, s) => meets(b, s, 0, total0) && carriageOk(b, s, hd) });
    // a merge / split point has no box to click: a start on the road within NEAR_MERGE_M of it starts from it, whatever level the pen's bar says
    const hm = !opts.ramp && roadAt(bodies, path[0], { pad, accept: (b, s) => s <= NEAR_MERGE_M && NE.isRampJ(NE.junctionOf(net, b.junction)) });
    if (hm && (!h || !NE.isRampJ(NE.junctionOf(net, h.body.junction)))) h = hm;
    const nj = nearOf(h, "start");
    if (nj) {
      const sc = NE.junctionOf(net, nj).scenario;
      nearStart = nj; sT = { kind: "centre", junction: nj, lat: sc.lat, lon: sc.lon };
      path[0] = toXY(o, sc.lat, sc.lon);
      if (!opts.ramp) startLevel = junctionLevel(sc);
      notes.push(`The road starts from ${NE.junctionTag ? NE.junctionTag(NE.junctionOf(net, nj)) : nj} (it is a new road of that junction).`);
    } else if (h) { path[0] = h.pt; nodes.push({ t: 0, kind: "start", host: h }); }
  }
  // end on a road body
  if (!joinTo) {
    const hd = opts.ramp ? pathHeading(path, true) : null;
    const h = roadAt(bodies, path[path.length - 1], { pad, except: sKey ? [sKey] : [], accept: (b, s) => meets(b, s, total0, total0) && carriageOk(b, s, hd) });
    const nj = opts.ramp ? nearOf(h, "end") : null;
    if (nj && nj !== (sT && sT.junction)) {
      const sc = NE.junctionOf(net, nj).scenario;
      nearEnd = nj; path[path.length - 1] = toXY(o, sc.lat, sc.lon);
    } else if (h) { path[path.length - 1] = h.pt; nodes.push({ t: len(path), kind: "end", host: h }); }
  }
  // crossings
  const total = len(path);
  const cum = [0]; for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + dist(path[i - 1], path[i]));
  const found = [];
  for (let i = 0; i + 1 < path.length; i++) {
    for (const b of bodies) {
      if (skipJ.has(b.junction) || exceptKeys.has(b.key)) continue;
      let acc = 0;
      for (let k = 0; k + 1 < b.line.length; k++) {
        const l = dist(b.line[k], b.line[k + 1]);
        const x = segHit(path[i], path[i + 1], b.line[k], b.line[k + 1]);
        if (x) found.push({ t: cum[i] + x.t * dist(path[i], path[i + 1]), s: acc + x.u * l, body: b, pt: [path[i][0] + x.t * (path[i + 1][0] - path[i][0]), path[i][1] + x.t * (path[i + 1][1] - path[i][1])] });
        acc += l;
      }
    }
  }
  found.sort((a, b) => a.t - b.t);
  for (const f of found) {
    if (f.t < 6 || f.t > total - 6) continue;                                   // the ends are handled above
    if (nodes.some((n) => Math.abs(n.t - f.t) < 3)) continue;
    if (!levelsMeet(levelAtT(f.t, total), levelAtFrac(f.body.def, f.body.L ? f.s / f.body.L : 0))) continue;
    nodes.push({ t: f.t, kind: "cross", host: { body: f.body, s: f.s, pt: f.pt, frac: f.body.L ? f.s / f.body.L : 0 } });
  }
  nodes.sort((a, b) => a.t - b.t);

  // --- nothing met: the plain pen (extend / new road), then the levels
  if (!nodes.length && !(opts.ramp && (nearStart || nearEnd))) {
    if (!sT && joinTo) return planPenNetwork(net, [...points].reverse(), { ...opts, startLevel: endLevel, endLevel: startLevel, targets });   // ends on a free road end: draw it from there
    if (!sT) {
      // v0.17.1: a road that meets nothing at its level is a road of its own (a through pseudo-junction), e.g. a flyover over everything or a lone road
      const r = addRoadJunction(net, path, { template, o, level: startLevel, level_to: endLevel, lanes_fwd: opts.lanes_fwd ?? 2, lanes_back: opts.lanes_back ?? opts.lanes_fwd ?? 2, median_m: opts.median_m ?? null });
      if (r.error) return r;
      NE.repairNetwork(r.network);
      return { network: r.network, kind: "road", junction: r.id, arm: r.arms[0], link: null, created: [], notes };
    }
    const dPts = nearStart ? [{ lat: sT.lat, lon: sT.lon }, ...points.slice(1)] : points;
    const r = PR.planDraw(net, dPts, { endM, centreM, targets });
    if (r.error) return r;
    const jn = NE.junctionOf(r.network, r.junction);
    const cur = armLevels(jn.scenario.approaches.find((a) => a.id === r.arm));
    const from = r.kind === "extend" ? cur.from : startLevel;
    jn.scenario = setArmLevels(jn.scenario, r.arm, from, endLevel);
    return { ...r, kind: r.kind, created: [], notes: [...r.notes, ...notes] };
  }
  if (!template) return { error: "A junction template is needed to add a junction." };

  // --- insert the junctions one by one (each from the network as it now is)
  let cur = NE.cloneNetwork(net);
  const made = [];       // { id, t, kind, host }
  const hostTravelFor = (n) => {
    if (n.kind === "cross" || (!opts.ramp && !isRaised(levelAtT(n.t, total)))) return null;   // v0.18: a ramp block merges / splits on any road (also at grade); the pen only on raised roads
    const hb = tangentAt(n.host.body.line, n.host.s);
    const heading = n.kind === "end" ? tangentAt(path, total - 0.01, 25) : (tangentAt(path, 0.01, 25) + 180) % 360;
    const dirTravel = n.kind === "end" ? heading : (heading + 180) % 360;
    const t = hostTravel(hb, dirTravel);
    return t == null ? null : { travel: t, merge: n.kind === "end" };
  };
  for (const n of nodes) {
    const bs = roadBodies(cur, o);
    const h = roadAt(bs, n.host.pt, { pad: 3 });
    if (!h) return { error: "The road to cut could not be found (it may be inside a junction box)." };
    const mg = hostTravelFor({ ...n, host: { ...n.host, body: h.body, s: h.s } });
    let longSide = null;
    if (mg) {   // which side of the new point carries the acceleration (merge: downstream) / deceleration (split: upstream) lane
      const l = h.body.link, second = !!l && l.b.junction === h.body.junction && l.b.arm === h.body.arm;   // splitRoadAt draws the road from the link's `a` side to its `b` side
      const along = (tangentAt(h.body.line, h.s) + (second ? 180 : 0)) % 360;
      const fwd = angGap(along, mg.travel) <= 90;   // travel runs from the near (first) side to the far side
      longSide = { merge: fwd ? "far" : "near", split: fwd ? "near" : "far" }[mg.merge ? "merge" : "split"];
    }
    const r = splitRoadAt(cur, { ...h, bodies: bs }, { template, o, longSide });
    if (r.error) return { error: r.error };
    cur = r.network;
    made.push({ id: r.id, t: n.t, kind: n.kind, merge: mg, host: h.body, near: r.near, far: r.far, P: toXY(o, NE.junctionOf(cur, r.id).scenario.lat, NE.junctionOf(cur, r.id).scenario.lon) });
  }

  // --- the drawn road's pieces between consecutive endpoints
  const eps = [];
  const startNode = made.find((m) => m.kind === "start");
  if (startNode) eps.push({ t: 0, junction: startNode.id, node: startNode });
  else if (sT) eps.push({ t: 0, junction: sT.junction, arm: sT.kind === "end" ? sT.arm : null, target: true, nearRamp: nearStart && opts.ramp ? "start" : null });
  else eps.push({ t: 0, open: true });
  for (const m of made.filter((x) => x.kind === "cross")) eps.push({ t: m.t, junction: m.id, node: m });
  const endNode = made.find((m) => m.kind === "end");
  if (endNode) eps.push({ t: total, junction: endNode.id, node: endNode });
  else if (nearEnd) eps.push({ t: total, junction: nearEnd, nearRamp: "end" });
  else if (joinTo) eps.push({ t: total, junction: joinTo.junction, arm: joinTo.arm, join: true });
  else eps.push({ t: total, open: true });
  const created = made.map((m) => m.id);
  const lastLink = [];
  let firstArm = null, firstJ = null;
  const piece = (a, b) => cutHead(cutTail(path, a.t), b.t - a.t);   // path between two arcs
  for (let i = 0; i + 1 < eps.length; i++) {
    const A = eps[i], B = eps[i + 1];
    const poly = dedupe(piece(A, B));
    const pl = len(poly);
    if (A.open && B.open) return { error: "Draw the road onto or across an existing road." };
    const closed = !A.open && !B.open && !B.join;
    if (pl < (closed ? 2 * (E.LIMITS.length[0] + 12) : E.LIMITS.length[0] + 12)) return { error: closed ? `Junctions need at least ${2 * (E.LIMITS.length[0] + 12)} m between them: draw the road longer.` : `That road end is too short: draw it at least ${E.LIMITS.length[0] + 12} m long.` };
    const mid = closed ? pl / 2 : pl;
    const place = (ep, path2, tFrom, tTo) => {
      const mg = ep.node && ep.node.merge;
      let r;
      const rampKind = ep.node ? ep.node.kind : ep.nearRamp;
      const rampProps = opts.ramp && rampKind ? (rampKind === "start" ? { lanes: 0, exit_lanes: opts.lanes || 1 } : { lanes: opts.lanes || 1, exit_lanes: 0 }) : {};
      if (mg && ((ep === B && ep.node.kind === "end") || (ep === A && ep.node.kind === "start"))) {
        r = placeRamp(cur, o, ep.junction, path2, { merge: mg.merge, travel: mg.travel, host: ep.node.host.def, level: levelNear(tFrom), lanes: opts.lanes || 1 });
        if (!r.error) { const jn = NE.junctionOf(cur, ep.junction); jn.scenario = setArmLevels(jn.scenario, r.id, levelNear(tFrom), levelNear(tTo)); }
      } else r = placeArm(cur, o, { junction: ep.junction, arm: ep.arm || null }, path2, ep.target && ep.arm ? {} : { ...rampProps, level: levelNear(tFrom), level_to: levelNear(tTo) });
      if (r.error) return r;
      if (ep.target && ep.arm) { const jn = NE.junctionOf(cur, ep.junction); const ad = jn.scenario.approaches.find((x) => x.id === ep.arm); jn.scenario = setArmLevels(jn.scenario, ep.arm, armLevels(ad).from, levelNear(tTo)); }
      return r;
    };
    let ra, rb = null;
    if (A.open) {
      rb = place(B, [...poly].reverse(), B.t, A.t);
      if (rb.error) return rb;
      rb.ep = B;
    } else if (B.open || B.join) {
      ra = place(A, poly, A.t, B.t);
      if (ra.error) return ra;
      if (B.join) {
        const c = NE.connectArms(cur, { junction: A.junction, arm: ra.id }, { junction: B.junction, arm: B.arm });
        if (c.error) notes.push(`Not linked: ${c.error} The road ends open here.`); else { cur = c.network; lastLink.push(c.link); }
      }
    } else {
      const polyA = cutHead(poly, mid), polyB = [...cutTail(poly, mid)].reverse();
      const tm = (A.t + B.t) / 2;
      ra = place(A, polyA, A.t, tm);
      if (ra.error) return ra;
      rb = place(B, polyB, B.t, tm);
      if (rb.error) return rb;
      const link = { id: NE.nextLinkId(cur), a: { junction: A.junction, arm: ra.id }, b: { junction: B.junction, arm: rb.id } };
      cur.links.push(link); lastLink.push(link);
    }
    const pickA = ra && !A.open ? { junction: A.junction, arm: ra.id } : null;
    const pickB = rb && !B.open ? { junction: B.junction, arm: rb.id } : null;
    if (!firstArm) { const p = pickB && !pickA ? pickB : pickA || pickB; if (p) { firstJ = p.junction; firstArm = p.arm; } }
  }
  // control + traffic of the new junctions
  for (const m of made) {
    const jn = NE.junctionOf(cur, m.id);
    applyDefaultControl(jn.scenario, { giveWay: !!m.merge || !!opts.ramp });
    if (opts.ramp && (m.kind === "start" || m.kind === "end")) {   // v0.18: where a ramp leaves (split, S) / joins (merge, M) a road: an accent-coloured junction
      jn.kind = m.kind === "start" ? "split" : "merge";
      jn.label = NE.nextRampLabel(cur, m.kind === "start" ? "S" : "M");
    }
  }
  for (const m of made) NE.syncFromVolumes(cur, { only: m.id, force: false });
  for (const jid of [nearStart, nearEnd]) if (jid) NE.syncFromVolumes(cur, { only: jid, force: false });
  NE.repairNetwork(cur);
  return { network: cur, kind: "junctions", junction: firstJ || made[0].id, arm: firstArm, link: lastLink[0] || null, created, notes };
}

/* ---------------------------------------------------------------------------------------------- flyover blocks (v0.18) */
/**
 * Flyover block: a road drawn free-form at one level (flyover 1 / 2, underpass 1 / 2). It snaps to nothing and never makes a junction with a road of another
 * level it crosses; with no same-level road to meet it is a "road" pseudo-junction (traffic enters at its ends). A flyover over a junction carries only
 * ramp traffic: the junction's own through traffic stays at grade (no `grade_sep` is set). opts: { template, level, lanes_fwd, lanes_back (0 = one-way), median_m }.
 */
export function planFlyover(net, points, opts = {}) {
  const level = opts.level && opts.level !== "ground" ? opts.level : "flyover";
  return planPenNetwork(net, points, { ...opts, noSnap: true, startLevel: level, endLevel: level });
}

/** The road a ramp end rests on: { level, hit } for the nearest road within its width + pad that is on a level (a ramp's middle is on none), or null. `want(level)` can refuse a level. */
function rampHost(bodies, p, want = null, heading = null) {
  const h = roadAt(bodies, p, { accept: (b, s, f) => { const l = levelAtFrac(b.def, f); return l != null && (!want || want(l)) && carriageOk(b, s, heading); } });
  return h ? { hit: h, level: levelAtFrac(h.body.def, h.frac) } : null;
}
export const RAMP_MSG = "A ramp starts on a road and ends on a road one or two levels above or below it (for example Ground to Flyover 1, or Ground to Flyover 2).";
/**
 * Ramp block: from a road (ground or flyover / underpass) to a road 1 or 2 levels up / down. Both ends snap anywhere across the road's width. Where it leaves the
 * road it makes a split point (S), where it joins the other one a merge point (M): ordinary junctions (give way) in an accent colour, the ramp attached at the
 * kerb edge for the road's direction of travel. opts: { template, lanes (1 or 2, default 1), endM, centreM }.
 */
export function planRamp(net, points, opts = {}) {
  const pts = PR.dedupeLatLons(points || []);
  if (pts.length < 2) return { error: "Click at least one more point, then double-click to finish." };
  const o = frameOf(net), bodies = roadBodies(net, o);
  const p0 = toXY(o, pts[0].lat, pts[0].lon), p1 = toXY(o, pts[pts.length - 1].lat, pts[pts.length - 1].lon);
  const xy = pts.map((p) => toXY(o, p.lat, p.lon));
  const a = rampHost(bodies, p0, null, pathHeading(xy, false));
  if (!a) return { error: `The ramp must start on a road. ${RAMP_MSG}` };
  const b = rampHost(bodies, p1, (l) => { const d = Math.abs(levelRank(l) - levelRank(a.level)); return d === 1 || d === 2; }, pathHeading(xy, true));
  if (!b) return { error: `The ramp must end on a road one or two levels from the road it starts on (it starts on ${a.level}). ${RAMP_MSG}` };
  return planPenNetwork(net, points, { ...opts, noSnap: true, ramp: true, startLevel: a.level, endLevel: b.level });
}
