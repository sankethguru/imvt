// Direction chevrons for one-way roads (pure; shared by draw-roads, junction-view and map-editor).
import { armPoint, entryOffset, exitOffset } from "./geom.js";

export const CHEVRON_SPACING = 25;   // m between chevrons along a one-way road

/**
 * Chevron positions on a one-way road: one per lane every ~25 m, from the stop line outward. Returns [{ x, y, angle (radians, travel direction),
 * lane, s }] and [] for two-way roads. `a` is a geometry arm (geom.js). Entry-only roads point towards the junction, exit-only roads away from it.
 */
export function oneWayChevrons(a, { spacing = CHEVRON_SPACING, first = 20, margin = 10, farS = null } = {}) {
  if (!a || (a.oneWay !== "entry" && a.oneWay !== "exit")) return [];
  const entry = a.oneWay === "entry";
  const n = entry ? a.nEntry : a.nExit;
  const far = (farS == null ? a.stopDist + a.length : farS) - margin;
  const out = [];
  for (let s = a.stopDist + first; s <= far + 1e-6; s += spacing) {
    for (let i = 0; i < n; i++) {
      const o = entry ? entryOffset(a, i) : exitOffset(a, i);
      const p = armPoint(a, s, o), q = armPoint(a, s + 0.6, o);
      let ang = Math.atan2(q[1] - p[1], q[0] - p[0]);
      if (entry) ang += Math.PI;
      out.push({ x: p[0], y: p[1], angle: ang, lane: i, s });
    }
  }
  return out;
}

/** Chevron outline in the local frame (heading = +x), metres: two stacked ">" shapes. */
export const CHEVRON_SHAPES = [
  [[-0.9, 0.85], [0.1, 0], [-0.9, -0.85]],
  [[-0.1, 0.85], [0.9, 0], [-0.1, -0.85]],
];
