// "Draw road" pen tool for the junction editor (v0.15.2): pure helpers, no DOM, no Leaflet.
//
// The pen turns a clicked polyline into a change of the network:
//   * start on a road end        -> that road is extended (its `shape` grows),
//   * start on a junction centre -> the polyline becomes a NEW road of that junction,
//   * finish on another junction's road end -> the two roads are joined with a link (the Connect logic),
//   * finish anywhere else       -> the road simply ends (a boundary road where traffic enters), with a note saying so.
// Starting anywhere else changes nothing (`error`). Every function returns new objects; the input network is never mutated.
import { buildGeometry, armLine, polylineLength } from "./geom.js";
import { toLatLon, toXY, bearingOfXY } from "./geo.js";
import * as E from "./scenario-edit.js";
import * as NE from "./network-edit.js";
import { simplifyShape } from "./simplify.js";

export const START_MSG = "Start a road from a junction or a road end";
export const MIN_NEW_POINT_GAP_M = 3;     // clicks closer than this to the previous point are the same point (double-click)
export const CENTRE_DEAD_ZONE_M = 10;     // points this close to a junction centre are not breakpoints of a new road

const lenXY = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const round2 = (v) => Math.round(v * 100) / 100;

/**
 * Snap targets of a network: every road end (unlinked ones can be used, linked ones are reported) and every junction centre.
 * [{ kind: "end", junction, arm, lat, lon, linked } | { kind: "centre", junction, lat, lon }]
 */
export function penTargets(net) {
  const out = [];
  for (const j of net.junctions) {
    const sc = j.scenario;
    if (!Number.isFinite(sc.lat) || !Number.isFinite(sc.lon)) continue;
    const g = buildGeometry(sc);
    out.push({ kind: "centre", junction: j.id, lat: sc.lat, lon: sc.lon });
    for (const a of sc.approaches) {
      if (a.role === "service") continue;
      const e = NE.armEnd(sc, a.id, g);
      if (!e) continue;
      out.push({ kind: "end", junction: j.id, arm: a.id, lat: e.lat, lon: e.lon, linked: !!NE.linkOfArm(net, j.id, a.id) });
    }
  }
  return out;
}

/**
 * Nearest snap target to lat/lon. Road ends win over centres. opts: { endM, centreM, kinds: ["end","centre"], skipLinked, except: [key...] }
 * (key = "J1:N" for a road end, "J1" for a centre). Returns the target (with `dist` in metres) or null.
 */
export function findSnap(targets, lat, lon, opts = {}) {
  const { endM = 15, centreM = 15, kinds = ["end", "centre"], skipLinked = false, except = [] } = opts;
  const skip = new Set(except);
  const o = { lat, lon };
  let best = null;
  for (const t of targets) {
    if (!kinds.includes(t.kind)) continue;
    if (t.kind === "end" && skipLinked && t.linked) continue;
    if (skip.has(t.kind === "end" ? NE.armKey(t.junction, t.arm) : t.junction)) continue;
    const [x, y] = toXY(o, t.lat, t.lon);
    const d = Math.hypot(x, y);
    const r = t.kind === "end" ? endM : centreM;
    if (d > r) continue;
    // ends beat centres; otherwise nearest
    const score = t.kind === "end" ? d : d + 1e6;
    if (!best || score < best.score) best = { ...t, dist: d, score };
  }
  if (best) delete best.score;
  return best;
}

