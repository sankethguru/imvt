// Drawing origin helpers: anchoring a new drawing at its first click, and re-centring a loaded drawing whose origin is far from its roads.
import { toLatLon, toXY } from "../geo.js";
import { findNodes } from "./nodes.js";

export const ORIGIN_FAR_M = 20000;
const clone = (o) => JSON.parse(JSON.stringify(o));

/** New drawing with `origin` set; only for a drawing with no roads (nothing to convert). */
export function setOrigin(d, origin) {
  return { ...d, origin: { lat: origin.lat, lon: origin.lon } };
}

/** Same drawing expressed against `origin`: every point goes to lat/lon with the old origin and back with the new one. */
export function rebase(d, origin) {
  const n = clone(d), old = d.origin;
  n.origin = { lat: origin.lat, lon: origin.lon };
  for (const r of n.roads) r.points = r.points.map((p) => { const q = toLatLon(old, p[0], p[1]); return toXY(n.origin, q.lat, q.lon); });
  // junction set-ups are keyed by node position: move each to the matching node of the new drawing
  const keys = Object.keys(d.junctions || {});
  if (keys.length) {
    const nodes = findNodes(n);
    const out = {};
    for (const k of keys) {
      const m = /^([a-z]+)@(-?\d+),(-?\d+)/.exec(k);
      let nk = k;
      if (m) {
        const q = toLatLon(old, Number(m[2]), Number(m[3])), xy = toXY(n.origin, q.lat, q.lon);
        let best = null;
        for (const nd of nodes) {
          if (nd.level !== m[1]) continue;
          const dd = Math.hypot(nd.x - xy[0], nd.y - xy[1]);
          if (dd <= 6 && (!best || dd < best.dd)) best = { dd, key: nd.key };
        }
        if (best) nk = best.key;
      }
      out[nk] = d.junctions[k];
    }
    n.junctions = out;
  }
  return n;
}

/** If the origin is more than `farM` from the centroid of the roads, re-centre the drawing on that centroid (same places on the map). */
export function recentreDrawing(d, farM = ORIGIN_FAR_M) {
  const pts = (d.roads || []).flatMap((r) => r.points || []);
  if (!pts.length || !d.origin) return d;
  const cx = pts.reduce((a, p) => a + p[0], 0) / pts.length, cy = pts.reduce((a, p) => a + p[1], 0) / pts.length;
  if (Math.hypot(cx, cy) <= farM) return d;
  return rebase(d, toLatLon(d.origin, cx, cy));
}
