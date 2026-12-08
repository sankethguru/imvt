"""Conflicting greens inside one signal phase (warning only, never blocking).

Pure function, mirrored in JavaScript (``web/js/signal-plan.js``, ``phaseConflicts``); the two are parity-tested
against ``web-tests/signal-conflicts-v10.json``.

Rule (left-hand traffic)
------------------------
Each green movement is a chord across the junction circle from its entry point to its exit point. A road with bearing
``b`` has its entry lane on the left of the traffic, at ``b + LANE_DEG``, and its exit lane at ``b - LANE_DEG`` (angles
clockwise from north). The exit road of a movement is the one ``geometry.destination`` picks. For two green movements of
the same phase that start on *different* roads:

* ``merge``: both leave along the same exit road.
* ``cross``: the two chords cross (their end points alternate around the circle). A straight against a crossing
  straight, a right turn across a crossing straight, a right turn against an opposing left, ... Opposing straights
  and two lefts into different roads do not cross.
* ``gives_way``: a ``cross`` where one movement is a right turn and the other the opposing straight. It still
  runs, the right turn just has to give way.

Free-left movements, grade-separated movements, banned (not allowed) movements, movements without a destination road
and the movements of the same road never conflict. A U-turn conflicts only through the shared exit road (``merge``).
"""

from __future__ import annotations

import math

from imvt.engine import geometry
from imvt.models import Scenario

LANE_DEG = 5.0
OPPOSING_TOL_DEG = 30.0
TURN_ORDER = ("left", "through", "right", "u_turn")


def _mod360(x: float) -> float:
    return ((x % 360.0) + 360.0) % 360.0


def _r6(x: float) -> float:
    return _mod360(math.floor(x * 1e6 + 0.5) / 1e6)


def _interleave(a: tuple[float, float], b: tuple[float, float]) -> bool:
    length = _mod360(a[1] - a[0])
    inside = []
    for p in b:
        d = _mod360(p - a[0])
        if d == 0.0 or d == length:
            return False  # shared end point: no strict crossing
        inside.append(0.0 < d < length)
    return inside[0] != inside[1]


def _movements(scenario: Scenario) -> list[dict]:
    """Allowed at-grade, signalised movements in a stable order, with their chord."""
    free = {a.id for a in scenario.approaches if a.free_left}
    arms = {a.id: (i, a) for i, a in enumerate(scenario.approaches)}
    out = []
    for m in scenario.movements:
        if not m.allowed or m.from_approach not in arms:
            continue
        if geometry.is_grade_separated(scenario, m) or (m.turn == "left" and m.from_approach in free):
            continue
        to_id = geometry.destination(scenario, m.from_approach, m.turn)
        if to_id is None:
            continue
        origin = arms[m.from_approach][1]
        dest = arms[to_id][1]
        out.append(
            {
                "from": m.from_approach,
                "turn": m.turn,
                "to": to_id,
                "order": (arms[m.from_approach][0], TURN_ORDER.index(m.turn)),
                "bearing": origin.bearing_deg,
                "chord": (_r6(origin.bearing_deg + LANE_DEG), _r6(dest.bearing_deg - LANE_DEG)),
            }
        )
    return out


def _kind(a: dict, b: dict) -> str | None:
    if a["to"] == b["to"]:
        return "merge"
    if not _interleave(a["chord"], b["chord"]):
        return None
    for r, t in ((a, b), (b, a)):
        if r["turn"] == "right" and t["turn"] == "through":
            gap = geometry.angular_difference(t["bearing"], r["bearing"] + 180.0)
            if gap <= OPPOSING_TOL_DEG:
                return "gives_way"
    return "cross"


def phase_conflicts(scenario: Scenario) -> list[dict]:
    """Conflicting green pairs per phase: ``[{phase, a: {from_approach, turn}, b: {...}, kind}]`` (phase is 0-based).

    Order: by phase, then by pair in road order (``scenario.approaches``) and turn order (left, through, right, u_turn).
    Empty unless the control is a signal.
    """
    if scenario.control.type != "signal":
        return []
    by_key = {(m["from"], m["turn"]): m for m in _movements(scenario)}
    result = []
    for pi, phase in enumerate(scenario.control.phases):
        seen = {(r.from_approach, r.turn) for r in phase.movements}
        movs = sorted((by_key[k] for k in seen if k in by_key), key=lambda m: m["order"])
        for i, a in enumerate(movs):
            for b in movs[i + 1 :]:
                if a["from"] == b["from"]:
                    continue
                kind = _kind(a, b)
                if kind:
                    result.append(
                        {
                            "phase": pi,
                            "a": {"from_approach": a["from"], "turn": a["turn"]},
                            "b": {"from_approach": b["from"], "turn": b["turn"]},
                            "kind": kind,
                        }
                    )
    return result


_TURN_WORD = {"left": "left", "through": "straight", "right": "right", "u_turn": "U-turn"}


def describe(scenario: Scenario, conflict: dict) -> str:
    """Plain-language sentence for one conflict (used for ``Results.warnings``)."""
    phases = scenario.control.phases

    def road(rid: str) -> str:
        name = next((a.name for a in scenario.approaches if a.id == rid), "")
        return name or f"Road {rid}"

    def mv(ref: dict) -> str:
        return f"{road(ref['from_approach'])} {_TURN_WORD[ref['turn']]}"

    p = phases[conflict["phase"]]
    pname = f"phase {conflict['phase'] + 1}" + (f" ({p.name})" if p.name else "")
    how = {
        "merge": "run into the same exit road",
        "cross": "cross each other",
        "gives_way": "meet, so the right turn has to give way",
    }[conflict["kind"]]
    return f"Conflicting greens in {pname}: {mv(conflict['a'])} and {mv(conflict['b'])} {how}"
