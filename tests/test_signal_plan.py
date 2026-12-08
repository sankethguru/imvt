# ruff: noqa: E501
"""Signal plan (v0.10): conflicting greens in one phase, hand-computed cases, the Python side of the JS parity table,
and the analytic engine's plain-language warnings."""

import json
import os
from pathlib import Path

import pytest

from imvt import osm
from imvt.engine import analytic, signal_conflicts
from imvt.models import Movement, MovementRef, Scenario, SignalPhase

TABLE = Path(__file__).resolve().parent.parent / "web-tests" / "signal-conflicts-v10.json"


def plan(arms: int = 4, phases=(), *, free_left=(), ban=(), grade_sep=(), flyover=(), uturn=(), names=None) -> Scenario:
    """Blank N/E/S/W junction with the given phases: each phase = list of "N:through" style strings (or "N" = all three)."""
    sc = osm.blank_junction(arms).model_copy(deep=True)
    for a in sc.approaches:
        if a.id in free_left:
            a.free_left = True
        if a.id in flyover:
            a.flyover = True
            a.grade_sep = "flyover"
        if names and a.id in names:
            a.name = names[a.id]
    for road in uturn:
        sc.movements.append(Movement(from_approach=road, turn="u_turn", volume_vph=10))
    for m in sc.movements:
        k = f"{m.from_approach}:{m.turn}"
        if k in ban:
            m.allowed = False
        if k in grade_sep:
            m.grade_separated = True
    out = []
    for i, ph in enumerate(phases):
        refs = []
        for item in ph:
            if ":" not in item:
                refs += [MovementRef(from_approach=item, turn=t) for t in ("left", "through", "right")]
            else:
                f, t = item.split(":")
                refs.append(MovementRef(from_approach=f, turn=t))
        out.append(SignalPhase(name=f"P{i + 1}", green_s=30, movements=refs))
    sc.control.phases = out
    return sc


def pairs(sc: Scenario):
    return [(c["phase"], f"{c['a']['from_approach']}:{c['a']['turn']}", f"{c['b']['from_approach']}:{c['b']['turn']}", c["kind"])
            for c in signal_conflicts.phase_conflicts(sc)]


def test_one_road_at_a_time_has_no_conflicts():
    assert pairs(plan(4, [["N"], ["E"], ["S"], ["W"]])) == []


def test_opposing_straights_and_two_lefts_do_not_conflict():
    assert pairs(plan(4, [["N:through", "S:through"]])) == []
    assert pairs(plan(4, [["N:left", "S:left"]])) == []
    # a left turn does not cross the opposing straight (left-hand traffic)
    assert pairs(plan(4, [["N:through", "S:through", "N:left", "S:left"]])) == []


def test_crossing_straights_conflict():
    assert pairs(plan(4, [["N:through", "E:through"]])) == [(0, "N:through", "E:through", "cross")]


def test_right_turn_against_opposing_straight_gives_way():
    # N right goes to W; S straight goes to N. The chords alternate around the circle: the right turn gives way.
    assert pairs(plan(4, [["N:right", "S:through"]])) == [(0, "N:right", "S:through", "gives_way")]


def test_merge_into_the_same_exit_road():
    # N left and S right both leave east
    assert pairs(plan(4, [["N:left", "S:right"]])) == [(0, "N:left", "S:right", "merge")]
    # W straight and N left both leave east
    assert pairs(plan(4, [["W:through", "N:left"]])) == [(0, "N:left", "W:through", "merge")]


def test_same_road_movements_never_conflict():
    assert pairs(plan(4, [["N"]])) == []


def test_free_left_banned_and_grade_separated_are_excluded():
    assert pairs(plan(4, [["N:left", "S:right"]], free_left=["N"])) == []
    assert pairs(plan(4, [["N:through", "E:through"]], ban=["E:through"])) == []
    assert pairs(plan(4, [["N:through", "E:through"]], grade_sep=["E:through"])) == []
    assert pairs(plan(4, [["N:through", "E:through"]], flyover=["N"])) == []
    # a movement that is not in any phase is never part of a conflict
    assert pairs(plan(4, [["E:through"]])) == []


def test_u_turn_conflicts_only_through_its_exit_road():
    assert pairs(plan(4, [["N:u_turn", "E:through"]], uturn=["N"])) == []
    assert pairs(plan(4, [["N:u_turn", "S:through"]], uturn=["N"])) == [(0, "N:u_turn", "S:through", "merge")]


def test_conflicts_are_reported_per_phase_in_order():
    got = pairs(plan(4, [["N:through"], ["N:through", "E:through"], ["S:through", "W:through"]]))
    assert got == [(1, "N:through", "E:through", "cross"), (2, "S:through", "W:through", "cross")]


def test_roundabout_and_empty_plans_have_none():
    sc = plan(4, [["N:through", "E:through"]])
    sc.control.type = "roundabout"
    assert signal_conflicts.phase_conflicts(sc) == []


