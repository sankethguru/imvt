// Smooth curves through the user's clicked points (v0.15). Pure; the drawing keeps the clicked points, only compile uses the curve.
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/**
 * Centripetal Catmull-Rom curve through `points` ([[x,y] m]), sampled about every `spacing` m.
 * The first and last points are returned exactly and every clicked point lies on the curve. Two points stay a straight line.
 */
export function smoothPolyline(points, { spacing = 5 } = {}) {
  const P = [];
  for (const p of points || []) if (!P.length || dist(p, P[P.length - 1]) > 0.01) P.push([p[0], p[1]]);
  if (P.length < 3) return P.length ? P : (points || []).map((p) => [p[0], p[1]]);
  const n = P.length;
  const ext = [[2 * P[0][0] - P[1][0], 2 * P[0][1] - P[1][1]], ...P, [2 * P[n - 1][0] - P[n - 2][0], 2 * P[n - 1][1] - P[n - 2][1]]];
  const out = [P[0]];
  const sp = Math.max(0.5, spacing);
  for (let i = 0; i + 1 < n; i++) {
    const [p0, p1, p2, p3] = [ext[i], ext[i + 1], ext[i + 2], ext[i + 3]];
    const t0 = 0, t1 = t0 + Math.sqrt(dist(p0, p1)), t2 = t1 + Math.sqrt(dist(p1, p2)), t3 = t2 + Math.sqrt(dist(p2, p3));
    const steps = Math.max(1, Math.ceil(dist(p1, p2) / (0.85 * sp)));
    for (let k = 1; k <= steps; k++) {
      if (k === steps) { out.push(P[i + 1]); break; }
      const t = t1 + ((t2 - t1) * k) / steps;
      const pt = [0, 1].map((c) => {
        const l = (a, b, ta, tb) => (tb === ta ? a[c] : ((tb - t) / (tb - ta)) * a[c] + ((t - ta) / (tb - ta)) * b[c]);
        const A1 = l(p0, p1, t0, t1), A2 = l(p1, p2, t1, t2), A3 = l(p2, p3, t2, t3);
        const B1 = t2 === t0 ? A1 : ((t2 - t) / (t2 - t0)) * A1 + ((t - t0) / (t2 - t0)) * A2;
        const B2 = t3 === t1 ? A2 : ((t3 - t) / (t3 - t1)) * A2 + ((t - t1) / (t3 - t1)) * A3;
        return t2 === t1 ? A2 : ((t2 - t) / (t2 - t1)) * B1 + ((t - t1) / (t2 - t1)) * B2;
      });
      out.push(pt);
    }
  }
  return out;
}
