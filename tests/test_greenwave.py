"""Green-wave offsets (v0.8) with hand-computed cases, plus the shared parity table for the JS mirror."""

import json
import os
from pathlib import Path

import pytest
from netfix import corridor, junction

from imvt import greenwave, network
from imvt.engine import analytic
from imvt.models import Network

TABLE = Path(__file__).resolve().parent.parent / "web-tests" / "greenwave-v08.json"


def test_three_junction_corridor_forward_by_hand():
    # 300 m at 30 km/h: v = 30 / 3.6 = 8.3333 m/s, so 300 m = 36 s and 600 m = 72 s.
    # Cycle = 2 x (40 + 3 + 2) = 90 s; every junction runs E-W second, so the coordinated phase starts at 45 s.
    # offset_k = (D_k / v + s_1 - s_k) mod 90 = 0, 36, 72.
    n = corridor(3, spacing_m=300, cycle_s=90)
    plan = greenwave.green_wave_plan(n)
    assert plan.cycle_s == 90.0
    assert plan.travel_s == {"J1": 0.0, "J2": pytest.approx(36.0), "J3": pytest.approx(72.0)}
    assert plan.offsets_s == {"J1": 0.0, "J2": 36.0, "J3": 72.0}
    assert greenwave.green_wave_offsets(n) == plan.offsets_s
    assert plan.greens_s["J2"] == [40.0, 40.0]


def test_phase_order_shifts_offset():
    # J2 serves E-W first (s = 0) while J1 serves it second (s = 45): offset_2 = (36 + 45 - 0) mod 90 = 81
    n = corridor(3)
    n.junctions[1] = junction("J2", 40, 40, ew_first=True, arm_len=150)
    assert greenwave.green_wave_offsets(n) == {"J1": 0.0, "J2": 81.0, "J3": 72.0}


def test_two_directions_minimise_squared_misalignment():
    # Two junctions, 36 s apart, C = 90. Forward error e_f = wrap(o - 36), backward e_b = wrap(-o - 36).
    # o = 45: e_f = 9, e_b = wrap(-81) = 9, cost 162. o = 44: 64 + 100 = 164; o = 46: 100 + 64 = 164. So 45.
    n = corridor(2)
    n.green_wave.direction = "both"
    assert greenwave.green_wave_offsets(n) == {"J1": 0.0, "J2": 45.0}


def test_two_directions_three_junctions_matches_brute_force():
    n = corridor(3)
    n.green_wave.direction = "both"
    got = greenwave.green_wave_offsets(n)
    c, f, b = 90, [0, 36, 72], [72, 36, 0]

    def cost(o: list[int]) -> float:
        w = greenwave.wrap
        tot = 0.0
        for k in range(3):
            tot += w(o[k] - o[0] - f[k], c) ** 2 + w(o[k] - o[2] - b[k], c) ** 2
        return tot

    best = min(cost([0, o2, o3]) for o2 in range(90) for o3 in range(90))
    assert cost([0, int(got["J2"]), int(got["J3"])]) == pytest.approx(best)
    assert got["J1"] == 0.0


def test_reversed_route():
    n = corridor(3)
    n.green_wave.route = ["J3", "J2", "J1"]
    assert greenwave.green_wave_offsets(n) == {"J3": 0.0, "J2": 36.0, "J1": 72.0}


def test_common_cycle_scales_greens():
    # J1 cycle 60 (greens 25/25), J2 and J3 90: common cycle 90; J1 phase time 30 -> 45 so green 45 - 5 = 40.
    n = corridor(3, cycle_s=90)
    n.junctions[0] = junction("J1", 25, 25, arm_len=150)
    plan = greenwave.green_wave_plan(n)
    assert plan.cycle_s == 90.0
    assert plan.greens_s["J1"] == pytest.approx([40.0, 40.0])
    out, _ = greenwave.apply_green_wave(n)
    assert [p.green_s for p in out.junctions[0].scenario.control.phases] == pytest.approx([40.0, 40.0])
    assert out.green_wave.enabled and out.junctions[2].offset_s == 72.0


def test_speed_rounds_offsets_to_whole_seconds():
    # 400 m at 50 km/h = 28.8 s -> 29, 800 m = 57.6 s -> 58
    n = corridor(3, spacing_m=400)
    n.green_wave.speed_kmh = 50
    assert greenwave.green_wave_offsets(n) == {"J1": 0.0, "J2": 29.0, "J3": 58.0}


