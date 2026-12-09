# IMVT v0.12 spec: flares + corner radius, zebra switch, lane dividers

Agreed with the user on 2026-12-09. Keep the app generic (no real street or city names in code, tests, docs, images).

## Contract (PM-owned, `imvt/models.py`, already in place)

- `Approach.corner_radius_m: float | None` (3–50 m; None = automatic, today's behaviour). Presets in the UI:
  Sharp 6 m, Normal 12 m, Smooth 25 m, or a number.
- `Approach.zebra: bool = True` — draw the zebra crossing at this road's mouth. Visual only for now (no pedestrians
  are modelled yet); keep the flag so future pedestrian crossings can use it.
- `Placement.type = "lane_divider"` with `side` (entry/exit), `s_m` (start, from the junction mouth), `length_m`,
  `lane_line` (1..lanes-1: the line between lane `lane_line - 1` and lane `lane_line`, 0 = kerbside lane) and
  `divider_style`: `painted | bollards | concrete`.
- **Flares need no new fields**: a flare is presented as, and stored as, v0.11 lane changes. Entry flare "+N lanes over
  the last L m" = `lanes` at the junction is base + N and an incoming `LaneChange(s_m=L, lanes=base)`. Exit flare is
  the same with `exit_lanes` and an outgoing change. The UI derives the flare from the nearest change within 150 m
  whose `lanes` is smaller than the count at the junction.

## A. Flares + corner radius (agent A)

1. **Road panel** (every junction type): "Entry flare" row — extra lanes 0–3 stepper and length (10–150 m, default
   30 m), and the same for "Exit flare"; a "Corner" row with segmented Sharp / Normal / Smooth / Custom (m) / Auto.
   Changing a flare edits `lanes` / `exit_lanes` and the matching lane change (keep the existing Lane changes section
   consistent; a flare is just the first lane change near the junction).
2. **New roundabouts get a flare automatically**: when the user switches a junction's control to roundabout (UI action
   only — not on import), each road with entry lanes and no existing near-junction change gets an entry flare of +1
   lane over 30 m (respect the 8-lane cap). Toast once: "Added a 1-lane entry flare on each road — change it in the
   road panel." Undo restores.
3. **Corner radius**: each kerb corner between two adjacent roads uses the **average** of the two roads' radii
   (auto = today's value). At roundabouts it shapes the entry and exit
   curves into the ring (replacing the hard corners and the small green triangles with proper curved kerbs and
   splitter islands). Turning paths in the sim follow the new corners (left turns use a radius consistent with the
   kerb); turning speed follows the radius (v = sqrt(a_lat·R), a_lat ≈ 2.5 m/s², capped by the speed limit).
   Analytic: the left-turn saturation factor uses the radius (HCM-style: smaller radius → lower factor; keep it mild).
   SUMO: set the node `radius` / per-connection shape so turns follow it.

## B. Zebra switch + lane dividers (agent B)

1. **Zebra**: a "Zebra crossing" switch per road in the road panel (default on). Drawing (`draw-roads.js`,
   `junction-view.js`, network drawing) skips the zebra when off. Visual only.
2. **Lane divider** in the Build palette (icon + "Lane divider"): place by tapping a lane line on a road; it snaps to
   the nearest internal lane line between two lanes of the same direction (the centre line stays the road's
   Divider setting). Drag its two ends along the line (1 m snap). Object card: style
   segmented Painted / Bollards / Concrete, lane line picker, start, length, delete.
   - Drawing: painted = solid white line (double for emphasis); bollards = row of small orange-white posts; concrete =
     a narrow grey raised strip with kerb edges.
   - **Effect**: no lane change across that line over that stretch. Bollards/concrete: absolute. Painted: advisory —
     each vehicle respects it with probability = the junction's lane discipline (decide per vehicle at spawn, the same
     way bus-lane compliance works). Sim (`sim.js`): block lane changes across the line within [s, s+length] for
     respecting vehicles. Vehicles that need to cross for their turn plan their lane before the divider starts
     (lookahead = divider start + 30 m). They must never get stuck: one already on the wrong side keeps its lane and
     crosses right after the divider ends.
   - Analytic: a divider on the entry side within the last 60 m before the stop line locks lane use: apply a lane
     utilisation factor penalty (fLU) to the lane groups split by the divider (e.g. 0.9 for concrete/bollards,
     scaled by lane discipline for painted) and add a `notes` line.
   - SUMO: on the lanes either side of the line over the stretch, set `changeLeft`/`changeRight` disallow for all
     vClasses (concrete/bollards); painted: disallow for a "respecting" vType share via two vTypes, like bus-lane
     compliance. Split edges at the divider ends if needed (reuse the v0.11 edge-splitting helpers).

## Tests
Model validation; flare ↔ lane-change round-trip (JS); auto flare on switching to roundabout + undo; corner radius
changes geometry (corner polygon / path radius) and turning speed; analytic left-turn factor monotonic in radius;
zebra off → not drawn (geometry/draw test) and e2e switch; lane divider: snap to lane line, sim respects it
(concrete: zero crossings; painted with discipline 0 → some crossings), analytic note, SUMO changeLeft/Right attributes
(skip without SUMO); e2e for the palette item + card. Full gate: `scripts/run-tests.sh` (PM runs it).
