# IMVT v0.2 — Visuals spec

The goal is three new views, all rendered client-side from `Scenario` (+ optional `Results`), with no new backend
dependencies. The existing UI is in `imvt/web/` (vanilla ES modules, no build step) and the data contract is in
`imvt/models.py`. Traffic is left-hand (India).

| View | File(s) | Reference |
|---|---|---|
| **Junction view**: lane-level top-down drawing | `js/geom.js` (pure), `js/junction-view.js` (SVG) | Rongchang St image: lanes, stop lines, signal heads, movement paths |
| **Flow diagram**: traffic-engineering flow sheet | `js/flow-diagram.js` (SVG) | Arcot Road sheet: approach boxes with `PCU (veh)`, movement ribbons, `V/C`, `LOS` per approach |
| **Live simulation**: animated vehicles | `js/sim.js` (pure engine), `js/sim-view.js` (canvas) | SimCrowds / smartmicro videos: vehicles queue at red, discharge on green |

Pure modules (`geom.js`, `sim.js`) must not touch the DOM and must run under Node (`node --test`).

## Coordinate system
Metres, origin = junction centre, +x east, +y north. Renderers flip y for screen. Arm bearing b (deg, from models)
→ outward unit vector `u = (sin b, cos b)`. **Left-hand traffic**: on each arm, inbound lanes lie on the left of the
inbound travel direction, so for the N arm (traffic heading south) inbound lanes are at x > 0 (east side) and exit lanes at x < 0.
Lane index 0 = kerbside (leftmost for the driver). Left turns use the kerbside lane(s); right turns use the median-side lane(s).

## `js/geom.js` contract (owner: Agent G)
```js
export const ARM_LENGTH = 120;            // m drawn/simulated upstream of the stop line
export function buildGeometry(scenario) → {
  arms: [{ id, bearing, name,
           entry: [{ index, width, centre: [[x,y],[x,y]] /* upstream→stop line */, stopLine: [[x,y],[x,y]] }],
           exit:  [{ index, width, centre: [[x,y],[x,y]] /* junction edge→downstream */ }],
           kerbOffset /* m from arm axis to outer kerb */, mouth: [[x,y],[x,y]] /* junction-box edge segment */,
           freeLeft: null | { path: [[x,y],...] } }],
  movements: [{ key: "N:left", from, turn, to, allowed, gradeSeparated, freeLeft,
                lanes: [entry lane indices usable],
                path: [[x,y],...]   // dense polyline (≤1 m spacing): entry lane start → stop line → curve → exit lane end
                stopS,              // distance along path of the stop line
                exitS,              // distance along path where it leaves the junction box
                length }],
  conflicts: [{ a: "N:through", b: "E:left", sA, sB, x, y }],   // path intersections inside the junction box (and merge points on the same exit lane)
  junction: { polygon: [[x,y],...] },                         // junction box incl. corner kerb radii
  roundabout: null | { cx: 0, cy: 0, rInner, rOuter },        // when control.type === "roundabout": paths circulate clockwise
  bounds: { minX, minY, maxX, maxY },
}
export function pathLength(path) → number
export function pointAt(path, s) → { x, y, angle }           // angle radians, heading direction
```
Junction mouth/kerb radius ≈ 10 m. Turn curves are smooth (quadratic/cubic Bezier sampled ≤1 m). Grade-separated movements get a
straight-ish path (flyover) and no conflicts with at-grade movements. Movements whose destination is null are omitted.
`movement.lanes` assignment: distribute the approach's entry lanes among its allowed at-grade movements by side (left→kerbside,
right→median side, through→the rest; with 1 lane all share lane 0; free-left movements use the slip path, not lanes).

## `js/junction-view.js` (owner: Agent G)
`renderJunction(container, scenario, { phaseIndex = null, highlight = null, results = null } = {}) → { svg, update(opts) }`
SVG drawing: asphalt arms + junction box with kerb radii, lane dashes, centre median line (double yellow/white), stop lines,
zebra crossings, lane arrows on entry lanes (by movement assignment), arm labels (id + road name), north arrow, scale bar.
Signal heads per arm showing red/amber/green for `phaseIndex` (null → no lights shown); movement paths drawn as thin curves,
green for the movements served in the selected phase. Free-left slip lane drawn with a triangular island. Grade-separated
movements drawn as a flyover deck (lighter, with shadow) above the junction. Roundabout: central island + circulatory carriageway.
If `results` given, tint each entry lane-group by its movement LOS. Uses CSS variables, works in light/dark.

