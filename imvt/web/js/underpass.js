// Drawing parts of an underpass (pure). geom.js marks an underpass through movement with `tunnel`, `ramp` and `halfWidth`;
// this turns that into the polylines the renderers draw (cuttings, portals, tunnel).
import { pathSlice, pointAt } from "./geom.js";

/**
 * { cuttings: [{ pts, half, portal: [[x,y],[x,y]], side: "in" | "out" }, ...], tunnel: { pts, half } } for an underpass movement, else null.
 * The cutting on each side runs from the start of the ramp (flush with the road) to the portal at the junction box edge; the traffic leaves the
 * tunnel in as many lanes as went in, so both cuttings and the tunnel have the through lanes' width.
 */
export function underpassShapes(mv) {
  if (!mv || mv.gradeSep !== "underpass" || !mv.tunnel) return null;
  const [t0, t1] = mv.tunnel;
  const [rIn, rOut] = mv.ramp, [hIn, hOut0] = mv.halfWidth;
  const hOut = Math.min(hIn, hOut0);
  const portal = (s, h) => {
    const q = pointAt(mv.path, s);
    const nx = -Math.sin(q.angle), ny = Math.cos(q.angle);
    return [[q.x + nx * h, q.y + ny * h], [q.x - nx * h, q.y - ny * h]];
  };
  return {
    cuttings: [
      { pts: pathSlice(mv.path, t0 - rIn, t0), half: hIn, portal: portal(t0, hIn), side: "in" },
      { pts: pathSlice(mv.path, t1, t1 + rOut), half: hOut, portal: portal(t1, hOut), side: "out" },
    ],
    tunnel: { pts: pathSlice(mv.path, t0, t1), half: hOut },
  };
}
