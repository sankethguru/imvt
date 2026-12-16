// Compile a RoadDrawing into the existing Network (junctions + links + inflows + turns). See docs/SPEC-v14.md.
import { validateDrawing, isRamp } from "./drawing.js";
import { buildGraph } from "./nodes.js";
import { normaliseRoadLevels } from "./levels.js";
import { smoothPolyline } from "./smooth.js";
import { toLatLon, toXY, bearingOfXY } from "../geo.js";
import { destination } from "../destinations.js";
import { uniqueArmId } from "../scenario-edit.js";
import { defaultShares } from "../network-edit.js";
import { destinations } from "../destinations.js";

export const MAX_JUNCTIONS = 16, MAX_ROADS_PER_JUNCTION = 12, MERGE_ANGLE_DEG = 45, KEEP_ID_M = 15, DEFAULT_VPH_PER_LANE = 600;
const MIX = { two_wheeler: 0.2727, car: 0.4545, taxi: 0.0364, auto: 0.0909, bus: 0.0909, truck: 0.0455, bicycle: 0.0091 };
const PCU = { two_wheeler: 0.5, auto: 1.2, car: 1, taxi: 1, bus: 2.2, truck: 3, bicycle: 0.3 };
const angleDiff = (a, b) => Math.abs((((b - a) % 360) + 540) % 360 - 180);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r2 = (v) => Math.round(v * 100) / 100;
const plen = (pts) => pts.slice(1).reduce((a, p, i) => a + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);

/** Point at path distance s (clamped), and the path cut there: [pts..., point]. */
function cutAt(pts, s) {
  const out = [pts[0]];
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (acc + l >= s) {
      const f = l > 0 ? (s - acc) / l : 0;
      out.push([pts[i - 1][0] + f * (pts[i][0] - pts[i - 1][0]), pts[i - 1][1] + f * (pts[i][1] - pts[i - 1][1])]);
      return out;
    }
    acc += l;
    out.push(pts[i]);
  }
  return out;
}

/** Walk from node end `e` through 2-end nodes; returns { pts (from the first node), far: { node, end }|null, ... }. */
function walk(g, node, e) {
  const seen = new Set();
  let pts = null, end = e, n = node;
  const segs = [];   // the pieces walked, each with the side it is entered from and its length
  for (;;) {
    const p = end.piece;
    if (seen.has(p.idx)) return null;
    seen.add(p.idx);
    const out = end.side === "a" ? p.pts : [...p.pts].reverse();
    segs.push({ piece: p, entry: end.side, len: plen(p.pts) });
    pts = pts ? pts.concat(out.slice(1)) : out.slice();
    const farNode = g.nodes[end.side === "a" ? p.b : p.a];
    const farEnd = { piece: p, side: end.side === "a" ? "b" : "a" };
    if (farNode.ends.length !== 2) return { pts, segs, a: { node, end: e }, b: { node: farNode, end: farEnd } };
    n = farNode;
    end = n.ends.find((x) => !(x.piece === p && x.side === farEnd.side));
  }
}

export const DIVERGE_RAMP_PCT = 20;
/** Diverge default: of the traffic that goes straight on from an entry arm, 20% takes the ramp and 80% stays on the main road (movement.split; editable as today). */
function divergeSplit(sc, rampId) {
  for (const m of sc.movements) {
    if (m.turn !== "through") continue;
    const dest = destinations(sc, m.from_approach, "through");
    const others = dest.filter((x) => x.to !== rampId);
    if (!others.length || dest.length === others.length) continue;
    const tot = others.reduce((a, x) => a + x.share, 0) || 1;
    m.split = { [rampId]: DIVERGE_RAMP_PCT };
    for (const x of others) m.split[x.to] = r2(((100 - DIVERGE_RAMP_PCT) * x.share) / tot);
  }
}

