// Polyline simplification (v0.18): pure, no DOM. Drawn / edited road shapes are thinned with Douglas-Peucker so they stay under the shape-point cap.
export const SIMPLIFY_TOL_M = 1;

/** Douglas-Peucker simplification of a polyline; always keeps the first and last point. */
export function douglasPeucker(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i0, i1] = stack.pop();
    const a = pts[i0], b = pts[i1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    let best = -1, bi = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const p = pts[i];
      const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
      const d = Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([i0, bi], [bi, i1]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Simplify with `tol` metres (default 1), then widen the tolerance until at most `max` points remain. Ends are kept. */
export function simplifyShape(pts, { tol = SIMPLIFY_TOL_M, max = Infinity } = {}) {
  let t = tol, out = douglasPeucker(pts, t);
  while (out.length > max && t < 1e5) { t *= 1.5; out = douglasPeucker(pts, t); }
  return out;
}
