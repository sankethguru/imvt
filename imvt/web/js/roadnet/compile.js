// Compile a RoadDrawing into the existing Network (junctions + links + inflows + turns). See docs/SPEC-v14.md.
import { validateDrawing, isRamp } from "./drawing.js";
import { buildGraph } from "./nodes.js";
import { normaliseRoadLevels } from "./levels.js";
import { smoothPolyline } from "./smooth.js";
import { toLatLon, toXY, bearingOfXY } from "../geo.js";
import { destination } from "../destinations.js";
import { uniqueArmId, setGradeSep } from "../scenario-edit.js";
import { presetPhases } from "../signal-plan.js";
import { splitRoadsAtNodes } from "./edit.js";
import { defaultShares } from "../network-edit.js";
import { destinations } from "../destinations.js";

/** Approach fields a user can set on a drawn junction's arm with the template road panel (v0.16); stored per road in drawing.junctions[key].arms[roadId]. */
export const ARM_OVERRIDE_FIELDS = ["free_left", "kerb_lane_left_only", "bus_lane", "corner_radius_m", "zebra", "lane_changes", "median_m", "lane_width_m", "lanes", "exit_lanes", "speed_kmh", "grade_sep", "name", "parallel_group"];
export const DIVIDED_ANGLE_DEG = 20, DIVIDED_GAP_M = 40, RAMP_CLEAR_M = 60;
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
export function kerbDist(a, merge) {
  const w = a.lane_width_m;
  if (a.lanes > 0 && a.exit_lanes > 0) return Math.max(MEDIAN_HALF, (a.median_m || 0) / 2) + (merge ? a.lanes : a.exit_lanes) * w;
  return (Math.max(a.lanes, a.exit_lanes) * w) / 2;
}
/**
 * v0.17: lateral distance (m) from a host arm's axis to the axis of a ramp / slip road that attaches at the host's LEFT kerb edge for its
 * direction of travel (left-hand traffic): host half-width on that side + ramp half-width + 0.4 m. Shared by Draw roads and the template editor.
 * `host` / `ramp` are Approach-like ({lanes, exit_lanes, lane_width_m, median_m}); merge = the ramp enters the host (else it leaves it).
 */
export function kerbEdgeOffset(host, ramp, merge) {
  const wR = ramp.lane_width_m || 3.5;
  const rh = ramp.lanes > 0 && ramp.exit_lanes > 0 ? ((ramp.lanes + ramp.exit_lanes) * wR) / 2 + (ramp.median_m || 0) / 2 : (Math.max(ramp.lanes, ramp.exit_lanes) * wR) / 2;
  return kerbDist({ ...host, lane_width_m: host.lane_width_m || 3.5 }, merge) + rh + 0.4;
}
/**
 * v0.15.1: a ramp joins the host at the host carriageway's LEFT kerb edge for its direction of travel (left-hand traffic), not at its centreline.
 * The ramp arm runs parallel to the host (its bearing) offset to that edge, so for its last ~40 m it rides alongside and tapers in. Edits the arm; returns the
 * ramp's display points (node outward, absolute metres) for the editor, with the arc length beyond which the drawn ramp is kept as it was.
 */
