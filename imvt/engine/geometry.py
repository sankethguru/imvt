"""Turn destinations and roundabout circulation helpers.

Bearings are degrees clockwise from true north. Traffic is left-hand (India),
so roundabouts circulate clockwise and a left turn leaves towards the arm at
``bearing + 90``. See ``imvt/models.py`` for the conventions.
"""

from __future__ import annotations

import math

from imvt.models import Approach, Scenario, Turn

# Target bearing offset from the approach bearing for each non-U-turn movement.
_TURN_OFFSET: dict[str, float] = {"left": 90.0, "through": 180.0, "right": 270.0}

# If the nearest eligible arm is further than this from the target bearing,
# there is no such destination (for example 'through' at a T-junction).
MAX_TARGET_GAP_DEG = 60.0


def angular_difference(a: float, b: float) -> float:
    """Smallest absolute angle between two bearings, in [0, 180]."""
    diff = abs(a - b) % 360.0
    return min(diff, 360.0 - diff)


def clockwise_arc(from_deg: float, to_deg: float) -> float:
    """Clockwise angle from ``from_deg`` to ``to_deg``, in [0, 360)."""
    return (to_deg - from_deg) % 360.0


def _approach(scenario: Scenario, approach_id: str) -> Approach:
    """Look up an approach by id, raising ``ValueError`` if it is unknown."""
    for approach in scenario.approaches:
        if approach.id == approach_id:
            return approach
    raise ValueError(f"unknown approach {approach_id!r}")


def destination(scenario: Scenario, from_id: str, turn: Turn) -> str | None:
    """Return the id of the arm a vehicle reaches by making ``turn`` from ``from_id``.

    ``left``, ``through`` and ``right`` go to the arm nearest the target bearing
    (approach bearing + 90, + 180, + 270), excluding the origin arm and any arm
    with ``exit_lanes == 0``. ``u_turn`` returns the origin arm itself.

    Args:
        scenario: The junction geometry.
        from_id: Id of the approach the vehicle comes from.
        turn: The movement type.

    Returns:
        The destination approach id, or None if no arm is within
        ``MAX_TARGET_GAP_DEG`` of the target bearing, or the origin cannot
        receive traffic for a U-turn.

    Raises:
        ValueError: If ``from_id`` is not an approach of the scenario.
    """
    origin = _approach(scenario, from_id)
    if turn == "u_turn":
        return from_id if origin.exit_lanes > 0 else None

    target = (origin.bearing_deg + _TURN_OFFSET[turn]) % 360.0
    best: Approach | None = None
    best_gap = math.inf
    for arm in scenario.approaches:
        if arm.id == from_id or arm.exit_lanes == 0:
            continue
        gap = angular_difference(arm.bearing_deg, target)
        if gap < best_gap:
            best, best_gap = arm, gap
    if best is None or best_gap > MAX_TARGET_GAP_DEG:
        return None
    return best.id


def clockwise_order(scenario: Scenario) -> list[str]:
    """Approach ids sorted by increasing bearing (clockwise from north)."""
    return [a.id for a in sorted(scenario.approaches, key=lambda a: (a.bearing_deg, a.id))]


def passes_in_front_of(scenario: Scenario, from_id: str, to_id: str, entry_id: str) -> bool:
    """Return True if traffic going from ``from_id`` to ``to_id`` circulates past ``entry_id``.

    Vehicles circulate clockwise, so the circulating traffic passes the arms
    strictly between ``from_id`` and ``to_id`` in clockwise order. A U-turn
    (``from_id == to_id``) passes every other arm.

    Args:
        scenario: The junction geometry.
        from_id: Approach the vehicle enters from.
        to_id: Approach the vehicle leaves towards.
        entry_id: Entry arm whose yielding traffic is being asked about.

    Returns:
        True if the vehicle passes the entry arm while circulating.

    Raises:
        ValueError: If any id is not an approach of the scenario.
    """
    origin = _approach(scenario, from_id)
    dest = _approach(scenario, to_id)
    entry = _approach(scenario, entry_id)
    if from_id == to_id:
        return entry_id != from_id
    if entry_id in (from_id, to_id):
        return False
    arc_entry = clockwise_arc(origin.bearing_deg, entry.bearing_deg)
    # Coincident bearings would give a zero arc; treat that as a full circle.
    arc_dest = clockwise_arc(origin.bearing_deg, dest.bearing_deg) or 360.0
    return 0.0 < arc_entry < arc_dest
