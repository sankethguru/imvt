# IMVT analytic engine: methodology

The default engine (`imvt.engine.analytic`) is a closed-form, **planning-level** estimate.
It is meant for ranking design options (more lanes vs. free left vs. flyover vs. re-timed
signal) on the same junction, not for predicting exact delays. Calibrate with real counts
before relying on absolute numbers.

## Inputs and units
- Volumes are veh/h per movement. PCU/h = veh/h x mean PCU per vehicle, where the mean comes
  from `vehicle_mix` and `pcu_factors` (defaults after IRC:106-1990: two-wheeler 0.5, auto 1.2,
  car 1.0, bus/truck 2.2, bicycle 0.4).
- Movement destination comes from `imvt.engine.geometry.destination` (left-hand traffic).
  A movement with no destination arm is skipped with a warning. Disallowed movements are
  removed; allowed zero-volume movements are reported with v/c 0, delay 0, LOS A.

## Arm shape (curved roads)
- `Approach.shape` is an optional centreline in local metres (x east, y north) from the junction
  centre outward, with at most 20 points and each point within 500 m. An empty shape means the
  arm is straight along `bearing_deg` for `length_m`.
- `bearing_deg` is the direction of the first shape segment, because turn assignment (left = nearest
  bearing + 90, and so on) depends on it.
- **OSM import.** The arm's way is followed from the junction out to 120 m (the arm end is the way
  point at 120 m, or the way's last node). A merged divided arm takes the mean of its two carriageways,
  sampled at equal arc length (1 m), so the centreline lies midway between them. The centreline is simplified
  with Douglas-Peucker at 2 m tolerance, raised in steps until there are at most 12 points. An arm whose
  centreline deviates less than 3 m from a straight line keeps an empty shape. If the first
  segment disagrees with the arm bearing measured 50 m out by more than 15 degrees (for example, a
  kink right at the junction), the shape is re-anchored: a point 15 m out along `bearing_deg` is put
  first, the next point is dropped if it lies within 5 m of it, and the rest of the shape is kept (still at most 12 points).
- **Analytic engine.** Curvature is not modelled: capacity uses lane count and lane width only, per IRC:SP:41.
  The shape affects analytic results only through `bearing_deg`, which can change turn assignment.
- **SUMO engine.** The shape becomes the SUMO `shape` attribute of the arm's `in_` and `out_` edges, in
  the synthetic frame (centre at the origin), and the arm node sits at the shape's end. Straight arms keep
  the 200 m straight edge and no `shape` attribute.

## Big junctions (OSM import)
- **Clustering.** Junction nodes (three or more distinct neighbours) within 30 m of the cluster are added, chained,
  up to 180 m from the nearest one to the pin. A multi-level interchange with service roads becomes one junction.
- **Flyovers.** A way tagged `bridge`, `tunnel` or a `layer` other than 0 that passes through the cluster without
  sharing a node with it sets `flyover` on the main arms whose bearing matches it (within 25 degrees, either
  direction). Their through movements are grade-separated.
- **Service roads.** An arm parallel to a flyover road, 8-40 m to its side, and with a main arm at the same end,
  becomes `role: "service"` with `service_of` set to that main road. Because the flyover road's through traffic
  bypasses the junction, its own at-grade left and right movements are disallowed and the service road carries them.
- **Joining points.** An arm whose mouth is more than 10 m from the cluster centroid gets `attach_offset_m` (at most
  150 m). Its `shape` stays in centre-relative metres and starts after the mouth.
- **Limits.** At most 12 roads are kept; the least important highway classes are dropped first. These rules are
  heuristics on tagging that varies between mappers: check imported interchanges by eye.

## Lane discipline
- `Scenario.lane_discipline` (0 to 1, default 1) describes the simulated traffic behaviour. 1 is strict lane
  discipline, where vehicles keep to their lanes. 0 is no lane discipline, where vehicles use the whole
  carriageway. The value is a simulation setting: the analytic engine (width-based capacity per IRC:SP:41)
  does not read it, so analytic results do not change with it.
- Lane sharing in the analytic engine (see above) stays as it is. Lane discipline changes how vehicles
  fill the approach in a microsimulation, so it is not an analytic input.

## Estimated volumes (placeholder, not counts)
When a junction is imported from OpenStreetMap, or a blank template is created, no traffic counts
exist. IMVT fills every movement with an **estimated** volume so the model runs and animates at once.
Each movement is marked `volume_source: "estimated"`, and the UI shows an "Estimated volumes" badge
until counts are entered (`volume_source: "counted"`).

- Veh/h per entry lane by highway class: trunk and motorway 700, primary 600, secondary 450,
  tertiary 300, residential, unclassified and living street 150. `*_link` ways use their parent
  class. Unknown classes and blank templates use 450 (secondary).
