# IMVT v0.13 spec: realistic roundabouts

Agreed with the user on 2026-12-09 after the post-v0.12 review (findings in the project roadmap note). Test case: the
user's network `/tmp/v013/rotary-flyover-v2.json` (Option B: J1 roundabout, 130 m inscribed diameter, 4 circulating
lanes, 2–4-lane entries, a link L1 to J2). Keep the app generic (no real street or city names anywhere).

No model changes: `Control.circulating_lanes` (1–4) and `Scenario.lane_discipline` (0..1) already exist.

## A. Browser sim + geometry (agent A)

1. **Ring lanes are real lanes.** Lane k (0 = outermost) has its own radius: `r_k = rOuter − (k + 0.5) · laneW` with the
   ring lane width `(rOuter − rInner) / circulating_lanes`. `roundaboutPath` builds each movement's path on the chosen
   ring lane; drawing of ring lane markings must line up with these radii.
2. **Lane choice on entry — any ring lane, governed by the lane-discipline slider (user's decision).** With discipline
   1 (strict) vehicles follow the textbook rule: entry lane i → ring lane by position (kerbside entry lanes → outer ring
   lanes; longer journeys → inner lanes; left turns (first exit) stay outermost). With discipline 0 (chaotic) a vehicle
   picks any ring lane that has the best gap/space when it enters. In between: each vehicle follows the textbook rule
   with probability = discipline, else picks freely (decide per vehicle, deterministic per seed, like other
   discipline-driven choices).
3. **Moving outward to exit.** Vehicles change lanes outward one lane at a time as their exit approaches (begin about
   one exit-spacing before; gap acceptance against vehicles in the target lane; never stop on the ring to do it — if no
   gap, slow slightly and try again; at the exit, a vehicle not yet in the outer lane may exit from its lane only with
   discipline < 1 (cutting across), otherwise it goes round once more, capped so it can't loop forever).
4. **Give way only where paths actually cross.** An entering vehicle yields only to vehicles in the ring lanes its entry
   path crosses (its target lane and any lanes outside it), approaching within the critical gap (time-based, use the
   existing gap-acceptance parameters), plus vehicles about to exit across its path. **Circulating traffic has
   priority**: ring vehicles never brake for entering vehicles (remove the in-box mutual yield for ring↔entry pairs;
   keep normal car-following within the same lane). Fix the "granted entrant stops in the mouth" behaviour: once a
   vehicle is granted, it must not be blocked by a ring vehicle it already accepted the gap from.
5. **Ring speed from the ring**, not the entry corner: on the ring arc the speed cap is `sqrt(a_lat · r_k)` (same
   a_lat as v0.12), limited by the approach speed limit; the entry/exit kerb radius applies only on the entry and exit
   curves.
6. **Keep everything else working**: rotary flyover (grade-separated movements bypass the ring), v0.12 flares/corners,
   networks (network-sim), small single-lane roundabouts (circulating_lanes = 1 must behave as before or better), the
   15k veh/h performance guard, deterministic seeds.
7. **Acceptance on the user's network** (Option B, J1 alone and in the network): at 1× demand every entry has non-zero
   throughput, no vehicle is stationary on the ring for > 30 s, vehicles use all ring lanes, and ring speed is
   realistic. Report the before/after table (per-entry queue, throughput, delay; ring stationary counts; ring lane use)
   at 1×, 1.5× and 2×.

## B. Analytic + SUMO + warnings (agent B)

1. **Analytic roundabout entries with 3–4 lanes** (today capped by `RB_MAX_ENTRY_LANES = 2`). Use HCM 6 lane-by-lane
   capacities where they exist (1 and 2 entry lanes, 1 and 2 circulating lanes) and extend sensibly: for 3–4 entry
   lanes, add lanes with the HCM 2-lane right-lane/left-lane style curves and a utilisation factor (document the choice
   in docs/methodology.md); for 3–4 circulating lanes, conflicting flow per entry lane is the circulating flow spread
   over the circulating lanes (with an imbalance factor), never all of it against one lane. Larger inscribed diameter
   gives a mild capacity credit (document; keep it conservative). Must reduce to today's numbers for 1–2 lanes.
2. **SUMO: a real ring.** Replace the priority-node approximation (sumo.py ~L33 and ~L976) with a ring of nodes and
   edges at the inscribed radius with `circulating_lanes` lanes, one node per entry/exit, and a `<roundabout>` element
   so netconvert gives ring traffic priority; entries/exits connect with the right lane counts; grade-separated
   (rotary flyover) movements keep their deck edge. Works for single junctions and networks. Verify netconvert + runs
   and report delays on the user's network.
3. **Warnings for dropped demand**: when a movement has volume (or a network turn % > 0) but its destination road has
   no outgoing lanes (exit_lanes = 0 / entry-only), or no destination exists, the engines must say so in
   `Results.warnings` / network warnings (e.g. "J2: 454 veh/h turning left from road W have nowhere to go — road E has
   no outgoing lanes"), and the UI shows it near the junction's results and as a small warning badge on the junction
   chip. The user's file has this on J2 (W:left, E:left).

## Ownership
A: geom.js roundabout code, sim.js / network-sim.js roundabout behaviour, draw-roads.js ring markings. B: analytic.py,
sumo.py, network.py, imvt/api.py if needed, the warning display in app.js (+ CSS block `/* v0.13 warnings */`),
docs/methodology.md. Shared files: localized edits, re-read before editing.

## Tests
A: ring lane radii + markings match; lane choice by discipline (strict → textbook, chaotic → spread); outward lane
changes before exits; entrants yield only to crossing lanes; ring vehicles never brake for entrants; no ring stall > 30 s
on the user's network at 1×; single-lane roundabout regression; performance guard. B: analytic 1–2 lane parity with
before, monotonic gains for 3–4 lanes, diameter credit bounded; SUMO ring XML has `<roundabout>` and runs (skip without
SUMO); dropped-demand warnings (engine + e2e badge). Full gate `scripts/run-tests.sh` (PM runs it).
