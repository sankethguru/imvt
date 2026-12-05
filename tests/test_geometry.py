"""Tests for imvt.engine.geometry: turn destinations and roundabout circulation."""

from __future__ import annotations

import pytest

from imvt.engine.geometry import (
    angular_difference,
    clockwise_order,
    destination,
    passes_in_front_of,
)
from imvt.models import Approach, Scenario


def _arm(arm_id: str, bearing: float, exit_lanes: int = 2, exit_only: bool = False) -> Approach:
    return Approach(
        id=arm_id,
        bearing_deg=bearing,
        lanes=0 if exit_only else 2,
        exit_lanes=exit_lanes,
        exit_only=exit_only,
    )


def _scenario(*arms: Approach) -> Scenario:
    return Scenario(approaches=list(arms))


def _cross(**exit_lanes: int) -> Scenario:
    """Four-arm cross: N 0, E 90, S 180, W 270. ``exit_lanes`` overrides keyed by arm id."""
    arms = [
        _arm("N", 0, exit_lanes.get("N", 2)),
        _arm("E", 90, exit_lanes.get("E", 2)),
        _arm("S", 180, exit_lanes.get("S", 2)),
        _arm("W", 270, exit_lanes.get("W", 2)),
    ]
    return _scenario(*arms)


# --- helpers ---------------------------------------------------------------


@pytest.mark.parametrize(
    ("a", "b", "expected"),
    [(350, 10, 20), (10, 350, 20), (0, 180, 180), (90, 90, 0), (270, 90, 180), (355, 5, 10)],
)
def test_angular_difference_wraps(a: float, b: float, expected: float) -> None:
    assert angular_difference(a, b) == pytest.approx(expected)


# --- four-arm cross -------------------------------------------------------


@pytest.mark.parametrize(
    ("from_id", "turn", "expected"),
    [
        ("N", "left", "E"),
        ("N", "through", "S"),
        ("N", "right", "W"),
        ("N", "u_turn", "N"),
        ("E", "left", "S"),
        ("E", "through", "W"),
        ("E", "right", "N"),
        ("S", "left", "W"),
        ("S", "through", "N"),
        ("S", "right", "E"),
        ("W", "left", "N"),
        ("W", "through", "E"),
        ("W", "right", "S"),
        ("W", "u_turn", "W"),
    ],
)
def test_cross_destinations(from_id: str, turn: str, expected: str) -> None:
    assert destination(_cross(), from_id, turn) == expected  # type: ignore[arg-type]


def test_t_junction_without_opposite_arm_has_no_through() -> None:
    scenario = _scenario(_arm("N", 0), _arm("E", 90), _arm("W", 270))
    assert destination(scenario, "N", "through") is None
    assert destination(scenario, "N", "left") == "E"
    assert destination(scenario, "N", "right") == "W"


def test_arm_exactly_at_limit_is_still_destination_and_beyond_is_not() -> None:
    # From N, left target is 90. Arm at 150 is 60 away (allowed); arm at 151 is 61 away.
    within = _scenario(_arm("N", 0), _arm("X", 150), _arm("Y", 270))
    beyond = _scenario(_arm("N", 0), _arm("X", 151), _arm("Y", 270))
    assert destination(within, "N", "left") == "X"
    assert destination(beyond, "N", "left") is None


# --- skewed arms -----------------------------------------------------------


def test_skewed_arms_destinations() -> None:
    scenario = _scenario(_arm("A", 10), _arm("B", 95), _arm("C", 200), _arm("D", 280))
    expected = {
        "A": {"left": "B", "through": "C", "right": "D", "u_turn": "A"},
        "B": {"left": "C", "through": "D", "right": "A", "u_turn": "B"},
        "C": {"left": "D", "through": "A", "right": "B", "u_turn": "C"},
        "D": {"left": "A", "through": "B", "right": "C", "u_turn": "D"},
    }
    for from_id, turns in expected.items():
        for turn, target in turns.items():
            assert destination(scenario, from_id, turn) == target, (from_id, turn)  # type: ignore[arg-type]


