"""v0.12 corner radius in the engines: the analytic left-turn factor, the SUMO node radius and left-turn speed."""

from __future__ import annotations

import math
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from imvt.engine import analytic, sumo
from imvt.models import Approach, Control, Movement, MovementRef, Scenario, SignalPhase

ARMS = [("N", 0), ("E", 90), ("S", 180), ("W", 270)]
SPLIT = [("left", 0.2), ("through", 0.6), ("right", 0.2)]
needs_sumo = pytest.mark.skipif(not sumo.is_available(), reason="SUMO not installed")


def make(radii: dict[str, float | None] | float | None = None, control_type="signal", vol=400.0) -> Scenario:
    def r(i: str):
        return radii.get(i) if isinstance(radii, dict) else radii

    approaches = [Approach(id=i, bearing_deg=b, lanes=2, exit_lanes=2, corner_radius_m=r(i)) for i, b in ARMS]
    movements = [Movement(from_approach=i, turn=t, volume_vph=vol * f) for i, _ in ARMS for t, f in SPLIT]
    phases = [
        SignalPhase(
            name=name,
            green_s=30,
            movements=[MovementRef(from_approach=i, turn=t) for i in arms for t, _ in SPLIT],
        )
        for name, arms in (("NS", "NS"), ("EW", "EW"))
    ]
    return Scenario(
        approaches=approaches,
        movements=movements,
        control=Control(type=control_type, phases=phases, amber_s=3, all_red_s=2),
        vehicle_mix={"car": 1.0},
        pcu_factors={"car": 1.0},
    )


# ---------------------------------------------------------------- model
def test_corner_radius_validation():
    assert Approach(id="N", bearing_deg=0).corner_radius_m is None
    assert Approach(id="N", bearing_deg=0, corner_radius_m=12).corner_radius_m == 12
    for bad in (2.9, 50.1, -1):
        with pytest.raises(ValueError):
            Approach(id="N", bearing_deg=0, corner_radius_m=bad)


# ---------------------------------------------------------------- analytic
def test_left_turn_factor_automatic_is_unchanged_and_monotone():
    assert analytic.left_turn_factor(None) == analytic.TURN_FACTORS["left"] == 0.90
    assert analytic.left_turn_factor(analytic.CORNER_REF_RADIUS_M) == pytest.approx(0.90)
    radii = [3, 6, 10, 12, 25, 40, 50]
    f = [analytic.left_turn_factor(r) for r in radii]
    assert f == sorted(f) and f[0] < f[-1]
    lo, hi = analytic.LEFT_FACTOR_RANGE
    assert all(lo <= x <= hi for x in f)
    assert analytic.left_turn_factor(6) < 0.90 < analytic.left_turn_factor(25)
    assert abs(analytic.left_turn_factor(25) - 0.90) < 0.08, "mild"


def test_corner_radius_of_a_turn_is_the_average_with_auto_as_ten():
    a, b = Approach(id="N", bearing_deg=0, corner_radius_m=6), Approach(id="E", bearing_deg=90, corner_radius_m=25)
    assert analytic.corner_radius_m(a, b) == 15.5
    assert analytic.corner_radius_m(a, Approach(id="S", bearing_deg=180)) == 8
    assert analytic.corner_radius_m(Approach(id="S", bearing_deg=180), Approach(id="W", bearing_deg=270)) is None
    assert analytic.corner_radius_m(a, None) == 8


def test_left_movements_use_the_radius_other_turns_do_not():
    def factors(sc):
        movs, _ = analytic._build(sc)
        return {(m.from_id, m.turn): m.f_turn for m in movs}

    base, sharp, smooth = factors(make()), factors(make(6)), factors(make(25))
    assert base[("N", "left")] == 0.90
    assert sharp[("N", "left")] < base[("N", "left")] < smooth[("N", "left")]
    for turn in ("through", "right", "u_turn"):
        for key in base:
            if key[1] == turn:
                assert base[key] == sharp[key] == smooth[key]


