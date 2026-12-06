# IMVT v0.8: small junction networks (2×2 grid), link roads, spillback, green wave

The user approved: up to **4 junctions** (a 2×2 grid), traffic entered as **Option A** (entry volumes at boundary
arms + turn percentages at every arm), and a **Green wave** button. Keep everything generic (no real place names).
The What's new panel is already built (see CHANGELOG `[Unreleased]`).

## Data contract (done by the PM in `imvt/models.py`)
- `Network { name, junctions: [NetJunction{id, scenario: Scenario, offset_s}], links: [Link{id, a: ArmRef, b: ArmRef}],
  inflows: {"J1:N": vph}, turns: {"J1:N": {"left": %, "through": %, "right": %, "u_turn": %}}, green_wave: GreenWave{enabled,
  route:[junction ids], speed_kmh, direction} }`. Validation: 1–4 junctions; a link joins two different junctions;
  each arm is in at most one link; inflows only on boundary (unlinked) arms.
- `NetworkResults` (per junction `Results`, `LinkResult`s, totals, `offsets_s`, warnings, notes) and `NetworkComparison`.
- **Link geometry:** a link joins arm `a`'s far end to arm `b`'s far end. Link length = arm a's length + arm b's length
  (along their shapes), after the editor snaps both far ends to the same map point (their meeting point). Each junction
  keeps its own `Scenario` with its own lat/lon. Arms keep their own lane counts: a's exit lanes feed b's entry lanes
  and vice versa. A mismatch is allowed, and the sim merges at the meeting point.
- **Single junction:** a one-junction network with no links. Single-junction files and APIs keep working unchanged.

## A. Network solver, analytic engine, API, import (owner: Agent N1)
- `imvt/network.py`:
  - `solve_volumes(network) -> Network` fills every junction's `Movement.volume_vph` from the inflows and turn
    percentages (normalised over allowed movements; missing turns default to the junction's current movement volume
    shares, else 60/20/20). Use a fixed-point iteration over the link graph (the 2×2 grid has a loop); converge to
    1 veh/h or 50 iterations, with a warning if not converged.
  - Traffic leaving a junction via a linked arm becomes that link's inflow into the neighbour (summed over movements
    and split shares). Traffic leaving via a boundary arm leaves the network.
  - **Capacity capping**: after one analytic pass, a movement's served flow = min(demand, capacity), and the
    downstream inflow uses served flows; iterate (≤10) until stable.
- `evaluate_network(network, engine="analytic") -> NetworkResults` and `compare_networks(base, prop)`:
  - Per-junction `Results` via the existing engines.
  - Links: volumes per direction, and the queue on each link end from the downstream junction's approach queue.
    **Spillback** when the queue exceeds the link length minus 10 m: warn ("Queue on L1 towards J2 reaches J1: J1's
    eastbound exits are blocked"), and reduce the upstream junction's capacity for movements into that link
    proportionally (iterate).
  - Totals are volume-weighted over junctions, and network LOS comes from the average delay.
- **Coordination in the analytic engine**:
  - When `green_wave.enabled`, the through movements along the route in the coordinated direction(s) get the HCM
    progression factor for Arrival Type 4 (PF ≈ 0.867 adjustment on uniform delay, using HCM 2000 Exhibit 16-12 values
    with the movement's g/C; document it), else Arrival Type 3.
  - `offsets_s` are reported.
- **`imvt/greenwave.py`** (pure, with a JS mirror owned by N3): `green_wave_offsets(network) -> {junction: offset_s}`.
  - Common cycle = the max of the route junctions' cycles (or each junction's Webster cycle when auto_timing). All route
    junctions are set to that cycle (scale greens proportionally).
  - offset_k = (distance along the route from the first junction to junction k / speed) mod cycle, aligning the start of
    the coordinated through phase.
  - For `direction="both"`, pick offsets that minimise the sum of both directions' squared misalignment (search in 1 s
    steps).
  - Return the offsets and the updated phase greens. Parity-test the JS mirror with a shared JSON table.
- API:
  - `POST /api/network/evaluate`, `POST /api/network/compare`, `POST /api/network/greenwave` (returns offsets + updated
    network), `POST /api/network/solve` (volumes only, for the UI).
  - `GET /api/network/nearby?lat&lon&radius_m=400&max=3` returns up to 3 adjacent junction Scenarios connected to the
    found junction along its arms (use OSM: follow each arm's way chain up to 400 m to the next candidate junction; cache
    like `/api/junction`), plus suggested links and suggested meeting points.
  - Guard limits: 4 junctions, 12 roads each, 40 objects each.
- CLI: `imvt evaluate network.json` detects a network file.
- Tests: the solver (conservation: total network inflow = outflow + losses; a 2×2 loop converges), capacity capping,
  spillback detection and capping, a hand-computed green-wave offsets case, the progression factor, API, and an OSM
  nearby fixture (synthetic 2×2 grid with generic names).

