"""Command-line interface: ``imvt serve | evaluate | compare | version``.

Exit codes: 0 success, 1 evaluation failed, 2 usage or invalid input file.
"""

import argparse
import json
import os
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import TextIO

import uvicorn
from pydantic import ValidationError

from imvt import __version__
from imvt import engine as engine_pkg
from imvt import network as network_pkg
from imvt.models import Comparison, Network, NetworkComparison, NetworkResults, Results, Scenario

ENGINES = ("analytic", "sumo")
EXIT_OK = 0
EXIT_EVALUATION = 1
EXIT_USAGE = 2


class InvalidInput(Exception):
    """A scenario file could not be read or validated."""


def _format_validation_error(exc: ValidationError) -> str:
    lines = []
    for err in exc.errors():
        loc = ".".join(str(part) for part in err.get("loc", ())) or "(root)"
        lines.append(f"  - {loc}: {err.get('msg', 'invalid value')}")
    return "\n".join(lines)


def load_scenario(path_str: str) -> Scenario:
    path = Path(path_str)
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise InvalidInput(f"cannot read scenario file {path}: {exc.strerror or exc}") from exc
    try:
        return Scenario.model_validate_json(text)
    except ValidationError as exc:
        raise InvalidInput(f"invalid scenario file {path}:\n{_format_validation_error(exc)}") from exc


def load_any(path_str: str) -> Scenario | Network:
    """Load a Scenario or a Network file (a network has a top-level ``junctions`` list)."""
    path = Path(path_str)
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise InvalidInput(f"cannot read scenario file {path}: {exc.strerror or exc}") from exc
    try:
        data = json.loads(text)
    except ValueError:
        data = None  # let the Scenario validator report the syntax error
    if isinstance(data, dict) and isinstance(data.get("junctions"), list):
        try:
            return Network.model_validate(data)
        except ValidationError as exc:
            raise InvalidInput(f"invalid network file {path}:\n{_format_validation_error(exc)}") from exc
    return load_scenario(path_str)


def _table(headers: Sequence[str], rows: Sequence[Sequence[object]]) -> str:
    cells = [[str(h) for h in headers]] + [[str(c) for c in row] for row in rows]
    widths = [max(len(row[i]) for row in cells) for i in range(len(headers))]
    out = []
    for n, row in enumerate(cells):
        out.append("  ".join(val.ljust(widths[i]) for i, val in enumerate(row)).rstrip())
        if n == 0:
            out.append("  ".join("-" * w for w in widths))
    return "\n".join(out)


def _fmt(value: float, digits: int = 1) -> str:
    return f"{value:.{digits}f}"


def format_results(results: Results) -> str:
    parts = [
        f"Scenario: {results.scenario_name} (engine: {results.engine})",
        (
            f"Overall: avg delay {_fmt(results.avg_delay_s)} s, LOS {results.los}, "
            f"total delay {_fmt(results.total_delay_veh_h)} veh-h, "
            f"throughput {_fmt(results.throughput_vph, 0)} veh/h, worst v/c {_fmt(results.worst_v_c, 2)}"
        ),
    ]
    if results.signal_timing is not None:
        greens = ", ".join(_fmt(g) for g in results.signal_timing.greens_s)
        parts.append(f"Signal: cycle {_fmt(results.signal_timing.cycle_s)} s, greens [{greens}] s")
    if results.approaches:
        parts.append("")
        parts.append("Approaches:")
        parts.append(
            _table(
                ["Approach", "Volume", "Delay(s)", "v/c", "Queue(m)", "LOS"],
                [
                    [
                        a.approach,
                        _fmt(a.volume_vph, 0),
                        _fmt(a.delay_s),
                        _fmt(a.v_c, 2),
                        _fmt(a.queue_m),
                        a.los,
                    ]
                    for a in results.approaches
                ],
            )
        )
    if results.movements:
        parts.append("")
        parts.append("Movements:")
        parts.append(
            _table(
                ["From", "Turn", "To", "Volume", "Capacity", "v/c", "Delay(s)", "Queue(m)", "LOS"],
                [
                    [
                        m.from_approach,
                        m.turn,
                        m.to_approach or "-",
                        _fmt(m.volume_vph, 0),
                        _fmt(m.capacity_pcu, 0),
                        _fmt(m.v_c, 2),
                        _fmt(m.delay_s),
                        _fmt(m.queue_m),
                        m.los,
                    ]
                    for m in results.movements
                ],
            )
        )
    if results.warnings:
        parts.append("")
        parts.append("Warnings:")
        parts.extend(f"  - {w}" for w in results.warnings)
    return "\n".join(parts)