def test_auto_timing_uses_webster_cycle_and_fixes_timing():
    n = corridor(3)
    for j in n.junctions:
        j.scenario.control.auto_timing = True
    n.junctions[1].scenario.control.phases[0].green_s = 20
    solved = network.solve_volumes(n)
    cycles = [analytic.webster_timing(j.scenario).cycle_s for j in solved.junctions]
    out, plan = greenwave.apply_green_wave(n)
    assert plan.cycle_s == pytest.approx(max(cycles))
    for j in out.junctions:
        assert not j.scenario.control.auto_timing
        cyc = sum(p.green_s + 5 for p in j.scenario.control.phases)
        assert cyc == pytest.approx(plan.cycle_s)


def test_errors():
    n = corridor(3)
    n.green_wave.route = ["J1"]
    with pytest.raises(ValueError, match="at least 2"):
        greenwave.green_wave_plan(n)
    n.green_wave.route = ["J1", "J3"]
    with pytest.raises(ValueError, match="not joined"):
        greenwave.green_wave_plan(n)
    n = corridor(2)
    n.junctions[1].scenario.control.type = "uncontrolled"
    with pytest.raises(ValueError, match="not signal-controlled"):
        greenwave.green_wave_plan(n)


# --------------------------------------------------------------------------------------------------------------------
# parity table shared with web-tests (N3's JS mirror reads it)
# --------------------------------------------------------------------------------------------------------------------
def _cases() -> list[tuple[str, Network]]:
    cases: list[tuple[str, Network]] = []
    cases.append(("two_junctions_forward", corridor(2)))
    cases.append(("three_junctions_forward_300m_30kmh_90s", corridor(3)))
    n = corridor(3)
    n.junctions[1] = junction("J2", 40, 40, ew_first=True, arm_len=150)
    cases.append(("three_junctions_middle_serves_ew_first", n))
    n = corridor(2)
    n.green_wave.direction = "both"
    cases.append(("two_junctions_both", n))
    n = corridor(3)
    n.green_wave.direction = "both"
    cases.append(("three_junctions_both", n))
    n = corridor(3)
    n.green_wave.route = ["J3", "J2", "J1"]
    cases.append(("three_junctions_reversed_route", n))
    n = corridor(3)
    n.junctions[0] = junction("J1", 25, 25, arm_len=150)
    cases.append(("mixed_cycles_scaled_to_90", n))
    n = corridor(3, spacing_m=400)
    n.green_wave.speed_kmh = 50
    cases.append(("three_junctions_400m_50kmh_rounding", n))
    n = corridor(3)
    for j in n.junctions:
        j.scenario.control.auto_timing = True
    n.junctions[1].scenario.control.phases[0].green_s = 20
    cases.append(("three_junctions_auto_timing", n))
    return cases


def _row(name: str, n: Network) -> dict:
    plan = greenwave.green_wave_plan(n)
    row: dict = {"name": name, "network": n.model_dump(mode="json")}
    if any(j.scenario.control.auto_timing for j in n.junctions):
        solved = network.solve_volumes(n)
        row["webster"] = {
            j.id: {"cycle_s": t.cycle_s, "greens_s": t.greens_s}
            for j in solved.junctions
            if j.scenario.control.auto_timing
            for t in [analytic.webster_timing(j.scenario)]
        }
    row["expected"] = {"cycle_s": plan.cycle_s, "offsets_s": plan.offsets_s, "greens_s": plan.greens_s}
    return row


def _table() -> dict:
    return {
        "description": (
            "Parity table for green_wave_offsets (Python imvt/greenwave.py and the JS mirror). Each case: a Network, "
            "optional `webster` (cycle and greens per auto_timing junction, so the mirror needs no Webster code), and "
            "the expected common cycle, whole-second offsets and scaled greens. Regenerate with "
            "IMVT_WRITE_GREENWAVE_TABLE=1 pytest tests/test_greenwave.py."
        ),
        "cases": [_row(name, n) for name, n in _cases()],
    }


def test_parity_table_is_current():
    table = _table()
    if os.environ.get("IMVT_WRITE_GREENWAVE_TABLE"):
        TABLE.write_text(json.dumps(table, separators=(",", ":")) + "\n")
    stored = json.loads(TABLE.read_text())
    assert len(stored["cases"]) >= 6
    assert json.loads(json.dumps(table)) == stored


def test_parity_table_replays_through_model():
    for case in json.loads(TABLE.read_text())["cases"]:
        n = Network.model_validate(case["network"])
        plan = greenwave.green_wave_plan(n)
        assert plan.offsets_s == case["expected"]["offsets_s"], case["name"]
        assert plan.cycle_s == pytest.approx(case["expected"]["cycle_s"]), case["name"]
