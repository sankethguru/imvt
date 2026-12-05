"""Closed-form planning-level traffic model (HCM 2000 / HCM 6 / Webster / IRC).

See ``docs/methodology.md`` for the full description, assumptions and limits.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from imvt.engine import geometry
from imvt.models import (
    Approach,
    ApproachResult,
    MovementResult,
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
# Free-left slip lane capacity PCU/h (judgement, yield-controlled merge; IRC:SP:41 slip lane guidance).
FREE_LEFT_CAPACITY = 1200.0
# HCM 6 (2016) ch.22 roundabout entry capacity, PCU/h: c = A exp(-B v_c).
RB_ONE_LANE = (1380.0, 1.02e-3)
RB_TWO_LANE = ((1420.0, 0.85e-3), (1350.0, 0.92e-3))
RB_MAX_ENTRY_LANES = 2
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
    c: float = 0.0
    x: float = 0.0
    delay: float = 0.0
    queue: float = 0.0
    los: str = "A"
    extra: dict = field(default_factory=dict)
    dests: list[tuple[str, float]] = field(default_factory=list)  # every destination road with its share


def _build(scenario: Scenario) -> tuple[list[_Mov], list[str]]:
    pcu = scenario.mean_pcu_per_vehicle()
    appr = {a.id: a for a in scenario.approaches}
    movs: list[_Mov] = []
    warnings: list[str] = []
    for m in scenario.movements:
        if not m.allowed:
            continue
        dests = geometry.destinations(scenario, m.from_approach, m.turn)
        dest = dests[0][0] if dests else None
        if dest is None:
            warnings.append(f"movement {m.from_approach}:{m.turn} has no destination arm; skipped")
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
                f_turn=TURN_FACTORS[m.turn],
                sat=SAT_FLOW_PER_M * a.lane_width_m,
                dests=dests,
            )
        )
    # lane sharing among at-grade movements of each approach
    groups: dict[str, list[_Mov]] = {}
    for mv in movs:
        if mv.kind == "main":
            groups.setdefault(mv.from_id, []).append(mv)
    for items in groups.values():
        total = sum(i.v_pcu for i in items)
        lanes = items[0].approach.lanes
        for i in items:
            # zero-volume movements get an equal share purely for informational capacity
            i.lane_share = lanes * (i.v_pcu / total) if total > 0 else lanes / len(items)
    return movs, warnings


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
    _, greens = _webster(scenario, movs, warnings)
    ctl = scenario.control
    cycle = sum(g + ctl.amber_s + ctl.all_red_s for g in greens)
    return SignalTiming(cycle_s=cycle, greens_s=greens)


# --------------------------------------------------------------------------
# evaluate
# --------------------------------------------------------------------------
def evaluate(scenario: Scenario) -> Results:
    ctl = scenario.control
    t_h = scenario.analysis_period_h
    movs, warnings = _build(scenario)
    totals = _approach_totals(movs)
    table = LOS_SIGNAL if ctl.type == "signal" else LOS_UNSIG
    timing: SignalTiming | None = None

    # ---- grade separated and free-left (independent of control) ----
    for mv in movs:
        if mv.kind == "gs":
            mv.c = GS_CAPACITY_PER_LANE * GS_LANES
            mv.x = mv.v_pcu / mv.c
            mv.delay = GS_DELAY_S if mv.v_veh > 0 else 0.0
            mv.lane_share = 1.0
            mv.los = _los(mv.delay, mv.x, LOS_SIGNAL)
        elif mv.kind == "free":
            mv.c = FREE_LEFT_CAPACITY
            mv.x = mv.v_pcu / mv.c
            mv.delay = _unsig_delay(mv.x, mv.c, t_h) if mv.v_veh > 0 else 0.0
            mv.lane_share = 1.0
            mv.los = _los(mv.delay, mv.x, LOS_UNSIG)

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
            if cycle <= 0:
                mv.c = 0.0
            else:
                mv.c = mv.sat * mv.f_turn * mv.lane_share * g / cycle
            if mv.v_veh <= 0:
                mv.x, mv.delay, mv.los = 0.0, 0.0, "A"
                continue
            if mv.c <= 1e-9:
                mv.x, mv.delay = math.inf, DELAY_CAP_S
                continue
            mv.x = mv.v_pcu / mv.c
            gc = g / cycle
            d1 = 0.5 * cycle * (1 - gc) ** 2 / max(1e-9, 1 - min(1.0, mv.x) * gc)
            d2 = 900.0 * t_h * (
                (mv.x - 1)
                + math.sqrt((mv.x - 1) ** 2 + 8 * K_INCR * I_UPSTREAM * mv.x / (mv.c * t_h))
            )
            mv.delay = d1 + d2
    elif ctl.type == "roundabout":
        circ_lanes = ctl.circulating_lanes
        for mv in main:
            e = mv.from_id
            v_c = sum(
                o.v_pcu * share
                for o in main
                if o.from_id != e
                for to_id, share in o.dests
                if geometry.passes_in_front_of(scenario, o.from_id, to_id, e)
            )
            n = min(mv.approach.lanes, circ_lanes, RB_MAX_ENTRY_LANES)
            if n <= 0:
                cap = 0.0
            elif n == 1:
                cap = RB_ONE_LANE[0] * math.exp(-RB_ONE_LANE[1] * v_c)
            else:
                cap = sum(a * math.exp(-b * v_c) for a, b in RB_TWO_LANE)
            mv.extra.update(app_cap=cap, entry_lanes=n, v_c=v_c)
        _finish_unsignalized(main, totals, t_h)
    else:  # uncontrolled
        warnings.append(
            "uncontrolled junction uses a crude gap-acceptance approximation; treat results as indicative only"
        )
        for mv in main:
            v_c = UNC_CONFLICT_FRACTION * sum(o.v_pcu for o in main if o.from_id != mv.from_id)
            cap = UNC_BASE * math.exp(-UNC_B * v_c) * mv.approach.lanes
            mv.extra.update(app_cap=cap, entry_lanes=mv.approach.lanes, v_c=v_c)
        _finish_unsignalized(main, totals, t_h)

    # ---- finalize per-movement ----
    results: list[MovementResult] = []
    over: list[str] = []
    for mv in movs:
        if mv.v_veh <= 0:
            mv.x, mv.delay, mv.los = 0.0, 0.0, "A"
        vc = _finite(mv.x, VC_CAP)
        delay = _finite(mv.delay, DELAY_CAP_S)
        if mv.kind == "main" and mv.c <= 1e-9 and mv.v_veh > 0:
            vc, delay = VC_CAP, DELAY_CAP_S
            warnings.append(f"movement {mv.from_id}:{mv.turn} has no capacity (no lanes or green)")
        if mv.kind == "main" and mv.v_veh > 0:
            mv.los = _los(delay, vc, table)
        mv.delay = delay
        mv.x = vc
        mv.queue = _finite(mv.v_pcu * delay / 3600.0 * QUEUE_M_PER_VEH / max(mv.lane_share, 1.0), 1e6)
        if vc > 1 and mv.v_veh > 0 and mv.kind == "main":
            over.append(f"{mv.from_id}:{mv.turn}")
        results.append(
            MovementResult(
                from_approach=mv.from_id,
                turn=mv.turn,
                to_approach=mv.to_id,
                split=_split_report(mv),
                volume_vph=mv.v_veh,
                volume_pcu=mv.v_pcu,
                capacity_pcu=_finite(mv.c, 1e9),
                v_c=vc,
                delay_s=delay,
                queue_m=mv.queue,
                los=mv.los,
                grade_separated=mv.kind == "gs",
            )
        )
    if over:
        warnings.append("oversaturated movements (v/c > 1): " + ", ".join(over))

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
            thr += m.v_veh * min(1.0, m.c / m.v_pcu)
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
    )


def _split_report(mv: _Mov) -> dict[str, float] | None:
    """Destination shares for a movement that reaches several parallel roads, else None."""
    return {t: s for t, s in mv.dests} if len(mv.dests) > 1 else None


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
