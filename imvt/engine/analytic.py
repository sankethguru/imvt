"""Closed-form planning-level traffic model (HCM 2000 / HCM 6 / Webster / IRC).

See ``docs/methodology.md`` for the full description, assumptions and limits.
"""

from __future__ import annotations

import math
from collections.abc import Collection
from dataclasses import dataclass, field

from imvt.engine import geometry, lane_changes, signal_conflicts
from imvt.models import (
    DEFAULT_PCU_FACTORS,
    DEFAULT_VEHICLE_MIX,
    Approach,
    ApproachResult,
    Movement,
    MovementResult,
    Placement,
    Results,
    Scenario,
    SignalTiming,
)

# --------------------------------------------------------------------------
# Constants (source in comments)
# --------------------------------------------------------------------------
# IRC:SP:41-1994 width-based saturation flow, PCU/h per metre of lane width.
SAT_FLOW_PER_M = 525.0
# Turn adjustment factors (HCM-style left/right turn adjustments; u-turn is judgement).
TURN_FACTORS = {"through": 1.0, "left": 0.90, "right": 0.85, "u_turn": 0.70}
# v0.12 corner radius -------------------------------------------------------------------------------------------
# The left-turn adjustment follows the kerb radius of the turn (a tight corner slows the turn, a wide one speeds it up).
# The automatic radius keeps the plain 0.90; with explicit radii the factor is 0.90 at the 10 m reference and moves
# 0.004 per metre of radius (mild), kept within 0.82 - 0.96.
CORNER_REF_RADIUS_M = 10.0
LEFT_FACTOR_PER_M = 0.004
LEFT_FACTOR_RANGE = (0.82, 0.96)


def corner_radius_m(a: Approach, b: Approach | None) -> float | None:
    """Kerb radius of the turn from road ``a`` into road ``b``: the average of their radii.

    Automatic counts as 10 m; None when both are automatic.
    """
    ra = a.corner_radius_m
    rb = b.corner_radius_m if b is not None else None
    if ra is None and rb is None:
        return None
    return ((CORNER_REF_RADIUS_M if ra is None else ra) + (CORNER_REF_RADIUS_M if rb is None else rb)) / 2


def left_turn_factor(radius_m: float | None) -> float:
    """HCM-style left-turn saturation factor for a kerb radius in metres (None = automatic = 0.90); monotone."""
    if radius_m is None:
        return TURN_FACTORS["left"]
    lo, hi = LEFT_FACTOR_RANGE
    return min(hi, max(lo, TURN_FACTORS["left"] + LEFT_FACTOR_PER_M * (radius_m - CORNER_REF_RADIUS_M)))


def _turn_factor(turn: str, a: Approach, b: Approach | None) -> float:
    return left_turn_factor(corner_radius_m(a, b)) if turn == "left" else TURN_FACTORS[turn]


# v0.12 end of corner radius
# Start-up lost time per phase, s (HCM 2000 l1 default ~2 s) - effective green = G + Y - this.
STARTUP_LOST_S = 2.0
# HCM 2000 eq. 16-20 incremental delay parameters: k (pre-timed) and I (isolated).
K_INCR = 0.5
I_UPSTREAM = 1.0
# Webster (1958) optimum cycle: C0 = (1.5 L + 5) / (1 - Y). Practical bounds, s.
CYCLE_MIN_S = 40.0
CYCLE_MAX_S = 180.0
WEBSTER_Y_LIMIT = 0.95
MIN_GREEN_S = 7.0
# Grade-separated link: 2 lanes at 1800 PCU/h/lane (HCM freeway-basic style), 5 s delay.
GS_CAPACITY_PER_LANE = 1800.0
GS_LANES = 2
GS_DELAY_S = 5.0
# Free left (v0.9, no slip road): a yield-controlled merge into the exit road through the normal junction corner.
# Capacity per kerb lane c = MERGE_BASE exp(-v_conf / MERGE_V_SCALE), PCU/h (HCM-style gap acceptance, judgement-fitted:
# 1800 PCU/h with no conflicting flow, 66 % of that at 730 PCU/h).
MERGE_BASE_PCU = 1800.0
MERGE_V_SCALE = 1800.0
# HCM 6 (2016) ch.22 roundabout entry capacity, PCU/h: c = A exp(-B v_c).
RB_ONE_LANE = (1380.0, 1.02e-3)
RB_TWO_LANE = ((1420.0, 0.85e-3), (1350.0, 0.92e-3))
RB_MAX_ENTRY_LANES = 4  # v0.13: 3-4 entry lanes (was 2); 1-2 lane results are unchanged
# v0.13 multilane extension (see docs/methodology.md "Multilane roundabouts"). Entry lanes 3 and 4 follow the HCM 6
# two-lane *left-lane* curve times a lane-utilisation factor (inner lanes of a wide entry are used less evenly).
RB_EXTRA_LANE_UTIL = (0.90, 0.80)  # third lane, fourth lane
# With 3-4 circulating lanes the HCM 2-lane curves (v_c = total of two lanes) see the circulating flow spread over
# the lanes: effective v_c = v_c x min(1, 2 / n_c x RB_CIRC_IMBALANCE); the factor > 1 keeps the heavier lane in view.
RB_CIRC_IMBALANCE = 1.15
# Larger inscribed diameter: a mild capacity credit, only for the multilane extension (3+ entry or circulating
# lanes): +RB_DIAMETER_CREDIT_MAX x (D - D_REF) / (D_FULL - D_REF), clamped to [0, RB_DIAMETER_CREDIT_MAX].
RB_DIAMETER_REF_M = 50.0
RB_DIAMETER_FULL_M = 110.0
RB_DIAMETER_CREDIT_MAX = 0.08
# Crude uncontrolled model: per-lane capacity 1200 exp(-1.1e-3 v_c), v_c = 0.5 x other approaches.
UNC_BASE = 1200.0
UNC_B = 1.1e-3
UNC_CONFLICT_FRACTION = 0.5
# HCM 2000 control delay (unsignalized) uses 450T in the sqrt term and +5 s deceleration.
UNSIG_DECEL_S = 5.0
# HCM LOS delay thresholds (s/veh): upper bound for A..E.
LOS_SIGNAL = (10.0, 20.0, 35.0, 55.0, 80.0)
LOS_UNSIG = (10.0, 15.0, 25.0, 35.0, 50.0)
# Queue storage per PCU (m), Little's law approximation.
QUEUE_M_PER_VEH = 6.0
# --- built objects (v0.7) ---
# HCM 2000 / HCM 6 bus-blockage: f_bb = (N - 14.4 N_B / 3600) / N, N_B stops per hour (capped at 250), f_bb >= 0.05.
OBJECT_NEAR_M = 75.0  # a stop this close to the stop line affects the lane group
BUS_CLEAR_S = 14.4
BUS_MAX_PER_H = 250.0
BB_MIN = 0.05
BAY_FRICTION = 0.02  # merge friction of a bay: capacity x (1 - 0.02)
CLOSURE_NEAR_M = 60.0  # a closure overlapping the 60 m before the stop line removes lanes at the stop line
CLOSURE_LANE_CAP = 1900.0  # PCU/h per open lane through an upstream bottleneck
BREAKER_LENGTH_M = 20.0
BREAKER_PENALTY_S = 2.0  # deceleration + acceleration
FREE_SPEED_KMH = 50.0  # free-flow speed used when no road speed is given (the pre-v0.9 SUMO arm speed 13.9 m/s)
FREE_SPEED_MS = FREE_SPEED_KMH / 3.6
# --- coordination (v0.8) ---
# HCM 2000 Exhibit 16-11 platoon ratio Rp and Exhibit 16-12 progression adjustment fPA (arrival types 3 and 4).
ARRIVAL_TYPES = {3: (1.0, 1.0), 4: (1.333, 1.15)}  # arrival type -> (Rp, fPA)
# JSON-safe caps.
VC_CAP = 9.99
DELAY_CAP_S = 3600.0


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def _los(delay: float, x: float, table: tuple[float, ...]) -> str:
    if x > 1.0:
        return "F"
    for letter, limit in zip("ABCDE", table, strict=True):
        if delay <= limit:
            return letter
    return "F"