def test_wraparound_across_north() -> None:
    # X at 350: left target 80 (Y), through 170 (Z), right 260 (W).
    scenario = _scenario(_arm("X", 350), _arm("Y", 80), _arm("Z", 170), _arm("W", 260))
    assert destination(scenario, "X", "left") == "Y"
    assert destination(scenario, "X", "through") == "Z"
    assert destination(scenario, "X", "right") == "W"


def test_clockwise_order_sorts_by_bearing() -> None:
    scenario = _scenario(_arm("D", 280), _arm("A", 10), _arm("C", 200), _arm("B", 95))
    assert clockwise_order(scenario) == ["A", "B", "C", "D"]


def test_clockwise_order_cross() -> None:
    scenario = _scenario(_arm("W", 270), _arm("S", 180), _arm("E", 90), _arm("N", 0))
    assert clockwise_order(scenario) == ["N", "E", "S", "W"]


# --- exit lanes ------------------------------------------------------------


def test_arm_with_no_exit_lanes_is_not_a_destination() -> None:
    scenario = _cross(E=0)
    # Left from N would be E, but E cannot receive traffic. Nearest remaining arm
    # is S (90 away from target 90 is 90 > 60), so there is no destination.
    assert destination(scenario, "N", "left") is None
    assert destination(scenario, "N", "right") == "W"
    # Through from W targets E, which is excluded; N and S are both 90 away.
    assert destination(scenario, "W", "through") is None


def test_u_turn_from_arm_without_exit_lanes_is_none() -> None:
    assert destination(_cross(N=0), "N", "u_turn") is None


def test_exit_only_arm_is_a_valid_destination() -> None:
    scenario = _scenario(_arm("N", 0), _arm("E", 90, exit_only=True), _arm("W", 270))
    assert destination(scenario, "N", "left") == "E"


def test_unknown_approach_raises() -> None:
    with pytest.raises(ValueError):
        destination(_cross(), "Q", "left")  # type: ignore[arg-type]


# --- passes_in_front_of ----------------------------------------------------


@pytest.mark.parametrize(
    ("from_id", "to_id", "entry_id", "expected"),
    [
        # left turns pass nothing
        ("N", "E", "S", False),
        ("N", "E", "W", False),
        # through from N to S passes E but not W
        ("N", "S", "E", True),
        ("N", "S", "W", False),
        # right from N to W passes E and S
        ("N", "W", "E", True),
        ("N", "W", "S", True),
        # from W to E passes N (wraparound across 0 degrees), not S
        ("W", "E", "N", True),
        ("W", "E", "S", False),
        # the destination and origin arms are never passed
        ("N", "S", "S", False),
        ("N", "S", "N", False),
    ],
)
def test_passes_in_front_of_cross(from_id: str, to_id: str, entry_id: str, expected: bool) -> None:
    assert passes_in_front_of(_cross(), from_id, to_id, entry_id) is expected


@pytest.mark.parametrize("entry_id", ["N", "E", "S", "W"])
def test_u_turn_passes_every_other_arm(entry_id: str) -> None:
    assert passes_in_front_of(_cross(), "N", "N", entry_id) is (entry_id != "N")


def test_passes_in_front_of_wraparound_skewed() -> None:
    # Arms at 350 (X), 40 (Y), 120 (Z), 250 (W). Clockwise X -> Z passes Y (at 40), not W (at 250).
    scenario = _scenario(_arm("X", 350), _arm("Y", 40), _arm("Z", 120), _arm("W", 250))
    assert passes_in_front_of(scenario, "X", "Z", "Y") is True
    assert passes_in_front_of(scenario, "X", "Z", "W") is False


def test_passes_in_front_of_unknown_entry_raises() -> None:
    with pytest.raises(ValueError):
        passes_in_front_of(_cross(), "N", "S", "Q")


# --- v0.5: flyover roads, service roads and joining-point offsets -------------


