// Finds where roads meet: endpoints, same-level crossings and T-joins, then cuts the roads into pieces between nodes.
import { isRamp, endLevel, nearestOnSegment, SNAP_TOL } from "./drawing.js";

/** A ramp end can sit this far (m) from the road it joins and still attach to it (the editor snaps in pixels, so a drawn gap grows when zoomed out). */
export const RAMP_ATTACH_TOL = 15;
export const nodeKey = (x, y, level) => `${level}@${Math.round(x)},${Math.round(y)}`;
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function intersect(a, b, c, e) {
  const rx = b[0] - a[0], ry = b[1] - a[1], sx = e[0] - c[0], sy = e[1] - c[1];
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / den, u = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? { t, u, pt: [a[0] + t * rx, a[1] + t * ry] } : null;
}

/** Graph of the drawing: { nodes: [{id, key, x, y, level, ends: [{piece, side: 'a'|'b'}]}], pieces: [{idx, road, a, b, pts, first, last}] }. */
export function buildGraph(d, tol = SNAP_TOL) {
  const roads = d.roads.filter((r) => r.points.length >= 2);
  const ev = []; // { x, y, level, road, p (param along the road: seg + t), end: 'start'|'end'|null }
  const parent = [];
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (i, j) => { parent[find(i)] = find(j); };
  const add = (e) => { parent.push(ev.length); ev.push(e); return ev.length - 1; };
  const endEv = new Map();
  for (const r of roads) for (const end of ["start", "end"]) {
    const p = end === "start" ? r.points[0] : r.points[r.points.length - 1];
    endEv.set(`${r.id}:${end}`, add({ x: p[0], y: p[1], level: endLevel(r, end), road: r.id, p: end === "start" ? 0 : r.points.length - 1, end }));
  }
  const nearEnd = (r, pt) => dist(pt, r.points[0]) < tol || dist(pt, r.points[r.points.length - 1]) < tol;
  const flat = (r) => !isRamp(r);
  for (let i = 0; i < roads.length; i++) for (let j = i + 1; j < roads.length; j++) {
    const A = roads[i], B = roads[j];
    if (!flat(A) || !flat(B) || A.level !== B.level) continue;
    for (let s = 0; s + 1 < A.points.length; s++) for (let u = 0; u + 1 < B.points.length; u++) {
      const x = intersect(A.points[s], A.points[s + 1], B.points[u], B.points[u + 1]);
      if (!x || nearEnd(A, x.pt) || nearEnd(B, x.pt)) continue;
      const ia = add({ x: x.pt[0], y: x.pt[1], level: A.level, road: A.id, p: s + x.t, end: null });
      union(ia, add({ x: x.pt[0], y: x.pt[1], level: A.level, road: B.id, p: u + x.u, end: null }));
    }
  }
  for (const P of roads) for (const end of ["start", "end"]) {
    const pe = endEv.get(`${P.id}:${end}`), pp = [ev[pe].x, ev[pe].y];
    for (const Q of roads) {
      if (Q === P || !flat(Q) || Q.level !== ev[pe].level) continue;
      let best = null;
      for (let s = 0; s + 1 < Q.points.length; s++) {
        const n = nearestOnSegment(pp, Q.points[s], Q.points[s + 1]);
        if (!best || n.dist < best.dist) best = { ...n, s };
      }
      if (best.dist > (isRamp(P) ? Math.max(tol, RAMP_ATTACH_TOL) : tol)) continue;
      if (best.dist > tol) ev[pe].gap = true;   // attached across a gap: this end does not place the node
      if (nearEnd(Q, best.pt)) {
        union(pe, endEv.get(`${Q.id}:${dist(best.pt, Q.points[0]) < tol ? "start" : "end"}`));
      } else {
        union(pe, add({ x: best.pt[0], y: best.pt[1], level: Q.level, road: Q.id, p: best.s + best.t, end: null }));
      }
    }
  }
  for (let i = 0; i < ev.length; i++) for (let j = i + 1; j < ev.length; j++) {
    if (ev[i].level === ev[j].level && Math.hypot(ev[i].x - ev[j].x, ev[i].y - ev[j].y) <= tol) union(i, j);
  }
  const clusters = new Map();
  ev.forEach((e, i) => { const c = find(i); if (!clusters.has(c)) clusters.set(c, []); clusters.get(c).push(e); });
  const nodes = [], nodeOf = new Map(), usedKeys = new Set();
  for (const [c, list] of clusters) {
    const solid = list.filter((e) => !e.gap), pool = solid.length ? solid : list;   // a ramp end attached across a gap does not place the node: it sits on the host road
    const base = pool.some((e) => e.end) ? pool.filter((e) => e.end) : pool;
    const x = base.reduce((a, e) => a + e.x, 0) / base.length, y = base.reduce((a, e) => a + e.y, 0) / base.length;
    let key = nodeKey(x, y, list[0].level);
    for (let n = 2; usedKeys.has(key); n++) key = `${nodeKey(x, y, list[0].level)}#${n}`;
    usedKeys.add(key);
    nodeOf.set(c, nodes.length);
    nodes.push({ id: nodes.length, key, x, y, level: list[0].level, ends: [] });
  }
  const nodeIdx = new Map(ev.map((e, i) => [e, nodeOf.get(find(i))]));
  const pieces = [];
  for (const r of roads) {
    const mine = ev.filter((e) => e.road === r.id);
    const s = mine.find((e) => e.end === "start"), t = mine.find((e) => e.end === "end");
    const stops = [{ p: 0, n: nodeIdx.get(s) }];
    const seen = new Set([nodeIdx.get(s), nodeIdx.get(t)]);
    for (const e of mine.filter((q) => !q.end).sort((a, b) => a.p - b.p)) {
      const n = nodeIdx.get(e);
      if (seen.has(n)) continue;
      seen.add(n);
      stops.push({ p: e.p, n });
    }
    stops.push({ p: r.points.length - 1, n: nodeIdx.get(t) });
    for (let k = 0; k + 1 < stops.length; k++) {
      const A = stops[k], B = stops[k + 1];
      const pts = [[nodes[A.n].x, nodes[A.n].y]];
      r.points.forEach((p, vi) => { if (vi > A.p && vi < B.p && dist(p, pts[pts.length - 1]) > 0.3) pts.push([p[0], p[1]]); });
      pts.push([nodes[B.n].x, nodes[B.n].y]);
      const piece = { idx: pieces.length, road: r, a: A.n, b: B.n, pts, first: k === 0, last: k + 2 === stops.length };
      pieces.push(piece);
      nodes[A.n].ends.push({ piece, side: "a" });
      nodes[B.n].ends.push({ piece, side: "b" });
    }
  }
  return { nodes, pieces };
}

/** Public view of the nodes: [{ key, x, y, level, degree, roads: [ids], ends: [{ road, end: 'start'|'end'|'mid' }] }]; degree >= 3 is a junction, 1 a boundary. */
export function findNodes(d, tol = SNAP_TOL) {
  return buildGraph(d, tol).nodes.map((n) => ({
    key: n.key, x: n.x, y: n.y, level: n.level, degree: n.ends.length,
    roads: [...new Set(n.ends.map((e) => e.piece.road.id))],
    ends: n.ends.map((e) => ({ road: e.piece.road.id, end: e.side === "a" ? (e.piece.first ? "start" : "mid") : (e.piece.last ? "end" : "mid") })),
  }));
}