def roundabout_entry_capacity(
    entry_lanes: int, circ_lanes: int, v_c_pcu: float, diameter_m: float = 40.0
) -> tuple[float, int]:
    """Entry capacity (PCU/h) of one roundabout entry and the number of entry lanes used.

    ``v_c_pcu`` is the total circulating flow in front of the entry. The lanes used are
    ``min(entry_lanes, circ_lanes, RB_MAX_ENTRY_LANES)``. One and two lanes with at most two circulating lanes give
    the HCM 6 figures exactly (and no diameter credit). See docs/methodology.md.
    """
    n = min(entry_lanes, circ_lanes, RB_MAX_ENTRY_LANES)
    if n <= 0:
        return 0.0, 0
    multilane = n >= 3 or circ_lanes >= 3
    v_eff = v_c_pcu * min(1.0, 2.0 / circ_lanes * RB_CIRC_IMBALANCE) if circ_lanes >= 3 else v_c_pcu
    if n == 1:
        cap = RB_ONE_LANE[0] * math.exp(-RB_ONE_LANE[1] * v_eff)
    else:
        cap = sum(a * math.exp(-b * v_eff) for a, b in RB_TWO_LANE)
        a3, b3 = RB_TWO_LANE[1]
        for util in RB_EXTRA_LANE_UTIL[: n - 2]:
            cap += util * a3 * math.exp(-b3 * v_eff)
    if multilane:
        frac = (diameter_m - RB_DIAMETER_REF_M) / (RB_DIAMETER_FULL_M - RB_DIAMETER_REF_M)
        cap *= 1.0 + RB_DIAMETER_CREDIT_MAX * max(0.0, min(1.0, frac))
    return cap, n


_TURN_WORDS = {
    "left": "turning left",
    "right": "turning right",
    "through": "going straight on",
    "u_turn": "making a U-turn",
}
_NEAR_GAP_DEG = 120.0  # a road with no outgoing lanes this close to the turn's direction is blamed


def dropped_demand_reason(scenario: Scenario, from_id: str, turn: str) -> str:
    """Why a movement has no destination: the nearest road in the turn's direction has no outgoing lanes, or no road
    leaves that way."""
    origin = next(a for a in scenario.approaches if a.id == from_id)
    if turn == "u_turn":
        return f"road {from_id} has no outgoing lanes"
    target = (origin.bearing_deg + geometry._TURN_OFFSET[turn]) % 360.0  # type: ignore[index]
    shut = [
        (geometry.angular_difference(a.bearing_deg, target), a.id)
        for a in scenario.approaches
        if a.id != from_id and a.exit_lanes == 0
    ]
    if shut:
        gap, rid = min(shut)
        if gap <= _NEAR_GAP_DEG:
            return f"road {rid} has no outgoing lanes"
    return "no road leaves in that direction"


def dropped_demand_message(scenario: Scenario, from_id: str, turn: str, vph: float, *, approx: bool = False) -> str:
    """The user-facing warning for ``vph`` veh/h that a movement cannot place anywhere."""
    reason = dropped_demand_reason(scenario, from_id, turn)
    fix = (
        f"Give {reason.split(' has no')[0]} outgoing lanes or set that turn to 0."
        if reason.startswith("road ") and " has no outgoing lanes" in reason
        else "Add a road in that direction or set that turn to 0."
    )
    n = f"{'about ' if approx else ''}{vph:.0f}"
    return f"{n} veh/h {_TURN_WORDS.get(turn, turn)} from road {from_id} have nowhere to go — {reason}. {fix}"


def _unsig_delay(x: float, c: float, t_h: float) -> float:
    """HCM unsignalized control delay (s/veh) as given in SPEC."""
    t = 3600.0 / c
    return (
        t
        + 900.0 * t_h * ((x - 1.0) + math.sqrt((x - 1.0) ** 2 + t * x / (450.0 * t_h)))
        + UNSIG_DECEL_S * min(x, 1.0)
    )


def _finite(v: float, cap: float) -> float:
    if math.isnan(v):
        return cap
    return max(0.0, min(v, cap))


@dataclass
class _Mov:
    from_id: str
    turn: str
    to_id: str
    approach: Approach
    v_veh: float
    v_pcu: float
    kind: str  # "main" | "free" | "gs"
    f_turn: float
    sat: float
    lane_share: float = 0.0
    f_obj: float = 1.0  # capacity factor from built objects (bus stops, exit closures)
    extra_delay: float = 0.0  # s/veh added by speed breakers
    c: float = 0.0
    x: float = 0.0
    delay: float = 0.0
    queue: float = 0.0
    los: str = "A"
    extra: dict = field(default_factory=dict)
    dests: list[tuple[str, float]] = field(default_factory=list)  # every destination road with its share
    cap_scale: float = 1.0  # capacity factor from the network layer (spillback from a blocked link)
    pf: float = 1.0  # HCM progression factor applied to the uniform delay (coordinated through movements)
    bus_c: float | None = None  # compliance of this approach's bus lane (None = no active bus lane)
    bus_pcu: float = 0.0  # PCU/h of buses; with an active bus lane ``v_pcu`` is the non-bus flow only
    lc_ratio: float = 1.0  # v0.11 lane changes: share of the demand that a narrower section upstream lets through


def _build(scenario: Scenario) -> tuple[list[_Mov], list[str]]:
    pcu = scenario.mean_pcu_per_vehicle()
    appr = {a.id: a for a in scenario.approaches}
    movs: list[_Mov] = []
    warnings: list[str] = []
    barrier_roads = {o.road for o in scenario.objects if o.type == "median_barrier"}
    for m in scenario.movements:
        if not m.allowed:
            continue
        dests = geometry.destinations(scenario, m.from_approach, m.turn)
        if barrier_roads and dests:
            dests = _apply_median_barriers(m, dests, barrier_roads, warnings)
            if not dests:
                continue
        dest = dests[0][0] if dests else None
        if dest is None:
            if m.volume_vph > 0:
                warnings.append(dropped_demand_message(scenario, m.from_approach, m.turn, m.volume_vph))
            continue
        a = appr[m.from_approach]
        if geometry.is_grade_separated(scenario, m):
            kind = "gs"
        elif a.free_left and m.turn == "left":
            kind = "free"
        else:
            kind = "main"
        movs.append(
            _Mov(
                from_id=m.from_approach,
                turn=m.turn,
                to_id=dest,
                approach=a,
                v_veh=m.volume_vph,
                v_pcu=m.volume_vph * pcu,
                kind=kind,
                # v0.12 corner radius: the left-turn factor follows the kerb radius
                f_turn=_turn_factor(m.turn, a, appr.get(dest)),
                sat=SAT_FLOW_PER_M * a.lane_width_m,
                dests=dests,
            )
        )
    _setup_bus_lanes(scenario, movs, warnings)
    _share_lanes(movs)
    return movs, warnings


# --------------------------------------------------------------------------
# bus lanes (v0.10): a buses-only kerbside entry lane on part or all of a road, same signals as everyone
# --------------------------------------------------------------------------
def bus_mix(scenario: Scenario) -> tuple[float, float]:
    """(share of buses in the vehicle mix, PCU of one bus)."""
    mix = scenario.vehicle_mix or DEFAULT_VEHICLE_MIX
    return mix.get("bus", 0.0), scenario.pcu_factors.get("bus", DEFAULT_PCU_FACTORS["bus"])


def bus_lane_active(scenario: Scenario, a: Approach) -> bool:
    """A bus lane only changes the model at signalised junctions, on roads that keep at least one other lane."""
    return a.bus_lane is not None and a.lanes >= 2 and scenario.control.type == "signal" and not a.kerb_lane_left_only


def bus_stretch(a: Approach) -> tuple[float, float]:
    """(far end, near end) of the bus lane, metres from the stop line (the far end is the road length if whole)."""
    bl = a.bus_lane
    assert bl is not None
    far = a.length_m if bl.start_m is None else min(bl.start_m, a.length_m)
    far = min(far, lane_changes.bus_lane_limit_m(a))  # v0.11: the bus lane only exists where two or more lanes do
    return far, min(bl.end_m, far)


def _setup_bus_lanes(scenario: Scenario, movs: list[_Mov], warnings: list[str]) -> None:
    share, pcu_bus = bus_mix(scenario)
    for mv in movs:
        a = mv.approach
        if mv.kind == "main" and bus_lane_active(scenario, a):
            assert a.bus_lane is not None
            mv.bus_c = a.bus_lane.compliance
            mv.bus_pcu = mv.v_veh * share * pcu_bus
            mv.v_pcu = max(0.0, mv.v_pcu - mv.bus_pcu)


def _bus_label(a: Approach) -> str:
    return a.name if a.name else f"Road {a.id}"


def _lanes_text(n: float) -> str:
    return f"{n:.1f}".rstrip("0").rstrip(".")