function kerbAttach(R, P, merge, n) {
  const bP = P.a.bearing_deg * DEG, uP = [Math.sin(bP), Math.cos(bP)], pP = [Math.cos(bP), -Math.sin(bP)], sg = merge ? 1 : -1;
  const lat = kerbEdgeOffset(P.a, R.a, merge);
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

/* ---------- v0.16: divided roads (two one-way carriageways side by side = ONE two-way arm with a median) ---------- */
const oneWayDir = (m) => (m.a.lanes > 0 && m.a.exit_lanes === 0 ? "in" : m.a.lanes === 0 && m.a.exit_lanes > 0 ? "out" : null);
const lastOf = (a) => a[a.length - 1];
const SAMPLE_S = 30;   // where the two carriageways are compared (m from the junction centre)
/** Bearing from the node to the point 40 m along an arm (steadier than the first segment, which two carriageways snapped to one node bend away from). */
function chordBearing(n, m) {
  const p = lastOf(cutAt(m.half, Math.min(40, plen(m.half))));
  return bearingOfXY(p[0] - n.x, p[1] - n.y);
}
function dividedGap(x, y) {
  const s = Math.min(SAMPLE_S, plen(x.half), plen(y.half));
  const px = lastOf(cutAt(x.half, s)), py = lastOf(cutAt(y.half, s));
  return Math.hypot(px[0] - py[0], px[1] - py[1]);
}
/** Pairs of one-way arms at node `n` that are one divided road: opposite directions, bearings within DIVIDED_ANGLE_DEG, centre lines within DIVIDED_GAP_M. */
function dividedPairs(n) {
  const ins = n.raw.filter((m) => !m.ramp && oneWayDir(m) === "in"), outs = n.raw.filter((m) => !m.ramp && oneWayDir(m) === "out");
  const cand = [];
  for (const x of ins) for (const y of outs) {
    const ang = angleDiff(chordBearing(n, x), chordBearing(n, y)), gap = dividedGap(x, y);
    if (ang <= DIVIDED_ANGLE_DEG && gap <= DIVIDED_GAP_M && x.farIsJ === y.farIsJ) cand.push({ x, y, score: ang + gap * 0.1 });
  }
  cand.sort((p, q) => p.score - q.score);
  const used = new Set(), out = [];
  for (const c of cand) if (!used.has(c.x) && !used.has(c.y)) { used.add(c.x); used.add(c.y); out.push({ x: c.x, y: c.y }); }
  return out;
}
function mergeDivided(n, x, y) {
  const L = Math.min(plen(x.half), plen(y.half)), K = Math.max(2, Math.min(19, Math.round(L / 10)));
  const mid = (sv) => { const px = lastOf(cutAt(x.half, sv)), py = lastOf(cutAt(y.half, sv)); return [(px[0] + py[0]) / 2, (px[1] + py[1]) / 2]; };
  let shape = Array.from({ length: K }, (_, i) => mid((L * (i + 1)) / K)).filter((p, i, a) => i === a.length - 1 || Math.hypot(p[0] - n.x, p[1] - n.y) >= 4);
  const tip = mid(Math.min(25, L));
  const gap = dividedGap(x, y), wx = x.a.lanes * x.a.lane_width_m, wy = y.a.exit_lanes * y.a.lane_width_m;
  const len = r2(clamp(L, 40, 2000));
  const lcs = [...x.a.lane_changes, ...y.a.lane_changes].filter((c) => c.s_m < len);
  const a = {
    ...x.a, id: "", name: x.a.name || y.a.name, bearing_deg: r2(bearingOfXY(tip[0] - n.x, tip[1] - n.y)) % 360, lanes: x.a.lanes, exit_lanes: y.a.exit_lanes, exit_only: false,
    median_m: r2(clamp(gap - (wx + wy) / 2, 0, 30)), length_m: len, lane_changes: lcs, shape: shape.map((p) => [r2(p[0] - n.x), r2(p[1] - n.y)]),
  };
  return { e: x.e, chain: x.chain, farIsJ: x.farIsJ, half: x.half, farEnd: x.farEnd, road: x.road, ramp: false, tan: x.tan, a, parts: [x, y] };
}
/** Replace each divided pair of raw arms (`n.raw`) by one arm with `parts: [entering, leaving]`. Pairs that run to junctions are kept only when both ends agree. */
function groupDividedRoads(jnodes) {
  for (const n of jnodes) n.pairs = dividedPairs(n);
  const nodeOfEnd = (id) => jnodes.find((q) => q.raw.some((o) => endId(o.e) === id));
  const has = (q, a, b) => q.pairs.some((p) => (endId(p.x.e) === a && endId(p.y.e) === b) || (endId(p.x.e) === b && endId(p.y.e) === a));
  for (let changed = true; changed;) {
    changed = false;
    for (const n of jnodes) n.pairs = n.pairs.filter((p) => {
      let keep = true;
      if (p.x.farIsJ) {
        const fx = nodeOfEnd(endId(p.x.farEnd)), fy = nodeOfEnd(endId(p.y.farEnd));
        keep = !!fx && fx === fy && has(fx, endId(p.x.farEnd), endId(p.y.farEnd));
      }
      if (!keep) changed = true;
      return keep;
    });
  }
  for (const n of jnodes) {
    const gone = new Set(n.pairs.flatMap((p) => [p.x, p.y]));
    n.raw = [...n.raw.filter((m) => !gone.has(m)), ...n.pairs.map((p) => mergeDivided(n, p.x, p.y))];
    delete n.pairs;
  }
}

/** v0.16: the user's per-road settings (free left, bus lane, flare, zebra, corner, median, lanes, ...) land on the compiled arm. Unknown roads and bad values are ignored. */
function applyArmOverrides(arms, ov) {
  for (const m of arms) {
    const o = ov[m.road] || (m.parts && ov[m.parts[1].road]);
    if (!o || typeof o !== "object") continue;
    const a = m.a;
    for (const f of ARM_OVERRIDE_FIELDS) if (f in o && f !== "grade_sep" && o[f] !== undefined) a[f] = JSON.parse(JSON.stringify(o[f]));
    if (Number.isInteger(o.lanes) || Number.isInteger(o.exit_lanes)) {
      a.lanes = clamp(a.lanes, 0, 8); a.exit_lanes = clamp(a.exit_lanes, 0, 8);
      if (a.lanes + a.exit_lanes < 1) { a.lanes = 1; }
      a.exit_only = a.lanes === 0;
    }
    if (a.bus_lane && a.lanes < 2) a.bus_lane = null;
    if (Array.isArray(a.lane_changes)) a.lane_changes = a.lane_changes.filter((c) => c && c.s_m < a.length_m && !(c.direction === "in" && a.exit_only) && !(c.direction === "out" && a.exit_lanes === 0));
    if (a.free_left && a.lanes === 0) a.free_left = false;
  }
}

/* ---------- v0.16: ramps land before junctions ---------- */
/**
 * New drawing in which every ramp / one-way road that merges into (or diverges from) a road does so at least `clear` m (60) from any junction
 * on that road: the merge node slides along the host, away from the junction, and the ramp's last stretch moves with it. Pieces are cut at
 * nodes first when something has to move. Returns `d` itself when nothing moves. Pure; the editor calls it after geometry edits, compile calls it too.
 */
export function spaceRamps(d, { clear = RAMP_CLEAR_M } = {}) {
  let cur = d, res = compileOnce(cur, {});
  for (let it = 0; it < 12 && res.network; it++) {
    let nd = shiftOnce(cur, res, clear);
    if (!nd) {
      const sp = splitRoadsAtNodes(cur);
      if (sp === cur) break;
      const r2s = compileOnce(sp, {});
      nd = r2s.network ? shiftOnce(sp, r2s, clear) : null;
      if (!nd) break;
      res = r2s;
    }
    cur = nd; res = compileOnce(cur, {});
  }
  return cur;
}
function shiftOnce(d, res, clear) {
  const g = buildGraph(d), jkeys = new Set(res.junctions.filter((j) => j.kind === "junction").map((j) => j.key));
  for (const M of g.nodes) {
    const j = res.junctions.find((x) => x.key === M.key);
    if (!j || j.kind === "junction" || M.ends.length !== 3) continue;
    const q = (res.ramps || []).find((x) => x.junction === j.id);
    if (!q) continue;
    const host = M.ends.filter((e) => e.piece.road.id !== q.road);
    if (host.length !== 2 || host[0].piece.road === host[1].piece.road) continue;
    for (let i = 0; i < 2; i++) {
      const hA = host[i], hB = host[1 - i], cA = walk(g, M, hA);
      if (!cA || !jkeys.has(cA.b.node.key)) continue;
      const lenA = plen(cA.pts);
      if (lenA >= clear - 0.5) continue;
      const s = clear - lenA, pB = hB.piece;
      if (!(pB.first && pB.last && hA.piece.first && hA.piece.last) || plen(pB.pts) < s + 10) continue;
      const cB = walk(g, M, hB);
      if (cB && jkeys.has(cB.b.node.key) && plen(cB.pts) - s < clear - 0.5) continue;   // no room: it would sit too close to the junction on the other side
      return slideNode(d, M, q, hA, hB, s);
    }
  }
  return null;
}
function slideNode(d, M, q, hA, hB, s) {
  const n = JSON.parse(JSON.stringify(d));
  const rA = n.roads.find((r) => r.id === hA.piece.road.id), rB = n.roads.find((r) => r.id === hB.piece.road.id), rR = n.roads.find((r) => r.id === q.road);
  const away = (r, atStart) => (atStart ? r.points.map((p) => [...p]) : r.points.map((p) => [...p]).reverse());   // points ordered away from M
  const startsAtM = (r, side) => side === "a";
  const ptsB = away(rB, startsAtM(rB, hB.side));
  const consumed = [ptsB[0]];
  let acc = 0, k = 1, P = null;
  for (; k < ptsB.length; k++) {
    const l = dist2(ptsB[k - 1], ptsB[k]);
    if (acc + l >= s) { const f = l > 0 ? (s - acc) / l : 0; P = [ptsB[k - 1][0] + f * (ptsB[k][0] - ptsB[k - 1][0]), ptsB[k - 1][1] + f * (ptsB[k][1] - ptsB[k - 1][1])]; break; }
    acc += l; consumed.push(ptsB[k]);
  }
  if (!P) return null;
  consumed.push(P);
  const restB = [P, ...ptsB.slice(k)];
  rB.points = hB.side === "a" ? restB : restB.reverse();
  const ext = consumed.slice(1);   // away from M, ending at P
  rA.points = hA.side === "b" ? [...rA.points, ...ext] : [...ext.slice().reverse(), ...rA.points];
  const delta = [P[0] - consumed[0][0], P[1] - consumed[0][1]];
  const atStart = q.end === "start", rp = rR.points.map((p) => [...p]);
  const ordered = atStart ? rp : rp.reverse();
  let a2 = 0;
  for (let i = 0; i < ordered.length; i++) {
    if (i > 0) a2 += dist2(ordered[i - 1], ordered[i]);
    if (a2 > 40) break;
    ordered[i] = [ordered[i][0] + delta[0], ordered[i][1] + delta[1]];
  }
  rR.points = atStart ? ordered : ordered.reverse();
  return n;
}
const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

const endId = (e) => `${e.piece.idx}${e.side}`;

/** v0.16: normalise old files, move ramp merges >= 60 m away from junctions, then compile. See docs/SPEC-v14.md (v0.16). */
export function compileDrawing(d, opts = {}) {
  const v = validateDrawing(d);
  if (!v.ok) return compileOnce(d, opts);
  return compileOnce(spaceRamps(normaliseRoadLevels(d)), opts);
}

function compileOnce(d, { previous = null } = {}) {
  const none = (warnings, junctions = []) => ({ network: null, junctions, boundaries: [], ramps: [], warnings });
  const v = validateDrawing(d);
  if (!v.ok) return none(v.errors);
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
    const arms = [];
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
          zebra: true, corner_radius_m: null,   // the template defaults (Approach model): zebra on, automatic kerb corner radius
        },
      });
    }
    n.raw = arms;
  }
  groupDividedRoads(jnodes);
  for (const n of jnodes) {
    const jid = ids.get(n), arms = n.raw;
    arms.sort((x, y) => x.a.bearing_deg - y.a.bearing_deg);
    const taken = [];
    for (const m of arms) { m.a.id = uniqueArmId(m.a.bearing_deg, taken); taken.push(m.a.id); }
    const armOv = d.junctions?.[n.key]?.arms || {};
    applyArmOverrides(arms, armOv);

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
    // v0.16: 3+ arms (after divided roads are one arm) default to a signal with automatic timing; 2 arms run continuously; merge / diverge give way
    const ctl = kind !== "junction" ? "give_way" : setup.control || (arms.length >= 3 ? "signal" : "uncontrolled");
    const type = ctl === "give_way" ? "uncontrolled" : ctl;
    const autoControl = kind === "junction" && !setup.control && type === "signal";
    let sc = {
      name: jid, junction_name: setup.name || jid, ...toLatLon(origin, n.x, n.y), approaches: arms.map((m) => m.a), movements: [],
      control: { type, phases: [], amber_s: setup.amber_s ?? 3, all_red_s: setup.all_red_s ?? 2, auto_timing: type === "signal" && (setup.auto_timing ?? true), inscribed_diameter_m: 40, circulating_lanes: 2 },
      vehicle_mix: { ...MIX }, pcu_factors: { ...PCU }, analysis_period_h: 0.25, objects: [], lane_discipline: 0,
    };
    for (const a of sc.approaches) {
      if (a.exit_only || a.lanes < 1) continue;
      for (const t of kind === "junction" ? ["left", "through", "right"] : ["through"]) {
        if (destination(sc, a.id, t) != null) sc.movements.push({ from_approach: a.id, turn: t, volume_vph: 0, allowed: true, grade_separated: false, volume_source: "estimated", split: null });
      }
    }
    for (const m of arms) {   // flyover / underpass through lanes: also sets the through movement's grade_separated flag (the template's own edit)
      const gs = armOv[m.road]?.grade_sep ?? (m.parts ? armOv[m.parts[1].road]?.grade_sep : null);
      if (gs && gs !== "none") sc = setGradeSep(sc, m.a.id, gs);
    }
    if (type === "signal") {
      const keep = Array.isArray(setup.phases) ? setup.phases.filter((p) => p && Array.isArray(p.movements)) : [];
      if (keep.length) sc.control.phases = JSON.parse(JSON.stringify(keep));   // the user's own plan survives recompiles
      else sc.control.phases = presetPhases(sc, "one_road");   // the template's default: one phase per road, 30 s (free lefts have no signal)
      if (!sc.control.phases.length) sc.control.phases = sc.approaches.filter((a) => !a.exit_only && a.lanes > 0).map((a) => ({ name: `${a.id} approach`, green_s: 30, movements: sc.movements.filter((m) => m.from_approach === a.id).map((m) => ({ from_approach: a.id, turn: m.turn })) })).filter((p) => p.movements.length);
    }
    if (kind === "diverge") divergeSplit(sc, arms.find((m) => m.a.exit_lanes > 0 && m.a.lanes === 0).a.id);
    net.junctions.push({ id: jid, scenario: sc, offset_s: 0 });
    const { lat, lon } = sc;
    junctions.push({
      id: jid, key: n.key, kind, level: n.level, lat, lon, roads: [...new Set(arms.map((m) => m.road))], control: ctl,
      needsSetup: kind === "junction" && !setup.control && arms.length >= 3, controlAuto: autoControl, autoTiming: !!sc.control.auto_timing, arms: arms.length,
      armRoads: Object.fromEntries(arms.map((m) => [m.a.id, m.road])),
    });
    for (const m of arms) {
      const key = `${jid}:${m.a.id}`;
      if (m.farIsJ) continue;
      if (m.parts) {   // a divided road: the entering carriageway brings the inflow, the leaving one is a plain boundary
        const [pin, pout] = m.parts;
        boundaries.push(boundaryOf(d, { chain: pout.chain, a: m.a }, jid, origin, g, false));
        const b = boundaryOf(d, { chain: pin.chain, a: m.a }, jid, origin, g, true);
        boundaries.push(b);
        net.inflows[key] = d.inflows?.[`${b.road}:${b.end}`] ?? DEFAULT_VPH_PER_LANE * m.a.lanes;
        continue;
      }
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
  const partsOf = (m) => m.parts || [m];
  for (const n of jnodes) for (const m of n.arms) {
    if (!m.farIsJ || done.has(m)) continue;
    const want = endId(partsOf(m)[0].farEnd);
    const far = jnodes.find((x) => x.arms.some((o) => partsOf(o).some((q) => endId(q.e) === want)));
    const fm = far.arms.find((o) => partsOf(o).some((q) => endId(q.e) === want));
    done.add(m); done.add(fm);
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
  for (const n of jnodes) { delete n.arms; delete n.kind; delete n.raw; }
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