def format_network_results(res: NetworkResults) -> str:
    parts = [
        f"Network: {res.network_name} (engine: {res.engine}, {len(res.junctions)} junctions)",
        (
            f"Overall: avg delay {_fmt(res.avg_delay_s)} s, LOS {res.los}, total delay {_fmt(res.total_delay_veh_h)} "
            f"veh-h, throughput {_fmt(res.throughput_vph, 0)} veh/h, worst v/c {_fmt(res.worst_v_c, 2)}"
        ),
        "",
        "Junctions:",
        _table(
            ["Junction", "Offset(s)", "Avg delay(s)", "LOS", "Worst v/c", "Throughput"],
            [
                [jid, _fmt(res.offsets_s.get(jid, 0.0), 0), _fmt(r.avg_delay_s), r.los, _fmt(r.worst_v_c, 2),
                 _fmt(r.throughput_vph, 0)]
                for jid, r in res.junctions.items()
            ],
        ),
    ]
    if res.links:
        parts += [
            "",
            "Links:",
            _table(
                ["Link", "Length(m)", "A>B veh/h", "B>A veh/h", "Queue A>B(m)", "Queue B>A(m)", "Spillback"],
                [
                    [
                        lk.id,
                        _fmt(lk.length_m, 0),
                        _fmt(lk.volume_ab_vph, 0),
                        _fmt(lk.volume_ba_vph, 0),
                        _fmt(lk.queue_ab_m),
                        _fmt(lk.queue_ba_m),
                        ("A>B " if lk.spillback_ab else "") + ("B>A" if lk.spillback_ba else "") or "-",
                    ]
                    for lk in res.links
                ],
            ),
        ]
    if res.warnings:
        parts += ["", "Warnings:", *[f"  - {w}" for w in res.warnings]]
    return "\n".join(parts)


def format_network_comparison(comp: NetworkComparison) -> str:
    base, prop = comp.baseline, comp.proposed
    pct = "n/a" if comp.delta_avg_delay_pct is None else f"{comp.delta_avg_delay_pct:+.1f}%"
    rows = [
        ["avg delay (s)", _fmt(base.avg_delay_s), _fmt(prop.avg_delay_s), f"{comp.delta_avg_delay_s:+.1f} ({pct})"],
        ["total delay (veh-h)", _fmt(base.total_delay_veh_h), _fmt(prop.total_delay_veh_h),
         f"{comp.delta_total_delay_veh_h:+.1f}"],
        ["throughput (veh/h)", _fmt(base.throughput_vph, 0), _fmt(prop.throughput_vph, 0),
         f"{prop.throughput_vph - base.throughput_vph:+.0f}"],
        ["LOS", base.los, prop.los, "-" if base.los == prop.los else f"{base.los} -> {prop.los}"],
    ]
    names = f"{base.network_name} (baseline) vs {prop.network_name} (proposed)"
    return "\n".join([names, "", _table(["Metric", "Baseline", "Proposed", "Delta"], rows), "", comp.summary])


def format_comparison(comp: Comparison) -> str:
    base, prop = comp.baseline, comp.proposed
    pct = "n/a" if comp.delta_avg_delay_pct is None else f"{comp.delta_avg_delay_pct:+.1f}%"
    rows = [
        ["avg delay (s)", _fmt(base.avg_delay_s), _fmt(prop.avg_delay_s), f"{comp.delta_avg_delay_s:+.1f} ({pct})"],
        [
            "total delay (veh-h)",
            _fmt(base.total_delay_veh_h),
            _fmt(prop.total_delay_veh_h),
            f"{comp.delta_total_delay_veh_h:+.1f}",
        ],
        [
            "throughput (veh/h)",
            _fmt(base.throughput_vph, 0),
            _fmt(prop.throughput_vph, 0),
            f"{prop.throughput_vph - base.throughput_vph:+.0f}",
        ],
        ["worst v/c", _fmt(base.worst_v_c, 2), _fmt(prop.worst_v_c, 2), f"{comp.delta_worst_v_c:+.2f}"],
        ["LOS", base.los, prop.los, "-" if base.los == prop.los else f"{base.los} -> {prop.los}"],
    ]
    names = f"{base.scenario_name} (baseline) vs {prop.scenario_name} (proposed)"
    return "\n".join([names, "", _table(["Metric", "Baseline", "Proposed", "Delta"], rows), "", comp.summary])