def _bus_lane_notes(scenario: Scenario, movs: list[_Mov]) -> list[str]:
    notes: list[str] = []
    done: set[str] = set()
    for a in scenario.approaches:
        if a.bus_lane is None:
            continue
        if scenario.control.type != "signal":
            notes.append(f"{_bus_label(a)}: bus lanes are modelled at signalised junctions only; ignored here")
            continue
        if a.lanes < 2 or a.id in done:
            continue
        if a.kerb_lane_left_only:
            notes.append(f"{_bus_label(a)}: the kerbside lane is reserved for left turns, so the bus lane is ignored")
            continue
        done.add(a.id)
        far, near = bus_stretch(a)
        mv = next((m for m in movs if m.from_id == a.id and m.bus_c is not None), None)
        lanes_gen = a.lanes - a.bus_lane.compliance
        if mv is not None:
            lanes_gen = float(mv.extra.get("lanes_gen", lanes_gen))
        text = f"{_bus_label(a)}: bus lane over {far - near:.0f} m"
        if a.bus_lane.start_m is not None:
            text += f" ({near:.0f}-{far:.0f} m before the junction)"
        plural = "" if abs(lanes_gen - 1) < 1e-9 else "s"
        text += f" \u2014 other traffic has {_lanes_text(lanes_gen)} lane{plural} there"
        if a.bus_lane.compliance < 1:
            text += f" (about {round((1 - a.bus_lane.compliance) * 100)}% of other vehicles use the bus lane anyway)"
        notes.append(text)
    return notes


def _eval_bus_groups(
    scenario: Scenario, movs: list[_Mov], eff: list[float], cycle: float, t_h: float
) -> None:
    """Bus lane group of each bus-laned approach: one lane, the bus flow plus the non-compliant vehicles that use it,
    through the shared signal. One lane group (HCM): v/c from the group flow and the flow-weighted lane capacity,
    one delay for all its vehicles. Writes ``extra['bus_delay']`` on each of the approach's main movements."""
    roads: dict[str, list[_Mov]] = {}
    for mv in movs:
        if mv.kind == "main" and mv.bus_c is not None:
            roads.setdefault(mv.from_id, []).append(mv)
    for items in roads.values():
        c = items[0].bus_c or 0.0
        flows = [m.bus_pcu + (1.0 - c) * m.v_pcu / max(0.1, float(m.extra.get("lanes_gen", 1.0))) for m in items]
        total = sum(flows)
        nb = float(items[0].extra.get("bus_stops_h", 0.0))
        f_bb = bus_blockage_factor(1, nb) if nb > 0 else 1.0
        if cycle <= 0 or total <= 0:
            for m in items:
                m.extra["bus_delay"] = DELAY_CAP_S if m.bus_pcu > 0 and cycle <= 0 else 0.0
            continue
        # flow-weighted lane capacity (PCU/h) and green ratio of the lane group
        cap = gc = 0.0
        for m, f in zip(items, flows, strict=True):
            g = sum(eff[i] for i in _phase_indices(scenario, m))
            cap += f / total * m.sat * f_bb * m.f_turn * g / cycle * m.cap_scale
            gc += f / total * g / cycle
        if cap <= 1e-9 or gc <= 0:
            for m in items:
                m.extra["bus_delay"] = DELAY_CAP_S if m.bus_pcu > 0 else 0.0
            continue
        x = total / cap
        d1 = 0.5 * cycle * (1 - gc) ** 2 / max(1e-9, 1 - min(1.0, x) * gc)
        d2 = 900.0 * t_h * ((x - 1) + math.sqrt((x - 1) ** 2 + 8 * K_INCR * I_UPSTREAM * x / (cap * t_h)))
        for m in items:
            m.extra["bus_delay"] = d1 + d2
            m.extra["bus_x"] = x


def kerb_left_only(a: Approach) -> bool:
    """The kerbside entry lane is reserved for left turns (needs at least two entry lanes, else it is ignored)."""
    return a.kerb_lane_left_only and a.lanes >= 2


def _share_lanes(movs: list[_Mov]) -> None:
    """Lane sharing among the at-grade movements of each approach (uses ``mv.approach.lanes``).

    With ``kerb_lane_left_only`` the kerbside lane is the left turn's own lane (lane share 1) and the other
    movements share the remaining ``lanes - 1`` lanes.
    """
    groups: dict[str, list[_Mov]] = {}
    for mv in movs:
        if mv.kind == "main":
            groups.setdefault(mv.from_id, []).append(mv)
    for items in groups.values():
        lanes = items[0].approach.lanes
        if kerb_left_only(items[0].approach):
            for i in items:
                if i.turn == "left":
                    i.lane_share = 1.0
            items = [i for i in items if i.turn != "left"]
            lanes -= 1
            if not items:
                continue
        c = items[0].bus_c
        if c is not None and lanes >= 2:
            lanes -= c  # the bus lane takes the kerbside lane from the vehicles that keep out of it
        for i in items:
            i.extra["lanes_gen"] = lanes
        total = sum(i.v_pcu for i in items)
        for i in items:
            # zero-volume movements get an equal share purely for informational capacity
            i.lane_share = lanes * (i.v_pcu / total) if total > 0 else lanes / len(items)


def _apply_median_barriers(
    m: Movement, dests: list[tuple[str, float]], roads: set[str], warnings: list[str]
) -> list[tuple[str, float]]:
    """Drop the destinations a median barrier blocks: right turns and U-turns from a barrier road,
    and right turns into one (across the median). Returns the remaining shares (renormalised)."""
    name = f"{m.from_approach}:{m.turn}"
    if m.turn in ("right", "u_turn") and m.from_approach in roads:
        warnings.append(f"movement {name} blocked by median barrier on {m.from_approach}")
        return []
    if m.turn != "right":
        return dests
    kept = [(d, sh) for d, sh in dests if d not in roads]
    if len(kept) == len(dests):
        return dests
    blocked = sorted({d for d, _ in dests if d in roads})
    if not kept:
        warnings.append(f"movement {name} blocked by median barrier on {', '.join(blocked)}")
        return []
    warnings.append(
        f"movement {name} partly blocked by median barrier on {', '.join(blocked)}; its traffic uses the other roads"
    )
    total = sum(sh for _, sh in kept)
    return [(d, sh / total) for d, sh in kept]


def ban_notes(scenario: Scenario) -> list[str]:
    """Plain sentences for median barriers (the bans themselves are applied in ``_build``)."""
    return [
        f"Median barrier on {o.road} blocks right turns and U-turns from {o.road} and right turns into {o.road}"
        for o in scenario.objects
        if o.type == "median_barrier"
    ]


def _approach_totals(movs: list[_Mov]) -> dict[str, float]:
    tot: dict[str, float] = {}
    for mv in movs:
        if mv.kind == "main":
            tot[mv.from_id] = tot.get(mv.from_id, 0.0) + mv.v_pcu
    return tot


def _phase_indices(scenario: Scenario, mv: _Mov) -> list[int]:
    return [
        i
        for i, p in enumerate(scenario.control.phases)
        if any(r.from_approach == mv.from_id and r.turn == mv.turn for r in p.movements)
    ]


def _webster(
    scenario: Scenario, movs: list[_Mov], warnings: list[str]
) -> tuple[float, list[float]]:
    ctl = scenario.control
    if not ctl.phases:
        raise ValueError("signal control has no phases")
    n = len(ctl.phases)
    lost = [STARTUP_LOST_S + ctl.all_red_s] * n
    big_l = sum(lost)
    y = [0.0] * n
    for mv in movs:
        if mv.kind != "main" or mv.v_pcu <= 0 or mv.lane_share <= 0:
            continue
        ratio = mv.v_pcu / (mv.sat * mv.f_turn * mv.lane_share)
        for i in _phase_indices(scenario, mv):
            y[i] = max(y[i], ratio)
    big_y = sum(y)
    if big_y >= WEBSTER_Y_LIMIT:
        cycle = CYCLE_MAX_S
        warnings.append(
            f"critical flow ratio sum Y={big_y:.2f} >= {WEBSTER_Y_LIMIT}: junction is at or over "
            f"capacity; cycle set to {CYCLE_MAX_S:.0f} s"
        )
    else:
        cycle = min(CYCLE_MAX_S, max(CYCLE_MIN_S, (1.5 * big_l + 5.0) / (1.0 - big_y)))
    # distribute effective green ∝ y with a minimum (water-filling)
    g_min = MIN_GREEN_S + ctl.amber_s - STARTUP_LOST_S
    total_eff = cycle - big_l
    eff = [0.0] * n
    free = set(range(n))
    fixed_total = 0.0
    while free:
        weights = {i: (y[i] if big_y > 0 else 1.0) for i in free}
        wsum = sum(weights.values())
        remaining = total_eff - fixed_total
        if wsum <= 0:
            weights = {i: 1.0 for i in free}
            wsum = float(len(free))
        low = [i for i in free if remaining * weights[i] / wsum < g_min]
        if not low:
            for i in free:
                eff[i] = remaining * weights[i] / wsum
            break
        for i in low:
            eff[i] = g_min
            fixed_total += g_min
            free.discard(i)
    greens = [e + STARTUP_LOST_S - ctl.amber_s for e in eff]
    return cycle, greens


