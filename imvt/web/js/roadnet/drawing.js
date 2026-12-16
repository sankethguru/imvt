// RoadDrawing model: pure helpers, every edit returns a new drawing. Coordinates are local metres (x east, y north) from `origin`.
export const LEVELS = ["ground", "flyover", "underpass"];
export const SNAP_TOL = 3;
const clone = (o) => JSON.parse(JSON.stringify(o));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const isRamp = (r) => !!r.level_to && r.level_to !== r.level;
/** Level at one end of a road ('start' | 'end'): a ramp's end is at `level_to`. */
export const endLevel = (r, end) => (end === "end" && isRamp(r) ? r.level_to : r.level);

export function emptyDrawing(origin) {
  return { version: 1, origin: { lat: origin.lat, lon: origin.lon }, roads: [], junctions: {}, inflows: {}, turns: {} };
}

export function normRoad(r) {
  return {
    id: r.id, name: r.name || "", points: (r.points || []).map((p) => [Number(p[0]), Number(p[1])]),
    level: r.level || "ground", level_to: r.level_to || null,
    lanes_fwd: r.lanes_fwd ?? 2, lanes_back: r.lanes_back ?? 2, speed_kmh: r.speed_kmh ?? 50,
    median_m: r.median_m ?? 0, lane_width_m: r.lane_width_m ?? 3.5,
  };
}

export function validateDrawing(d) {
  const errors = [];
  if (!d || typeof d !== "object") return { ok: false, errors: ["Not a drawing."] };
  if (!d.origin || !Number.isFinite(d.origin.lat) || !Number.isFinite(d.origin.lon)) errors.push("The drawing needs an origin (lat, lon).");
  const ids = new Set();
  for (const r of d.roads || []) {
    const t = `Road ${r.id}`;
    if (!r.id || ids.has(r.id)) errors.push(`${t}: id missing or duplicated.`);
    ids.add(r.id);
    const pts = r.points || [];
    if (pts.length < 2 || pts.some((p) => !Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) { errors.push(`${t}: needs at least two valid points.`); continue; }
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (len < 1) errors.push(`${t}: is shorter than 1 m.`);
    if (!LEVELS.includes(r.level)) errors.push(`${t}: unknown level.`);
    if (r.level_to && (!LEVELS.includes(r.level_to) || r.level_to === r.level)) errors.push(`${t}: a ramp must end on a different level.`);
    for (const k of ["lanes_fwd", "lanes_back"]) if (!Number.isInteger(r[k]) || r[k] < 0 || r[k] > 8) errors.push(`${t}: ${k} must be 0 to 8.`);
    if (r.lanes_fwd + r.lanes_back < 1) errors.push(`${t}: needs at least one lane.`);
    if (!(r.speed_kmh >= 10 && r.speed_kmh <= 120)) errors.push(`${t}: speed must be 10 to 120 km/h.`);
    if (!(r.median_m >= 0 && r.median_m <= 30)) errors.push(`${t}: median must be 0 to 30 m.`);
    if (!(r.lane_width_m >= 2.5 && r.lane_width_m <= 5)) errors.push(`${t}: lane width must be 2.5 to 5 m.`);
  }
  return { ok: errors.length === 0, errors };
}

/** New drawing with `road` appended (id "R<n>" if missing; defaults filled). The added road is `roads[roads.length - 1]`. */
export function addRoad(d, road) {
  const n = clone(d);
  let id = road.id;
  for (let i = n.roads.length + 1; !id || n.roads.some((r) => r.id === id); i++) id = `R${i}`;
  n.roads.push(normRoad({ ...road, id }));
  return n;
}
export function updateRoad(d, id, patch) {
  const n = clone(d);
  n.roads = n.roads.map((r) => (r.id === id ? normRoad({ ...r, ...patch, id }) : r));
  return n;
}
export function removeRoad(d, id) {
  const n = clone(d);
  n.roads = n.roads.filter((r) => r.id !== id);
  for (const k of Object.keys(n.inflows || {})) if (k.startsWith(`${id}:`)) delete n.inflows[k];
  for (const j of Object.values(n.junctions || {})) if (j && j.arms) delete j.arms[id];   // v0.16: the road's junction settings go with it
  return n;
}
export function moveVertex(d, id, idx, pt) {
  const n = clone(d);
  const r = n.roads.find((x) => x.id === id);
  if (r && r.points[idx]) r.points[idx] = [pt[0], pt[1]];
  return n;
}

/** Nearest point on segment a-b to p: { pt, t, dist }. */
export function nearestOnSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2, 0, 1) : 0;
  const pt = [a[0] + t * dx, a[1] + t * dy];
  return { pt, t, dist: Math.hypot(p[0] - pt[0], p[1] - pt[1]) };
}

/**
 * Snap `pt` to a road end, then a vertex, then the nearest point along a road (within `tol` m).
 * `level` limits snapping to roads at that level (ramp ends count at their own level; ramp middles never snap); `exclude` skips a road id.
 * -> { pt, snappedTo: null | { type: 'end'|'vertex'|'road', road, idx } }  (idx = vertex index, or segment index for 'road')
 */
export function snapPoint(d, pt, { tol = SNAP_TOL, level = null, exclude = null } = {}) {
  let best = null;
  const consider = (rank, dist, p, snappedTo) => {
    if (dist > tol) return;
    if (!best || rank < best.rank || (rank === best.rank && dist < best.dist)) best = { rank, dist, pt: p, snappedTo };
  };
  for (const r of d.roads) {
    if (r.id === exclude) continue;
    const n = r.points.length;
    r.points.forEach((p, i) => {
      const isEnd = i === 0 || i === n - 1;
      const lv = isEnd ? endLevel(r, i === 0 ? "start" : "end") : r.level;
      if (level && lv !== level) return;
      if (!isEnd && isRamp(r)) return;
      consider(isEnd ? 0 : 1, Math.hypot(pt[0] - p[0], pt[1] - p[1]), [p[0], p[1]], { type: isEnd ? "end" : "vertex", road: r.id, idx: i });
    });
    if (isRamp(r) || (level && r.level !== level)) continue;
    for (let i = 0; i + 1 < n; i++) {
      const s = nearestOnSegment(pt, r.points[i], r.points[i + 1]);
      consider(2, s.dist, s.pt, { type: "road", road: r.id, idx: i });
    }
  }
  return best ? { pt: best.pt, snappedTo: best.snappedTo } : { pt: [pt[0], pt[1]], snappedTo: null };
}
