# IMVT v0.11 spec: lane changes along roads + roundabout editing

Agreed with the user on 2026-12-09. Keep the app generic (no real street or city names in code, tests, docs, images).

## Contract (PM-owned, `imvt/models.py`, already in place)

- `LaneChange { s_m: 5–400 (distance from the junction along the road), direction: "in" | "out", lanes: 1–8,
  taper_m: float|None (5–300; None = automatic from the speed limit) }`.
- `Approach.lane_changes: list[LaneChange] = []`. `Approach.lanes` / `exit_lanes` stay the counts AT the junction.
  A change at `s_m` gives the count for that direction BEYOND that point (farther from the junction) up to the next
  change. In and out change independently, at different points. Validated: `s_m < length_m`, no duplicate
  (direction, s_m), no "in" change on exit-only roads, no "out" change on entry-only roads; sorted by (direction, s_m).
- Automatic taper length, identical everywhere: `auto_taper_m(speed_kmh) = clamp(round(speed_kmh * 1.25), 20, 120)`
  metres (40 km/h → 50 m). One JS helper and one Python helper, with a parity test.
- Roundabout: existing `Control.inscribed_diameter_m` (10–200) and `circulating_lanes` (1–4). No new fields.
- Rotary flyover = roundabout control + the existing per-road `grade_sep = "flyover"` / `Movement.grade_separated`,
  set **by hand**.

## A. Lane changes along a road (agent A)

1. **Road panel**: a "Lane changes" section listing changes per direction ("Incoming: 2 lanes at the junction → 1
   lane beyond 80 m"), each row with distance (m), lanes stepper, taper ("Auto · 50 m" or a number), delete. Buttons
   "+ Incoming change" / "+ Outgoing change" (default: halfway along, one lane fewer, auto taper). Disabled for a
   direction that has no lanes.
2. **Map**: road and lane markings drawn with the varying width, with a **smooth taper** (no steps). Rule: the taper
   runs from `s_m` towards the junction over `taper_m`, so beyond `s_m` the far count holds fully. Lane lines that end converge smoothly.
   Works on curved roads (polyline). Draggable small diamond handles on the selected road at each change point
   (drag along the road; arrow keys 1 m).
3. **Link roads**: where the two arms of a link have different lane counts per direction at the meeting point, the
   drawn link tapers smoothly between them automatically (auto taper, placed in the middle of the link), and the
   traffic models treat it like a lane change. This fixes the visible step at link ends.
4. **Browser sim** (`sim.js`, `network-sim.js`): vehicles in a lane that ends must merge into the neighbouring lane
   before the end of the taper (zipper; gap acceptance), so a lane drop forms a bottleneck queue; where lanes are
   added, vehicles spread into the new lanes. Lane discipline still applies. Keep the 15k veh/h performance guard.
5. **Analytic**: for each approach, the incoming flow is limited by the narrowest upstream section: section capacity
   ≈ lanes × saturation flow per lane at the speed limit (use existing per-lane capacity helpers / a simple
   uninterrupted-flow lane capacity of 1800 PCU/h/lane × lane-width factor). If demand exceeds it, the excess
   becomes upstream queue/delay (report in a `notes` line, e.g. "Road W: lanes drop to 1 at 80 m — that section
   carries at most ~1,700 PCU/h") and the junction sees the capped (metered) flow. Network: also apply to links.
6. **SUMO**: split the edge at each change point with the right lane counts; SUMO handles merges.
7. Advanced table editor: show a compact "Lane changes" count per road (read-only is fine).

## B. Roundabout editing (agent B)

1. **Size**: when the junction is a roundabout, a drag handle on the circle's outer edge resizes it (snap 1 m,
   10–200 m diameter), plus **Diameter (m)** and **Circulating lanes** fields in the junction/control panel. The
   roads re-attach to the circle live.
2. **Fit roundabout to map**: a button (control panel, and the Control menu) that asks OpenStreetMap (via the server,
   reusing the Overpass client and cache in `imvt/osm.py`; new endpoint e.g. `/api/fit_roundabout?lat&lon`) for the
   nearest `junction=roundabout` (or `junction=circular`) way(s) within ~150 m, fits a circle (centre + diameter from
   the ring's nodes), moves the junction centre and sets the diameter, with Undo. If none is found, say so. **If a
   bridge (`bridge=yes` or `layer>=1` highway) crosses the ring area, show a warning/hint**: "There seems to be a
   flyover over this roundabout. To model it, set the road it carries to Flyover in its road panel." Never apply it
   automatically.
3. **Bug fix — roads keep their shape at roundabouts**: today `geom.js buildArms` drops the axis (`_ax = null`) and
   the attach offset for roundabouts, so every road becomes straight. Roundabout roads must keep their bend points,
   length and curve, and meet the circle at the angle of their last segment; bend-point / length / bearing editing
   tools must work in roundabout mode exactly as for signals. Sim paths (`roundaboutPath`), conflicts and the
   analytic/SUMO geometry must stay consistent (SUMO: use the shape for the arm edges).
4. **Rotary flyover by hand**: allow `grade_sep = "flyover"` (and underpass) on roads of a roundabout junction; the
   grade-separated through movement bypasses the ring in the sim, the analytic roundabout capacity excludes it from
   circulating/entry flow, and SUMO routes it over a separate edge. Verify the flyover deck draws correctly over the
   ring.

## Tests
Model validation; JS/Python taper parity; sim lane-drop queue forms and throughput is capped; analytic note +
capped flow; SUMO edge split (skip without SUMO); roundabout size handle/fields; fit-roundabout endpoint with a
mocked Overpass response (ring + bridge → warning); roundabout roads keep shape (geometry test + e2e); flyover at a
roundabout bypasses the ring. Full gate: `scripts/run-tests.sh` (PM runs it).