def webster_timing(scenario: Scenario) -> SignalTiming:
    """Webster optimum cycle and green split for the scenario's phases."""
    if scenario.control.type != "signal":
        raise ValueError("webster_timing requires signal control")
    movs, warnings = _build(scenario)
    _apply_objects(scenario, movs, warnings)
    _, greens = _webster(scenario, movs, warnings)
    ctl = scenario.control
    cycle = sum(g + ctl.amber_s + ctl.all_red_s for g in greens)
    return SignalTiming(cycle_s=cycle, greens_s=greens)


# --------------------------------------------------------------------------
# built objects
# --------------------------------------------------------------------------
def bus_blockage_factor(lanes: int, stops_per_h: float) -> float:
    """HCM bus-blockage factor f_bb = (N - 14.4 N_B / 3600) / N (N_B capped at 250/h, f_bb >= 0.05)."""
    n = max(1, lanes)
    n_b = min(max(0.0, stops_per_h), BUS_MAX_PER_H)
    return max(BB_MIN, (n - BUS_CLEAR_S * n_b / 3600.0) / n)


def stopping_per_hour(scenario: Scenario, obj, vol_veh: float) -> float:
    """Vehicles per hour that stop at a bus stop: sum over classes of (class flow x stop share).

    The bus flow is ``obj.buses_per_hour`` when set, otherwise the share of buses in the road's volume.
    """
    mix = scenario.vehicle_mix or DEFAULT_VEHICLE_MIX
    total = 0.0
    for cls, share in obj.stop_share.items():
        rate = obj.buses_per_hour if (cls == "bus" and obj.buses_per_hour is not None) else vol_veh * mix.get(cls, 0.0)
        total += rate * share
    return total


def breaker_delay_s(speed_kmh: float, road_kmh: float = FREE_SPEED_KMH) -> float:
    """Delay of one vehicle over a speed breaker: L/v_breaker - L/v_road plus a 2 s decel/accel penalty.

    ``road_kmh`` is the road's speed limit (``Approach.speed_kmh``); a breaker no slower than the road costs nothing.
    """
    v_b = speed_kmh / 3.6
    v_free = road_kmh / 3.6
    if v_b >= v_free:
        return 0.0
    return BREAKER_LENGTH_M / v_b - BREAKER_LENGTH_M / v_free + BREAKER_PENALTY_S


def _share_into(mv: _Mov, road: str) -> float:
    return sum(sh for d, sh in mv.dests if d == road)


def _apply_objects(scenario: Scenario, movs: list[_Mov], warnings: list[str]) -> list[str]:
    """Apply bus stops, barricades and speed breakers to the built movements; return plain-language notes."""
    notes: list[str] = []
    appr = {a.id: a for a in scenario.approaches}
    objs = scenario.objects
    # ---- lane closures ----
    near: dict[str, set[int]] = {}
    far: dict[str, list[tuple[object, set[int]]]] = {}
    exit_closed: dict[str, set[int]] = {}
    for o in objs:
        if o.type != "barricade":
            continue
        a = appr[o.road]
        n = a.lanes if o.side == "entry" else a.exit_lanes
        closed = {i for i in (o.lanes or [0]) if 0 <= i < n}
        if not closed:
            continue
        if o.side == "entry":
            if o.s_m < CLOSURE_NEAR_M:
                near.setdefault(o.road, set()).update(closed)
            else:
                far.setdefault(o.road, []).append((o, closed))
        elif o.s_m < CLOSURE_NEAR_M:
            exit_closed.setdefault(o.road, set()).update(closed)
    for road, closed in near.items():
        a = appr[road]
        eff = max(0, a.lanes - len(closed))
        for mv in movs:
            if mv.from_id == road:
                mv.approach = a.model_copy(update={"lanes": eff})
        notes.append(
            f"Barricade on {road} closes {len(closed)} of {a.lanes} lanes within {CLOSURE_NEAR_M:.0f} m of the "
            f"stop line, leaving {eff} entry lane{'s' if eff != 1 else ''}"
        )
        if eff == 0:
            warnings.append(f"barricade on {road} closes every entry lane")
    if near:
        _share_lanes(movs)
    for road, closed in exit_closed.items():
        a = appr[road]
        f = (a.exit_lanes - len(closed)) / a.exit_lanes
        for mv in movs:
            sh = _share_into(mv, road)
            if sh > 0 and mv.kind != "gs":
                fm = 1.0 - sh * (1.0 - f)
                mv.sat *= fm
                mv.f_obj *= fm
        notes.append(
            f"Barricade on exit {road} closes {len(closed)} of {a.exit_lanes} lanes near the junction and cuts "
            f"the capacity of movements into {road} by {round((1 - f) * 100)}%"
        )
    for road, items in far.items():
        a = appr[road]
        closed_all = near.get(road, set()) | set().union(*(c for _, c in items))
        open_lanes = max(0, a.lanes - len(closed_all))
        cap = open_lanes * CLOSURE_LANE_CAP
        mvs = [m for m in movs if m.from_id == road and m.kind != "gs"]
        demand = sum(m.v_pcu for m in mvs)
        o0 = items[0][0]
        if demand > cap:
            k = cap / demand if demand > 0 else 0.0
            for m in mvs:
                m.v_veh *= k
                m.v_pcu *= k
            warnings.append(
                f"bottleneck: barricade on {road} ({o0.s_m:.0f} m upstream) leaves {open_lanes} lane(s) "  # type: ignore[attr-defined]
                f"= {cap:.0f} PCU/h but demand is {demand:.0f} PCU/h; throughput capped to {cap:.0f} PCU/h"
            )
            notes.append(
                f"Barricade on {road} ({o0.s_m:.0f} m upstream) is a bottleneck: it passes {cap:.0f} of "  # type: ignore[attr-defined]
                f"{demand:.0f} PCU/h, so the flow reaching the junction is capped"
            )
        else:
            notes.append(
                f"Barricade on {road} ({o0.s_m:.0f} m upstream) leaves {open_lanes} lane(s) "  # type: ignore[attr-defined]
                f"({cap:.0f} PCU/h), enough for the {demand:.0f} PCU/h demand"
            )
    # ---- bus stops ----
    for o in objs:
        if o.type != "bus_stop":
            continue
        a = appr[o.road]
        kind = "Kerbside bus stop" if o.stop_kind == "kerbside" else "Bus bay"
        if o.s_m > OBJECT_NEAR_M:
            notes.append(
                f"{kind} on {o.road} ({o.s_m:.0f} m out) is more than {OBJECT_NEAR_M:.0f} m from the stop line: "
                "no capacity effect"
            )
            continue
        if o.side == "entry":
            mvs = [m for m in movs if m.from_id == o.road and m.kind == "main"]
            if not mvs:
                continue
            if mvs[0].bus_c is not None:
                far, near = bus_stretch(a)
                if near <= o.s_m <= far:
                    share, _ = bus_mix(scenario)
                    vol_all = sum(m.v_veh for m in movs if m.from_id == o.road and m.kind != "gs")
                    rate = o.buses_per_hour if o.buses_per_hour is not None else vol_all * share
                    nb = rate * o.stop_share.get("bus", 1.0)
                    for m in mvs:
                        m.extra["bus_stops_h"] = float(m.extra.get("bus_stops_h", 0.0)) + nb
                    notes.append(
                        f"{kind} on {o.road} ({o.s_m:.0f} m from the stop line) is inside the bus lane: "
                        "it no longer blocks other traffic"
                    )
                    continue
            n_lanes = mvs[0].approach.lanes
            vol = sum(m.v_veh for m in movs if m.from_id == o.road and m.kind != "gs")
            weights = {id(m): 1.0 for m in mvs}
        else:
            n_lanes = max(0, a.exit_lanes - len(exit_closed.get(o.road, ())))
            vol = sum(m.v_veh * _share_into(m, o.road) for m in movs if m.kind != "gs")
            weights = {id(m): _share_into(m, o.road) for m in movs if m.kind == "main"}
        if o.stop_kind == "kerbside":
            f = bus_blockage_factor(n_lanes, stopping_per_hour(scenario, o, vol))
        else:
            f = 1.0 - BAY_FRICTION
        for m in movs:
            w = weights.get(id(m), 0.0)
            if w > 0:
                fm = 1.0 - w * (1.0 - f)
                m.sat *= fm
                m.f_obj *= fm
        pct = round((1.0 - f) * 100)
        if o.side == "entry":
            where = f"{o.s_m:.0f} m from the stop line"
            what = f"{o.road}'s capacity"
        else:
            where = f"{o.s_m:.0f} m past the junction"
            what = f"the capacity of movements into {o.road}"
        verb = "reduces" if o.stop_kind == "kerbside" else "adds merge friction that reduces"
        notes.append(f"{kind} on {o.road} ({where}) {verb} {what} by {pct}%")
    # ---- speed breakers ----
    for o in objs:
        if o.type != "speed_breaker":
            continue
        road_kmh = appr[o.road].speed_kmh
        d = breaker_delay_s(o.speed_kmh, road_kmh)
        for m in movs:
            if o.side == "entry":
                w = 1.0 if m.from_id == o.road else 0.0
            else:
                w = _share_into(m, o.road)
            m.extra_delay += d * w
        notes.append(
            f"Speed breaker on {o.road} ({o.speed_kmh:.0f} km/h on a {road_kmh:.0f} km/h road) "
            f"adds about {d:.1f} s of delay per vehicle"
        )
    notes += _apply_lane_dividers(scenario, movs)
    return notes


