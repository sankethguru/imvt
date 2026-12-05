"""v0.6: traffic split over parallel destination roads (split carriageways, parallel roads, explicit overrides)."""

from __future__ import annotations

import json
import math
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from imvt.engine import analytic, geometry, sumo
from imvt.engine.geometry import destination, destinations
from imvt.models import Approach, Control, Movement, Scenario

TABLE = json.loads((Path(__file__).resolve().parent.parent / "web-tests" / "destinations-v06.json").read_text())


def arm(id_: str, bearing: float, lanes: int = 2, exit_lanes: int = 2, off=(0.0, 0.0), **kw) -> Approach:
    return Approach(id=id_, bearing_deg=bearing, lanes=lanes, exit_lanes=exit_lanes, attach_offset_m=off, **kw)


def cross(*extra: Approach, drop: str = "") -> list[Approach]:
    base = [arm("N", 0), arm("E", 90), arm("S", 180), arm("W", 270)]
    return [a for a in base if a.id != drop] + list(extra)


def test_python_matches_the_shared_table() -> None:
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


def test_split_carriageway_has_one_road_per_direction() -> None:
    sc = Scenario(approaches=cross(arm("N1", 0, 0, 2, (-5, 0)), arm("N2", 0, 2, 0, (5, 0)), drop="N"))
    for turn, origin in (("right", "E"), ("through", "S"), ("left", "W")):
        assert destinations(sc, origin, turn) == [("N1", 1.0)]  # type: ignore[arg-type]
    assert destinations(sc, "N2", "u_turn") == []
    assert destination(sc, "N2", "through") == "S"


def test_reverse_split_carriageway() -> None:
    sc = Scenario(approaches=cross(arm("S1", 180, 0, 2, (5, 0)), arm("S2", 180, 2, 0, (-5, 0)), drop="S"))
    assert destinations(sc, "N", "through") == [("S1", 1.0)]
    assert destinations(sc, "S2", "through") == [("N", 1.0)]


def test_parallel_roads_share_by_exit_lanes_and_override() -> None:
    arms = cross(arm("NP", 0, 2, 1, (30, 0)), drop="N") + [arm("N", 0, 2, 3)]
    sc = Scenario(approaches=arms)
    got = dict(destinations(sc, "E", "right"))
    assert got == pytest.approx({"N": 0.75, "NP": 0.25})
    sc.movements = [Movement(from_approach="E", turn="right", split={"N": 1, "NP": 3})]
    assert dict(destinations(sc, "E", "right")) == pytest.approx({"N": 0.25, "NP": 0.75})
    # a destination outside the candidates or with zero weight is ignored
    sc.movements = [Movement(from_approach="E", turn="right", split={"NP": 1, "W": 4, "N": 0})]
    assert destinations(sc, "E", "right") == [("NP", 1.0)]
    sc.movements = [Movement(from_approach="E", turn="right", split={"W": 4})]
    assert dict(destinations(sc, "E", "right")) == pytest.approx({"N": 0.75, "NP": 0.25})


def test_roads_more_than_12_degrees_apart_are_not_parallel() -> None:
    sc = Scenario(approaches=cross(arm("NQ", 25, 2, 2, (60, 0))))
    assert destinations(sc, "S", "through") == [("N", 1.0)]


def test_flyover_service_tie_break_still_holds() -> None:
    inter = next(c for c in TABLE if c["name"] == "flyover_main_with_service_roads")
    sc = Scenario(approaches=[Approach(**a) for a in inter["approaches"]])
    assert destinations(sc, "E", "right") == [("NR", 1.0)]
    assert destinations(sc, "S", "through") == [("N", 1.0)]  # over the flyover
    assert destinations(sc, "NR", "through") == [("SL", 1.0)]