- An approach's total is that rate times its entry lanes. It is split 60% through, 20% left and
  20% right, renormalised over the movements that exist (a T-stem with left and right gets 50/50).
- These numbers are a **placeholder** chosen for illustration. They are not measured, not
  calibrated to any particular city, and ignore peaks, time of day, and the vehicle mix.
  Replace them with counts before using any absolute delay, queue or throughput figure, and
  compare designs only on the same volumes.

## Saturation flow and lane sharing
- Per-lane saturation flow `S = 525 x lane_width_m` PCU/h (IRC:SP:41 width-based; about 1840 at 3.5 m).
- Turn factors: through 1.0, left 0.90, right 0.85, u-turn 0.70.
- At-grade, non-free-left, non-grade-separated movements share their approach's `lanes`:
  movement m gets `lanes x v_m / V_approach` lanes (PCU-weighted). This assumes lanes
  self-balance (de facto shared lanes), which is optimistic for approaches with marked
  turn-only lanes.

## Signal (HCM 2000)
- Phase time = green + amber + all-red; cycle C = sum of phase times.
- Effective green g = green + amber - 2 s (start-up lost time 2 s; clearance lost time is the
  all-red). A movement's g is the sum over all phases that serve it.
- Capacity `c = S x f_turn x lane_share x g / C`; `x = v/c`.
- Delay `d = d1 + d2`: `d1 = 0.5 C (1-g/C)^2 / (1 - min(1,x) g/C)` (uniform);
  `d2 = 900 T [(x-1) + sqrt((x-1)^2 + 8 k I x / (c T))]`, k = 0.5, I = 1, T = `analysis_period_h`
  (incremental, includes oversaturation). Progression is ignored.
- LOS (s/veh): A <= 10, B <= 20, C <= 35, D <= 55, E <= 80, else F; x > 1 is always F.
- A movement with volume that is not in any phase raises `ValueError("movement X:turn not served by any phase")`.
  Zero-volume unserved movements are reported as A with no error.
- Phases are not checked for conflicts: the user is responsible for a safe phasing.

### Webster auto-timing
`auto_timing=True` computes: critical ratio per phase `y_i = max(v / (S f lane_share))` over its
movements; lost time `L = sum(2 + all_red)`; `Y = sum y_i`; `C0 = (1.5 L + 5)/(1 - Y)` clamped to
[40, 180] s (Y >= 0.95 gives 180 s plus a warning). Effective green (C - L) is split in proportion
to y_i with a 7 s minimum green per phase. Pedestrian crossing time is **not** considered.

## Roundabout (HCM 6th ed.)
- Entry lanes `n = min(approach.lanes, circulating_lanes, 4)` (v0.13; was capped at 2).
- Circulating flow at an entry = PCU of at-grade movements that pass in front of it (clockwise
  circulation, via `geometry.passes_in_front_of`).
- n = 1: `c = 1380 exp(-1.02e-3 v_c)`; n = 2: `c = 1420 exp(-0.85e-3 v_c) + 1350 exp(-0.92e-3 v_c)`.
  Approach capacity is split between movements in proportion to volume.
- Delay `d = 3600/c + 900T[(x-1) + sqrt((x-1)^2 + (3600/c) x/(450T))] + 5 min(x,1)`.
  LOS (s/veh): A <= 10, B <= 15, C <= 25, D <= 35, E <= 50, else F; x > 1 is F.
- Flare, pedestrians and exit blocking are ignored.

### Multilane roundabouts (v0.13)
HCM 6 publishes entry curves only for 1 and 2 entry lanes against 1 and 2 circulating lanes. The model extends them
with three judgement factors, all in `analytic.py` (`roundabout_entry_capacity`) and all neutral for the cases HCM 6 covers:

- **3rd and 4th entry lane.** Each extra lane follows the HCM 6 two-lane *left-lane* curve
  `1350 exp(-0.92e-3 v_c)` times a lane-utilisation factor: 0.90 for the third lane, 0.80 for the fourth
  (`RB_EXTRA_LANE_UTIL`). The inner lanes of a wide entry are used less evenly (they feed the longer movements and
  are fed by fewer vehicles), so they are given less than a full lane. Capacity rises monotonically with every lane
  added, and each added lane adds less than the one before.
- **3rd and 4th circulating lane.** The two-lane curves are written for the total flow `v_c` of two circulating lanes.
  With `n_c >= 3` lanes the flow is spread over more lanes, so the flow an entry lane sees is
  `v_c x min(1, 2 / n_c x 1.15)`. The 1.15 (`RB_CIRC_IMBALANCE`) is an imbalance factor: the lane next to the
  entry carries more than the average, so it is never "all of `v_c` against one lane" and never an even split either.
  For `n_c` = 3 this is 0.77 `v_c`, for 4 it is 0.58 `v_c`; for 1 or 2 circulating lanes the factor is 1.
