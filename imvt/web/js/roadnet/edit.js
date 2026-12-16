// v0.15.1 editing helpers on a RoadDrawing: split roads into pieces at junction nodes, split at a point, move a junction, delete a junction's branches.
import { buildGraph, nodeKey } from "./nodes.js";
import { isRamp, nearestOnSegment } from "./drawing.js";

const clone = (o) => JSON.parse(JSON.stringify(o));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const plen = (pts) => pts.reduce((s, p, i) => (i ? s + dist(pts[i - 1], p) : 0), 0);
const numOf = (id) => Number(String(id).replace(/\D/g, "")) || 0;

function idSource(d) {
  let n = d.roads.reduce((m, r) => Math.max(m, numOf(r.id)), 0);
  const used = new Set(d.roads.map((r) => r.id));
  return () => { let id; do { id = `R${++n}`; } while (used.has(id)); used.add(id); return id; };
}
/** Inflow keys of a road that became pieces: the start key goes to the first piece, the end key to the last. */
function remapInflows(n, oldId, firstId, lastId) {
  const f = n.inflows || (n.inflows = {});
  for (const [end, to] of [["start", firstId], ["end", lastId]]) {
    const k = `${oldId}:${end}`;
    if (k in f) { const v = f[k]; delete f[k]; f[`${to}:${end}`] = v; }
  }
}

/** v0.16: per-road junction settings (junctions[key].arms[roadId]) follow a road that was cut: they go to the piece that ends at that junction's node. */
function remapArmOverrides(n, oldId, pieces) {
  for (const [key, setup] of Object.entries(n.junctions || {})) {
    const ov = setup && setup.arms && setup.arms[oldId];
    if (!ov) continue;
    const m = /^\w+@(-?\d+),(-?\d+)/.exec(key);
    delete setup.arms[oldId];
    if (!m) continue;
    const at = [Number(m[1]), Number(m[2])];
    let best = null;
    for (const p of pieces) {
      const dd = Math.min(dist(at, p.points[0]), dist(at, p.points[p.points.length - 1]));
      if (!best || dd < best.dd) best = { dd, id: p.id };
    }
    if (best && best.dd <= 8) setup.arms[best.id] = ov;   // a setting for a road that no longer reaches the node is dropped
  }
}

/**
 * Cut every road at the junction nodes on its interior (crossings, T joins, merges, diverges) into separate roads with new ids and the
 * same properties. Inflow keys follow the road ends. Returns `d` itself when nothing needs cutting; otherwise a new drawing. Idempotent.
 */
export function splitRoadsAtNodes(d) {
  const g = buildGraph(d);
  const by = new Map();
  for (const p of g.pieces) { if (!by.has(p.road.id)) by.set(p.road.id, []); by.get(p.road.id).push(p); }
  const cut = new Map();
  for (const [id, ps] of by) {
    if (ps.length < 2) continue;
    const parts = ps.map((p) => {
      const pts = p.pts.map((q) => [q[0], q[1]]);
      if (p.first) pts[0] = [...p.road.points[0]];
      if (p.last) pts[pts.length - 1] = [...p.road.points[p.road.points.length - 1]];
      return pts;
    });
    if (parts.every((pts) => plen(pts) >= 1.5)) cut.set(id, parts);
  }
  if (!cut.size) return d;
  const n = clone(d), next = idSource(d);
  n.roads = [];
  for (const r of d.roads) {
    const parts = cut.get(r.id);
    if (!parts) { n.roads.push(clone(r)); continue; }
    const ids = parts.map(() => next());
    parts.forEach((points, i) => n.roads.push({ ...clone(r), id: ids[i], points }));
    remapInflows(n, r.id, ids[0], ids[ids.length - 1]);
    remapArmOverrides(n, r.id, parts.map((points, i) => ({ id: ids[i], points })));
  }
  return n;
}