def _interchange() -> Scenario:
    """Cross with N and S as flyover roads, each with a service road on either side."""
    arms = [
        Approach(id="N", bearing_deg=0, flyover=True),
        Approach(id="S", bearing_deg=180, flyover=True),
        Approach(id="E", bearing_deg=90),
        Approach(id="W", bearing_deg=270),
    ]
    for main, bearing in (("N", 0), ("S", 180)):
        for side, x in (("e", 11.0), ("w", -11.0)):
            arms.append(
                Approach(
                    id=f"{main}{side}", bearing_deg=bearing, role="service", service_of=main,
                    lanes=1, exit_lanes=1, attach_offset_m=(x, 0.0),
                )
            )
    return Scenario(approaches=arms)


def test_flyover_through_goes_to_opposite_main_road() -> None:
    sc = _interchange()
    assert destination(sc, "N", "through") == "S"
    assert destination(sc, "S", "through") == "N"


def test_turns_into_a_flyover_road_use_its_service_road() -> None:
    sc = _interchange()
    # W is on the west; left from W heads north: the west service road is on W's side.
    assert destination(sc, "W", "left") == "Nw"
    assert destination(sc, "E", "right") == "Ne"
    assert destination(sc, "W", "right") == "Sw"
    assert destination(sc, "E", "left") == "Se"


def test_flyover_without_service_roads_keeps_the_main_destination() -> None:
    sc = Scenario(approaches=[Approach(id="N", bearing_deg=0, flyover=True), Approach(id="E", bearing_deg=90),
                              Approach(id="S", bearing_deg=180), Approach(id="W", bearing_deg=270)])
    assert destination(sc, "W", "left") == "N"
    assert destination(sc, "N", "through") == "S"


def test_flyover_at_grade_through_from_cross_road_uses_service_road() -> None:
    # a cross-road through movement lands on a main road only if that is the nearest bearing
    sc2 = Scenario(approaches=[Approach(id="W", bearing_deg=270), Approach(id="E", bearing_deg=90, flyover=True),
                               Approach(id="Ee", bearing_deg=90, role="service", service_of="E", lanes=1, exit_lanes=1,
                                        attach_offset_m=(0.0, -11.0)),
                               Approach(id="N", bearing_deg=0)])
    assert destination(sc2, "W", "through") == "Ee"


def test_service_road_through_continues_on_its_own_side() -> None:
    sc = _interchange()
    assert destination(sc, "Ne", "through") == "Se"
    assert destination(sc, "Nw", "through") == "Sw"
    assert destination(sc, "Ne", "left") == "E"


def test_service_road_without_exit_lanes_is_skipped() -> None:
    sc = _interchange()
    for arm in sc.approaches:
        if arm.id == "Nw":
            arm.exit_lanes = 0
    assert destination(sc, "W", "left") == "Ne"


def test_offsets_do_not_change_plain_destinations() -> None:
    sc = _cross()
    for arm in sc.approaches:
        arm.attach_offset_m = (arm.bearing_deg / 10.0, -arm.bearing_deg / 20.0)
    assert destination(sc, "N", "through") == "S"
    assert destination(sc, "E", "left") == "S"


def test_is_grade_separated() -> None:
    from imvt.engine.geometry import is_grade_separated
    from imvt.models import Movement

    sc = _interchange()
    assert is_grade_separated(sc, Movement(from_approach="N", turn="through"))
    assert not is_grade_separated(sc, Movement(from_approach="N", turn="left"))
    assert not is_grade_separated(sc, Movement(from_approach="E", turn="through"))
    assert is_grade_separated(sc, Movement(from_approach="E", turn="through", grade_separated=True))


def test_destinations_match_the_shared_js_parity_table() -> None:
    """web-tests/destinations-v05.json is also checked by the JS tests: both engines must agree."""
    import json
    from pathlib import Path

    table = json.loads((Path(__file__).resolve().parent.parent / "web-tests" / "destinations-v05.json").read_text())
    assert table
    for case in table:
        sc = Scenario(approaches=[Approach(**a) for a in case["approaches"]])
        turns = ("left", "through", "right", "u_turn")
        got = {f"{a.id}:{t}": destination(sc, a.id, t) for a in sc.approaches for t in turns}  # type: ignore[arg-type]
        assert got == case["expected"], case["name"]