def _roundabout(split=None) -> Scenario:
    arms = cross(arm("NP", 0, 2, 2, (30, 0)))
    moves = [Movement(from_approach=a.id, turn="through", volume_vph=300) for a in arms]
    moves.append(Movement(from_approach="E", turn="right", volume_vph=200, split=split))
    return Scenario(
        approaches=arms, movements=moves, vehicle_mix={"car": 1.0},
        control=Control(type="roundabout", circulating_lanes=1),
    )


def test_analytic_reports_split_and_uses_shares_for_circulating_flow() -> None:
    sc = _roundabout()
    res = analytic.evaluate(sc)
    mr = next(m for m in res.movements if m.from_approach == "E" and m.turn == "right")
    assert mr.split == pytest.approx({"N": 0.5, "NP": 0.5})
    assert mr.volume_vph == 200
    # the E right turn circulates E -> N / NP: passing arms strictly between them in clockwise order is none for
    # a 90-degree turn, so every other entry sees only its own through flows; check one entry by hand
    s = sc
    for entry in ("S", "W"):
        v_c = 0.0
        for m in s.movements:
            if m.from_approach == entry:
                continue
            for to, share in destinations(s, m.from_approach, m.turn):
                if geometry.passes_in_front_of(s, m.from_approach, to, entry):
                    v_c += m.volume_vph * share
        cap = 1380 * math.exp(-1.02e-3 * v_c)
        t = next(m for m in res.movements if m.from_approach == entry and m.turn == "through")
        assert t.v_c == pytest.approx(300 / cap)
    plain = next(m for m in res.movements if m.from_approach == "S" and m.turn == "through")
    assert plain.split == pytest.approx({"N": 0.5, "NP": 0.5})


def test_explicit_split_changes_roundabout_circulating_flow() -> None:
    base = analytic.evaluate(_roundabout())
    skew = analytic.evaluate(_roundabout({"N": 1, "NP": 0.0001}))
    mr = next(m for m in skew.movements if m.from_approach == "E" and m.turn == "right")
    assert mr.split["N"] > 0.99
    assert base.movements != skew.movements


def _sumo_scenario(split=None) -> Scenario:
    arms = cross(arm("NP", 0, 2, 2, (30, 0)))
    moves = [
        Movement(from_approach=a.id, turn=t, volume_vph=v) for a in arms for t, v in (("through", 300), ("right", 100))
    ]
    for m in moves:
        if m.from_approach == "S" and m.turn == "through":
            m.volume_vph = 600
            m.split = split
    return Scenario(approaches=arms, movements=moves, vehicle_mix={"car": 1.0}, control=Control(type="uncontrolled"))


def test_sumo_flows_are_split_by_share(tmp_path: Path) -> None:
    sc = _sumo_scenario({"N": 1, "NP": 3})
    files = sumo.build_files(sc, tmp_path)
    flows = ET.parse(files["rou"]).getroot().findall("flow")
    through = {}
    for f in flows:
        if f.get("from") == "in_S" and f.get("to") in ("out_N", "out_NP") and f.get("id", "").startswith("m"):
            through.setdefault(f.get("to"), 0.0)
            through[f.get("to")] += float(f.get("vehsPerHour"))
    # S has through 600 (split 1:3) and right 100 (E side, not these roads): N gets 150, NP 450
    assert through["out_N"] == pytest.approx(150)
    assert through["out_NP"] == pytest.approx(450)
    cons = ET.parse(files["con"]).getroot().findall("connection")
    assert {c.get("to") for c in cons if c.get("from") == "in_S"} >= {"out_N", "out_NP"}


@pytest.mark.skipif(not sumo.is_available(), reason="SUMO not installed")
def test_sumo_runs_a_parallel_road_scenario_and_reports_the_split() -> None:
    res = sumo.evaluate(_sumo_scenario(), sim_seconds=600, seed=2)
    mr = next(m for m in res.movements if m.from_approach == "S" and m.turn == "through")
    assert mr.split == pytest.approx({"N": 0.5, "NP": 0.5})
    assert mr.delay_s >= 0 and mr.volume_vph == 600
