# IMVT v0.9: precise alignment, explicit parallel groups, highway speeds and volumes, Start fresh, free left without a slip road

The user approved this scope. Keep everything generic (no real place names).

## Data contract (done by the PM in `imvt/models.py`)
- `Approach.speed_kmh` (10–120, default 40): the speed limit on this road.
- `Approach.kerb_lane_left_only` (bool): the kerbside entry lane is reserved for left turns.
- `Approach.parallel_group` (str | None): roads with the same group id are parallel destinations, and turning traffic is
  shared among them (shares = `movement.split`, else exit lanes). **Chosen by the user; never changed by angle.**
- `Approach.free_left` now means: the left turn may go **without waiting for the signal**, giving way to conflicting
  traffic, through the **normal junction corner**. There is **no slip road and no island**. Old files load unchanged and
  simply render and behave the new way.

### Destination rule (Python `imvt/engine/geometry.py` + JS `destinations.js`, same parity table)
- If **any** approach in the scenario has a `parallel_group`, the scenario uses **explicit grouping**:
  - Candidates for a movement are the best-matching road (nearest-bearing rule as before, including the flyover/service
    tie-break) **plus every other road in its `parallel_group`** that has exit lanes and isn't the origin, regardless of
    angle.
  - A road with no group has only itself.
- Otherwise (legacy files) the old automatic 12° rule applies, unchanged. The **frontend converts legacy scenarios to
  explicit groups once on load or import** (same 12° rule, groups `P1`, `P2`, …), so the UI never flickers.
  - OSM import assigns groups: split carriageways, service roads (with their main road), and parallel roads within 12°.

## A. Precise editing, Fit to map road, road panel fields (owner: Agent A1)
Owns `map-editor.js`, `map-editor.css`, `scenario-edit.js`, `geo.js`, `build.js` (if touched) and their tests.
- **Free dragging by default**. A "Snap angles" control in the tool rail's ⋯ or the Control popover offers Off (default) /
  1° / 5°. Shift temporarily toggles it.
- **Zoom-aware handles**: drag deltas are applied in map coordinates, with no pixel quantisation. At high zoom,
  sub-metre precision should be possible. Handles stay 44 px touch targets but draw smaller visuals at high zoom.
- Road panel:
  - A **Bearing** field (0.1° precision) with ◀ ▶ nudge buttons (0.5°; Shift 0.1°), and a **Length** field (m) for
    straight roads.
  - **Speed limit** (km/h, 10–120, stepper by 5).
  - **Free left** toggle (relabelled "Free left (turn without waiting for the signal)"), and a **Kerbside lane: left
    turns only** toggle (only shown when entry lanes ≥ 2).
- Keyboard:
  - With a road end or breakpoint selected: ←/→ rotate the road about the junction by 0.5° (Shift 0.1°).
  - Alt+arrows move the handle by 1 m (Shift 0.2 m).
  - The existing junction-centre nudges are kept.
- **Fit to map road** (road panel button):
  - Fetch `/api/nearby_roads?lat&lon&radius_m=250` (cached).
  - Find the way whose geometry best matches this road: the nearest way leaving the junction within ±35° of the road's
    bearing, preferring the same highway class.
  - Set the road's `shape` (Douglas–Peucker 1.5 m, ≤12 points), `bearing_deg`, `length_m`, and `attach_offset_m` if the
    way's end is >5 m off-centre.
  - Show a toast with Undo: "Aligned N to the map road (bearing 47.3°)". If nothing matches: "No map road found near N".
  - Also offer **Fit all roads to map** in the Control popover.
- Tests (node): helpers for exact bearing/length setting, nudges, the fit algorithm on a synthetic GeoJSON fixture
  (curved way, offset way, no match), and the snap modes.

## B. App level: Start fresh, Parallel groups panel, legacy migration (owner: Agent A2)
Owns `app.js`, `index.html`, `style.css`, `network-edit.js`, `network-view.js`, `network-tools.js`, `whatsnew.js`,
`logic.js` and `tests/test_web_e2e.py`.
- **Start fresh**: a button in the top bar ("Start fresh", with an eraser or new-page icon), plus an entry in the ⋯ menu on
  phones. It opens a dialog:
  - It summarises what will be lost ("Option A and B · 4 junctions · 4 link roads · 7 objects · image overlay").
  - **Save and start fresh** downloads the export JSON, then clears. **Start fresh without saving** clears.
    **Cancel**.
  - Clearing removes both options, all junctions, links and objects, the My image overlays, the localStorage autosave,
    the stale and estimated banners, results, and the undo history. It then shows an empty map at a neutral zoom with a
    friendly prompt: "Paste a map link or pick a spot to start" (the existing New-menu items remain).
  - The New menu's existing "start over" flows use the same dialog (with Save as the default) instead of always
    downloading.
- **Parallel with…** section in the road dock, replacing the angle-triggered "Traffic split" visibility logic.
  - It lists nearby roads in a similar direction (within 45°), each with a checkbox. Ticking joins them into one
    `parallel_group` (creating an id if needed); unticking removes the road from the group.
  - A small "Suggested" chip marks roads within 12° that aren't grouped yet.
  - The **Traffic split** sliders then show for the group, always visible while the group exists, and keep their values
    through any rotation.
  - Mobile: works in the bottom sheet (fixing the earlier gap where the split was only in the Advanced table).
- **Legacy migration**: on load or import of any scenario (or network junction) with no `parallel_group` anywhere,
  assign groups once using the 12° rule (and service roads to their main road). Never re-run it after that.
- e2e:
  - Start fresh, both paths (the download is captured, the state is empty, a reload stays empty).
  - Parallel grouping is stable while rotating a road through 0–40° with split values unchanged.
  - Mobile split in the sheet.
  - Free left and kerb-left-only toggles round-trip.
  - The speed field round-trips.
  - Fit to map road against a mocked `/api/nearby_roads`.

