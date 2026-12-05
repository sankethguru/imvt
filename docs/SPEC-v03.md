# IMVT v0.3: visual-first workspace

## Why
User feedback on v0.2:
- Roads and dividers can't be edited, added or removed.
- No vehicles move after importing a real junction, because OSM imports have every volume at 0. The animation is also
  hidden behind Compare → Live simulation.
- The user wants a visual tool like the crowd-sim video, not mainly numbers.

## Product shape
The **map is the workspace**. After a junction loads (OSM, template, or traced by hand), the user sees it drawn to scale
**on the real map, or satellite imagery, or their own uploaded image**, with **vehicles already animating**. The user edits
roads directly on the map and the animation updates live. A **Design A / Design B** switch plus a **split view** shows both
designs animating side by side on one clock (like the video's before/after). Numbers live in a collapsible panel under
the canvas, and the existing table editor stays available as "Advanced".

## Data contract changes (`imvt/models.py`, PM-approved)
- `Approach.median_m: float = 0` (0–30): width of the central divider on this arm. 0 means painted centre line only.
- `Approach.length_m: float = 120` (40–400): drawn and simulated arm length.
- `Movement.volume_source: Literal["estimated","counted"] = "estimated"`. The UI shows estimated volumes with a badge.
- `Scenario.volumes_estimated` is not added. Derive it from the movements instead.

## Backend (owner: Agent M)
1. `osm.extract_junction`: set **estimated default volumes** so imports animate immediately. Per entry lane by highway class
   (veh/h/lane: trunk 700, primary 600, secondary 450, tertiary 300, residential/unclassified 150). Split 60% through, 20% left
   and 20% right, renormalised over the available movements. `volume_source="estimated"`.
   `blank_junction` gets the same defaults (as secondary).
2. Medians: detect dual carriageways (paired one-way ways ~parallel, within 40 m). `median_m` = gap between them minus
   lane widths, clamped to 0–30, else 0. Also read `divider`/`dual_carriageway` tags when present.
3. Detect `highway=traffic_signals` nodes in the cluster → control `signal`, else `uncontrolled` (roundabout as now).
4. `GET /api/junctions?lat&lon&radius_m=150` → up to 5 candidate junctions `[{lat, lon, arms, name, distance_m}]`, so the
   UI can offer "Not this one? Pick another".
5. Tests for all of the above; keep every existing test green.

## Frontend: geometry (owner: Agent E)
- `js/geom.js`: support `median_m` (offset the inbound and exit lane groups by half the median each side; draw a median
  island polygon per arm with a rounded nose at the junction mouth) and `length_m` per arm. Keep the contract and tests.
- `js/geo.js` (new, pure): `toLatLon(origin, x, y)` and `toXY(origin, lat, lon)` (local equirectangular), plus `bearingOf(origin, lat, lon)`.
- `js/map-editor.js` (new): `createMapEditor(map /* Leaflet */, getScenario, setScenario, {onSelect})`.
  - Draws the road outlines of the current scenario in map coordinates (light vector overlay, so the sim layer can sit above).
  - **Select a road** by tap/click. A floating road card offers: name; entry lanes −/+; exit lanes −/+; divider (none,
    painted, 1 m, 3 m, 6 m, custom); free-left on/off; one-way (entry only / exit only / both); length; **Delete road**.
  - **Drag the road's end handle** to change its bearing and length, snapping to 5° (Shift or long-press for free movement).
  - **Add road**: toolbar button, then click on the map. This creates a new arm at that bearing with default lanes and
    volumes and auto-creates its movements. Deleting a road removes its movements and its phase references.
  - **Move junction**: drag the centre handle (updates lat and lon).
  - Toolbar: Select · Add road · Move · Control type (Signal / Roundabout / Uncontrolled) · Undo / Redo (stack of 50).
  - All edits go through `setScenario(newScenario)`, an immutable update that the app then propagates (sim, preview, tables).
  - Mobile: tap targets ≥ 44 px, and the road card becomes a bottom sheet.
- **Background layers** (Leaflet layer control): OpenStreetMap (default), **Satellite** (Esri World Imagery with
  attribution, URL overridable with `IMVT_IMAGERY_URL`, and hidden if set to `off`), and **My image**. The user uploads a
  PNG/JPG and it's placed as a Leaflet overlay centred on the junction, with sliders for opacity, scale and rotation and a
  drag-to-move handle, so they can trace a screenshot, photo or drawing. It stays in the browser and is never uploaded to the
  server. Expose the env setting through `/api/health` → `{"imagery_url": ...}`.

## Frontend: animation on the map (owner: Agent W)
- `js/sim-layer.js` (new): a Leaflet custom layer (canvas in an overlay pane, redrawn on move/zoom) that draws the
  roads from `geom.js` (asphalt, lane markings, medians, stop lines, signal heads, flyover deck, slip lanes) **and** the
  animated vehicles from `sim.js`, in true map scale over any background. Asphalt opacity is adjustable (0.35–1) so
  satellite imagery shows through. Reuse the drawing routines from `sim-view.js` where sensible by extracting shared
  functions into `js/draw-roads.js`. You own `sim-view.js` now, so refactor it to use them too.
- **The sim starts automatically** whenever a scenario is loaded and **rebuilds within 300 ms of any edit** (debounced),
  keeping the speed setting. Play/pause, speed 1/2/5/10×, the demand slider and the two-wheeler slider sit in a compact bar over the map.
- **Design A / Design B**: two scenarios as now (baseline/proposed renamed in the UI only, with the JSON keys unchanged). Tabs
  above the map choose which one you are editing. A **Split** toggle shows two synchronised maps side by side (stacked on
  mobile), each with its own sim layer, sharing one clock (`linkedTo`), with map pan and zoom synced.
- Metric strip (throughput, queue, delay, last-60 s sparkline) under each map, plus a big **"B vs A"** headline when both
  have run ≥ 60 s simulated: "Design B: queues −35%, delay −28%".
- An "Estimated volumes" badge whenever any movement is `estimated`, linking to the volume table so counts can be entered.
- `app.js` / `index.html` / `style.css`: you own the new layout. Map workspace on top, full width (≥ 60 vh on desktop).
  Below it: collapsible "Numbers (analytic engine)" with the existing Compare results tabs (Summary, Flow diagram, Junction),
  and collapsible "Advanced table editor" (the existing editor). The old Live simulation tab is removed (the map is the sim).
  Keep import/export, the localStorage autosave, locate/link parsing and Find junction (now showing candidates when there are
  several). Integrate Agent E's `createMapEditor` and the layer control via dynamic import, falling back gracefully.

## Tests
- Python: estimated volumes, median detection, signal detection, `/api/junctions` (Agent M).
- Node: `geo.test.mjs`, geom median and length tests (E); `draw-roads` smoke and sim rebuild-on-edit logic (W).
- Playwright e2e (W, after E lands): load a 4-arm template, so vehicles move (canvas pixels change) **without pressing
  Compare**; select road N and delete it, so the sim shows 3 arms and no page errors; add a road; set a 3 m divider; toggle
  Split and check two canvases animate; upload a small PNG as My image and check the overlay is present. Mobile 390 px layout.