- **Inscribed diameter.** A large diameter lets the ring be driven faster and the entry angle is easier, so
  capacity gets a mild credit `1 + 0.08 (D - 50) / (110 - 50)`, clamped between `D = 50 m` (no credit; none is
  taken off below it either) and `D = 110 m` (+8 %, the maximum; `RB_DIAMETER_*`). It applies only to the multilane
  extension (3 or more entry or circulating lanes). Within the HCM 6 range (1-2 entry lanes, 1-2 circulating
  lanes) the diameter is still **not used**, so those numbers are exactly the v0.12 ones. The credit is kept small
  and capped because no field data here supports more.

Entry lanes are still limited by the circulating lanes (`min(...)`): a 4-lane entry onto a 2-lane ring uses 2 lanes.

### Roundabout in SUMO (v0.13)
SUMO builds a real ring: one ring node per road at radius `D/2 - n_c w/2` (`w` = mean lane width), joined clockwise
by `n_c`-lane arc edges, and a `<roundabout edges="...">` element so netconvert gives ring traffic priority (entries
yield). Arms end at their ring node; a rotary flyover keeps its deck edge. Entry lanes are spread over the ring lanes;
the outer `min(exit lanes, ring lanes)` ring lanes leave the ring, so an exit diverges without crossing ring traffic.
Ring speed is `sqrt(3 R)` capped at the road speed. SUMO's own gap acceptance is more conservative than HCM's: a
heavily loaded ring saturates earlier in SUMO than in the analytic model, and vehicles that must change several
lanes before their exit make it worse. Treat the SUMO ring as a check on the layout, not a capacity calibration.

### Dropped demand (v0.13)
A movement that has volume (or, in a network, a turn percentage above zero) but no destination, because the road it
would turn onto has no outgoing lanes or no road leaves in that direction, is left out of the results. Both engines
say so in `warnings`, for example "454 veh/h turning left from road W have nowhere to go — road E has no outgoing lanes.
Give road E outgoing lanes or set that turn to 0." In a network the solver spreads the dropped share over the junction's
other turns (the warning says so) and gives the volume as "about N veh/h". The map shows an amber "!" on the junction
chip and an amber note under its results.

## Uncontrolled (crude)
Conflicting flow = 0.5 x sum of PCU of all other approaches' at-grade movements; per-lane
capacity `1200 exp(-1.1e-3 v_c) x lanes`; same unsignalized delay and LOS. This is a judgement
model, not a standard method, and a warning is always emitted. Real uncontrolled Indian junctions
are governed by negotiation and priority-by-size behaviour that this cannot capture.

## Speed limits
- `Approach.speed_kmh` (default 40) is the road's free speed. A speed breaker's delay is `L/v_breaker - L/v_road + 2 s`
  (L = 20 m). Network link travel time is length / the slower of its two arms' limits, and the green-wave plan suggests
  the lowest limit on its route. OSM import reads `maxspeed` (km/h, or mph x 1.609344), defaulting by class
  (motorway 100, trunk 80, primary 60, secondary 50, others 40).