def test_wider_corner_lowers_left_turn_delay_in_the_results():
    def left_vc(sc):
        res = analytic.evaluate(sc)
        return sum(m.v_c for m in res.movements if m.turn == "left")

    assert left_vc(make(6)) > left_vc(make()) > left_vc(make(25))


def test_unset_radius_leaves_results_identical():
    assert analytic.evaluate(make()).model_dump() == analytic.evaluate(make(None)).model_dump()


# ---------------------------------------------------------------- SUMO inputs
def test_sumo_node_radius_and_left_connection_speed(tmp_path):
    f = sumo.build_files(make({"N": 6, "E": 25}, control_type="uncontrolled"), tmp_path)
    nodes = ET.parse(f["nod"]).getroot().findall("node")
    centre = next(n for n in nodes if n.get("id") == "C")
    assert float(centre.get("radius")) == pytest.approx((6 + 25 + 10 + 10) / 4, abs=0.01)
    cons = ET.parse(f["con"]).getroot().findall("connection")
    speeds = {(c.get("from"), c.get("to")): float(c.get("speed")) for c in cons if c.get("speed")}
    assert speeds, "left turns carry a speed"
    # N's left turn goes into E (left-hand traffic: the kerb-side turn): average of 6 and 25
    left_n = next(v for (a, b), v in speeds.items() if a == "in_N")
    assert left_n == pytest.approx(min(40 / 3.6, math.sqrt(2.5 * 15.5)), abs=0.01)
    assert all(a.startswith("in_") for a, _ in speeds)


def test_sumo_inputs_unchanged_without_radii(tmp_path):
    f = sumo.build_files(make(control_type="uncontrolled"), tmp_path)
    centre = next(n for n in ET.parse(f["nod"]).getroot().findall("node") if n.get("id") == "C")
    assert centre.get("radius") is None
    assert all(c.get("speed") is None for c in ET.parse(f["con"]).getroot().findall("connection"))


def _net_internal(sc: Scenario, tmp: Path) -> list[tuple[str, float, float]]:
    f = sumo.build_files(sc, tmp)
    cmd = [
        "netconvert",
        "--node-files",
        f["nod"].name,
        "--edge-files",
        f["edg"].name,
        "--connection-files",
        f["con"].name,
        "--output-file",
        f["net"].name,
        "--lefthand",
        "true",
        "--no-warnings",
        "true",
        "--no-turnarounds",
        "true",
    ]
    subprocess.run(cmd, cwd=tmp, check=True, capture_output=True)
    out = []
    for e in ET.parse(f["net"]).getroot().findall("edge"):
        if e.get("function") == "internal":
            lane = e.find("lane")
            out.append((e.get("id"), float(lane.get("length")), float(lane.get("speed"))))
    return out


@needs_sumo
def test_netconvert_turns_follow_the_radius(tmp_path):
    """A larger radius opens the junction up (longer internal lanes) and left-turn lanes carry sqrt(2.5 R)."""
    sizes = {}
    for r in (None, 6, 25):
        d = tmp_path / f"r{r}"
        d.mkdir()
        lanes = _net_internal(make(r, control_type="uncontrolled"), d)
        sizes[r] = max(ln for _, ln, _ in lanes)
        if r is not None:
            speeds = sorted({round(s, 2) for _, _, s in lanes})
            want = round(min(40 / 3.6, math.sqrt(2.5 * r)), 2)
            assert want in speeds, f"R={r}: a left-turn lane at {want} m/s in {speeds}"
    assert sizes[6] < sizes[25]
    assert sizes[None] <= sizes[25]


@needs_sumo
def test_sumo_run_with_smooth_corners(tmp_path):
    res = sumo.evaluate(make(25, vol=250), sim_seconds=300)
    assert res.movements and all(m.delay_s >= 0 for m in res.movements)
