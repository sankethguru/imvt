# IMVT v0.5: layout, compare on request, movable geometry, big junctions, reliable import

The approved mockup is the "IMVT layout v0.5 mockup" design canvas (desktop and mobile artboards). The PM summarises
it below. Keep the app **generic**: no real street or city names in code, tests, docs or images. Names imported from
OpenStreetMap at runtime are the user's data and stay.

## Data contract (done by the PM in `imvt/models.py`)
- `Approach.attach_offset_m: (x, y)` is where the road joins the junction, in local metres from the centre (≤150 m). Default (0, 0).
- `Approach.role: "main" | "service"` and `service_of: str | None` (the id of the main road a service road runs beside).
- `Approach.flyover: bool`: the main road's **through** traffic is grade-separated. Engines and the sim treat a through
  movement as grade-separated if `movement.grade_separated` **or** its approach's `flyover` is true. The editor keeps both in sync.
- At most 12 roads per scenario (validator). The API guard rises to 12 roads and 48 movements.
- **Destination rule tie-break** (identical in `imvt/engine/geometry.py` and `web/js/geom.js`): a non-through or
  at-grade movement whose nearest-bearing destination is a main road with `flyover=true` that has a service road with
  `service_of` = that road goes to the **service road** instead. Through movements from a flyover road go to the
  opposite main road (over the flyover). Otherwise the rule is unchanged.

## A. Layout and compare on request (owner: Agent U)
Owns `app.js`, `index.html`, `css/style.css`, `headline.js`, `sim-layer.js` (layout parts), and the e2e layout tests.
- Top bar: logo · one search box + **Go** (parses a link or coordinates, then runs Find junction directly) · **New ▾** menu (pick
  a spot on the map, which enters a pick mode where the next map click runs Find junction there; paste a link or coordinates,
  which focuses the search; blank 3-arm and blank 4-arm; import JSON). Before New clears anything, it confirms and auto-downloads an
  export JSON of the current work. The engine selector goes at the right.
- Remove the separate Locate and Blank buttons and the bottom "Clear saved data" button (it moves into a ⋯ overflow menu
  with Export JSON).
- Map overlays:
  - Left: a vertical tool rail of 44 px icon buttons with tooltips: Select, Add road, Move, Rotate, a Control ▾ popover
    (Signal, Roundabout, Uncontrolled), Undo and Redo. The rail is Agent G's map-editor toolbar, restyled. Coordinate
    through `createMapEditor(..., { toolbarPosition: "left-rail" })`; U styles the container and G renders the buttons.
  - Right: zoom +/−, layers and My image as small stacked buttons.
  - Bottom centre: the sim pill (play, 1/2/5/10×, Tune ▾ popover with demand, two-wheelers, roads opacity and lane discipline).
  - Top centre: toasts.
- **Zoom to junction** button in the row above the map. Fit the bounds automatically after any load or New.
- The road panel is **docked to the right of the map** on desktop (≥ 1024 px). The map narrows and is never covered.
  Below that width it is a bottom sheet. G provides the panel content via `cardParent`.
- **Single design by default**:
  - The row above the map reads "Junction design" with **+ Compare with another option**.
  - Pressing it creates Option B (a deep copy of A), then shows Option A | Option B tabs, Split view, the B-vs-A headline and
    the Compare button, and switches to editing B.
  - An "× Remove option B" control returns to single mode.
  - Keep the JSON keys `baseline`/`proposed`. `proposed` may now be null or missing in exports (import handles both).
  - Numbers (analytic) works with a single design (evaluate only) and with two (compare).
- Toasts: friendly messages with actions, replacing the full-width red error bar. Map errors give
  "Couldn't reach the map server. [Try again] [Use blank here]".
- Desktop 1280–1440 and mobile 390 must both match the mockup's arrangement.

## B. Geometry editing, service roads, flyovers (owner: Agent G2)
Owns `geom.js`, `scenario-edit.js`, `map-editor.js`, `map-editor.css`, `draw-roads.js`, `junction-view.js`, `sim.js`
(only where geometry or flyover semantics require it), and `imvt/engine/geometry.py` + `analytic.py` (flyover and
destination semantics only).
- geom honours `attach_offset_m`: each arm's mouth, lanes and paths start at the junction centre plus the offset. The
  junction box polygon covers all mouths (convex hull plus kerb radii). Arms with offsets don't overlap at normal widths.
- **Move centre only** (the default when dragging the centre handle): every road's far end stays fixed in map
  coordinates. Recompute each road's `shape` (preserve its breakpoints in world space), `bearing_deg` (first segment) and
  `length_m`, then update `scenario.lat/lon`.
