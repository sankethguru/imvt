# IMVT v0.7: Build palette, bus stops, barriers, taxis

The user approved this scope. The inspiration is a theme-park building game: pick an item, see a ghost, place it on the
map, and watch the effect on traffic. Keep everything generic (no real place names).

## Data contract (done by the PM in `imvt/models.py`)
- New vehicle class **`taxi`** (PCU 1.0). The default mix is now car 0.21 and taxi 0.04 (the rest unchanged).
- `Scenario.objects: list[Placement]`:
  - `id` (unique)
  - `type`: one of `bus_stop`, `barricade`, `median_barrier`, `kerb_railing`, `speed_breaker`
  - `road` (approach id) and `side` (`entry` or `exit`)
  - `s_m`: metres from the junction mouth along the road (on the entry side, upstream of the stop line)
  - `length_m`: for stretches
  - `lanes`: lane indices, 0 = kerbside (barricades)
  - bus stops: `stop_kind` (`kerbside` or `bay`), `buses_per_hour` (None = the buses already in that road's traffic),
    `stop_share` per class (defaults: bus 1.0, auto 0.2, taxi 0.15, car 0.05, two-wheeler 0.02) and `dwell_s` per class
    (bus 30, auto 15, taxi 20, car 20, two-wheeler 8)
  - speed breakers: `speed_kmh` (15)
- Older files load unchanged (`objects` defaults to `[]`; the mix gains taxi only when defaults are used).

## Effects (all three engines must agree in direction)
| Object | Animation (sim.js) | Analytic | SUMO |
|---|---|---|---|
| Bus stop, kerbside | Vehicles of each class stop with probability `stop_share` for `dwell_s`, in the kerbside lane; vehicles behind wait or change lane (δ<1: squeeze past) | HCM bus-blockage factor on the affected lane group when the stop is within 75 m of the stop line: f_bb = (N − 14.4·N_B/3600)/N, with N_B = all stopping vehicles/h (buses + shares), applied to entry-side stops; exit-side kerbside stops within 75 m reduce the capacity of movements into that exit by the same factor | `<busStop>` on the lane; vehicles stop with `<stop busStop=… duration=…>` per class share (separate flows for stopping vs non-stopping) |
| Bus stop, bay | Vehicles pull off into the bay (drawn lay-by) and rejoin, with a merge yield | No blockage factor (only a merge friction of 2% on that lane group within 75 m) | busStop on a short parallel lane (or `parking="true"` stop) |
| Barricade over lanes | Lanes closed over [s, s+len]; vehicles merge before (taper 30 m) | If the closure overlaps the 60 m before the stop line: effective entry lanes = lanes − closed. Otherwise a bottleneck check: capacity of the remaining lanes × 1900 vs demand (warn and cap the throughput used downstream) | `disallow="all"` on the closed lanes of a split edge segment |
| Median barrier | Right turns and U-turns from that road (entry) and right turns into it across the median are blocked: those movements are treated as not allowed | Same: the movement is excluded with a warning "blocked by median barrier" | No connection |
| Kerb railing | Drawn only (future pedestrian crossings) | No effect | No effect |
| Speed breaker | Vehicles slow to `speed_kmh` over ±10 m | Adds delay = (L/v_breaker − L/v_free) with L = 20 m, plus a 2 s decel/accel penalty, to movements on that road | Edge segment speed limit |
| Taxi | Its own vehicle type (yellow-black car, 4.3 m) | PCU 1.0 | vType taxi (passenger vClass, its own color) |

Every effect that changes results must also show in `Results.warnings` or a new `Results.notes` list as plain sentences,
e.g. "Kerbside bus stop on N (25 m from the stop line) reduces N's capacity by 9%".

## Ownership
- **Agent B1: Build palette and objects UI.** Owns `js/build.js` (new), `js/objects.js` (new, pure: placement
  geometry `placementShape(geometry, obj)` and validity `canPlace(scenario, geometry, obj) → {ok, reason}`),
  `scenario-edit.js` (object helpers), `map-editor.js`/`.css`, `junction-view.js`, the static object drawing in
  `draw-roads.js` (`drawObjects(ctx, geometry, scenario, opts)`), `app.js`, `index.html`, `style.css` and `logic.js`
  (taxi in the mix editor and any class lists).
  - The **Build** rail button opens a palette with three categories:
    - **Transit:** kerbside bus stop, bus bay
    - **Barriers:** barricade or cones, median barrier, kerb railing
    - **Signs:** speed breaker
  - Each item has a small icon and a name. Picking one shows a **ghost** that follows the cursor and snaps to the
    nearest road, side and lane at a valid position. It's tinted green when placeable and red with a reason tooltip
    when not (e.g. "Bus bays need 30 m of straight kerb", "Inside the junction"). Click places it; Esc cancels.
  - Stretch items (barricade, median barrier, kerb railing) are placed by click-drag along the road. Barricades pick
    lanes, starting kerbside, with a lanes stepper.
  - Selecting a placed object opens its panel in the docked road panel area:
    - bus stops: type, distance, buses/h (auto or a number), and per-class stop share % and dwell s in a compact table
    - barricades: lanes and length
    - speed breakers: speed
    - every object: Delete
  - Objects can be dragged along the road. Undo/redo covers everything. Delete key removes the selection.
  - Drawing (map, junction view, sim canvas), crisp and readable at all zooms:
    - kerbside stop: a shelter icon at the kerb, a yellow "BUS" box marking on the lane, and small waiting-people dots
      (cosmetic, a count that varies over time)
    - bus bay: a lay-by indentation with a kerb line and the same shelter
    - barricade: orange/white striped segments with cones at the ends and a taper
    - median barrier: a grey balustrade line with posts on the median
    - kerb railing: a thin metal railing line with posts at the kerb
    - speed breaker: yellow/black chevron hump stripes across the lanes
  - The mix editor shows taxi.
- **Agent S1: simulation behaviour.** Owns `sim.js`, `sim-layer.js`, `sim-view.js` and the `drawVehicles` part of
  `draw-roads.js` (taxi look, stopped-at-stop look with a hazard blink). Implements the animation column above,
  reading `scenario.objects` and B1's pure `objects.js` geometry (until B1 lands it, code against the contract
  `placementShape(geometry, obj) → { kind, path:[[x,y]…], s0, s1, lanes:[…], side, roadId }`; then switch). Lane
  closures and stops must work with lane discipline (δ<1: vehicles squeeze past using lateral positions) and with
  curved roads. Performance budget unchanged. Taxi vehicle type with its own colour.