/** Split road `id` at the point on it nearest `pt` (local metres). -> { drawing, ids: [a, b] } or { error }. Ramps and spots within 5 m of an end are refused. */
export function splitRoadAt(d, id, pt, { minEnd = 5 } = {}) {
  const r = d.roads.find((x) => x.id === id);
  if (!r) return { error: "No such road." };
  if (isRamp(r)) return { error: "A ramp cannot be split." };
  let best = null;
  for (let i = 0; i + 1 < r.points.length; i++) {
    const s = nearestOnSegment(pt, r.points[i], r.points[i + 1]);
    if (!best || s.dist < best.dist) best = { ...s, i };
  }
  const q = best.pt;
  const a = [...r.points.slice(0, best.i + 1), q], b = [q, ...r.points.slice(best.i + 1)];
  const dedupe = (pts) => pts.filter((p, i) => !i || dist(p, pts[i - 1]) > 0.05);
  const A = dedupe(a), B = dedupe(b);
  if (plen(A) < minEnd || plen(B) < minEnd) return { error: "Too close to the end of the road. Pick a spot further along." };
  const n = clone(d), next = idSource(d), ia = next(), ib = next();
  const k = n.roads.findIndex((x) => x.id === id);
  n.roads.splice(k, 1, { ...clone(r), id: ia, points: A }, { ...clone(r), id: ib, points: B });
  remapInflows(n, id, ia, ib);
  remapArmOverrides(n, id, [{ id: ia, points: A }, { id: ib, points: B }]);
  return { drawing: n, ids: [ia, ib] };
}

/** Move the node `key` by (dx, dy) metres: every road end at it moves too, so the roads stay joined. Roads are cut at nodes first. */
export function moveNode(d, key, dx, dy) {
  const s = splitRoadsAtNodes(d), n = clone(s);
  const g = buildGraph(n), node = g.nodes.find((x) => x.key === key);
  if (!node) return d;
  for (const e of node.ends) {
    const pts = e.piece.road.points;
    const idx = e.side === "a" ? (e.piece.first ? 0 : -1) : (e.piece.last ? pts.length - 1 : -1);
    if (idx >= 0) pts[idx] = [pts[idx][0] + dx, pts[idx][1] + dy];
  }
  if (n.junctions && n.junctions[key]) { n.junctions[nodeKey(node.x + dx, node.y + dy, node.level)] = n.junctions[key]; delete n.junctions[key]; }   // the junction's setup follows it
  return splitRoadsAtNodes(n);
}

const away = (e) => {
  const arr = e.side === "a" ? e.piece.pts : [...e.piece.pts].reverse();
  const o = arr[0];
  let q = arr[arr.length - 1];
  for (const p of arr.slice(1)) if (dist(p, o) >= 8) { q = p; break; }
  return Math.atan2(q[1] - o[1], q[0] - o[0]);
};
const lanesOf = (r) => (r.lanes_fwd || 0) + (r.lanes_back || 0);

/** Which road pieces at junction node `key` run on through it (the straightest pair, never a ramp if avoidable) and which are branches. */
export function junctionBranches(d, key) {
  const s = splitRoadsAtNodes(d), g = buildGraph(s), node = g.nodes.find((x) => x.key === key);
  if (!node || node.ends.length < 3) return { drawing: s, keep: [], remove: [] };
  let best = null;
  for (let i = 0; i < node.ends.length; i++) for (let j = i + 1; j < node.ends.length; j++) {
    const A = node.ends[i], B = node.ends[j];
    if (A.piece === B.piece) continue;
    let dev = Math.abs((((away(A) - away(B)) * 180) / Math.PI + 540) % 360 - 180);
    dev = 180 - dev;
    const score = dev + (isRamp(A.piece.road) ? 1000 : 0) + (isRamp(B.piece.road) ? 1000 : 0) - 0.01 * (lanesOf(A.piece.road) + lanesOf(B.piece.road));
    if (!best || score < best.score) best = { score, A, B };
  }
  const keep = best ? [best.A.piece.road.id, best.B.piece.road.id] : [];
  const remove = [...new Set(node.ends.map((e) => e.piece.road.id).filter((id) => !keep.includes(id)))];
  return { drawing: s, keep, remove };
}

/** Delete the junction `key`: the road pieces that only branch off it go (a ramp, a link), the roads that run through it stay, so it disappears. -> { drawing, removed: [ids] } */
export function deleteJunction(d, key) {
  const { drawing, remove } = junctionBranches(d, key);
  if (!remove.length) return { drawing: d, removed: [] };
  const n = clone(drawing);
  n.roads = n.roads.filter((r) => !remove.includes(r.id));
  for (const k of Object.keys(n.inflows || {})) if (remove.some((id) => k.startsWith(`${id}:`))) delete n.inflows[k];
  if (n.junctions) delete n.junctions[key];
  return { drawing: n, removed: remove };
}

