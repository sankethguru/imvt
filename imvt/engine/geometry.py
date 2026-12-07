"""Turn destinations and roundabout circulation helpers.

Bearings are degrees clockwise from true north. Traffic is left-hand (India),
so roundabouts circulate clockwise and a left turn leaves towards the arm at
``bearing + 90``. See ``imvt/models.py`` for the conventions.
"""

from __future__ import annotations

import math

from imvt.models import Approach, Movement, Scenario, Turn

# Target bearing offset from the approach bearing for each non-U-turn movement.
_TURN_OFFSET: dict[str, float] = {"left": 90.0, "through": 180.0, "right": 270.0}

# If the nearest eligible arm is further than this from the target bearing,
# there is no such destination (for example 'through' at a T-junction).
MAX_TARGET_GAP_DEG = 60.0

# Arms whose bearings are within this many degrees of the best match are treated as parallel candidates
# (a main road and its service roads); the one whose joining point is closest to the origin's wins.
PARALLEL_TIE_DEG = 2.0

# Roads whose bearing is within this many degrees of the best-matching road are parallel destinations
# (split carriageways, separate parallel roads): a movement's traffic is shared across them.
PARALLEL_SPLIT_DEG = 12.0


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


def is_grade_separated(scenario: Scenario, movement: Movement) -> bool:
    """Whether a movement bypasses the junction (flyover or underpass).

    True if ``movement.grade_separated`` is set, or it is the ``through`` movement of an
    approach with ``flyover=True``.
    """
    if movement.grade_separated:
        return True
    return movement.turn == "through" and _approach(scenario, movement.from_approach).flyover


def _q(x: float, k: float = 1000.0) -> int:
    """Quantise for tie-breaking; mirrors Math.floor(x * k + 0.5) in geom.js."""
    return math.floor(x * k + 0.5)


def _offset_distance(a: Approach, b: Approach) -> float:
    return math.hypot(a.attach_offset_m[0] - b.attach_offset_m[0], a.attach_offset_m[1] - b.attach_offset_m[1])