## B. SUMO network (owner: Agent N2)
`imvt/engine/sumo.py`:
- `evaluate_network(network)` builds one SUMO network.
  - Each junction is placed in a common metric frame (local metres from the first junction's lat/lon).
  - Linked arms become one edge pair between junctions, with the shape from the two arms' shapes joined at the
    meeting point.
  - Boundary arms keep their stub edges.
- Signal programs carry offsets (`tlLogic offset`). Routes: boundary inflows with turn probabilities at each junction,
  using `<flow>` with `<routeDistribution>` built by enumerating paths up to 3 junctions deep with products of turn
  shares, or SUMO's `jtrrouter` if available (preferred: turn ratios file + flows). Objects keep working.
- Results per junction from tripinfo split by edge, plus link queues from lane-area detectors (e2) and spillback detection.
- Tests: a 2-junction and a 2×2 network run end to end. The green wave lowers the delay of coordinated through traffic vs
  random offsets (seeded).

## C. Network simulation in the browser (owner: Agent N3)
- `js/network-sim.js`: `createNetworkSim(network, geometries, {seed, timing})`.
  - Runs one `sim.js` instance per junction on a shared clock.
  - **Transfers**: a vehicle reaching the end of its exit path on a linked arm is handed to the neighbour's sim as an
    arrival at the start of the corresponding entry lane (keep id, type and accumulated delay; pick its next movement by
    the neighbour arm's turn shares, from solved volumes).
  - If the neighbour's entry lane has no space at its start, the vehicle **stops at the exit end** (so queues back up
    through the upstream junction: spillback). Boundary inflows spawn as now; demand at linked arms is not spawned
    (it comes from transfers).
- Offsets: each junction's signal clock is shifted by its `offset_s`.
- `stats()` covers the whole network (throughput, delay, queue per junction and per link, spillback flags).
- `js/greenwave.js`: a JS mirror of `imvt/greenwave.py` (same algorithm, shared parity JSON).
- Performance: a 2×2 network at 1200 veh/h per boundary arm, 600 s, in < 6 s in Node.
- The sim layer draws every junction's roads, objects and vehicles on the map. One junction is "active" for editing
  and the others render normally. Link roads render once (the two arms meet).
- Tests: conservation across transfers, spillback (a short link with heavy demand blocks the upstream box), offsets
  shift phases, green-wave parity, determinism, and performance.

## D. Network UI (owner: Agent N4)
- State: `state.networks = {baseline: Network, proposed: Network|null}`. Old saved state and imports (a single
  Scenario, or `{baseline, proposed}` Scenarios) are wrapped as one-junction networks automatically. Export saves
  networks (`{"version": 2, baseline, proposed}`) and import accepts both formats.
- Map:
  - All junctions are drawn. The active junction has a subtle highlight ring, and a junction picker chip row sits above
    the map: J1 · J2 · J3 · J4 · + Add.
  - **Add junction** (tool rail and picker "+ Add"): click on the map to place a blank 4-arm junction there, or "Find
    junction here" (uses /api/junction).
  - **Connect** tool: drag from one junction's arm end to another junction's arm end. Both far ends snap to the midpoint,
    and the arms' bearings and lengths update. Refuse with a toast when an arm is already linked, the target is the same
    junction, or the result would exceed 4 junctions.
  - **Import nearby**: after Find junction, a "+ Import nearby junctions (2×2)" button calls /api/network/nearby and
    adds up to 3 with links.
  - Delete a junction (and its links) from its picker chip menu.
  - All existing editing (roads, objects, centre or rotate, etc.) applies to the active junction.
- **Traffic panel** (replaces per-movement volume editing in network mode, and also shown for a single junction):
  - For each boundary arm, an **entry volume** (veh/h) field.
  - For every arm, **turn %** sliders (left, through, right, U), normalised, with a "Use counts" toggle that converts
    from existing movement volumes.
  - The derived volumes (from /api/network/solve, or a JS mirror if you prefer, but it must match) show read-only in the
    advanced table, with link volumes per direction.
  - Estimated badge logic is kept.
- **Signals**:
  - Per junction, an **Offset (s)** field in the Control popover.
  - A **Green wave** button (in the Control popover in network mode) opens a mini dialog: route (an ordered junction
    picker, defaulting to a straight line of 2–3 junctions), speed (km/h), and both directions or one.
  - **Apply** calls /api/network/greenwave, applies the offsets and greens, and toasts "Offsets set: J1 0 s, J2 18 s …".
  - Links on the route show a subtle animated chevron when the green wave is on.
- **Numbers panel**: network totals plus a junction picker for the existing Summary, Flow diagram and Junction tabs, and
  a **Links** table (volumes, queues, spillback flags). Compare compares whole networks. The headline and metric strip
  cover the whole network.
- Mobile: the picker scrolls horizontally, and the tools work in the bottom sheet.
- e2e: build a 2×2 grid by hand (add 3 junctions and connect 4 links), set inflows and turns, run the sim (vehicles
  transfer between junctions), apply a green wave, compare A/B, export and import round trip, and load an old
  single-junction export.

## Coordination
- N1 owns models' consumers in Python (`network.py`, `greenwave.py`, `api.py`, `osm.py`, `cli.py`, Python tests except
  SUMO). N2 owns `sumo.py` and `tests/test_sumo*.py`. N3 owns `network-sim.js`, `greenwave.js`, `sim.js`
  (transfer/offset hooks), `sim-layer.js`, `sim-view.js` and `web-tests/network*.mjs` / `greenwave*.mjs`. N4 owns
  `app.js`, `index.html`, `style.css`, `map-editor.js`/`.css`, `scenario-edit.js` (network helpers in a new
  `network-edit.js`), `build.js`, `logic.js`, `whatsnew.js` and `tests/test_web_e2e.py`.
- Shared parity table: `web-tests/greenwave-v08.json` (N1 creates it; N3 consumes it).
- N4 needs N3's API: `createNetworkSim` and the multi-junction sim layer `createNetworkSimLayer(L, map, {network,
  geometries, seed, linkedTo})` with the same control API as `createSimLayer`. Code against it with a fallback until
  N3 lands it.

## PM acceptance
- The full gate green.
- A hands-on build of a 2×2 grid in the real app (no page errors) where vehicles visibly move between junctions.
- Forcing spillback on a short link shows the upstream junction blocking.
- The green wave lowers delay for the corridor.
- Release v0.8.0 via `scripts/bump-version.sh minor`, with the CHANGELOG (including the What's new panel entry) and
  the release workflow.