def _write_json(model: Results | Comparison | NetworkResults | NetworkComparison, stdout: TextIO) -> None:
    stdout.write(model.model_dump_json(indent=2) + "\n")


def _error(message: str) -> None:
    print(f"imvt: error: {message}", file=sys.stderr)


def _cmd_serve(args: argparse.Namespace) -> int:
    uvicorn.run("imvt.api:app", host=args.host, port=args.port, reload=args.reload)
    return EXIT_OK


def _cmd_evaluate(args: argparse.Namespace) -> int:
    try:
        scenario = load_any(args.scenario)
    except InvalidInput as exc:
        _error(str(exc))
        return EXIT_USAGE
    try:
        if isinstance(scenario, Network):
            net_results = network_pkg.evaluate_network(scenario, engine=args.engine)
            if args.json:
                _write_json(net_results, sys.stdout)
            else:
                print(format_network_results(net_results))
            return EXIT_OK
        results = engine_pkg.evaluate(scenario, engine=args.engine)
    except (ValueError, RuntimeError) as exc:
        _error(f"evaluation failed: {exc}")
        return EXIT_EVALUATION
    if args.json:
        _write_json(results, sys.stdout)
    else:
        print(format_results(results))
    return EXIT_OK


def _cmd_compare(args: argparse.Namespace) -> int:
    try:
        baseline = load_any(args.baseline)
        proposed = load_any(args.proposed)
    except InvalidInput as exc:
        _error(str(exc))
        return EXIT_USAGE
    if isinstance(baseline, Network) != isinstance(proposed, Network):
        _error("cannot compare a network file with a single-junction scenario file")
        return EXIT_USAGE
    try:
        if isinstance(baseline, Network) and isinstance(proposed, Network):
            net_comp = network_pkg.compare_networks(baseline, proposed, engine=args.engine)
            if args.json:
                _write_json(net_comp, sys.stdout)
            else:
                print(format_network_comparison(net_comp))
            return EXIT_OK
        assert isinstance(baseline, Scenario) and isinstance(proposed, Scenario)
        comp = engine_pkg.compare(baseline, proposed, engine=args.engine)
    except (ValueError, RuntimeError) as exc:
        _error(f"comparison failed: {exc}")
        return EXIT_EVALUATION
    if args.json:
        _write_json(comp, sys.stdout)
    else:
        print(format_comparison(comp))
    return EXIT_OK


def _cmd_version(_args: argparse.Namespace) -> int:
    print(f"imvt {__version__}")
    return EXIT_OK


def _env_default_port() -> int:
    try:
        return int(os.environ.get("IMVT_PORT", "8080"))
    except ValueError:
        return 8080


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="imvt", description="Infrastructure Modeller for Vehicular Traffic")
    sub = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")

    serve = sub.add_parser("serve", help="run the web API and frontend")
    serve.add_argument("--host", default=os.environ.get("IMVT_HOST", "0.0.0.0"), help="bind address")
    serve.add_argument("--port", type=int, default=_env_default_port(), help="port (default 8080)")
    serve.add_argument("--reload", action="store_true", help="reload on code changes (development)")
    serve.set_defaults(func=_cmd_serve)

    evaluate = sub.add_parser("evaluate", help="evaluate one scenario or network JSON file")
    evaluate.add_argument("scenario", help="path to a Scenario or Network JSON file")
    evaluate.add_argument("--engine", choices=ENGINES, default="analytic")
    evaluate.add_argument("--json", action="store_true", help="print the Results model as JSON")
    evaluate.set_defaults(func=_cmd_evaluate)

    compare = sub.add_parser("compare", help="compare baseline and proposed scenario JSON files")
    compare.add_argument("baseline", help="path to the baseline Scenario JSON file")
    compare.add_argument("proposed", help="path to the proposed Scenario JSON file")
    compare.add_argument("--engine", choices=ENGINES, default="analytic")
    compare.add_argument("--json", action="store_true", help="print the Comparison model as JSON")
    compare.set_defaults(func=_cmd_compare)

    version = sub.add_parser("version", help="print the version")
    version.set_defaults(func=_cmd_version)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
