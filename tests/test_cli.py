"""CLI tests. The analytic engine is monkeypatched; no network is used."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

from imvt import __version__, cli
from imvt import engine as engine_pkg
from imvt.models import (
    Approach,
    ApproachResult,
    Comparison,
    Control,
    MovementResult,
    Results,
    Scenario,
    SignalTiming,
)

REPO_ROOT = Path(__file__).resolve().parents[1]


def _scenario(name: str) -> Scenario:
    return Scenario(
        name=name,
        approaches=[Approach(id="N", bearing_deg=0), Approach(id="S", bearing_deg=180)],
        control=Control(type="uncontrolled"),
    )


def _results(name: str, avg: float = 15.0) -> Results:
    return Results(
        scenario_name=name,
        engine="analytic",
        movements=[
            MovementResult(
                from_approach="N",
                turn="through",
                to_approach="S",
                volume_vph=400,
                volume_pcu=400,
                capacity_pcu=1500,
                v_c=0.27,
                delay_s=avg,
                queue_m=8.5,
                los="B",
            )
        ],
        approaches=[ApproachResult(approach="N", volume_vph=400, delay_s=avg, v_c=0.27, queue_m=8.5, los="B")],
        avg_delay_s=avg,
        total_delay_veh_h=1.7,
        throughput_vph=400,
        worst_v_c=0.27,
        los="B",
        signal_timing=SignalTiming(cycle_s=90, greens_s=[30, 30]),
        warnings=["test warning"],
    )


def _write(tmp_path: Path, name: str, scenario: Scenario) -> str:
    path = tmp_path / name
    path.write_text(scenario.model_dump_json(), encoding="utf-8")
    return str(path)


@pytest.fixture
def base_file(tmp_path):
    return _write(tmp_path, "base.json", _scenario("Base"))


@pytest.fixture
def prop_file(tmp_path):
    return _write(tmp_path, "prop.json", _scenario("Prop"))


# --- version / parser -----------------------------------------------------------------


def test_version(capsys):
    assert cli.main(["version"]) == 0
    assert capsys.readouterr().out.strip() == f"imvt {__version__}"


def test_no_command_is_usage_error():
    with pytest.raises(SystemExit) as exc:
        cli.main([])
    assert exc.value.code == 2


def test_python_dash_m_runs_version():
    out = subprocess.run(
        [sys.executable, "-m", "imvt", "version"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert out.returncode == 0, out.stderr
    assert __version__ in out.stdout


# --- serve ----------------------------------------------------------------------------


def test_serve_defaults_from_env(monkeypatch):
    monkeypatch.setenv("IMVT_HOST", "127.0.0.9")
    monkeypatch.setenv("IMVT_PORT", "9123")
    calls = []
    monkeypatch.setattr(cli.uvicorn, "run", lambda app, **kw: calls.append((app, kw)))
    assert cli.main(["serve"]) == 0
    assert calls == [("imvt.api:app", {"host": "127.0.0.9", "port": 9123, "reload": False})]


def test_serve_flags_override_env(monkeypatch):
    monkeypatch.setenv("IMVT_PORT", "not-a-number")
    calls = []
    monkeypatch.setattr(cli.uvicorn, "run", lambda app, **kw: calls.append((app, kw)))
    assert cli.main(["serve", "--host", "localhost", "--port", "7001", "--reload"]) == 0
    assert calls == [("imvt.api:app", {"host": "localhost", "port": 7001, "reload": True})]


# --- evaluate -------------------------------------------------------------------------


def test_evaluate_table_output(monkeypatch, base_file, capsys):
    monkeypatch.setattr(engine_pkg, "evaluate", lambda scenario, engine="analytic": _results(scenario.name))
    assert cli.main(["evaluate", base_file]) == 0
    out = capsys.readouterr().out
    assert "Scenario: Base (engine: analytic)" in out
    assert "Movements:" in out and "Approaches:" in out
    assert "greens [30.0, 30.0]" in out
    assert "test warning" in out


def test_evaluate_json_output(monkeypatch, base_file, capsys):
    monkeypatch.setattr(engine_pkg, "evaluate", lambda scenario, engine="analytic": _results(scenario.name))
    assert cli.main(["evaluate", base_file, "--json"]) == 0
    parsed = Results.model_validate_json(capsys.readouterr().out)
    assert parsed.scenario_name == "Base"


def test_evaluate_passes_engine(monkeypatch, base_file):
    seen = []

    def fake(scenario, engine="analytic"):
        seen.append(engine)
        return _results(scenario.name)

    monkeypatch.setattr(engine_pkg, "evaluate", fake)
    assert cli.main(["evaluate", base_file, "--engine", "sumo"]) == 0
    assert seen == ["sumo"]


def test_evaluate_rejects_unknown_engine(base_file):
    with pytest.raises(SystemExit) as exc:
        cli.main(["evaluate", base_file, "--engine", "vissim"])
    assert exc.value.code == 2


def test_evaluate_invalid_scenario_exits_2(tmp_path, capsys):
    path = tmp_path / "bad.json"
    path.write_text(json.dumps({"name": "x", "approaches": [{"id": "N", "bearing_deg": 0}]}), encoding="utf-8")
    assert cli.main(["evaluate", str(path)]) == 2
    err = capsys.readouterr().err
    assert "invalid scenario file" in err
    assert "at least 2 approaches" in err


def test_evaluate_malformed_json_exits_2(tmp_path, capsys):
    path = tmp_path / "broken.json"
    path.write_text("{not json", encoding="utf-8")
    assert cli.main(["evaluate", str(path)]) == 2
    assert "invalid scenario file" in capsys.readouterr().err


def test_evaluate_missing_file_exits_2(tmp_path, capsys):
    assert cli.main(["evaluate", str(tmp_path / "nope.json")]) == 2
    assert "cannot read scenario file" in capsys.readouterr().err


def test_evaluate_engine_error_exits_1(monkeypatch, base_file, capsys):
    def fake(scenario, engine="analytic"):
        raise ValueError("movement N through not served by any phase")

    monkeypatch.setattr(engine_pkg, "evaluate", fake)
    assert cli.main(["evaluate", base_file]) == 1
    assert "not served by any phase" in capsys.readouterr().err


# --- compare --------------------------------------------------------------------------


def _comparison() -> Comparison:
    return Comparison(
        baseline=_results("Base", 20.0),
        proposed=_results("Prop", 12.0),
        delta_avg_delay_s=-8.0,
        delta_avg_delay_pct=-40.0,
        delta_total_delay_veh_h=-0.4,
        delta_worst_v_c=0.0,
        summary="Average delay falls by 8.0 s (-40.0%).",
    )


def test_compare_table_output(monkeypatch, base_file, prop_file, capsys):
    monkeypatch.setattr(engine_pkg, "compare", lambda b, p, engine="analytic": _comparison())
    assert cli.main(["compare", base_file, prop_file]) == 0
    out = capsys.readouterr().out
    assert "Base (baseline) vs Prop (proposed)" in out
    assert "-8.0 (-40.0%)" in out
    assert "Average delay falls by 8.0 s" in out


def test_compare_json_output(monkeypatch, base_file, prop_file, capsys):
    monkeypatch.setattr(engine_pkg, "compare", lambda b, p, engine="analytic": _comparison())
    assert cli.main(["compare", base_file, prop_file, "--json"]) == 0
    parsed = Comparison.model_validate_json(capsys.readouterr().out)
    assert parsed.delta_avg_delay_s == -8.0


def test_compare_invalid_proposed_exits_2(tmp_path, base_file, capsys):
    bad = tmp_path / "bad.json"
    bad.write_text("[]", encoding="utf-8")
    assert cli.main(["compare", base_file, str(bad)]) == 2
    assert "invalid scenario file" in capsys.readouterr().err


def test_compare_passes_engine(monkeypatch, base_file, prop_file):
    seen = []

    def fake(b, p, engine="analytic"):
        seen.append(engine)
        return _comparison()

    monkeypatch.setattr(engine_pkg, "compare", fake)
    assert cli.main(["compare", base_file, prop_file, "--engine", "analytic"]) == 0
    assert seen == ["analytic"]


def test_compare_engine_error_exits_1(monkeypatch, base_file, prop_file):
    def fake(b, p, engine="analytic"):
        raise RuntimeError("sumo missing")

    monkeypatch.setattr(engine_pkg, "compare", fake)
    assert cli.main(["compare", base_file, prop_file, "--engine", "sumo"]) == 1
