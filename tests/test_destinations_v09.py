"""v0.9: explicit parallel groups (the user's choice, never the angle) and the legacy automatic rule."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from imvt.engine import geometry
from imvt.engine.geometry import assign_legacy_groups, destinations, has_explicit_groups, legacy_groups
from imvt.models import Approach, Movement, Scenario

TABLE = json.loads((Path(__file__).resolve().parent.parent / "web-tests" / "destinations-v09.json").read_text())


def arm(id_: str, bearing: float, lanes: int = 2, exit_lanes: int = 2, off=(0.0, 0.0), **kw) -> Approach:
    return Approach(id=id_, bearing_deg=bearing, lanes=lanes, exit_lanes=exit_lanes, attach_offset_m=off, **kw)


def cross(*extra: Approach, drop: str = "") -> list[Approach]:
    base = [arm("N", 0), arm("E", 90), arm("S", 180), arm("W", 270)]
    return [a for a in base if a.id != drop] + list(extra)


def test_python_matches_the_shared_table() -> None:
    assert len(TABLE) >= 12
    for case in TABLE:
        sc = Scenario(
            approaches=[Approach(**a) for a in case["approaches"]],
            movements=[Movement(**m) for m in case["movements"]],
        )
        for key, want in case["expected"].items():
            fid, turn = key.split(":")
            got = destinations(sc, fid, turn)  # type: ignore[arg-type]
            assert [t for t, _ in got] == [t for t, _ in want], (case["name"], key)
            assert [s for _, s in got] == pytest.approx([s for _, s in want], abs=1e-6), (case["name"], key)


def test_group_members_share_at_any_angle() -> None:
    # N has 3 exit lanes, NP 1; NP is 35 degrees off but in the same group: shares follow the exit lanes
    arms = cross(arm("NP", 35, 2, 1, (30, 0), parallel_group="G"), drop="N") + [arm("N", 0, 2, 3, parallel_group="G")]
    sc = Scenario(approaches=arms)
    assert dict(destinations(sc, "E", "right")) == pytest.approx({"N": 0.75, "NP": 0.25})  # type: ignore[arg-type]


def test_close_roads_without_a_group_are_not_parallel_once_groups_exist() -> None:
    arms = [arm("N", 0, parallel_group="A"), arm("E", 90, parallel_group="B"), arm("S", 180), arm("W", 270),
            arm("NP", 5, 2, 2, (30, 0))]
    sc = Scenario(approaches=arms)
    assert has_explicit_groups(sc)
    assert destinations(sc, "E", "right") == [("N", 1.0)]
    # the same roads without any group: the legacy 12 degree rule shares between them
    plain = Scenario(approaches=[a.model_copy(update={"parallel_group": None}) for a in arms])
    assert not has_explicit_groups(plain)
    assert dict(destinations(plain, "E", "right")) == pytest.approx({"N": 0.5, "NP": 0.5})  # type: ignore[arg-type]


def test_rotating_a_grouped_road_does_not_change_the_split() -> None:
    base = cross(arm("NP", 0, 2, 1, (30, 0), parallel_group="G"), drop="N") + [arm("N", 0, 2, 3, parallel_group="G")]
    ref = destinations(Scenario(approaches=base), "E", "right")
    for bearing in (0, 5, 12, 25, 40, 340):
        arms = [a.model_copy(update={"bearing_deg": bearing}) if a.id == "NP" else a for a in base]
        assert destinations(Scenario(approaches=arms), "E", "right") == ref, bearing  # type: ignore[arg-type]


def test_group_member_without_exit_lanes_and_the_origin_are_excluded() -> None:
    sc = Scenario(approaches=cross(arm("NP", 0, 2, 0, (30, 0), parallel_group="G"), drop="N")
                  + [arm("N", 0, 2, 2, parallel_group="G")])
    assert destinations(sc, "E", "right") == [("N", 1.0)]
    # N's own traffic never goes to the road it came from, but its group mate NP is a normal destination for others
    sc2 = Scenario(approaches=cross(arm("NP", 0, 2, 2, (30, 0), parallel_group="G"), drop="N")
                   + [arm("N", 0, 2, 2, parallel_group="G")])
    assert dict(destinations(sc2, "E", "right")) == pytest.approx({"N": 0.5, "NP": 0.5})  # type: ignore[arg-type]
    assert all(to != "N" for to, _ in destinations(sc2, "N", "through"))  # type: ignore[arg-type]


def test_explicit_split_weights_still_apply_to_a_group() -> None:
    arms = cross(arm("NP", 20, 2, 1, (30, 0), parallel_group="G"), drop="N") + [arm("N", 0, 2, 3, parallel_group="G")]
    sc = Scenario(approaches=arms, movements=[Movement(from_approach="E", turn="right", split={"N": 1, "NP": 3})])
    assert dict(destinations(sc, "E", "right")) == pytest.approx({"NP": 0.75, "N": 0.25})  # type: ignore[arg-type]


def test_legacy_groups_and_conversion() -> None:
    arms = cross(arm("NP", 8, 2, 1, (30, 0)), drop="N") + [arm("N", 0, 2, 3)]
    sc = Scenario(approaches=arms)
    groups = legacy_groups(sc)
    assert groups == {"NP": "P1", "N": "P1"}
    converted = assign_legacy_groups(sc)
    assert has_explicit_groups(converted)
    for turn, origin in (("right", "E"), ("through", "S"), ("left", "W")):
        assert destinations(converted, origin, turn) == destinations(sc, origin, turn)  # type: ignore[arg-type]
    assert assign_legacy_groups(converted) is converted  # runs once
    assert geometry.assign_legacy_groups(Scenario(approaches=cross())).approaches == cross()
    # a service road joins its main road whatever the angle
    svc = Scenario(approaches=[arm("N", 0), arm("NS", 30, role="service", service_of="N"), arm("E", 90)])
    assert legacy_groups(svc) == {"N": "P1", "NS": "P1"}