# --------------------------------------------------------------------------
# free left (v0.9): an unsignalised merge through the normal corner
# --------------------------------------------------------------------------
def merge_capacity(v_conf_pcu: float) -> float:
    """Merge capacity of one kerb lane into an exit road: c = 1800 exp(-v_conf / 1800), PCU/h."""
    return MERGE_BASE_PCU * math.exp(-max(0.0, v_conf_pcu) / MERGE_V_SCALE)


def _conflict_flow(mv: _Mov, movs: list[_Mov], to_id: str) -> float:
    """PCU/h of the other approaches' movements entering exit road ``to_id`` (through from the cross road on the
    far side plus right turns from the opposite road, and anything else that lands there), cycle-averaged."""
    return sum(
        o.v_pcu * _share_into(o, to_id) for o in movs if o.from_id != mv.from_id and o.kind != "gs"
    )


def _kerb_block_probability(mv: _Mov, movs: list[_Mov]) -> tuple[float, float, float]:
    """(p_block, non-left share of the kerb lane's flow, red ratio of the through movement).

    The kerb lane carries the free left flow plus its even share (1 / lanes) of the other movements' flow;
    a stopped through vehicle in it blocks the left turn for the red part of the cycle.
    """
    a = mv.approach
    others = [o for o in movs if o.from_id == mv.from_id and o.kind == "main"]
    v_n = sum(o.v_pcu for o in others)
    if kerb_left_only(a) or not others or v_n <= 0 or a.lanes <= 0:
        return 0.0, 0.0, 0.0
    kerb_other = v_n / a.lanes
    share = kerb_other / (mv.v_pcu + kerb_other)
    thr = next((o for o in others if o.turn == "through"), None)
    if thr is not None:
        red = float(thr.extra.get("red", 0.0))
    else:
        red = sum(o.v_pcu * float(o.extra.get("red", 0.0)) for o in others) / v_n
    red = min(1.0, max(0.0, red))
    return share * red, share, red


def _eval_free_left(mv: _Mov, movs: list[_Mov], t_h: float) -> None:
    """Capacity, v/c and delay of a free left turn (``kind == "free"``): merge capacity x (1 - p_block).

    c = sum over destinations (share x 1800 exp(-v_conf / 1800)) x (1 - p_block), one kerb lane. p_block =
    (non-left share of the kerb lane's flow) x (red ratio of the through movement); zero when
    ``kerb_lane_left_only`` or when the control has no red (roundabout, uncontrolled).
    """
    v_conf = 0.0
    c_merge = 0.0
    for to_id, sh in mv.dests:
        v = _conflict_flow(mv, movs, to_id)
        v_conf += sh * v
        c_merge += sh * merge_capacity(v)
    p_block, share, red = _kerb_block_probability(mv, movs)
    mv.c = c_merge * (1.0 - p_block) * mv.cap_scale * mv.f_obj if mv.approach.lanes > 0 else 0.0
    mv.lane_share = 1.0
    mv.extra.update(v_conf=v_conf, c_merge=c_merge, p_block=p_block, kerb_share=share, red=red)
    if mv.v_veh <= 0:
        mv.x, mv.delay = 0.0, 0.0
    elif mv.c <= 1e-9:
        mv.x, mv.delay = math.inf, DELAY_CAP_S
    else:
        mv.x = mv.v_pcu / mv.c
        mv.delay = _unsig_delay(mv.x, mv.c, t_h)


def _free_left_notes(scenario: Scenario, movs: list[_Mov]) -> list[str]:
    """Plain-language notes for free left turns and left-only kerb lanes (read from ``_eval_free_left``'s figures)."""
    notes: list[str] = []
    for a in scenario.approaches:
        if a.kerb_lane_left_only and a.lanes < 2:
            notes.append(f"Kerbside lane on {a.id} is marked left only but the road has {a.lanes} entry lane: ignored")
    free_roads = set()
    for mv in movs:
        if mv.kind != "free":
            continue
        free_roads.add(mv.from_id)
        if mv.v_veh <= 0:
            continue
        a = mv.approach
        dest = " / ".join(d for d, _ in mv.dests)
        notes.append(
            f"Free left on {a.id} gives way to {mv.extra['v_conf']:.0f} PCU/h entering {dest}: merge capacity "
            f"{mv.extra['c_merge']:.0f} PCU/h per kerb lane"
        )
        if kerb_left_only(a):
            notes.append(
                f"Free left on {a.id} has its own kerbside lane (left turns only), so through traffic cannot block it"
            )
        elif mv.extra["p_block"] >= 0.005:
            notes.append(
                f"Free left on {a.id} is blocked by through traffic in the kerbside lane about "
                f"{round(mv.extra['p_block'] * 100)}% of the time"
            )
    for a in scenario.approaches:
        if kerb_left_only(a) and a.id not in free_roads:
            n = a.lanes - 1
            notes.append(
                f"Kerbside lane on {a.id} is reserved for left turns (signalised): other movements share the "
                f"remaining {n} entry lane{'s' if n != 1 else ''}"
            )
    return notes


# --------------------------------------------------------------------------
# progression (HCM 2000: d = d1 PF + d2)
# --------------------------------------------------------------------------
def progression_factor(gc: float, arrival_type: int = 4) -> float:
    """HCM 2000 progression factor PF = (1 - P) fPA / (1 - g/C), with P = min(1, Rp g/C).

    Arrival type 3 (random) gives exactly 1. Arrival type 4 (favourable progression, a green wave) uses
    Rp = 1.333 and fPA = 1.15 (Exhibits 16-11 and 16-12). The result is capped at 1: coordination never makes
    the uniform delay worse than random arrivals (at g/C < about 0.2 the raw formula exceeds 1).
    """
    rp, fpa = ARRIVAL_TYPES[arrival_type]
    gc = min(max(gc, 0.0), 0.999)
    p = min(1.0, rp * gc)
    return min(1.0, (1.0 - p) * fpa / (1.0 - gc))