def test_three_arm_t_junction():
    # T: N, E, W. E straight (to W) and N right (to W) merge; N left (to E) and W straight (to E) merge
    assert pairs(plan(3, [["E:through", "N:right"]])) == [(0, "N:right", "E:through", "merge")]
    assert pairs(plan(3, [["N:left", "W:through"]])) == [(0, "N:left", "W:through", "merge")]
    # N has no road to go straight to: that movement has no destination and is skipped
    assert pairs(plan(3, [["N:through", "E:through"]])) == []


def test_describe_uses_road_names_and_phase_names():
    sc = plan(4, [["N:right", "S:through"]], names={"N": "Hill Road"})
    c = signal_conflicts.phase_conflicts(sc)[0]
    assert signal_conflicts.describe(sc, c) == (
        "Conflicting greens in phase 1 (P1): Hill Road right and Road S straight meet, so the right turn has to give way"
    )


def test_analytic_engine_warns_about_conflicts_but_still_runs():
    sc = plan(4, [["N:through", "E:through", "N:left", "N:right", "E:left", "E:right"], ["S"], ["W"]])
    res = analytic.evaluate(sc)
    msgs = [w for w in res.warnings if w.startswith("Conflicting greens")]
    assert msgs, res.warnings
    assert any("Road N straight and Road E straight cross each other" in m for m in msgs)
    assert res.avg_delay_s >= 0


def test_analytic_engine_is_quiet_for_a_clean_plan():
    sc = plan(4, [["N"], ["E"], ["S"], ["W"]])
    assert not [w for w in analytic.evaluate(sc).warnings if w.startswith("Conflicting greens")]


def test_ui_edit_changes_analytic_delay():
    """A plan edited in the UI is just control.phases: moving a movement to a longer phase changes the engine's delay."""
    a = plan(4, [["N", "S"], ["E", "W"]])
    b = a.model_copy(deep=True)
    b.control.phases[0].green_s = 60
    assert analytic.evaluate(b).avg_delay_s != pytest.approx(analytic.evaluate(a).avg_delay_s)


# ---------------------------------------------------------------- parity table shared with web-tests/signal-plan.test.mjs
def _cases() -> list[tuple[str, Scenario]]:
    c = [
        ("one_road_at_a_time", plan(4, [["N"], ["E"], ["S"], ["W"]])),
        ("opposite_roads_all_movements", plan(4, [["N", "S"], ["E", "W"]])),
        ("opposing_straights", plan(4, [["N:through", "S:through"], ["E:through", "W:through"]])),
        ("two_lefts_different_exits", plan(4, [["N:left", "S:left"]])),
        ("crossing_straights", plan(4, [["N:through", "E:through"]])),
        ("right_gives_way_to_opposing_straight", plan(4, [["N:right", "S:through"], ["E:right", "W:through"]])),
        ("merge_same_exit", plan(4, [["N:left", "S:right", "W:through"]])),
        ("leading_right_then_straights", plan(4, [["N:right", "S:right"], ["N:through", "N:left", "S:through", "S:left"]])),
        ("free_left_excluded", plan(4, [["N:left", "S:right", "W:through"]], free_left=["N"])),
        ("banned_and_grade_separated_excluded", plan(4, [["N:through", "E:through", "W:through", "S:through"]], ban=["E:through"], flyover=["N"])),
        ("u_turn_into_opposing_exit", plan(4, [["N:u_turn", "S:through", "E:through"]], uturn=["N"])),
        ("t_junction", plan(3, [["N:left", "W:through", "E:through", "N:right"]])),
        ("five_arm_72_degrees", plan(5, [["N:through", "SE:through"], ["E:through", "SW:right"], ["W:through", "N:right", "E:left"]])),
        ("same_road_only", plan(4, [["N"]])),
        ("phases_listed_out_of_order", plan(4, [["E:through", "N:through", "W:right"], ["S:right", "N:left"]])),
    ]
    return c


def _row(name: str, sc: Scenario) -> dict:
    return {
        "name": name,
        "scenario": json.loads(sc.model_dump_json()),
        "expected": signal_conflicts.phase_conflicts(sc),
    }


def _table() -> dict:
    return {
        "description": (
            "Parity table for phaseConflicts (Python imvt/engine/signal_conflicts.py and the JS mirror "
            "imvt/web/js/signal-plan.js). Each case: a Scenario and the expected conflicts (phase is 0-based). "
            "Regenerate with IMVT_WRITE_SIGNAL_TABLE=1 pytest tests/test_signal_plan.py."
        ),
        "cases": [_row(n, s) for n, s in _cases()],
    }


def test_parity_table_is_current():
    table = _table()
    if os.environ.get("IMVT_WRITE_SIGNAL_TABLE"):
        TABLE.write_text(json.dumps(table, separators=(",", ":")) + "\n")
    stored = json.loads(TABLE.read_text())
    assert len(stored["cases"]) >= 12
    assert json.loads(json.dumps(table)) == stored, (
        "web-tests/signal-conflicts-v10.json is stale: regenerate with IMVT_WRITE_SIGNAL_TABLE=1 pytest tests/test_signal_plan.py"
    )


def test_parity_table_replays_through_model():
    for case in json.loads(TABLE.read_text())["cases"]:
        sc = Scenario.model_validate(case["scenario"])
        assert signal_conflicts.phase_conflicts(sc) == case["expected"], case["name"]