- **Agent E1: engines and import.** Owns `imvt/engine/analytic.py`, `sumo.py`, `geometry.py` (median-barrier bans, if
  the destination helpers need it), `imvt/osm.py` (bus stops from OSM: `highway=bus_stop` or
  `public_transport=platform` nodes within 15 m of an arm and within its length become `bus_stop` objects. They are
  kerbside by default, or a bay when a `bus_bay` tag is present or a parallel `highway=service` + `bus=yes` way exists.
  Use the nearest arm and side by travel direction.), `api.py` and Python tests. Implements the analytic and SUMO
  columns, `Results.notes` (add the field to models only by asking the PM, who will add `notes: list[str] = []`, done
  below), fixes the SUMO taxi vType, and runs the SUMO end-to-end tests for each object type.

## Tests
- Python: each effect (analytic numbers move in the right direction with hand-checked magnitudes for the bus-blockage
  factor), OSM bus-stop import fixture, SUMO end-to-end per object type, model validation.
- Node: objects.js placement and validity, scenario-edit object helpers, and sim: stopping rates match the shares within
  ±5% over 2000 vehicles, lane-closure merges happen before the barricade with no overlaps, speed-breaker speed cap,
  median-barrier bans, taxi spawns at its mix share.
- e2e: open Build, place a kerbside bus stop on N at 25 m, see the ghost and the green/red tint, place a barricade
  closing lane 0 for 40 m, add a speed breaker and a median barrier; the sim shows stopped buses and merges, the numbers
  show notes, there are no page errors, and the mobile palette works.

## PM acceptance
A hands-on run of the e2e scenario in the real app with screenshots; the full gate green; push as v0.7.0 via
`scripts/bump-version.sh minor` and the CHANGELOG; the release workflow publishes v0.7.0.