# --------------------------------------------------------------------------
# evaluate
# --------------------------------------------------------------------------
def evaluate(
    scenario: Scenario,
    *,
    progression: Collection[tuple[str, str]] | None = None,
    cap_scale: dict[tuple[str, str], float] | None = None,
    inflow_cap: dict[str, float] | None = None,
    ramp_kind: str | None = None,
) -> Results:
    """Evaluate one junction.

    ``ramp_kind``: "merge" / "split" for a merge / split point (v0.18.1): it is not a junction box, so the movements
    are rated by merge / diverge capacity (host + ramp flows against the downstream lanes) instead of by give-way
    gap acceptance.

    The keyword arguments are used by the network layer (``imvt/network.py``); leave them out for a single junction.
    ``progression``: (from_approach, turn) movements whose arrivals are platooned by an upstream signal (arrival
    type 4, signal control only). ``cap_scale``: (from_approach, turn) -> factor on that movement's capacity.
    ``inflow_cap``: approach id -> PCU/h that the link feeding that approach can carry (narrower than the approach).
    """
    ctl = scenario.control
    t_h = scenario.analysis_period_h
    movs, warnings = _build(scenario)
    notes = ban_notes(scenario) + _apply_objects(scenario, movs, warnings)
    for mv in movs:
        mv.cap_scale = max(0.0, (cap_scale or {}).get((mv.from_id, mv.turn), 1.0))
    notes += _apply_lane_changes(scenario, movs, inflow_cap)
    totals = _approach_totals(movs)
    table = LOS_SIGNAL if ctl.type == "signal" else LOS_UNSIG
    timing: SignalTiming | None = None

    # ---- grade separated (independent of control) ----
    for mv in movs:
        if mv.kind == "gs":
            mv.c = GS_CAPACITY_PER_LANE * GS_LANES * mv.cap_scale
            mv.x = mv.v_pcu / mv.c
            mv.delay = GS_DELAY_S if mv.v_veh > 0 else 0.0
            mv.lane_share = 1.0
            mv.los = _los(mv.delay, mv.x, LOS_SIGNAL)

    main = [m for m in movs if m.kind == "main"]

    # ---- at-grade control ----
    if ctl.type == "signal":
        if ctl.auto_timing:
            _, greens = _webster(scenario, movs, warnings)
        else:
            greens = [p.green_s for p in ctl.phases]
        phase_t = [g + ctl.amber_s + ctl.all_red_s for g in greens]
        cycle = sum(phase_t)
        eff = [max(0.0, g + ctl.amber_s - STARTUP_LOST_S) for g in greens]
        timing = SignalTiming(cycle_s=cycle, greens_s=list(greens))
        for mv in main:
            idx = _phase_indices(scenario, mv)
            if not idx and mv.v_veh > 0:
                raise ValueError(f"movement {mv.from_id}:{mv.turn} not served by any phase")
            g = sum(eff[i] for i in idx)
            mv.extra["red"] = 1.0 - g / cycle if cycle > 0 else 1.0
            if cycle <= 0:
                mv.c = 0.0
            else:
                mv.c = mv.sat * mv.f_turn * mv.lane_share * g / cycle * mv.cap_scale
            if mv.v_veh <= 0:
                mv.x, mv.delay, mv.los = 0.0, 0.0, "A"
                continue
            if mv.c <= 1e-9:
                mv.x, mv.delay = math.inf, DELAY_CAP_S
                continue
            mv.x = mv.v_pcu / mv.c
            gc = g / cycle
            d1 = 0.5 * cycle * (1 - gc) ** 2 / max(1e-9, 1 - min(1.0, mv.x) * gc)
            if progression and (mv.from_id, mv.turn) in progression:
                mv.pf = progression_factor(gc, 4)
                d1 *= mv.pf
                notes.append(
                    f"Coordinated movement {mv.from_id}:{mv.turn}: platoon arrival (HCM arrival type 4), "
                    f"progression factor {mv.pf:.2f} on uniform delay (g/C {gc:.2f})"
                )
            d2 = 900.0 * t_h * (
                (mv.x - 1)
                + math.sqrt((mv.x - 1) ** 2 + 8 * K_INCR * I_UPSTREAM * mv.x / (mv.c * t_h))
            )
            mv.delay = d1 + d2
    elif ctl.type == "roundabout":
        circ_lanes = ctl.circulating_lanes
        # v0.11 rotary flyover: a grade-separated movement bypasses the ring. It is not in `main`, so it is left out of
        # the entry flow and of every other entry's circulating flow (v_c below sums `main` only); a flyover road's
        # deck takes the inner half of its lanes.
        notes += _rotary_flyover_notes(scenario, movs)
        for mv in main:
            e = mv.from_id
            v_c = sum(
                o.v_pcu * share
                for o in main
                if o.from_id != e
                for to_id, share in o.dests
                if geometry.passes_in_front_of(scenario, o.from_id, to_id, e)
            )
            at_grade_lanes = _rotary_at_grade_lanes(mv.approach, movs)
            cap, n = roundabout_entry_capacity(at_grade_lanes, circ_lanes, v_c, ctl.inscribed_diameter_m)
            cap *= mv.f_obj * mv.cap_scale
            mv.extra.update(app_cap=cap, entry_lanes=n, v_c=v_c)
        _finish_unsignalized(main, totals, t_h)
    elif ramp_kind in ("merge", "split") and sum(1 for a in scenario.approaches if a.role != "service") >= 3:
        notes += _eval_ramp_point(scenario, main, totals, ramp_kind, t_h)
    elif sum(1 for a in scenario.approaches if a.role != "service") == 2:
        # v0.17.1: two roads meeting end to end (a bend, or a road without a junction on it) never cross: traffic
        # runs through continuously. Capacity is the roads' flow capacity; the only delay is overflow beyond it.
        for mv in main:
            cap = GS_CAPACITY_PER_LANE * mv.approach.lanes * mv.f_obj * mv.cap_scale
            mv.extra.update(app_cap=cap, entry_lanes=mv.approach.lanes, v_c=0.0)
            total = totals[mv.from_id]
            mv.c = cap * (mv.v_pcu / total if total > 0 else 1.0)
            mv.lane_share = mv.approach.lanes * (mv.v_pcu / total if total > 0 else 1.0)
            if mv.v_veh <= 0:
                continue
            mv.x = total / cap if cap > 1e-9 else math.inf
            mv.delay = _overflow_delay_s(mv.x, cap, t_h) if cap > 1e-9 else DELAY_CAP_S
    else:  # uncontrolled
        warnings.append(
            "uncontrolled junction uses a crude gap-acceptance approximation; treat results as indicative only"
        )
        for mv in main:
            v_c = UNC_CONFLICT_FRACTION * sum(o.v_pcu for o in main if o.from_id != mv.from_id)
            cap = UNC_BASE * math.exp(-UNC_B * v_c) * mv.approach.lanes * mv.f_obj * mv.cap_scale
            mv.extra.update(app_cap=cap, entry_lanes=mv.approach.lanes, v_c=v_c)
        _finish_unsignalized(main, totals, t_h)

    # ---- free left: unsignalised merge, after the signal timing is known ----
    for mv in movs:
        if mv.kind == "free":
            _eval_free_left(mv, movs, t_h)
            mv.los = _los(mv.delay, mv.x, LOS_UNSIG)
    notes += _free_left_notes(scenario, movs)

    # ---- bus lane groups (signal control only) ----
    if ctl.type == "signal":
        _eval_bus_groups(scenario, main, eff, cycle, t_h)
    notes += _bus_lane_notes(scenario, movs)

    # ---- finalize per-movement ----
    results: list[MovementResult] = []
    over: list[str] = []
    bus_share, _ = bus_mix(scenario)
    bus_n = bus_sum = oth_n = oth_sum = 0.0
    for mv in movs:
        if mv.v_veh <= 0:
            mv.x, mv.delay, mv.los = 0.0, 0.0, "A"
        vc = _finite(mv.x, VC_CAP)
        delay = _finite(mv.delay + (mv.extra_delay if mv.v_veh > 0 else 0.0), DELAY_CAP_S)
        if mv.kind == "main" and mv.c <= 1e-9 and mv.v_veh > 0:
            vc, delay = VC_CAP, DELAY_CAP_S
            warnings.append(f"movement {mv.from_id}:{mv.turn} has no capacity (no lanes or green)")
        if mv.kind == "main" and mv.v_veh > 0:
            mv.los = _los(delay, vc, table)
        mv.delay = delay
        mv.x = vc
        mv.queue = _finite(mv.v_pcu * delay / 3600.0 * QUEUE_M_PER_VEH / max(mv.lane_share, 1.0), 1e6)
        # buses vs everyone else (a bus lane gives buses their own lane group; otherwise the movement's delay)
        gen_delay, bus_delay = delay, delay
        if mv.bus_c is not None and "bus_delay" in mv.extra:
            bus_delay = _finite(float(mv.extra["bus_delay"]) + (mv.extra_delay if mv.v_veh > 0 else 0.0), DELAY_CAP_S)
            mv.delay = (1.0 - bus_share) * gen_delay + bus_share * bus_delay
        bus_n += mv.v_veh * bus_share
        bus_sum += mv.v_veh * bus_share * bus_delay
        oth_n += mv.v_veh * (1.0 - bus_share)
        oth_sum += mv.v_veh * (1.0 - bus_share) * gen_delay
        if vc > 1 and mv.v_veh > 0 and mv.kind == "main":
            over.append(f"{mv.from_id}:{mv.turn}")
        results.append(
            MovementResult(
                from_approach=mv.from_id,
                turn=mv.turn,
                to_approach=mv.to_id,
                split=_split_report(mv),
                volume_vph=mv.v_veh,
                volume_pcu=(mv.v_pcu + mv.bus_pcu) / mv.lc_ratio if mv.lc_ratio < 1.0 else mv.v_pcu + mv.bus_pcu,
                capacity_pcu=_finite(min(mv.c, mv.v_pcu + mv.bus_pcu) if mv.lc_ratio < 1.0 else mv.c, 1e9),
                v_c=vc,
                delay_s=mv.delay,
                queue_m=mv.queue,
                los=mv.los,
                grade_separated=mv.kind == "gs",
            )
        )
    if over:
        warnings.append("oversaturated movements (v/c > 1): " + ", ".join(over))
    # v0.10 signal plan: conflicting greens in one phase (warning only)
    if ctl.type == "signal":
        warnings.extend(signal_conflicts.describe(scenario, c) for c in signal_conflicts.phase_conflicts(scenario))
    # end v0.10 signal plan

    # ---- approaches ----
    app_results: list[ApproachResult] = []
    for a in scenario.approaches:
        ms = [m for m in movs if m.from_id == a.id]
        if not ms:
            continue
        vol = sum(m.v_veh for m in ms)
        d = sum(m.v_veh * m.delay for m in ms) / vol if vol > 0 else 0.0
        vc = max(m.x for m in ms)
        app_results.append(
            ApproachResult(
                approach=a.id,
                volume_vph=vol,
                delay_s=d,
                v_c=vc,
                queue_m=sum(m.queue for m in ms),
                los=_los(d, vc, table),
            )
        )

    # ---- overall ----
    total_v = sum(m.v_veh for m in movs)
    avg_delay = sum(m.v_veh * m.delay for m in movs) / total_v if total_v > 0 else 0.0
    total_delay = sum(m.v_veh * m.delay / 3600.0 for m in movs)
    thr = 0.0
    for m in movs:
        if m.v_pcu > 0:
            thr += m.v_veh * m.lc_ratio * min(1.0, m.c / m.v_pcu)
    worst = max((m.x for m in movs), default=0.0)
    return Results(
        scenario_name=scenario.name,
        engine="analytic",
        movements=results,
        approaches=app_results,
        avg_delay_s=_finite(avg_delay, DELAY_CAP_S),
        total_delay_veh_h=_finite(total_delay, 1e9),
        throughput_vph=_finite(thr, 1e9),
        worst_v_c=_finite(worst, VC_CAP),
        los=_los(avg_delay, 0.0, table),
        signal_timing=timing,
        warnings=warnings,
        notes=notes,
        bus_delay_s=_finite(bus_sum / bus_n, DELAY_CAP_S) if bus_n > 0 else None,
        other_delay_s=_finite(oth_sum / oth_n, DELAY_CAP_S) if oth_n > 0 and bus_n > 0 else None,
    )