- **Move everything**: translate lat/lon only (as today). **Rotate**: a ring handle rotates every road (bearings, shapes
  and offsets) about the centre, snapping to 1° (Shift = free).
- A centre-handle chip menu offers the mode (Move centre only, Move everything, Rotate), as in the mockup.
- **Joining-point handles** (orange dots at each mouth) drag `attach_offset_m`. Arrow keys nudge the selected handle or
  breakpoint by 1 m (Shift = 5 m).
- Road panel additions: a **Flyover / underpass** toggle (sets `flyover` and syncs the through movement's
  `grade_separated`), and **Add service road** (left, right or both), which creates `role: "service"` roads beside the main road.
  - A service road is 1 lane each way by default, `service_of` = main id, the same bearing and shape offset laterally by
    (main half-width + median + 4 m), and its own estimated volumes.
  - When the main road has flyover=true, the main road's at-grade left and right turns are disallowed (the traffic uses the
    service road), and the service road carries them.
  - Deleting a main road asks whether to delete its service roads too.
- Drawing: service roads in a slightly lighter asphalt with a separator kerb. The flyover deck spans the full through
  path over the junction with ramps, drawn above the junction and its vehicles (draw-roads + junction-view).
- Up to 12 roads: the Add road tool refuses with a toast beyond 12.
- Tests: node tests for offset mouths, move-centre-only (far ends fixed within 0.05 m), rotate, the service-road
  creation rule, destination tie-break parity with the Python version, and flyover sync. pytest for the Python
  destination tie-break and the flyover semantics in analytic.

## C. Import reliability and the generic repo (owner: Agent R)
Owns `imvt/osm.py`, `imvt/api.py`, `imvt/cli.py`, tests/fixtures, Python tests (except the geometry/analytic tests G2
adds), the README and docs.
- Overpass:
  - `IMVT_OVERPASS_URL` accepts a comma-separated list. The default list is the main public server plus two widely used
    public mirrors (verify each is a real, documented Overpass instance and note it in README).
  - Retry with exponential backoff (0.5 s, 1 s, 2 s) per server on 429, 5xx or timeouts, then move to the next server.
  - Overall timeout 45 s.
  - Error messages are friendly. The API returns 503 with `{"detail": "...", "code": "map_server_unavailable"}` so the
    UI can show the right toast.
- An on-disk cache of Overpass responses keyed by a rounded lat/lon and radius in `IMVT_CACHE_DIR` (default:
  `~/.cache/imvt`; Docker `/data/cache` with a volume in compose; install.sh creates it), with a 7-day TTL and a size cap of
  200 MB (LRU by mtime).
- Big junctions:
  - **Adaptive clustering**: grow from the seed while candidate nodes keep appearing within 30 m of the cluster, up to
    180 m from the seed.
  - Ways tagged `bridge`/`tunnel`/`layer≠0` that cross the cluster without sharing a node become **flyover** on the main
    road whose bearing matches (±25°).
  - A parallel one-way or two-way road within 8–40 m of a flyover-marked road becomes `role: "service"` with `service_of`.
  - Compute `attach_offset_m` for arms whose mouth is >10 m from the cluster centroid.
  - Keep ≤12 roads (drop the least important by highway class).
- `GET /api/nearby_roads?lat&lon&radius_m=200` returns the raw drivable ways as GeoJSON LineStrings (with highway class
  and bridge/tunnel flags), served from the same cache. The UI may draw them faintly (Agent U consumes it if time allows).
  `/api/junction` on failure to find a junction returns 404 with `code: "no_junction"` plus a `fallback` Scenario: a
  template at the pin with roads aligned to the nearest drivable ways' bearings (up to 4) and estimated volumes.
- **Generic scrub**: replace every real street or city name in tests/fixtures, test assertions, docs (SPEC-*.md,
  methodology, README), code comments and the models comment ("typical Indian urban arterial") with generic labels (e.g.
  "Main Street", "Cross Road A", "Arterial 1"). Also remove references to the specific reference images and videos in the specs.
  Regenerate any README screenshot that shows a real name (coordinate with the PM: list the images that need replacing
  rather than editing images yourself).
- Tests: retries/backoff/failover with httpx.MockTransport, cache hit/expiry/cap, adaptive clustering on a new synthetic
  "interchange" fixture (two flyovers, service roads, ~150 m span, generic names), the flyover/service detection,
  attach offsets, the fallback template, the 503 code, and nearby_roads.

## Testing and acceptance (PM)
The full gate (ruff, pytest incl. Playwright e2e, node) must be green. Then a PM hands-on run of an interchange built by
hand: 2 flyover roads with service roads both sides, one offset joining point, the centre moved with "centre only",
rotated 10°, compare on request, and a simulation running with no page errors.