def destination(scenario: Scenario, from_id: str, turn: Turn) -> str | None:
    """Return the id of the arm a vehicle reaches by making ``turn`` from ``from_id``.

    ``left``, ``through`` and ``right`` go to the arm nearest the target bearing
    (approach bearing + 90, + 180, + 270), excluding the origin arm and any arm
    with ``exit_lanes == 0``. ``u_turn`` returns the origin arm itself.

    Parallel candidates (within ``PARALLEL_TIE_DEG`` of the best bearing, e.g. a
    main road and its service roads) are resolved by the distance between the
    joining points (``attach_offset_m``), then by bearing gap, then by list order.
    With every offset at zero this is exactly the nearest-bearing rule.

    Flyover tie-break: the ``through`` movement of a flyover road goes to the
    opposite *main* road (over the flyover). Any other movement whose destination is
    a main road with ``flyover=True`` that has service roads (``service_of`` = that
    road, with exit lanes) goes to the service road nearest the origin's side instead.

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
    over = turn == "through" and origin.flyover
    cands: list[tuple[float, int, Approach]] = []
    for idx, arm in enumerate(scenario.approaches):
        if arm.id == from_id or arm.exit_lanes == 0:
            continue
        if over and arm.role != "main":
            continue
        cands.append((angular_difference(arm.bearing_deg, target), idx, arm))
    if not cands:
        return None
    best_gap = min(c[0] for c in cands)
    if best_gap > MAX_TARGET_GAP_DEG:
        return None
    group = [c for c in cands if c[0] <= best_gap + PARALLEL_TIE_DEG]
    group.sort(key=lambda c: (_q(_offset_distance(origin, c[2])), _q(c[0], 1e9), c[1]))
    best = group[0][2]
    if not over and best.role == "main" and best.flyover:
        ob = math.radians(origin.bearing_deg)
        ux, uy = math.sin(ob), math.cos(ob)
        services = [
            (-(a.attach_offset_m[0] * ux + a.attach_offset_m[1] * uy), idx, a)
            for idx, a in enumerate(scenario.approaches)
            if a.role == "service" and a.service_of == best.id and a.id != from_id and a.exit_lanes > 0
        ]
        if services:
            services.sort(key=lambda t: (_q(t[0]), t[1]))
            return services[0][2].id
    return best.id


def _service_for_flyover(scenario: Scenario, origin: Approach, main: Approach) -> Approach | None:
    """The service road of a flyover main road that takes an at-grade turn from ``origin`` (nearest its side)."""
    ob = math.radians(origin.bearing_deg)
    ux, uy = math.sin(ob), math.cos(ob)
    services = [
        (-(a.attach_offset_m[0] * ux + a.attach_offset_m[1] * uy), idx, a)
        for idx, a in enumerate(scenario.approaches)
        if a.role == "service" and a.service_of == main.id and a.id != origin.id and a.exit_lanes > 0
    ]
    if not services:
        return None
    services.sort(key=lambda t: (_q(t[0]), t[1]))
    return services[0][2]


def has_explicit_groups(scenario: Scenario) -> bool:
    """True if any approach has a ``parallel_group`` (explicit grouping); False for legacy files (automatic rule)."""
    return any(a.parallel_group for a in scenario.approaches)


def legacy_groups(scenario: Scenario) -> dict[str, str]:
    """Parallel groups the automatic rule would form: roads within ``PARALLEL_SPLIT_DEG`` of each other (chained)
    and service roads with their main road. Returns ``{road id: "P1" | "P2" | ...}`` for roads that share a group
    with at least one other road, numbered in road order."""
    arms = scenario.approaches
    parent = list(range(len(arms)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    index = {a.id: i for i, a in enumerate(arms)}
    for i, a in enumerate(arms):
        for j in range(i + 1, len(arms)):
            if angular_difference(a.bearing_deg, arms[j].bearing_deg) <= PARALLEL_SPLIT_DEG:
                parent[find(j)] = find(i)
        if a.role == "service" and a.service_of in index:
            parent[find(i)] = find(index[a.service_of])
    members: dict[int, list[int]] = {}
    for i in range(len(arms)):
        members.setdefault(find(i), []).append(i)
    out: dict[str, str] = {}
    n = 0
    for i in range(len(arms)):
        grp = members[find(i)]
        if len(grp) > 1 and grp[0] == i:
            n += 1
            for k in grp:
                out[arms[k].id] = f"P{n}"
    return out


def assign_legacy_groups(scenario: Scenario) -> Scenario:
    """A copy of ``scenario`` with explicit groups assigned by ``legacy_groups``, unless it already has any group."""
    if has_explicit_groups(scenario):
        return scenario
    groups = legacy_groups(scenario)
    if not groups:
        return scenario
    return scenario.model_copy(update={
        "approaches": [a.model_copy(update={"parallel_group": groups.get(a.id)}) for a in scenario.approaches]
    })


def destinations(scenario: Scenario, from_id: str, turn: Turn) -> list[tuple[str, float]]:
    """Every road a movement's traffic reaches, with its share (shares sum to 1, largest first).

    With explicit grouping (any approach has a ``parallel_group``) the candidates are the best-matching road
    (see ``destination``) plus every other road in its ``parallel_group`` that has exit lanes and is not the
    origin, at any angle; a road without a group has only itself. Otherwise (legacy files) candidates are
    the roads whose bearing is within ``PARALLEL_SPLIT_DEG`` of the best-matching road (and within
    ``MAX_TARGET_GAP_DEG`` of the target), with exit lanes, excluding the origin. This covers split
    carriageways and separate parallel roads. The flyover rule still holds: a flyover road's through movement
    only considers main roads, and a flyover main road that has service roads is replaced by the one service
    road that ``destination`` would pick.

    Shares come from ``Movement.split`` when set (restricted to the candidates, unknown or zero
    entries ignored, normalised); otherwise they are proportional to ``exit_lanes``. Ties keep the
    ``destination`` road first, then list order.

    Returns:
        ``[(to_id, share), ...]``; empty when the movement has no destination.

    Raises:
        ValueError: If ``from_id`` is not an approach of the scenario.
    """
    origin = _approach(scenario, from_id)
    if turn == "u_turn":
        return [(from_id, 1.0)] if origin.exit_lanes > 0 else []
    primary = destination(scenario, from_id, turn)
    if primary is None:
        return []
    over = turn == "through" and origin.flyover
    if has_explicit_groups(scenario):
        # explicit grouping: the best-matching road plus every other road of its parallel_group, at any angle
        first = _approach(scenario, primary)
        arms = [first]
        if first.parallel_group:
            arms += [
                a for a in scenario.approaches
                if a.id not in (from_id, primary) and a.parallel_group == first.parallel_group
                and a.exit_lanes > 0 and not (over and a.role != "main")
            ]
    else:
        target = (origin.bearing_deg + _TURN_OFFSET[turn]) % 360.0
        cands: list[tuple[float, int, Approach]] = []
        for idx, arm in enumerate(scenario.approaches):
            if arm.id == from_id or arm.exit_lanes == 0:
                continue
            if over and arm.role != "main":
                continue
            cands.append((angular_difference(arm.bearing_deg, target), idx, arm))
        best = min(cands, key=lambda c: (_q(c[0], 1e9), c[1]))[2]
        group = [
            c for c in cands
            if c[0] <= MAX_TARGET_GAP_DEG
            and angular_difference(c[2].bearing_deg, best.bearing_deg) <= PARALLEL_SPLIT_DEG
        ]
        arms = [c[2] for c in group]
    if not over:
        # a flyover main road with service roads hands its at-grade turns to one service road
        for main in [a for a in arms if a.role == "main" and a.flyover]:
            svc = _service_for_flyover(scenario, origin, main)
            if svc is None:
                continue
            family = {main.id} | {a.id for a in scenario.approaches if a.role == "service" and a.service_of == main.id}
            if primary in family:
                svc = _approach(scenario, primary)  # `destination` already chose the member
            arms = [a for a in arms if a.id not in family]
            arms.append(svc)
    if not any(a.id == primary for a in arms):
        arms.append(_approach(scenario, primary))
    order = {a.id: i for i, a in enumerate(scenario.approaches)}
    arms.sort(key=lambda a: order[a.id])
    split = next(
        (m.split for m in scenario.movements if m.from_approach == from_id and m.turn == turn and m.split), None
    )
    weights = {a.id: float(a.exit_lanes) for a in arms}
    if split:
        chosen = {k: float(v) for k, v in split.items() if k in weights and v > 0}
        if chosen:
            weights = chosen
    total = sum(weights.values())
    out = [(a.id, weights[a.id] / total) for a in arms if a.id in weights]
    out.sort(key=lambda t: (-_q(t[1], 1e9), t[0] != primary))
    return out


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
