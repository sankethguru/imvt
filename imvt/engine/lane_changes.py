"""Lane changes along a road (v0.11): the Python twin of ``imvt/web/js/lane-changes.js``.

``Approach.lanes`` / ``exit_lanes`` are the lane counts AT the junction. A :class:`~imvt.models.LaneChange` at distance
``s_m`` from the junction gives the count of that direction BEYOND that point (farther from the junction) up to the next
change. The count changes smoothly over the taper that runs from ``s_m`` back towards the junction, so beyond
``s_m`` the far count holds fully. Both implementations use the same smoothstep easing and the same clamping of tapers,
and a parity test (``tests/test_lane_changes.py``) pins them to each other.

The functions take ``direction`` = ``"in"`` (traffic towards the junction) or ``"out"`` (away from it).
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from imvt.models import Approach

AUTO_TAPER_MIN_M = 20.0
AUTO_TAPER_MAX_M = 120.0
AUTO_TAPER_PER_KMH = 1.25
MIN_NEAR_M = 2.0  # a taper never reaches closer to the junction than this
LANE_CAPACITY_PCU_H = 1800.0  # uninterrupted flow per lane (HCM freeway-basic style)


def auto_taper_m(speed_kmh: float) -> float:
    """Automatic taper length from the speed limit: ``clamp(round(speed * 1.25), 20, 120)`` metres (40 km/h -> 50 m).

    ``round`` is half-up here (like JavaScript's ``Math.round``), not Python's banker's rounding, so both sides agree.
    """
    v = float(speed_kmh) * AUTO_TAPER_PER_KMH
    return float(min(AUTO_TAPER_MAX_M, max(AUTO_TAPER_MIN_M, math.floor(v + 0.5))))


def ease(u: float) -> float:
    """Smoothstep: 0 at 0, 1 at 1, zero slope at both ends (no visible kink where a taper starts or ends)."""
    if u <= 0:
        return 0.0
    if u >= 1:
        return 1.0
    return u * u * (3.0 - 2.0 * u)


@dataclass(frozen=True)
class Step:
    """One resolved lane change: ``lanes`` beyond ``s``; the transition runs over ``[start, s]``."""

    s: float
    lanes: int
    taper: float
    start: float
    prev: int  # the count on the junction side of this change


def approach_speed(a: Approach) -> float:
    return float(a.speed_kmh)


def steps(a: Approach, direction: str) -> list[Step]:
    """Resolved changes of one direction, nearest the junction first, with each taper clamped so it neither reaches the
    junction (``MIN_NEAR_M``) nor overlaps the previous change."""
    n0 = a.lanes if direction == "in" else a.exit_lanes
    out: list[Step] = []
    prev_n = n0
    prev_s = MIN_NEAR_M
    for c in sorted((c for c in a.lane_changes if c.direction == direction), key=lambda c: c.s_m):
        want = c.taper_m if c.taper_m is not None else auto_taper_m(approach_speed(a))
        taper = max(1.0, min(want, c.s_m - prev_s))
        out.append(Step(c.s_m, c.lanes, taper, c.s_m - taper, prev_n))
        prev_n = c.lanes
        prev_s = c.s_m
    return out


def lanes_at(a: Approach, direction: str, s: float) -> float:
    """Fractional lane count at distance ``s`` from the junction (the drawn width in lanes)."""
    n = float(a.lanes if direction == "in" else a.exit_lanes)
    for st in steps(a, direction):
        if s >= st.s:
            n = float(st.lanes)
        elif s > st.start:
            return st.prev + (st.lanes - st.prev) * ease((s - st.start) / st.taper)
        else:
            break
    return n


def far_lanes(a: Approach, direction: str) -> int:
    """Lane count at the far end of the road (after the last change)."""
    st = steps(a, direction)
    if st:
        return st[-1].lanes
    return a.lanes if direction == "in" else a.exit_lanes


def sections(a: Approach, direction: str) -> list[tuple[float, float, int]]:
    """``(from_m, to_m, lanes)`` runs of constant lane count beyond the junction section, nearest first. The junction
    section (``0`` to the first change) is not listed; each listed run starts at a change point."""
    st = steps(a, direction)
    out: list[tuple[float, float, int]] = []
    for i, c in enumerate(st):
        end = st[i + 1].start if i + 1 < len(st) else a.length_m
        out.append((c.s, max(c.s, end), c.lanes))
    return out


def lane_width_factor(width_m: float) -> float:
    """Capacity factor of the lane width: 1.0 at 3.5 m or wider, 0.8 at 2.5 m (linear)."""
    return max(0.8, min(1.0, 0.8 + 0.2 * (width_m - 2.5)))


def section_capacity_pcu_h(lanes: int, width_m: float) -> float:
    """Uninterrupted-flow capacity of a stretch of road with ``lanes`` lanes."""
    return lanes * LANE_CAPACITY_PCU_H * lane_width_factor(width_m)


def narrowest(a: Approach, direction: str) -> tuple[int, float] | None:
    """``(lanes, at_m)`` of the narrowest stretch beyond the junction section (the first one when tied), or ``None``
    when the road has no changes in this direction."""
    st = steps(a, direction)
    if not st:
        return None
    best = min(st, key=lambda c: (c.lanes, c.s))
    return best.lanes, best.s


def bus_lane_limit_m(a: Approach) -> float:
    """How far from the junction a bus lane can run: the kerbside entry lane only exists as such where the entry lane
    count equals the count at the junction (within half a lane) and there are at least two lanes. ``inf`` = no limit."""
    if not a.lane_changes or a.lanes < 2:
        return math.inf
    st = steps(a, "in")
    if not st:
        return math.inf
    n0 = a.lanes
    for c in st:
        # the count leaves [n0 - 0.5, n0 + 0.5] (or drops below 2 lanes) somewhere inside this transition
        for k in range(0, 101):
            s = c.start + c.taper * k / 100.0
            n = lanes_at(a, "in", s)
            if abs(n - n0) > 0.5 or n < 2 - 1e-9:
                return max(0.0, s)
    return math.inf