/** Drop points that repeat the previous one (a double-click adds the same point twice). */
export function dedupeLatLons(pts, minM = MIN_NEW_POINT_GAP_M) {
  const out = [];
  for (const p of pts) {
    if (out.length) { const q = out[out.length - 1]; const [x, y] = toXY(q, p.lat, p.lon); if (Math.hypot(x, y) < minM) continue; }
    out.push({ lat: p.lat, lon: p.lon });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------ scenario level */

const stopDistOf = (sc, armId) => { const g = buildGeometry(sc).arms.find((a) => a.id === armId); return g ? g.stopDist : 12; };
const withinLimit = (p) => Math.abs(p[0]) <= E.SHAPE_LIMIT_M && Math.abs(p[1]) <= E.SHAPE_LIMIT_M;

/**
 * Extend road `armId` of `scenario` by `pointsXY` (local metres from the junction centre). Straight roads become curved roads:
 * their end becomes the first breakpoint. Returns { scenario } or { error }.
 */
export function extendArm(scenario, armId, pointsXY) {
  const arm = scenario.approaches.find((a) => a.id === armId);
  if (!arm) return { error: `No road ${armId}.` };
  const add = [];
  for (const p of pointsXY) if (!add.length || lenXY(p, add[add.length - 1]) >= 0.5) add.push([p[0], p[1]]);
  if (!add.length) return { error: "Click further along to extend the road." };
  if (add.some((p) => !withinLimit(p))) return { error: `Keep every point within ${E.SHAPE_LIMIT_M} m of the junction.` };
  const stopDist = stopDistOf(scenario, armId);
  const keep = E.shapePoints(arm, stopDist);
  let pts = [...keep, ...simplifyShape(add)];
  if (pts.length > E.MAX_SHAPE_POINTS) pts = simplifyShape(pts, { max: E.MAX_SHAPE_POINTS });
  const o = arm.attach_offset_m || [0, 0];
  if (polylineLength([o, ...pts]) - stopDist > E.LIMITS.length[1]) return { error: `A road can be at most ${E.LIMITS.length[1]} m long.` };
  const next = E.setRoadShape(scenario, armId, pts, { stopDist, followServices: true });
  if (next === scenario) return { error: "That line does not fit the road (too sharp a turn, or too close to its neighbour)." };
  return { scenario: next };
}

/**
 * Add a NEW road to `scenario` along `pointsXY` (local metres from the centre, the first one is where the road leaves the junction).
 * The id and lanes are those of the "+" tool; the bearing is that of the first segment. Returns { scenario, id } or { error }.
 */
export function newArmFromPoints(scenario, pointsXY) {
  if (scenario.approaches.length >= E.MAX_ROADS) return { error: `A junction can have up to ${E.MAX_ROADS} roads.` };
  const pts = [];
  for (const p of pointsXY) {
    if (Math.hypot(p[0], p[1]) < CENTRE_DEAD_ZONE_M && !pts.length) continue;   // the click that started on the centre
    if (!pts.length || lenXY(p, pts[pts.length - 1]) >= 0.5) pts.push([round2(p[0]), round2(p[1])]);
  }
  if (!pts.length) return { error: "Click further from the junction centre to set the direction." };
  if (pts.some((p) => !withinLimit(p))) return { error: `Keep every point within ${E.SHAPE_LIMIT_M} m of the junction.` };
  if (pts.length > 2) { const simp = simplifyShape(pts); pts.length = 0; pts.push(...(simp.length > E.MAX_SHAPE_POINTS ? simplifyShape(simp, { max: E.MAX_SHAPE_POINTS }) : simp)); }
  const bearing = bearingOfXY(pts[0][0], pts[0][1]);
  const total = polylineLength([[0, 0], ...pts]);
  if (total - 12 > E.LIMITS.length[1]) return { error: `A road can be at most ${E.LIMITS.length[1]} m long.` };
  const ids = new Set(scenario.approaches.map((a) => a.id));
  const withArm = E.addArm(scenario, bearing, { length_m: Math.max(E.LIMITS.length[0], total - 12) });
  const added = withArm.approaches.find((a) => !ids.has(a.id));
  if (withArm === scenario || !added) return { error: `Too close to another road (keep at least ${E.MIN_ARM_GAP_DEG}° apart).` };
  const stopDist = stopDistOf(withArm, added.id);
  const next = E.setRoadShape(withArm, added.id, pts, { stopDist, followServices: true });
  // a single point is a straight road: setRoadShape keeps the bearing and sets the length; a rejected shape leaves the plain road
  if (next === withArm && pts.length > 1) return { error: "That line does not fit the road (too sharp a turn, or too close to its neighbour)." };
  return { scenario: next, id: added.id };
}

/* ------------------------------------------------------------------------------------------------ network level */

/** Is lat/lon on the body of some road (not at its end, not at the centre)? Returns "J1:N" or null. Used to explain an open end. */
export function roadUnder(net, lat, lon, radiusM = 8, except = []) {
  const skip = new Set(except);
  for (const j of net.junctions) {
    const sc = j.scenario;
    const g = buildGeometry(sc);
    const [x, y] = toXY({ lat: sc.lat, lon: sc.lon }, lat, lon);
    for (const a of g.arms) {
      if (skip.has(NE.armKey(j.id, a.id))) continue;
      const line = armLine(a, a.stopDist, a.stopDist + a.length, 0);
      for (let i = 0; i + 1 < line.length; i++) {
        const [p, q] = [line[i], line[i + 1]];
        const dx = q[0] - p[0], dy = q[1] - p[1], L2 = dx * dx + dy * dy;
        const t = L2 ? Math.max(0, Math.min(1, ((x - p[0]) * dx + (y - p[1]) * dy) / L2)) : 0;
        if (Math.hypot(x - (p[0] + t * dx), y - (p[1] + t * dy)) <= radiusM) return NE.armKey(j.id, a.id);
      }
    }
  }
  return null;
}

/**
 * Plan what a drawn polyline does to the network. `points` = clicked [{lat, lon}] (at least two: the start and one more).
 * opts: { endM, centreM } snap radii in metres; `targets` precomputed penTargets (optional).
 * Returns { error } (nothing changes) or { network, kind: "extend"|"new-arm", junction, arm, link|null, notes: [string] }.
 * `notes` explain fallbacks (a road left open, a link that could not be made).
 */
export function planDraw(net, points, opts = {}) {
  const { endM = 15, centreM = 15 } = opts;
  const pts = dedupeLatLons(points || []);
  if (pts.length < 2) return { error: "Click at least one more point, then double-click to finish." };
  const targets = opts.targets || penTargets(net);
  const start = findSnap(targets, pts[0].lat, pts[0].lon, { endM, centreM });
  if (!start) return { error: START_MSG };
  if (start.kind === "end" && start.linked) {
    const l = NE.linkOfArm(net, start.junction, start.arm);
    return { error: `${NE.armKey(start.junction, start.arm)} is already linked (${l ? l.id : "link"}): start from a free road end.` };
  }
  const notes = [];
  const jStart = NE.junctionOf(net, start.junction);
  const origin = { lat: jStart.scenario.lat, lon: jStart.scenario.lon };
  let rest = pts.slice(1);

  // does the road finish on another junction's free road end?
  const last = rest[rest.length - 1];
  const startKey = start.kind === "end" ? NE.armKey(start.junction, start.arm) : null;
  const endHit = findSnap(targets, last.lat, last.lon, { endM, centreM, kinds: ["end"], except: startKey ? [startKey] : [] });
  let joinTo = null;
  if (endHit) {
    if (endHit.linked) notes.push(`${NE.armKey(endHit.junction, endHit.arm)} is already linked, so the road ends open here.`);
    else if (endHit.junction === start.junction) notes.push("A junction cannot be linked to itself, so the road ends open here.");
    else { joinTo = { junction: endHit.junction, arm: endHit.arm }; rest = [...rest.slice(0, -1), { lat: endHit.lat, lon: endHit.lon }]; }
  } else {
    const cEnd = findSnap(targets, last.lat, last.lon, { endM, centreM, kinds: ["centre"] });
    const body = roadUnder(net, last.lat, last.lon, Math.max(6, endM / 2), startKey ? [startKey] : []);
    if (cEnd) notes.push("A road cannot end on a junction centre: it ends open here. Draw to a road end to link two junctions.");
    else if (body) notes.push(`Ended on road ${body}: there is no junction there, so the road ends open. Add a junction, then link the roads.`);
  }

  const local = rest.map((p) => toXY(origin, p.lat, p.lon));
  let out = NE.cloneNetwork(net);
  const jOut = NE.junctionOf(out, start.junction);
  let armId, kind;
  if (start.kind === "end") {
    const r = extendArm(jOut.scenario, start.arm, local);
    if (r.error) return { error: r.error };
    jOut.scenario = r.scenario; armId = start.arm; kind = "extend";
  } else {
    const r = newArmFromPoints(jOut.scenario, local);
    if (r.error) return { error: r.error };
    jOut.scenario = r.scenario; armId = r.id; kind = "new-arm";
    NE.syncFromVolumes(out, { only: start.junction, force: false });
  }
  let link = null;
  if (joinTo) {
    const c = NE.connectArms(out, { junction: start.junction, arm: armId }, joinTo);
    if (c.error) notes.push(`Not linked: ${c.error} The road ends open here.`);
    else { out = c.network; link = c.link; }
  }
  NE.repairNetwork(out);
  return { network: out, kind, junction: start.junction, arm: armId, link, notes };
}

/** Local metres -> lat/lon of a junction (re-exported for the tool's preview of a plan). */
export const localToLatLon = (sc, p) => toLatLon({ lat: sc.lat, lon: sc.lon }, p[0], p[1]);