/** Lane changes along an arm whose chain runs through 2-piece joins: where the next piece has another lane count, the count beyond that point changes. */
function laneChangesOf(segs, scale, armLen) {
  const out = [];
  let s = 0;
  const lanes = (sg) => { const r = sg.piece.road, into = sg.entry === "b"; return { in: into ? r.lanes_fwd : r.lanes_back, out: into ? r.lanes_back : r.lanes_fwd }; };
  for (let k = 1; k < segs.length; k++) {
    s += segs[k - 1].len * scale;
    const a = lanes(segs[k - 1]), b = lanes(segs[k]);
    const at = Math.max(5, r2(s));
    if (at >= armLen - 1) break;
    for (const dir of ["in", "out"]) if (a[dir] > 0 && b[dir] > 0 && a[dir] !== b[dir]) out.push({ s_m: at, direction: dir, lanes: b[dir], taper_m: null });
  }
  return out;
}
const DEG = Math.PI / 180;
const MEDIAN_HALF = 0.75;
/** Half-width of the host carriageway on the ramp's side, from the kerb to its axis (left-hand traffic: the entering side for a merge, the leaving side for a diverge). */
function kerbDist(a, merge) {
  const w = a.lane_width_m;
  if (a.lanes > 0 && a.exit_lanes > 0) return Math.max(MEDIAN_HALF, (a.median_m || 0) / 2) + (merge ? a.lanes : a.exit_lanes) * w;
  return (Math.max(a.lanes, a.exit_lanes) * w) / 2;
}
/**
 * v0.15.1: a ramp joins the host at the host carriageway's LEFT kerb edge for its direction of travel (left-hand traffic), not at its centreline.
 * The ramp arm runs parallel to the host (its bearing) offset to that edge, so for its last ~40 m it rides alongside and tapers in. Edits the arm; returns the
 * ramp's display points (node outward, absolute metres) for the editor, with the arc length beyond which the drawn ramp is kept as it was.
 */
function kerbAttach(R, P, merge, n) {
  const bP = P.a.bearing_deg * DEG, uP = [Math.sin(bP), Math.cos(bP)], pP = [Math.cos(bP), -Math.sin(bP)], sg = merge ? 1 : -1;
  const wR = R.a.lane_width_m, rh = R.a.lanes > 0 && R.a.exit_lanes > 0 ? ((R.a.lanes + R.a.exit_lanes) * wR) / 2 + (R.a.median_m || 0) / 2 : (Math.max(R.a.lanes, R.a.exit_lanes) * wR) / 2;
  const lat = kerbDist(P.a, merge) + rh + 0.4;
  const k = [sg * pP[0] * lat, sg * pP[1] * lat];
  const len = R.a.length_m, Lp = clamp(len - 10, 10, 40);
  const par = [Lp / 2, Lp].map((s) => [k[0] + uP[0] * s, k[1] + uP[1] * s]);
  const tail = R.half.filter((p) => Math.hypot(p[0] - n.x, p[1] - n.y) >= Lp + 10).map((p) => [p[0] - n.x, p[1] - n.y]);
  let rest = tail;
  if (rest.length > 18) { const last = rest[rest.length - 1]; rest = Array.from({ length: 17 }, (_, i) => rest[Math.floor((i * (rest.length - 1)) / 17)]); rest.push(last); }
  const shape = [...par, ...rest];
  R.a.attach_offset_m = [r2(k[0]) + 0, r2(k[1]) + 0];
  R.a.bearing_deg = P.a.bearing_deg;
  R.a.shape = shape.map((p) => [r2(p[0]), r2(p[1])]);
  return { pts: [[n.x + k[0], n.y + k[1]], ...par.map((p) => [n.x + p[0], n.y + p[1]])], upto: Lp + 10 };
}

const endId = (e) => `${e.piece.idx}${e.side}`;