def _split_report(mv: _Mov) -> dict[str, float] | None:
    """Destination shares for a movement that reaches several parallel roads, else None."""
    return {t: s for t, s in mv.dests} if len(mv.dests) > 1 else None


# --- v0.11 roundabout: rotary flyover (grade_sep set by hand on a roundabout road) ---
def _rotary_at_grade_lanes(a: Approach, movs: list[_Mov]) -> int:
    """Entry lanes left at grade: a flyover road's deck carries ceil(lanes / 2) of them (as on the map, in the sim)."""
    if a.grade_sep == "flyover" and a.exit_lanes > 0 and any(m.from_id == a.id and m.kind == "gs" for m in movs):
        return max(1, a.lanes - math.ceil(a.lanes / 2))
    return a.lanes


def _rotary_flyover_notes(scenario: Scenario, movs: list[_Mov]) -> list[str]:
    out: list[str] = []
    for mv in movs:
        if mv.kind != "gs":
            continue
        kind = "underpass" if mv.approach.grade_sep == "underpass" else "flyover"
        out.append(
            f"Rotary {kind}: {mv.from_id}:{mv.turn} ({mv.v_veh:.0f} veh/h) bypasses the ring and is left out of "
            "the entry and circulating flows"
        )
    return out


def _finish_unsignalized(main: list[_Mov], totals: dict[str, float], t_h: float) -> None:
    """Shared tail for roundabout / uncontrolled: split approach capacity ∝ volume, compute delay."""
    counts: dict[str, int] = {}
    for mv in main:
        counts[mv.from_id] = counts.get(mv.from_id, 0) + 1
    for mv in main:
        cap = mv.extra["app_cap"]
        total = totals[mv.from_id]
        share = mv.v_pcu / total if total > 0 else 1.0 / counts[mv.from_id]
        mv.c = cap * share
        mv.lane_share = mv.extra["entry_lanes"] * share
        if mv.v_veh <= 0:
            continue
        if cap <= 1e-9:
            mv.x, mv.delay = math.inf, DELAY_CAP_S
            continue
        mv.x = total / cap
        mv.delay = _unsig_delay(mv.x, cap, t_h)


# --- v0.18.1 merge / split points ----------------------------------------------------------------------------------
MERGE_GAP_WAIT_S = 6.0  # s/veh a ramp vehicle waits for a gap when the host kerb lane carries 1800 PCU/h (scaled)


def _ramp_roles(scenario: Scenario, kind: str) -> tuple[Approach, Approach, Approach] | None:
    """(ramp, host in, host out) of a merge / split point, or None. Same rule as ramp-point.js `rampRoles`."""

    def gap(a: float, b: float) -> float:
        return abs(((a - b) % 360 + 540) % 360 - 180)

    arms = [a for a in scenario.approaches if a.role != "service"]
    merge = kind == "merge"
    ramps = [a for a in arms if (a.lanes > 0 and a.exit_lanes == 0 if merge else a.lanes == 0 and a.exit_lanes > 0)]
    if not ramps:
        return None
    ramp = ramps[0]
    travel = (ramp.bearing_deg + 180) % 360 if merge else ramp.bearing_deg
    rest = [a for a in arms if a is not ramp]
    outs = [a for a in rest if a.exit_lanes > 0]
    if not outs:
        return None
    hout = min(outs, key=lambda a: gap(a.bearing_deg, travel))
    ins = [a for a in rest if a.lanes > 0 and a is not hout] or [a for a in rest if a.lanes > 0]
    if not ins:
        return None
    hin = min(ins, key=lambda a: gap(a.bearing_deg, (travel + 180) % 360))
    return (ramp, hin, hout) if hin is not hout else None


def _eval_ramp_point(
    scenario: Scenario, main: list[_Mov], totals: dict[str, float], kind: str, t_h: float
) -> list[str]:
    """Merge / diverge capacity of a merge / split point (HCM-style): no give-way gap acceptance, no stop line.

    Merge: the host and the ramp share the downstream lanes. When the road after the point has room for the ramp's
    lane (lanes out >= host lanes + ramp lanes) nothing merges and each keeps its own lanes. Otherwise the ramp's
    capacity is the kerb-lane merge capacity ``1800 exp(-v_conf / 1800)`` (v_conf = the host's flow per lane) capped
    by what the downstream lanes have left after the host, and a ramp vehicle waits for a gap
    (``MERGE_GAP_WAIT_S`` x v_conf / 1800 on top of the overflow delay). Split: the road before the point has host +
    ramp lanes (a deceleration lane for the ramp); the approach is rated against all of them, the ramp's share
    against its own lanes.
    """
    notes: list[str] = []
    roles = _ramp_roles(scenario, kind)
    cap_of: dict[str, float] = {}
    gap_wait: dict[str, float] = {}
    ramp_cap: float | None = None
    if roles is None:
        notes.append(f"{kind} point: its roads do not form a merge, so they are rated as continuous roads")
    else:
        ramp, hin, hout = roles
        if kind == "merge":
            k_in, k_out, n = hin.lanes, hout.exit_lanes, ramp.lanes
            v_h = totals.get(hin.id, 0.0)
            v_r = totals.get(ramp.id, 0.0)
            c_down = GS_CAPACITY_PER_LANE * k_out
            if k_out >= k_in + n:
                cap_of[hin.id] = GS_CAPACITY_PER_LANE * k_in
                cap_of[ramp.id] = GS_CAPACITY_PER_LANE * n
                notes.append(
                    f"Merge point: the ramp lane continues as its own lane ({k_out} lanes after it), nothing merges"
                )
            else:
                v_conf = v_h / max(1, k_in)
                c_merge = merge_capacity(v_conf) * n
                cap_of[ramp.id] = max(0.0, min(c_merge, c_down - v_h))
                cap_of[hin.id] = max(1.0, c_down - min(v_r, cap_of[ramp.id]))
                gap_wait[ramp.id] = MERGE_GAP_WAIT_S * min(1.5, v_conf / GS_CAPACITY_PER_LANE)
                notes.append(
                    f"Merge point: ramp capacity {cap_of[ramp.id]:.0f} PCU/h (kerb lane carries {v_conf:.0f} PCU/h), "
                    f"downstream {k_out} lane(s) carry {c_down:.0f} PCU/h"
                )
        else:
            n = ramp.exit_lanes
            cap_of[hin.id] = GS_CAPACITY_PER_LANE * (hin.lanes + n)  # host lanes + the ramp's deceleration lane(s)
            ramp_cap = GS_CAPACITY_PER_LANE * n
            notes.append(
                f"Split point: the ramp takes {ramp_cap:.0f} PCU/h at most; "
                f"the road before it has {hin.lanes} lane(s) and a deceleration lane"
            )
    for mv in main:
        a = mv.approach
        cap = cap_of.get(mv.from_id, GS_CAPACITY_PER_LANE * a.lanes) * mv.f_obj * mv.cap_scale
        total = totals.get(mv.from_id, 0.0)
        share = mv.v_pcu / total if total > 0 else 1.0
        mv.extra.update(app_cap=cap, entry_lanes=a.lanes, v_c=0.0)
        mv.c = cap * share
        mv.lane_share = a.lanes * share
        if mv.v_veh <= 0:
            continue
        x = total / cap if cap > 1e-9 else math.inf
        if ramp_cap is not None and roles is not None and kind == "split" and mv.from_id == roles[1].id:
            to_ramp = sum(mv.v_pcu * s for to_id, s in mv.dests if to_id == roles[0].id)
            if ramp_cap > 1e-9:
                x = max(x, to_ramp / ramp_cap)
        mv.x = x
        mv.delay = _overflow_delay_s(x, cap, t_h) + gap_wait.get(mv.from_id, 0.0) if cap > 1e-9 else DELAY_CAP_S
    return notes


