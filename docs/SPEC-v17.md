# IMVT v0.17 spec: one editor (Part 1: pen junctions, road levels, flyovers, tracing guide; Part 2 (v0.17.1): roads without junctions, Draw roads retired)

Goal: ONE editor. The template / junction editor (proper junction boxes, stop lines, zebras, flares, road panel) gets Draw roads' freedom:
draw roads anywhere, levels (ground / flyover / underpass), ramps, flyover decks over ground traffic, tracing guide, Levels key.
Draw roads is retired in a later step. Left-hand traffic; no real place names.

## Data
- `Approach.level` (existing) = level at the JUNCTION end of the arm; new `Approach.level_to` (optional, default `null`) = level at the FAR end.
  `null` or equal = plain road; different = ramp. `models.py` drops `level_to` when it equals `level`. `grade_sep` (through traffic over / under a junction) is unchanged.
- `road-levels.js` (pure): `armLevels`, `isRampArm`, `topLevel`, `levelAtFrac` (a ramp's middle is on no level; its first / last 12 % belong to that end),
  `levelsMeet`, `setArmLevels`, `kerbEdgeOffset` (re-exported from `roadnet/compile.js`, shared with Draw roads), `mergeAttach`.

## Pen creates junctions (`pen-junction.js`, `pen-road.js` underneath)
- `planPenNetwork(net, points, { template, startLevel, endLevel, endM, centreM })`. The road may START in empty space (open end, boundary inflow) or on a road.
- It meets a road of the SAME level where it ends on it (T) or crosses it. Snapping uses the full width: half-width + 8 m (`roadAt`).
  Roads of different levels never meet; a ramp's middle meets nothing. Starting on a road end / junction centre keeps the old pen behaviour (extend / new road).
- `splitRoadAt`: the hit arm (or both arms of a link) is shortened to a join halfway to the new junction; the new junction gets an arm toward each side;
  links join them. A boundary host keeps its open end (and inflow) on the new junction's far arm. Needs >= 92 m from a stop line to the cut (two 40 m arms);
  otherwise a message says how far.
- The new junction is a blank template junction (`blankJunctionScenario` from `api.template`), roads from the drawing, control = signal with automatic
  timing and one phase per road for >= 3 roads, uncontrolled for 2, give way for merges. Several crossings in one stroke give several junctions linked in order.
- Pen UI (`network-tools.js`): pen bar "Starts at / Ends at" (Ground | Flyover | Underpass; bottom of the map, hidden outside the pen), the road a click would
  join is highlighted, clicking on a same-level road finishes there. A road that starts on a road end takes that end's level.

## Levels in the editor
- Road panel (`map-editor.js`): "Starts at (junction end)" / "Ends at (far end)" rows, hidden in Draw roads.
- `level-view.js`: Leaflet pane `imvt-deck` (z 432, above ground vehicles 420, below flyover vehicles 440): flyover = shadow + edge + lighter deck, underpass = dashed
  blue tint, ramp = shadow + gradient between the two level colours. `network-sim-layer.js` keys vehicle panes on `topLevel` (underpass pane under, flyover pane over).
- Merge / diverge: a flyover road ending on / leaving another flyover road within 45 degrees (`hostTravel`) becomes a one-way ramp arm, give way, attached at the host's
  LEFT kerb edge for its direction of travel (`attach_offset_m`, bearing parallel), alongside ~40 m before it tapers in; wider angles make an ordinary junction.
- `levels-key.js`: collapsible "Levels" key + tracing guide (faint map toggle + opacity) at the map's bottom-left, above the simulation bar.

## Tests
`web-tests/pen-levels-v17.test.mjs` (levels, split, pen, merge, snap width), `tests/test_web_e2e_pen_levels.py` (pen crossing +1 junction, flyover no junction + decks,
Levels key vs `#play-btn`), `tests/test_network.py::test_approach_level_to_*`. `test_web_e2e_drawpen.py` start-in-empty-space test updated for the new rule.

## Not in Part 1
Ramps' climb is spread over the whole arm; one new junction needs a 92 m reach on a template-length arm (default arms are 120 m).

## Part 2 (v0.17.1): roads without junctions, old files, Draw roads retired
- **Roads without junctions.** A road that meets nothing at its level (a flyover over everything, a lone road) is a `NetJunction` with `kind: "road"`
  (default `"junction"`): a 2-arm pseudo-junction at the middle of the drawn line, one arm per end carrying the shape and level (`addRoadJunction` in
  `pen-junction.js`; ids `R1..`; label "Road"; uncontrolled, no zebra). Traffic enters at the far end of each arm that has entry lanes (two-way: both ends,
  one-way: the start) and runs through. Browser sim, analytic engine and SUMO export treat it as a normal 2-arm junction. Analytic: a scenario with exactly two
  main roads runs continuously (capacity = lanes x 1800 PCU/h, overflow delay only), so the delay is ~0.
- **Caps.** At most 16 real junctions (`MAX_NETWORK_JUNCTIONS`, `NE.MAX_JUNCTIONS`) plus roads; 24 entries in all (`MAX_NETWORK_ENTRIES`, `NE.MAX_ENTRIES`).
  `NE.isRoadJ`, `NE.realJunctions`, `NE.isMulti` (a network of one road still runs as a network).
- **Pen.** `planPenNetwork`: no same-level meeting and no start snap -> a road (`kind: "road"`); a stroke from empty space onto a free road end is drawn in reverse from that end.
  A road must be >= 104 m long (two 40 m arms + stop lines).
- **UI.** Roads have no junction chip, ring or queue badges; a transparent line along the road selects it (no tool active); the junction picker lists real junctions only;
  "Delete road" removes the whole road; levels / decks / vehicles use the existing level code.
- **Old files.** A top-level `drawing` in a saved session or imported JSON is compiled once (`roadnet/convert.js convertDrawing`: `compileDrawing` + lone roads) into a
  Network of template junctions and roads, installed in the junction editor, the `drawing` is dropped, and the toast "Converted your drawn roads to the junction editor" shows once.
  Stored inflows / turn percentages carry over where keys match. Files without `drawing` load unchanged.
- **Retired.** "Draw roads..." (New menu, start screen), `roadnet-editor/`, its CSS and `state.drawing`. `roadnet/*` stays (compile, smoothing, levels, kerb offset);
  `draw-roads.js` is the canvas drawing code shared by the sim layers.
- **Tests.** `web-tests/roads-v1701.test.mjs`, `tests/test_web_e2e_roads_v1701.py`, `tests/test_network.py::test_road_*`.