export function compileDrawing(d, { previous = null } = {}) {
  const none = (warnings, junctions = []) => ({ network: null, junctions, boundaries: [], ramps: [], warnings });
  const v = validateDrawing(d);
  if (!v.ok) return none(v.errors);
  d = normaliseRoadLevels(d);   // old files: a road whose ends rest on different levels becomes a ramp (a copy; the caller's drawing is untouched)
  const g = buildGraph(d);
  const jnodes = g.nodes.filter((n) => n.ends.length >= 3).sort((a, b) => a.x - b.x || a.y - b.y);
  const origin = d.origin;
  if (!jnodes.length) {
    const w = ["Draw at least two roads that meet to make a junction"];
    const levels = d.roads.length > 1 && new Set(d.roads.map((r) => r.level)).size > 1;
    if (levels) w.push("Roads on different levels do not join: a flyover or underpass passes over a ground road without a junction");
    return none(w);
  }
  if (jnodes.length > MAX_JUNCTIONS) return none([`Too many junctions (${jnodes.length}): IMVT can model up to ${MAX_JUNCTIONS}`]);
  const big = jnodes.find((n) => n.ends.length > MAX_ROADS_PER_JUNCTION);
  if (big) return none([`A junction has ${big.ends.length} road ends: IMVT supports up to ${MAX_ROADS_PER_JUNCTION}`]);

  // stable ids: reuse the id of the nearest previous junction (same level, within 15 m)
  const prev = (Array.isArray(previous) ? previous : previous?.junctions || []).map((j) => ({ id: j.id, level: j.level, xy: toXY(origin, j.lat, j.lon) }));
  const ids = new Map(), usedIds = new Set();
  const pairs = [];
  jnodes.forEach((n) => prev.forEach((p) => { const dd = Math.hypot(n.x - p.xy[0], n.y - p.xy[1]); if (dd <= KEEP_ID_M && n.level === p.level) pairs.push({ n, p, dd }); }));
  pairs.sort((a, b) => a.dd - b.dd);
  for (const { n, p } of pairs) if (!ids.has(n) && !usedIds.has(p.id)) { ids.set(n, p.id); usedIds.add(p.id); }
  let next = 1;
  for (const n of jnodes) if (!ids.has(n)) { while (usedIds.has(`J${next}`)) next++; ids.set(n, `J${next}`); usedIds.add(`J${next}`); }

  // chains between junctions / boundaries
  const chainOf = new Map(), warnings = [];
  for (const n of jnodes) for (const e of n.ends) {
    if (chainOf.has(endId(e))) continue;
    const c = walk(g, n, e);
    if (!c) continue;
    if (c.b.node === n) {
      warnings.push(`A road loops back to the same junction (${ids.get(n)}) and was ignored`);
      chainOf.set(endId(e), { loop: true }); chainOf.set(endId(c.b.end), { loop: true });
      continue;
    }
    chainOf.set(endId(e), { c, side: "a" });
    chainOf.set(endId(c.b.end), { c, side: "b" });
  }

  const net = { name: "Drawn roads", junctions: [], links: [], inflows: {}, turns: {}, green_wave: { enabled: false, route: [], speed_kmh: 30, direction: "both" } };
  const junctions = [], boundaries = [], ramps = [];
  for (const n of jnodes) {
    const jid = ids.get(n), arms = [];
    for (const e of n.ends) {
      const ch = chainOf.get(endId(e));
      if (!ch || ch.loop) continue;
      const { c, side } = ch;
      c.sm = c.sm || smoothPolyline(c.pts);   // centripetal curve through the clicked points (ends exact)
      const pts = side === "a" ? c.sm : [...c.sm].reverse();
      const farIsJ = (side === "a" ? c.b.node : c.a.node).ends.length >= 3;
      const total = plen(pts);
      const half = cutAt(pts, farIsJ ? total / 2 : Math.min(total, 2000));
      const len = plen(half);
      const hb = cutAt(pts, Math.min(25, len));
      const tip = hb[hb.length - 1];
      const t20 = cutAt(pts, Math.min(20, len)), tan20 = t20[t20.length - 1];   // tangent over the first ~20 m (not just the first segment)
      let shape = half.slice(1).filter((p, i, a) => i === a.length - 1 || Math.hypot(p[0] - n.x, p[1] - n.y) >= 4);
      if (shape.length > 20) { const last = shape[shape.length - 1]; shape = Array.from({ length: 19 }, (_, i) => shape[Math.floor((i * (shape.length - 1)) / 19)]); shape.push(last); }
      const piece = e.piece, r = piece.road, into = e.side === "b";
      const lanesIn = into ? r.lanes_fwd : r.lanes_back, lanesOut = into ? r.lanes_back : r.lanes_fwd;
      const farEnd = side === "a" ? c.b.end : c.a.end;
      const segs = side === "a" ? c.segs : [...c.segs].reverse().map((q) => ({ ...q, entry: q.entry === "a" ? "b" : "a" }));
      const lcs = segs.length > 1 ? laneChangesOf(segs, total / (segs.reduce((a, q) => a + q.len, 0) || 1), r2(clamp(len, 40, 2000))) : [];
      arms.push({
        e, chain: ch, farIsJ, half, farEnd, road: r.id, ramp: isRamp(r), tan: r2(bearingOfXY(tan20[0] - n.x, tan20[1] - n.y)) % 360,
        a: {
          id: "", name: r.name || "", bearing_deg: r2(bearingOfXY(tip[0] - n.x, tip[1] - n.y)) % 360, lanes: lanesIn, exit_lanes: lanesOut,
          lane_width_m: r.lane_width_m, free_left: false, kerb_lane_left_only: false, speed_kmh: r.speed_kmh, parallel_group: null, bus_lane: null, lane_changes: lcs,
          exit_only: lanesIn === 0, median_m: r.median_m, length_m: r2(clamp(len, 40, 2000)), attach_offset_m: [0, 0], role: "main", service_of: null,
          flyover: false, grade_sep: "none", level: n.level, shape: shape.map((p) => [r2(p[0] - n.x), r2(p[1] - n.y)]),
        },
      });
    }
    arms.sort((x, y) => x.a.bearing_deg - y.a.bearing_deg);
    const taken = [];
    for (const m of arms) { m.a.id = uniqueArmId(m.a.bearing_deg, taken); taken.push(m.a.id); }

    // merge / diverge (from geometry): 3 road ends, one a one-way road or a ramp that runs within 45 degrees (tangent over ~20 m) of one of the others
    let kind = "junction", rampArm = null, hostArm = null;
    if (arms.length === 3) {
      for (const R of arms.filter((m) => m.ramp || m.a.lanes === 0 || m.a.exit_lanes === 0)) {
        const others = arms.filter((m) => m !== R).sort((p, q) => angleDiff(R.tan, p.tan) - angleDiff(R.tan, q.tan));
        if (angleDiff(R.tan, others[0].tan) > MERGE_ANGLE_DEG) continue;
        const k = R.a.lanes > 0 && R.a.exit_lanes === 0 ? "merge" : R.a.exit_lanes > 0 && R.a.lanes === 0 ? "diverge" : null;
        if (!k) continue;
        kind = k; rampArm = R; hostArm = others[0];
        if (k === "diverge") { R.a.parallel_group = "P1"; others[0].a.parallel_group = "P1"; }
        break;
      }
    }
    if (rampArm) {
      const kr = kerbAttach(rampArm, hostArm, kind === "merge", n), e = rampArm.e;
      const end = e.side === "a" ? (e.piece.first ? "start" : null) : e.piece.last ? "end" : null;
      if (end) ramps.push({ road: rampArm.road, end, junction: jid, ...kr });
    }
    const setup = d.junctions?.[n.key] || {};
    const hasRamp = arms.some((m) => m.ramp);
    const ctl = kind !== "junction" ? "give_way" : setup.control || (hasRamp && arms.length < 4 ? "uncontrolled" : "signal");
    const type = ctl === "give_way" ? "uncontrolled" : ctl;
    const sc = {
      name: jid, junction_name: setup.name || jid, ...toLatLon(origin, n.x, n.y), approaches: arms.map((m) => m.a), movements: [],
      control: { type, phases: [], amber_s: 3, all_red_s: 2, auto_timing: false, inscribed_diameter_m: 40, circulating_lanes: 2 },
      vehicle_mix: { ...MIX }, pcu_factors: { ...PCU }, analysis_period_h: 0.25, objects: [], lane_discipline: 0,
    };
    for (const a of sc.approaches) {
      if (a.exit_only || a.lanes < 1) continue;
      for (const t of kind === "junction" ? ["left", "through", "right"] : ["through"]) {
        if (destination(sc, a.id, t) != null) sc.movements.push({ from_approach: a.id, turn: t, volume_vph: 0, allowed: true, grade_separated: false, volume_source: "estimated", split: null });
      }
    }
    if (type === "signal") {
      for (const a of sc.approaches) {
        const refs = sc.movements.filter((m) => m.from_approach === a.id).map((m) => ({ from_approach: a.id, turn: m.turn }));
        if (refs.length) sc.control.phases.push({ name: `${a.id} approach`, green_s: 30, movements: refs });
      }
    }
    if (kind === "diverge") divergeSplit(sc, arms.find((m) => m.a.exit_lanes > 0 && m.a.lanes === 0).a.id);
    net.junctions.push({ id: jid, scenario: sc, offset_s: 0 });
    const { lat, lon } = sc;
    junctions.push({
      id: jid, key: n.key, kind, level: n.level, lat, lon, roads: [...new Set(arms.map((m) => m.road))], control: ctl,
      needsSetup: kind === "junction" && !setup.control,
    });
    for (const m of arms) {
      const key = `${jid}:${m.a.id}`;
      if (m.farIsJ) continue;
      if (!(m.a.lanes > 0)) { boundaries.push(boundaryOf(d, m, jid, origin, g, false)); continue; }
      const b = boundaryOf(d, m, jid, origin, g, true);
      boundaries.push(b);
      net.inflows[key] = d.inflows?.[`${b.road}:${b.end}`] ?? DEFAULT_VPH_PER_LANE * m.a.lanes;
    }
    n.arms = arms;
    n.kind = kind;
  }
  // links: one per chain between two junctions; arm ids of the far side are looked up after all arms exist
  let li = 1;
  const done = new Set();
  for (const n of jnodes) for (const m of n.arms) {
    if (!m.farIsJ || done.has(endId(m.e))) continue;
    const far = jnodes.find((x) => x.arms.some((o) => endId(o.e) === endId(m.farEnd)));
    const fm = far.arms.find((o) => endId(o.e) === endId(m.farEnd));
    done.add(endId(m.e)); done.add(endId(fm.e));
    net.links.push({ id: `L${li++}`, a: { junction: ids.get(n), arm: m.a.id }, b: { junction: ids.get(far), arm: fm.a.id } });
  }
  // turns: defaults per entry arm (merge / diverge: straight on), user overrides from drawing.turns
  for (const j of net.junctions) {
    const node = jnodes.find((n) => ids.get(n) === j.id);
    for (const a of j.scenario.approaches) {
      if (a.exit_only || a.lanes < 1) continue;
      const key = `${j.id}:${a.id}`;
      net.turns[key] = d.turns?.[key] || (node.kind === "junction" ? defaultShares(j.scenario, a.id) : { left: 0, through: 100, right: 0, u_turn: 0 });
    }
  }
  for (const n of jnodes) { delete n.arms; delete n.kind; }
  return { network: net, junctions, boundaries, ramps, warnings };
}

function boundaryOf(d, m, jid, origin, g, entry) {
  const { c, side } = m.chain;
  const node = side === "a" ? c.b.node : c.a.node;
  const e = side === "a" ? c.b.end : c.a.end;
  const end = e.side === "a" ? "start" : "end";
  const { lat, lon } = toLatLon(origin, node.x, node.y);
  return { key: node.key, road: e.piece.road.id, end, lat, lon, junction: jid, arm: m.a.id, entry };
}