# --- v0.11 lane changes --------------------------------------------------------------------------------------------
def _overflow_delay_s(x: float, cap_pcu_h: float, t_h: float) -> float:
    """HCM-style overflow delay of a section (s/veh) when ``x`` = demand / capacity; used for a lane drop upstream."""
    if cap_pcu_h <= 0:
        return DELAY_CAP_S
    return 900.0 * t_h * ((x - 1) + math.sqrt((x - 1) ** 2 + 8 * K_INCR * I_UPSTREAM * x / (cap_pcu_h * t_h)))


def _lc_label(a: Approach) -> str:
    return a.name if a.name else f"Road {a.id}"


def _apply_lane_changes(scenario: Scenario, movs: list[_Mov], inflow_cap: dict[str, float] | None) -> list[str]:
    """Lane changes along a road: the flow that arrives at the junction is capped by the narrowest section upstream
    (lanes x 1800 PCU/h x lane-width factor). What the section cannot carry queues upstream: it adds overflow delay and
    the junction sees only the capped flow. A narrower section on the outgoing side limits the movements that discharge
    into it. Only sections narrower than the road is at the junction count (a wider stretch is no bottleneck)."""
    notes: list[str] = []
    t_h = scenario.analysis_period_h

    def pretty(x: float) -> str:
        return f"{round(x / 50.0) * 50:,.0f}"

    # incoming side
    for a in scenario.approaches:
        if a.exit_only:
            continue
        ms = [m for m in movs if m.from_id == a.id]
        if not ms:
            continue
        cap = math.inf
        why = ""
        nar = lane_changes.narrowest(a, "in")
        if nar is not None and nar[0] < a.lanes:
            cap = lane_changes.section_capacity_pcu_h(nar[0], a.lane_width_m)
            why = f"{_lc_label(a)}: lanes drop to {nar[0]} at {nar[1]:.0f} m"
        link_cap = (inflow_cap or {}).get(a.id)
        if link_cap is not None and link_cap < cap:
            cap = link_cap
            why = f"{_lc_label(a)}: the link feeding it is narrower"
        if not math.isfinite(cap):
            continue
        demand = sum(m.v_pcu + m.bus_pcu for m in ms)
        note = f"{why} — that section carries at most ~{pretty(cap)} PCU/h"
        if demand > cap + 1e-9:
            r = cap / demand
            for m in ms:
                m.v_pcu *= r
                m.bus_pcu *= r
                m.lc_ratio = r
            d = _overflow_delay_s(demand / cap, cap, t_h)
            for m in ms:
                m.extra_delay += d
            note += f"; demand {pretty(demand)} PCU/h is more, the excess queues upstream (about +{d:.0f} s each)"
        elif demand > 0:
            d = _overflow_delay_s(demand / cap, cap, t_h)
            for m in ms:
                m.extra_delay += d
        notes.append(note)

    # outgoing side
    for a in scenario.approaches:
        if a.exit_lanes == 0:
            continue
        nar = lane_changes.narrowest(a, "out")
        if nar is None or nar[0] >= a.exit_lanes:
            continue
        cap = lane_changes.section_capacity_pcu_h(nar[0], a.lane_width_m)
        ms = [m for m in movs if m.to_id == a.id and m.kind != "gs"]
        demand = sum(m.v_pcu + m.bus_pcu for m in ms)
        plural = "lane" if nar[0] == 1 else "lanes"
        note = (
            f"{_lc_label(a)}: outgoing lanes drop to {nar[0]} {plural} at {nar[1]:.0f} m — "
            f"that section carries at most ~{pretty(cap)} PCU/h"
        )
        if demand > cap + 1e-9:
            r = cap / demand
            for m in ms:
                m.cap_scale = min(m.cap_scale, r)
            note += f"; the {pretty(demand)} PCU/h that leaves here is more, so discharge from the junction is limited"
        notes.append(note)
    return notes


# --------------------------------------------------------------------------
# v0.12 lane dividers
# --------------------------------------------------------------------------
DIVIDER_NEAR_M = 60.0  # a divider that starts this close to the stop line (or nearer) locks lane use at the stop line
DIVIDER_FLU = 0.9  # lane utilisation factor of a hard divider (concrete / bollards); painted: 1 - 0.1 x lane discipline
DIVIDER_FLU_MIN = 0.8


def divider_runs(a: Approach, side: str, line: int, s0: float, s1: float) -> list[tuple[float, float]]:
    """The parts of ``[s0, s1]`` (m from the stop line) where BOTH lanes either side of lane line ``line`` exist,
    given the road's v0.11 lane changes (the kerbside lane of the pair is slot ``n0 - line`` counted from the
    centre line). Twin of ``dividerRuns`` in ``objects.js``."""
    direction = "in" if side == "entry" else "out"
    if not lane_changes.steps(a, direction):
        return [(s0, s1)]
    n0 = a.lanes if side == "entry" else a.exit_lanes
    slot = n0 - line
    runs: list[tuple[float, float]] = []
    start: float | None = None
    k = 0
    while True:
        x = min(s0 + k * 0.5, s1)
        on = lane_changes.lanes_at(a, direction, x) > slot + 0.5 + 1e-9
        if on and start is None:
            start = x
        if not on and start is not None:
            if x - start > 0.5:
                runs.append((start, x))
            start = None
        if x >= s1:
            break
        k += 1
    if start is not None and s1 - start > 0.5:
        runs.append((start, s1))
    return runs


def valid_divider(a: Approach, o: Placement) -> bool:
    """Does lane divider ``o`` have two lanes in its direction and an existing lane line?"""
    n = a.exit_lanes if o.side == "exit" else (0 if a.exit_only else a.lanes)
    return n >= 2 and 1 <= o.lane_line <= n - 1


def _apply_lane_dividers(scenario: Scenario, movs: list[_Mov]) -> list[str]:
    """Lane dividers lock lane use near the stop line: a lane utilisation factor (fLU) on the movements of that road.

    Concrete and bollards: 0.9. Painted is advisory, so the penalty scales with the lane discipline d: 1 - 0.1 d.
    Only entry-side dividers that start within the last 60 m before the stop line count; the others are noted.
    """
    notes: list[str] = []
    appr = {a.id: a for a in scenario.approaches}
    factor: dict[str, float] = {}
    d = scenario.lane_discipline
    for o in scenario.objects:
        if o.type != "lane_divider":
            continue
        a = appr[o.road]
        side = "entry" if o.side == "entry" else "exit"
        if not valid_divider(a, o):
            notes.append(f"Lane divider on {o.road} ignored: its direction has fewer than two lanes")
            continue
        runs = divider_runs(a, side, o.lane_line, o.s_m, o.s_m + o.length_m)
        what = f"Lane divider ({o.divider_style}) on {o.road} between lanes {o.lane_line} and {o.lane_line + 1}"
        if not runs:
            notes.append(f"{what} lies where one of the two lanes does not exist: no effect")
            continue
        if sum(b - a0 for a0, b in runs) < o.length_m - 0.75:
            what += " (shortened to where both lanes exist)"
        if side == "exit":
            notes.append(f"{what} is on the exit side: no capacity effect (weaving on exit roads is not modelled)")
            continue
        if min(r[0] for r in runs) >= DIVIDER_NEAR_M:
            notes.append(f"{what} starts more than {DIVIDER_NEAR_M:.0f} m from the stop line: no capacity effect")
            continue
        penalty = 0.1 * (d if o.divider_style == "painted" else 1.0)
        f = 1.0 - penalty
        factor[o.road] = max(DIVIDER_FLU_MIN, factor.get(o.road, 1.0) * f)
        how = "nobody may cross it"
        if o.divider_style == "painted":
            how = f"scaled by the lane discipline ({d:.2f}), since a painted line is advisory"
        notes.append(
            f"{what} locks lane use near the stop line ({how}): lane utilisation factor fLU = {f:.2f} on {o.road}"
        )
    for road, f in factor.items():
        for mv in movs:
            if mv.from_id == road and mv.kind == "main":
                mv.sat *= f
                mv.f_obj *= f
    return notes