## C. Engines and parity (owner: Agent E2)
Owns `imvt/engine/geometry.py`, `analytic.py`, `sumo.py`, `imvt/network.py` (if needed), `imvt/osm.py`, `imvt/api.py`,
Python tests, and the JS `destinations.js` + `split.js` (the shared destination rule) with the parity JSON.
- Explicit grouping per the destination rule above, in Python and JS with a parity table, including legacy auto-mode
  cases.
- **Free left (new)**, in the analytic engine:
  - The left movement is unsignalised. Capacity = merge capacity into its exit,
    `c = 1800·exp(−v_conf/1800)` PCU/h per kerb lane, where `v_conf` = the PCU of the other movements entering the same
    exit road during the cycle (through from the left-hand road plus right turns from the opposite road), averaged.
  - **Blocking** when the kerb lane is shared: capacity × (1 − p_block), with p_block = (non-left share of the kerb lane's
    flow) × (red ratio of the through movement).
  - With `kerb_lane_left_only`, there is no blocking, and the other movements lose that lane from their lane share.
  - `kerb_lane_left_only` without free left: a dedicated signalised left lane.
  - Notes explain both, e.g. "Free left on N is blocked by through traffic in the kerbside lane about 34% of the
    time".
- **SUMO**: free left = the left connection gets permissive `g` in every phase of the tlLogic (it yields), with no slip
  edge. For `kerb_lane_left_only`, the kerbside lane connects only to the left. Speed limits go into the edges.
- **Speed limits**: the analytic engine uses `speed_kmh` for free-flow travel times (speed-breaker delay, network link
  travel times, the green-wave default speed suggestion). SUMO uses it as the edge speed. OSM import reads `maxspeed`
  (numbers, or "xx mph" → km/h; defaults by class: motorway 100, trunk 80, primary 60, secondary 50, others 40).
- **High volumes**: make sure 15,000 veh/h per road works everywhere. API guards: volume ≤ 30,000 veh/h per movement.
  SUMO flows use `departLane="best"` and `departSpeed="max"` so high demand inserts. Analytic results stay
  JSON-safe.
- Tests: parity table, free-left capacity/blocking hand-checks, kerb-lane-only effects, SUMO end to end (free left =
  permissive connection, the speed limit is used, a 15,000 veh/h highway run completes), OSM maxspeed and groups.

## D. Simulation, geometry and drawing at highway scale (owner: Agent S2)
Owns `geom.js`, `sim.js`, `sim-layer.js`, `sim-view.js`, `network-sim.js`, `network-sim-layer.js`, `draw-roads.js`,
`junction-view.js`, `oneway.js`, `underpass.js`, `deck.js`, `objects.js` (geometry only if needed), and web-tests for
these.
- **Free left in geometry and sim**:
  - Remove the slip path and island. The left movement uses the normal corner path from the kerbside lane. In the sim
    it ignores the signal state but must give way using the existing conflict reservation (yield to conflicting
    movements).
  - It can be **blocked by a leader in the same lane** (a through vehicle stopped at red), so no overtaking unless
    δ<1 and there's lateral room.
  - Draw a small "free left" arrow marking on the kerbside lane near the stop line (both in the sim drawing and the
    junction view).
- **Kerb lane left only**: lane assignment keeps through and right traffic out of lane 0 (they use the other lanes).
  Draw a left-arrow lane marking and a "LEFT ONLY" text marking on the lane.
- **Speed limits**: each vehicle's desired speed on a road = min(speed limit, type cap), with type caps of two-wheeler
  90, car and taxi 120, auto 50, bus 80, truck 70, bicycle 20 km/h, plus ±10% personal variation.
  - Turning speed through the junction stays capped (about 20–25 km/h).
  - Braking distances and the IDM parameters must stay stable at 100+ km/h (raise T slightly with speed if needed).
  - Network transfers keep their speed.
- **Highway performance**:
  - The target scenario: a 4-arm signal with N and S main roads at **15,000 veh/h each direction**, 6 entry and 6 exit
    lanes, 80 km/h, 400 m long, the two-wheeler-heavy default mix, and E and W at 2,000 veh/h with 3 lanes.
  - Simulating 600 s must take **< 20 s in Node on this machine** (state the number), and the browser must keep
    **≥ 30 fps at 1× and 5×** in headless Chromium (measure with a rAF counter over 10 s).
  - Optimise hot paths: spatial bins per lane, typed arrays where useful, no per-step allocations, conflict checks only
    near conflict zones, and lateral (δ<1) checks bounded to neighbours.
  - Spawn backlog: when entry capacity is exceeded, vehicles queue virtually and are counted as "waiting to enter".
- **Level of detail**: above ~800 vehicles on screen (or when the frame time is > 20 ms), draw simplified vehicles (a
  single rect, no shadow or windscreen). Show a **"Vehicles: N on screen · M waiting to enter"** counter in the metric
  strip.
- Tests: free-left geometry has no slip path; free left yields and gets blocked by a red through leader in a shared lane;
  kerb-left-only lane assignment; speed limits respected (95th percentile ≤ limit +10%); the highway scenario perf
  budget; and existing tests stay green.

## PM acceptance
- The full gate green.
- A hands-on run in the real app:
  - align a road precisely (exact bearing plus nudges; Fit to map with a mocked map road)
  - group two parallel roads and rotate one without the split changing
  - free left without a slip road, blocked by a red through vehicle
  - kerb-left-only
  - the 15,000 veh/h highway case animating smoothly, with the counter visible
  - Start fresh, both paths
- Then release v0.9.0.