## Free left and grade separation
- `free_left` on an approach (v0.9, no slip road): the left turn may go without waiting for the signal, giving
  way, through the normal junction corner. It is an unsignalised merge into the exit road and does not load the
  signal (nor take lane share).
  - Capacity per kerb lane `c = 1800 exp(-v_conf / 1800)` PCU/h, where `v_conf` is the cycle-averaged PCU/h of the
    other approaches' movements entering the same exit road (through from the cross road plus right turns from the
    opposite road), averaged over parallel destinations by their shares.
  - If the kerb lane is shared with through traffic the capacity is multiplied by `1 - p_block`, with
    `p_block` = (non-left share of the kerb lane's flow) x (red ratio of the through movement). The kerb lane's flow is
    the left flow plus an even `1/lanes` share of the approach's other flow; red ratio = `1 - g/C`. With a roundabout or
    uncontrolled junction there is no red, so no blocking.
  - `kerb_lane_left_only` removes the blocking, and the other movements share `lanes - 1` lanes. Without `free_left`
    it is a dedicated signalised left lane (lane share 1). It needs at least 2 entry lanes, otherwise it is ignored.
  - Delay uses the unsignalized formula with that capacity. Pedestrian conflicts are ignored.
- `grade_separated` movement: 2 lanes x 1800 PCU/h, fixed 5 s delay, and it does not load the
  at-grade junction. Ramp geometry, merging and downstream bottlenecks are ignored.

## Queues and aggregates
- Queue (m) = (v_pcu x d / 3600) x 6.0 m / max(lane_share, 1) (Little's law; average, not 95th percentile).
- Approach: volume-weighted delay, max v/c, sum of movement queues.
- Overall: volume-weighted avg delay; total delay = sum(v x d)/3600 veh-h; throughput = sum min(v, c)
  in veh/h; worst v/c; LOS from avg delay using the control type's table.
- Results are JSON-safe: v/c capped at 9.99 and delay at 3600 s. Approaches with no capacity
  (0 lanes or no green) but demand are reported at those caps with LOS F.

## Limitations
- Planning-level only. It uses a steady-state analysis period `T` (default 15 min) with no
  residual queue carry-over between periods, no spillback, and no interaction between adjacent junctions.
- Defaults come from HCM/IRC; Indian mixed traffic (lane-less two-wheeler filtering, auto-rickshaws,
  mid-block parking, pedestrians, signal non-compliance) deviates substantially. Two-wheelers filter
  through queues, so PCU 0.5 and width-based saturation flow may under- or over-estimate capacity by
  20% or more locally.
- Always calibrate with field counts: measure saturation flow and discharge headways, adjust
  the PCU factors and lane widths until baseline delay and queues look like observation, then compare designs.
- Absolute LOS letters use HCM thresholds designed for car traffic; treat them as relative indicators.

## Networks and coordination (v0.8)
A network is up to 4 junctions (`Network`), each with its own `Scenario`, joined by links. Every junction is
evaluated by the engine above; `imvt/network.py` supplies the volumes and the couplings between junctions.

**Volumes (Option A).** Boundary (unlinked) arms get an entry volume `inflows["J1:N"]` (missing: the junction's
current movement volume on that arm). Every arm has turn percentages `turns["J1:N"]`, normalised over the allowed
movements that have a destination (missing: the current movement shares, else through 60 / left 20 / right 20).
Movement demand = arm arrivals x share. Traffic leaving by a linked arm arrives at the partner arm of the
neighbour; parallel destination roads share it as in the single-junction engine. A Gauss-Jacobi fixed point over the
links (a 2x2 grid has a loop) stops at a change below 0.01 veh/h or after 50 sweeps (then a warning). Conservation:
network entry volume = boundary exit + unserved + arrivals that have no usable movement.

**Capacity capping.** After a pass, a movement's served flow = demand x min(1, capacity/volume) (PCU basis); the
next junction's arrivals use served flows. Up to 10 passes until the served fractions move by less than 0.5%.

**Link length and spillback.** Link length = arm a `length_m` + arm b `length_m`. The queue on a link end is the
downstream junction's approach queue (Little's law figure above). If it exceeds length - 10 m, the upstream
junction's movements into that link lose capacity by `share x (1 - f)`, `f = (length - 10) / queue` (compounding while the
queue persists, floor 0.1), and a warning names the blocked exits. This is a planning approximation: no dynamic queue
build-up, no gridlock modelling. Network totals: delay is volume-weighted over junction passages (a vehicle crossing
three junctions counts three times), throughput is the flow leaving by boundary arms, LOS from the average delay.

**Green wave offsets (`imvt/greenwave.py`).** Common cycle C = largest route cycle (Webster cycle for `auto_timing`
junctions); phase times (green + amber + all-red) of the others are scaled by C / cycle and `auto_timing` is turned
off. With travel time `t_k = D_k / v` (D = cumulative link length, v = km/h / 3.6) and `s_k` = start of the first phase
that serves the through movement from the entry arm, the first junction has offset 0 and
`offset_k = (t_k + s_1 - s_k) mod C`, rounded to whole seconds. Example: 300 m at 30 km/h = 36 s, C = 90 s,
equal phase order: offsets 0, 36, 72. For both directions the integer offsets minimise
`sum wrap(e)^2` over junctions and both directions, `wrap` into [-C/2, C/2).

**Progression factor.** HCM 2000 delay is `d = d1 PF + d2`. For coordinated through movements (green wave enabled,
signal control, an upstream route signal in that direction, same cycle, and offsets within +/- half the green of the
ideal) `PF = (1 - P) fPA / (1 - g/C)` with `P = min(1, Rp g/C)`, arrival type 4: Rp = 1.333, fPA = 1.15 (Exhibits
16-11/16-12); arrival type 3 gives PF = 1. PF is capped at 1 (the raw formula exceeds 1 below g/C of about 0.2).
Examples: g/C 0.5 gives 0.767, 0.4 gives 0.895, 0.3 gives 0.986. The first junction of each direction has no upstream
signal on the route and stays at arrival type 3. Only `d1` is scaled; `d2` is not.
