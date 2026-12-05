# IMVT v0.4: curved roads and lane discipline

## Data contract (done by the PM in `imvt/models.py`)
- `Approach.shape: list[(x, y)]`: centreline breakpoints in local metres from the junction centre outward (centre
  excluded, last point = arm end, max 20 points, each within 500 m). Empty means straight along `bearing_deg` for `length_m`.
  `bearing_deg` must equal the direction of the first segment, because turn assignment depends on it.
- `Scenario.lane_discipline: float 0..1` (default 1). 1 = strict lane-based, 0 = no lane discipline.

## A. Curved roads (owner: Agent C, frontend geometry, editor and drawing)
- `geom.js`: arms follow `shape`, smoothed with corner fillets or Catmull-Rom sampled at ≤1 m. Every lane `centre` becomes a
  **polyline** (≥2 points, ≤1 m spacing on curves), built as offset curves of the smoothed centreline (handle inner-curve
  self-intersection by clamping). Medians follow the curve. Movement paths start on the curved entry lane and end on
  the curved exit lane. Junction mouth and turn curves are unchanged near the centre (the first ~stopDist metres of each
  arm are kept straight along `bearing_deg`). Export the helper `projectOnPolyline(poly, x, y) → { s, d, i }`
  (arc length, signed lateral offset with + to the left of the direction, segment index) and `polylineLength`. Keep every
  existing geom test. New tests: S-bend arm, 90° bend, offset lanes stay parallel (distance ≈ lane width ± 5%), path
  continuity, empty shape identical to before.
- `draw-roads.js`, `junction-view.js`: draw curved asphalt, lane markings, medians, kerbs, and labels at the far end.
- `map-editor.js` + `scenario-edit.js`: the selected road shows its breakpoints as handles. **Drag** a breakpoint to move it.
  A **"+" midpoint handle** on each segment inserts a breakpoint. **Double-click or long-press** a breakpoint (or use a
  card button) to delete it. A **"Straighten"** card button clears the shape. Dragging the end handle of a curved road
  moves only the last point. Rotating a straight road keeps the current behaviour. `bearing_deg` is kept in sync with
  the first segment (snap ±5° when Shift is not held). Undo/redo covers all of it. Pure helpers in scenario-edit.js:
  `insertShapePoint`, `moveShapePoint`, `deleteShapePoint`, `straighten`, with tests.
- The flow diagram stays schematic (straight arms, no change).

## B. Backend (owner: Agent B)
- `osm.extract_junction`: fill `shape` from the actual way geometry of each arm out to `length_m` (default 120 m; for
  merged divided arms use the mean of the two carriageways), simplified (Douglas–Peucker, 2 m tolerance, ≤ 12 points).
  Set `bearing_deg` from the first ≥15 m as now, but make sure it's consistent with `shape[0]`. Keep straight arms empty
  (if max deviation is < 3 m, leave `shape` empty).
- Analytic and SUMO engines: accept `shape`. SUMO: use it as the edge `shape` attribute (converted to the synthetic
  coordinate frame). Analytic: no change (document that curvature is not modelled, except via lane width).
- `docs/methodology.md`: describe shape and lane discipline (the analytic engine is already width-based per IRC:SP:41,
  so lane discipline is a simulation behaviour and does not change analytic results).
- Tests: shape import on a curved fixture, straight-arm empty shape, a validator rejecting > 20 points or > 500 m, and
  the SUMO shape string.

## C. Lane discipline + curved-road robustness in the sim (owner: Agent L)
- `sim.js`: make every place that assumes 2-point lane centres or a straight arm axis (exit-lane merge detection,
  free-left divergence, `tBase`/axis projections) work on polylines using `projectOnPolyline`. Test with curved arms.
- Lane discipline `δ = scenario.lane_discipline` (live-adjustable like demand):
  - δ = 1: the current behaviour (lane-based; two-wheelers and bicycles get a lateral offset within their lane).
  - δ < 1: each vehicle has a continuous lateral position across the **whole inbound carriageway** (all entry lanes
    as one width) and the upstream approach. Every ~0.5 s it picks a target lateral position from about 7 candidates,
    maximising the free gap ahead (nearest vehicle ahead whose lateral extent overlaps, with clearance 0.3 m for 2W and
    bicycles, 0.5 m otherwise), with penalties for lateral movement and for being away from its turn side (left turners
    prefer kerbside, right turners median side, weighted by δ). Lateral speed ≤ 1.5 m/s for 2W, 0.8 m/s for others.
    It snaps toward lane centres with strength δ.
  - At the stop line, low δ lets two-wheelers creep past stopped cars to the front (they can occupy gaps between and
    beside cars, and may sit up to 1.5 m past the stop line when δ < 0.3).
  - Inside the junction box vehicles follow their movement path with a lateral offset that decays to 0 at the exit.
  - Leader detection uses lateral overlap instead of the lane id. Keep performance: bin by approach, sorted by s, and
    scan only 60 m ahead.
- `sim-layer.js` / app Tune panel: a **Lane discipline** slider per design with presets Strict (1), Moderate (0.5)
  and Chaotic (0), stored in the scenario (so A and B can differ) and applied live without a reset. When δ < 0.5, draw
  lane markings faded.
- Tests (`web-tests/sim.test.mjs`): determinism, no physical overlaps (rectangles don't intersect beyond 0.1 m) at
  δ = 0, 0.5 and 1; at δ = 0 the queue length in metres is shorter than at δ = 1 for the same demand (denser packing);
  two-wheelers reach the front of the queue more often at δ = 0; throughput is not worse than at δ = 1 at moderate demand;
  works on curved arms; and the performance budget (4 × 1500 veh/h, 600 s, < 3 s in Node).
- e2e (after A lands): curve a road with 2 breakpoints and check vehicles move along it (no page errors); set Chaotic on
  Design B in split view and check both animate.
