# IMVT v0.18 spec: flyover building blocks, Connect fix, long drawn roads

Builds on SPEC-v17. Left-hand traffic; no real place names.

## 1. Tools
- After a successful link (Connect tool) the toolbar returns to Select (`app.js doConnect` -> `setNetMode(null)`). The active network tool is the only highlighted
  toolbar button: Select is not highlighted while Add junction / Connect / Draw road / Flyover / Ramp is on (`map-editor.js` `extraKey`).

## 2. Shape cap
- `Approach.shape` (the only shape list in `models.py`) and `scenario-edit.js MAX_SHAPE_POINTS` are 200 (was 20).
- `simplify.js`: `douglasPeucker`, `simplifyShape(pts, { tol = 1 m, max })` (ends kept; the tolerance grows until `max` points remain). Used by `planPenNetwork`
  (the drawn path), `extendArm`, `newArmFromPoints`, `setRoadShape` and the road-pseudo-junction arm split. Users never see a point-count error for normal drawing.

## 3. Flyover blocks (new "Flyovers" toolbar section; replaces the road card's "Level at this junction" + partner prompt)
- **Levels** (`road-levels.js`): `ground, flyover (Flyover 1), flyover2, underpass (Underpass 1), underpass2`; `LEVEL_RANK` 0/1/2/-1/-2, `parseLevel`, `outerLevel`,
  `topLevel` (the level farthest from the ground over both ends), `junctionLevel(sc)` (the shared junction-end level of all non-service roads, else ground).
  `models.py`: `RoadLevel` literal on `Approach.level / level_to`; old files' `flyover` / `underpass` read as level 1 unchanged.
- **Flyover block** (`planFlyover`, tool "flyover", bar `#fly-bar`: Level, Lanes each way, One-way, Divider): click points, double-click / Enter finishes, Esc cancels.
  Free-form (`opts.noSnap`: no road-end snapping). It never meets roads of another level; with nothing at its own level it is a `kind: "road"` pseudo-junction
  (`addRoadJunction`, lanes / one-way / divider from the bar, traffic enters at its ends). A flyover over a junction carries only ramp traffic: `grade_sep` is never set.
- **Rendering** (`network-sim-layer.js`): a junction / road whose roads all sit on one level (`junctionLevel != ground`) is drawn like any road (asphalt, lanes, dividers,
  arrows, accent outline for merge / split) on its own canvas pane: flyover 1 `imvt-deck-f1` (z 431, soft baked shadow), flyover 2 `imvt-deck-f2` (z 441), underpass 1 / 2
  `imvt-deck-u1/u2` (z 405 / 402) in darker bluish tones; flyover tones are lighter (flyover 2 lightest). Vehicles use panes `imvt-sim-under2/under/fly/fly2` (404/407/440/443)
  by `outerLevel` of the roads they use. `level-view.js` keeps ramp gradients (see-through, so the lanes show) and the decks of roads in mixed-level junctions.
- **Ramp block** (`planRamp`, tool "ramp", bar `#ramp-bar`: Lanes 1/2): starts on a road (any level, anywhere across its width + 8 m), clicks points, finishes on a road
  1 or 2 levels up / down (Ground to Flyover 1 or 2, Flyover 1 to 2, Ground to Underpass 1 / 2). A click on such a road finishes. Level detection is automatic (`rampHost`).
  Ramp roads are one-way (1-2 lanes), render as a road with a gradient tone between the two levels' tones (the climb is on the split side's arm; ramps land before the merge).
- **Merge / split points**: `NetJunction.kind` also `"merge"` / `"split"` and `NetJunction.label` ("M1", "S1"; `NE.nextRampLabel`). The ramp's start junction is a split (S, ramp traffic
  leaves the road), its end a merge (M). They are real junctions (count toward the 16 cap): the normal template junction, same card and lanes, control give way by default
  (can be switched to signal), shown in an accent colour (merge teal `#12a594` / chip `#0e8f80`, split purple `#8b5cf6` / `#7c4dde`; chip class `net-accent net-chip-merge|split`,
  ring and junction-box outline in the accent). The ramp attaches at the host's LEFT kerb edge for its direction of travel when it meets the road within 45 degrees
  (`mergeAttach` / `kerbEdgeOffset`; merging traffic enters the kerb lane); wider angles give an ordinary attach. The pen (Draw road) keeps its flyover-only merges.
- **Old files**: movements / arms with `grade_sep` keep working in every engine. The road card shows a note "older file" with a Remove button (`E.setGradeSep(.., "none")`).
- **Levels key**: Ground, Flyover 1, Flyover 2, Underpass 1, Underpass 2, Ramp, Merge point (M), Split point (S).

## v0.18.1: ramps, merges and link joints (items 4-7)
- **Pen from an M/S point**: a start within 40 m of a merge/split point (any level) becomes a new arm of that junction; it no longer cuts the flyover.
- **Ramps near junctions**: a ramp start/end within 60 m of a junction on that arm becomes a new arm/exit of that junction (no new split). A click on the median
  of two one-way carriageways picks the one whose travel direction matches the ramp (`carriageOk`).
- **Spacing**: `Approach.length_m` minimum is 15 m (was 40; `LIMITS.length[0]`), so a new junction sits 42 m from a stop line (30 m + 12 m stop). Closer gives
  "Too close to J1: a new junction needs at least 42 m from its stop line (this spot is N m)".
- **Link joints** (`network-sim.js`, `sim.js`): position and speed stay continuous; the exit speed limit blends to the next arm's over the last 30 m
  (`setExitLimit`); lane counts map without a stop (`laneAdj`, zip leaders in `ahead`).
- **Real merges / splits** (`ramp-point.js`, `rampNetwork`; a transformed copy used by sim and drawing only, the saved network is untouched): no junction box,
  stop line or zebra, no conflict zones. Merge: the ramp continues as an extra kerb-side lane for the acceleration length (`NetJunction.accel_m`, default 120,
  60-250, "Merge lane (m)" in the M/S card), then tapers over 40 m. If the host has more lanes after the merge the ramp lane just continues. Split: a deceleration
  lane from 100 m before. Zip merge by gap acceptance, no stopping. Old merge/split files load with this behaviour.
- **Analytic**: M/S use HCM-style merge capacity 1800*exp(-v_conf/1800) (merge) or lane-sum capacity (split), not give-way (`_eval_ramp_point`).
- Tests: `web-tests/v0181-ramps-merges.test.mjs`, `tests/test_web_e2e_v0181.py`, `tests/test_network.py::test_v0181_*`.

## Tests
`web-tests/flyover-blocks-v18.test.mjs` (simplification, level parsing, flyover-as-road, ramp merge / split, refusals), `tests/test_web_e2e_flyover_blocks.py`
(Flyovers section + key, flyover across the junction with vehicles, ramp E to flyover gives M1 / S1, Connect returns to Select, 60-point road),
`tests/test_network.py::test_v018_*`. `test_web_e2e_flyover_v172.py` / `test_web_e2e_roundabout.py` load `grade_sep` through the scenario API instead of the removed control.