## `js/flow-diagram.js` (owner: Agent F)
`renderFlowDiagram(container, scenario, results = null, { title } = {}) → { svg, toSVGString(), toPNGBlob(scale=2) }`
Engineering flow sheet in the style of the Arcot Road reference: plain white sheet (also legible in dark mode, keep white
background like a drawing), arms at their real bearings, a box per approach showing inbound total `PCU` with `(veh)` below,
a box per exit with outbound totals; ribbons for each movement from approach to destination exit, width ∝ PCU (min 1.5 px,
max ~28 px), keeping left-hand-traffic sides; small volume label on each ribbon; per-approach `V/C = x.xx` / `LOS = X` label
in red/amber/green by LOS; title block at the bottom (junction name, scenario name, "Analytic engine — planning-level estimate"),
north arrow, legend ("857 = PCUs, (1351) = vehicles"). Without results: grey ribbons, no V/C labels. Flyover movements dashed.
Banned movements omitted. Must not depend on geom.js (own simple layout) so it's robust.

## `js/sim.js` contract (owner: Agent S)
```js
export const VEHICLE_TYPES = { two_wheeler:{length:2.0,width:0.8,vmax:11,color:"#..."}, auto:{2.6,1.4,8.5}, car:{4.3,1.8,11},
                               bus:{11,2.5,9}, truck:{9,2.5,8.5}, bicycle:{1.8,0.6,4.5} }   // vmax m/s
export function createSim(scenario, geometry, { seed = 1, timing = null /* Results.signal_timing */ } = {}) → sim
sim.step(dt)              // advance; dt ≤ 0.2 s
sim.time
sim.vehicles              // [{ id, type, movement, s, v, lateral, x, y, angle, length, width, stopped }]
sim.signalState(movementKey) → "green" | "amber" | "red" | "none"
sim.phaseIndex()          // current phase or null
sim.stats() → { time, spawned, exited, perApproach: { [id]: { queue, throughput_vph, avg_delay_s } }, avg_delay_s }
```
Model (keep it simple, plausible and deterministic):
- Seeded RNG (mulberry32). Arrivals: Poisson per movement at `volume_vph`; type sampled from `vehicle_mix`. Spawn at path start only if space.
- Longitudinal: IDM (a=1.5, b=2.0, T=1.2 s, s0=1.5 m; heavy vehicles a=0.8). Leader = nearest vehicle ahead whose path shares the
  same lane/edge segment and overlaps laterally. Two-wheelers and bicycles get a random lateral offset within the lane (±(laneWidth−width)/2) so they
  filter past/alongside cars, which is the Indian mixed-traffic look. Cars stay centred.
- Signal: phases from `scenario.control.phases` (greens from `timing` if given, else phase green_s), amber, all-red; cycle repeats.
  Vehicles treat the stop line as a stationary leader when red, or amber if they can stop comfortably (`v²/2b < distance`).
  Free-left and grade-separated movements ignore signals. Uncontrolled/roundabout: no signals.
- Junction conflicts: reservation rule: a vehicle may cross its stop line (or roundabout entry) only if, for every conflict on
  its path, no other vehicle is predicted within ±2.0 s of that conflict point. Vehicles already inside the box always proceed.
  This gives permissive right turns that wait for gaps, roundabout yielding, and uncontrolled junction behaviour.
- Delay per vehicle = travel time − free-flow time (length / vmax). Queue = vehicles with v < 1 m/s upstream of the stop line.
- Performance: 4 arms × 1500 veh/h each, 600 simulated seconds at dt 0.1 must run in < 3 s in Node.

## `js/sim-view.js` (owner: Agent S)
`createSimView(container, scenario, geometry, opts) → { play(), pause(), reset(seed), setSpeed(x), destroy() }`
Canvas 2D (devicePixelRatio-aware, resizes with container): draw road/lanes/stop lines/signal heads (simple version of the
junction view), vehicles as rounded rectangles coloured by type with a darker windscreen stroke, signal heads live, small
HUD (sim clock, speed, per-approach queue bars, avg delay). Controls: play/pause, speed 1×/2×/5×/10×, reset, seed.
requestAnimationFrame loop with fixed sim dt 0.1 and multiple steps per frame for speed-up; pause when tab hidden.
Legend of vehicle colours. Must handle 4 arms × 1500 veh/h smoothly.

## UI integration (owner: Agent G, after others land; coordinate via file existence)
- Editor gets a **live junction preview** (junction-view) above/beside the approaches table that re-renders on every edit,
  with a phase stepper (◀ Phase 2/4 ▶) for signals.
- Results panel gets tabs: **Summary** (existing) | **Flow diagram** (baseline & proposed side by side, Export SVG/PNG) |
  **Junction** (baseline & proposed, LOS-tinted) | **Live simulation** (baseline & proposed canvases side by side, synchronised
  play/pause/speed/seed, same seed; stacked on mobile).
- Lazy-create sim views only when the tab is opened; destroy on re-compare.

## Tests
- `web-tests/geom.test.mjs`, `web-tests/flow-diagram.test.mjs` (string/SVG output via a tiny DOM-free path, or test the layout
  function separately), `web-tests/sim.test.mjs` (determinism by seed, no same-lane overlaps, red light stops traffic ≥95% of
  time-steps, throughput ≈ demand ±15% under low demand, conservation spawned = exited + in network, performance budget).
- Extend `tests/test_web_e2e.py`: tabs render, SVGs non-empty, sim canvas animates (pixel change after 1 s), no page errors.
