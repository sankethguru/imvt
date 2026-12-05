"""Optional SUMO microsimulation engine.

Builds a synthetic star-shaped network (one centre node, one 200 m arm per
approach), runs ``netconvert`` + ``sumo`` and converts tripinfo output into
:class:`imvt.models.Results` using the same LOS tables as the analytic engine.

Modelling notes / simplifications (also surfaced as result warnings):

* Geometry: centre node ``C`` at (0, 0). A straight arm has its node ``n_<id>`` 200 m along
  the approach bearing. An arm with ``shape`` has its node at the shape's last point (the arm
  end) and the edges carry the shape as their SUMO ``shape`` attribute (same local metres as
  the synthetic frame: x east, y north, centre at the origin). Edges ``in_<id>`` (arm -> centre,
  ``lanes`` lanes) and ``out_<id>`` (centre -> arm, ``exit_lanes`` lanes). Left-hand traffic.
  Curvature is not used by the analytic engine.
* Connections exist only for allowed, at-grade movements that have a destination.
  Lane use: left from the left-most lane, right from the right-most lane, through
  on the remaining lanes (all lanes if none remain), u-turn from the left-most lane.
* Signals: a static ``tlLogic`` with, per phase, a green state (``G`` for served
  links), an amber state (``y``) and, if ``all_red_s > 0``, an all-red state. Greens
  come from ``auto_timing`` (Webster, via the analytic engine) when requested.
* Free-left slip lanes: modelled as a connection that is always ``g`` (permanently
  green, yields to conflicting streams) in every signal state.
* Roundabout: a ring is not synthesised; the centre is a ``priority`` node (entering
  traffic yields to conflicting streams). A warning is emitted. Uncontrolled
  junctions use ``right_before_left``.
* Grade-separated movements are not simulated; they are reported with the analytic
  engine's fixed capacity/delay.
* Per movement: ``delay_s`` = mean (timeLoss + departDelay) of completed trips;
  throughput = completed trips scaled to veh/h; ``v_c`` ~ demand / served flow
  (so it is ~1.0 when unconstrained and grows when vehicles cannot clear);
  ``queue_m`` uses the analytic Little's-law approximation from the measured delay.
  Vehicles still in the network at the end are not counted.
"""

from __future__ import annotations

import math
import os
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path

from imvt.engine import analytic
from imvt.models import (
    Approach,
    ApproachResult,
    MovementResult,
    Results,
    Scenario,
    SignalTiming,
)

ARM_LENGTH_M = 200.0
NETCONVERT_TIMEOUT_S = 120
SUMO_TIMEOUT_S = 600
LATERAL_RESOLUTION = 0.8
# A v/c this close to 1 is treated as measurement noise (trips in flight at the end).
VC_NOISE_TOL = 1.05

# vehicle class -> (vClass, length, width, maxSpeed m/s, accel, decel, extra attrs)
VTYPES: dict[str, dict[str, str]] = {
    "two_wheeler": dict(vClass="motorcycle", length="2.0", width="0.8", maxSpeed="16.7",
                        accel="3.0", decel="4.5", minGap="1.0", minGapLat="0.2",
                        latAlignment="compact", guiShape="motorcycle"),
    "auto": dict(vClass="passenger", length="2.8", width="1.4", maxSpeed="12.5",
                 accel="1.8", decel="4.0", minGap="1.5", minGapLat="0.3",
                 latAlignment="center", guiShape="passenger"),
    "car": dict(vClass="passenger", length="4.5", width="1.8", maxSpeed="16.7",
                accel="2.6", decel="4.5", minGap="2.0", minGapLat="0.3",
                latAlignment="center", guiShape="passenger"),
    "bus": dict(vClass="bus", length="12.0", width="2.5", maxSpeed="13.9",
                accel="1.2", decel="4.0", minGap="2.5", minGapLat="0.3",
                latAlignment="center", guiShape="bus"),
    "truck": dict(vClass="truck", length="8.0", width="2.4", maxSpeed="12.5",
                  accel="1.0", decel="4.0", minGap="2.5", minGapLat="0.3",
                  latAlignment="center", guiShape="truck"),
    "bicycle": dict(vClass="bicycle", length="1.8", width="0.6", maxSpeed="5.5",
                    accel="1.0", decel="3.0", minGap="0.5", minGapLat="0.2",
                    latAlignment="right", guiShape="bicycle"),
}


# ---------------------------------------------------------------------------
# availability
# ---------------------------------------------------------------------------
def _find_binary(name: str) -> str | None:
    home = os.environ.get("SUMO_HOME")
    if home:
        cand = Path(home) / "bin" / name
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    return shutil.which(name)


def is_available() -> bool:
    """True if both ``sumo`` and ``netconvert`` can be found."""
    return _find_binary("sumo") is not None and _find_binary("netconvert") is not None


# ---------------------------------------------------------------------------
# network description
# ---------------------------------------------------------------------------
@dataclass
class _Link:
    from_id: str
    turn: str
    to_id: str
    from_lane: int
    to_lane: int
    index: int
    free: bool


def _arm_xy(bearing_deg: float, r: float = ARM_LENGTH_M) -> tuple[float, float]:
    b = math.radians(bearing_deg)
    return round(r * math.sin(b), 3), round(r * math.cos(b), 3)


def _arm_path(a: Approach) -> list[tuple[float, float]]:
    """Centreline of one arm in the synthetic frame, from the centre (0, 0) to the arm node.

    With ``shape`` empty the arm is straight along ``bearing_deg`` for ARM_LENGTH_M.
    """
    if a.shape:
        return [(0.0, 0.0)] + [(round(x, 3), round(y, 3)) for x, y in a.shape]
    return [(0.0, 0.0), _arm_xy(a.bearing_deg)]


def _shape_attr(pts: list[tuple[float, float]]) -> str:
    return " ".join(f"{x:.3f},{y:.3f}" for x, y in pts)


def _plan(scenario: Scenario) -> tuple[list[analytic._Mov], list[_Link], list[str]]:
    """At-grade movements, the lane-level links realising them, and warnings."""
    movs, warnings = analytic._build(scenario)
    appr = {a.id: a for a in scenario.approaches}
    atgrade = [m for m in movs if m.kind != "gs"]
    keep: list[analytic._Mov] = []
    for m in atgrade:
        if appr[m.from_id].lanes <= 0:
            warnings.append(f"movement {m.from_id}:{m.turn} starts on an approach with no entry lanes; skipped")
            continue
        keep.append(m)
    links: list[_Link] = []
    by_from: dict[str, list[analytic._Mov]] = {}
    for m in keep:
        by_from.setdefault(m.from_id, []).append(m)
    # stable order: approach order, then movement order within approach
    for a in scenario.approaches:
        group = by_from.get(a.id, [])
        n = a.lanes
        has_l = any(m.turn == "left" for m in group)
        has_r = any(m.turn == "right" for m in group)
        taken = set()
        if n > 1:
            if has_l:
                taken.add(n - 1)
            if has_r:
                taken.add(0)
        through_lanes = [i for i in range(n) if i not in taken] or list(range(n))
        for m, to_id in [(mv, d) for mv in group for d, _sh in mv.dests]:
            e = appr[to_id].exit_lanes
            if m.turn == "left":
                lanes = [n - 1]
                tl = lambda _l, e=e: e - 1  # noqa: E731
            elif m.turn == "right":
                lanes = [0]
                tl = lambda _l: 0  # noqa: E731
            elif m.turn == "u_turn":
                lanes = [n - 1]
                tl = lambda _l, e=e: e - 1  # noqa: E731
            else:
                lanes = through_lanes
                tl = lambda ln, e=e: min(ln, e - 1)  # noqa: E731
            for lane in lanes:
                links.append(
                    _Link(m.from_id, m.turn, to_id, lane, tl(lane), len(links), m.kind == "free")
                )
    return keep, links, warnings


def _phase_states(scenario: Scenario, links: list[_Link], greens: list[float]) -> list[tuple[float, str]]:
    ctl = scenario.control
    n = len(links)
    out: list[tuple[float, str]] = []
    for p, g in zip(ctl.phases, greens, strict=True):
        served = {(r.from_approach, r.turn) for r in p.movements}
        green = ["g" if lk.free else ("G" if (lk.from_id, lk.turn) in served else "r") for lk in links]
        amber = ["g" if lk.free else ("y" if green[i] == "G" else "r") for i, lk in enumerate(links)]
        red = ["g" if lk.free else "r" for lk in links]
        out.append((g, "".join(green)))
        if ctl.amber_s > 0:
            out.append((ctl.amber_s, "".join(amber)))
        if ctl.all_red_s > 0:
            out.append((ctl.all_red_s, "".join(red)))
    assert all(len(s) == n for _, s in out)
    return out


def _indent(elem: ET.Element) -> None:
    ET.indent(elem, space="  ")


def _write(root: ET.Element, path: Path) -> None:
    _indent(root)
    ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)


def build_files(scenario: Scenario, outdir: Path, sim_seconds: int = 3600, seed: int = 42) -> dict[str, Path]:
    """Write SUMO plain-XML inputs into ``outdir`` and return their paths.

    Keys: ``nod``, ``edg``, ``con``, ``tll``, ``rou``, ``sumocfg`` (plus ``net`` as the
    path netconvert will write, which does not exist until it is run).
    """
    outdir = Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    ctl = scenario.control
    keep, links, _warn = _plan(scenario)

    # ---- nodes ----
    ntype = {"signal": "traffic_light", "roundabout": "priority", "uncontrolled": "right_before_left"}[ctl.type]
    nodes = ET.Element("nodes")
    centre = ET.SubElement(nodes, "node", id="C", x="0", y="0", type=ntype)
    if ctl.type == "signal":
        centre.set("tl", "C")
    if ctl.type == "roundabout":
        nodes.insert(0, ET.Comment(
            f" roundabout (inscribed {ctl.inscribed_diameter_m} m) approximated by a priority node "))
    for a in scenario.approaches:
        x, y = _arm_path(a)[-1]
        ET.SubElement(nodes, "node", id=f"n_{a.id}", x=str(x), y=str(y), type="priority")
    nod = outdir / "imvt.nod.xml"
    _write(nodes, nod)

    # ---- edges ----
    edges = ET.Element("edges")
    for a in scenario.approaches:
        path = _arm_path(a)
        # SUMO shape attribute only for curved arms; straight arms keep the plain edge
        curved = bool(a.shape)
        if a.lanes > 0:
            attrs = {"from": f"n_{a.id}", "to": "C"}
            if curved:
                attrs["shape"] = _shape_attr(list(reversed(path)))
            ET.SubElement(edges, "edge", attrs, id=f"in_{a.id}",
                          numLanes=str(a.lanes), width=str(a.lane_width_m), speed="13.9", priority="1")
        if a.exit_lanes > 0:
            attrs = {"from": "C", "to": f"n_{a.id}"}
            if curved:
                attrs["shape"] = _shape_attr(path)
            ET.SubElement(edges, "edge", attrs, id=f"out_{a.id}",
                          numLanes=str(a.exit_lanes), width=str(a.lane_width_m), speed="13.9", priority="1")
    edg = outdir / "imvt.edg.xml"
    _write(edges, edg)

    # ---- connections ----
    cons = ET.Element("connections")
    for lk in links:
        attrs = {"from": f"in_{lk.from_id}", "to": f"out_{lk.to_id}",
                 "fromLane": str(lk.from_lane), "toLane": str(lk.to_lane)}
        if ctl.type == "signal":
            attrs["tl"] = "C"
            attrs["linkIndex"] = str(lk.index)
        if lk.free:
            attrs["pass"] = "true"
        ET.SubElement(cons, "connection", attrs)
    con = outdir / "imvt.con.xml"
    _write(cons, con)

    # ---- traffic light ----
    tll = outdir / "imvt.tll.xml"
    tls = ET.Element("additional")
    if ctl.type == "signal":
        if not ctl.phases:
            raise ValueError("signal control has no phases")
        served_all = {(r.from_approach, r.turn) for p in ctl.phases for r in p.movements}
        for m in keep:
            if m.kind == "main" and m.v_veh > 0 and (m.from_id, m.turn) not in served_all:
                raise ValueError(f"movement {m.from_id}:{m.turn} not served by any phase")
        greens = _greens(scenario)
        logic = ET.SubElement(tls, "tlLogic", id="C", type="static", programID="0", offset="0")
        for dur, state in _phase_states(scenario, links, greens):
            ET.SubElement(logic, "phase", duration=f"{dur:g}", state=state)
    _write(tls, tll)

    # ---- routes ----
    rou = outdir / "imvt.rou.xml"
    routes = ET.Element("routes")
    mix = scenario.vehicle_mix
    for cls, frac in mix.items():
        if frac <= 0:
            continue
        ET.SubElement(routes, "vType", id=cls, **VTYPES[cls])
    for idx, m in enumerate(keep):
        if m.v_veh <= 0:
            continue
        for k, (to_id, share) in enumerate(m.dests):
            for cls, frac in mix.items():
                if frac <= 0 or share <= 0:
                    continue
                # one flow per (movement, destination road, class); ids m<idx>d<k>_<class>
                ET.SubElement(
                    routes, "flow", {"from": f"in_{m.from_id}", "to": f"out_{to_id}"},
                    id=f"m{idx}d{k}_{cls}", type=cls,
                    begin="0", end=str(sim_seconds), vehsPerHour=f"{m.v_veh * frac * share:.6f}",
                    departLane="best", departSpeed="max",
                )
    _write(routes, rou)

    # ---- config ----
    net = outdir / "imvt.net.xml"
    cfg = outdir / "imvt.sumocfg"
    conf = ET.Element("configuration")
    inp = ET.SubElement(conf, "input")
    ET.SubElement(inp, "net-file", value=net.name)
    ET.SubElement(inp, "route-files", value=rou.name)
    tm = ET.SubElement(conf, "time")
    ET.SubElement(tm, "begin", value="0")
    ET.SubElement(tm, "end", value=str(sim_seconds))
    pr = ET.SubElement(conf, "processing")
    ET.SubElement(pr, "lateral-resolution", value=str(LATERAL_RESOLUTION))
    ET.SubElement(conf, "random_number").append(ET.Element("seed", value=str(seed)))
    _write(conf, cfg)
    return {"nod": nod, "edg": edg, "con": con, "tll": tll, "rou": rou, "net": net, "sumocfg": cfg}


def _greens(scenario: Scenario) -> list[float]:
    ctl = scenario.control
    if ctl.auto_timing:
        return list(analytic.webster_timing(scenario).greens_s)
    return [p.green_s for p in ctl.phases]


# ---------------------------------------------------------------------------
# running
# ---------------------------------------------------------------------------
def _run(cmd: list[str], timeout: int, cwd: Path) -> None:
    try:
        proc = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"{Path(cmd[0]).name} timed out after {timeout} s") from exc
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-600:]
        raise RuntimeError(f"{Path(cmd[0]).name} failed (exit {proc.returncode}): {tail}")


def evaluate(scenario: Scenario, sim_seconds: int = 3600, seed: int = 42) -> Results:
    """Simulate ``scenario`` in SUMO and return metrics (engine="sumo")."""
    if not is_available():
        raise RuntimeError("SUMO is not available (sumo/netconvert not found on PATH or $SUMO_HOME/bin)")
    if sim_seconds < 60:
        raise ValueError("sim_seconds must be at least 60")
    ctl = scenario.control
    keep, links, warnings = _plan(scenario)
    if not links:
        raise ValueError("scenario has no simulable at-grade movements")

    with tempfile.TemporaryDirectory(prefix="imvt-sumo-") as tmp:
        d = Path(tmp)
        files = build_files(scenario, d, sim_seconds=sim_seconds, seed=seed)
        has_u = any(m.turn == "u_turn" for m in keep)
        nc = [_find_binary("netconvert") or "netconvert",
              "--node-files", files["nod"].name, "--edge-files", files["edg"].name,
              "--connection-files", files["con"].name,
              "--output-file", files["net"].name,
              "--lefthand", "true", "--no-warnings", "true"]
        if ctl.type == "signal":
            nc += ["--tllogic-files", files["tll"].name]
        if not has_u:
            nc += ["--no-turnarounds", "true"]
        _run(nc, NETCONVERT_TIMEOUT_S, d)

        tripinfo = d / "tripinfo.xml"
        sm = [_find_binary("sumo") or "sumo", "-c", files["sumocfg"].name,
              "--lateral-resolution", str(LATERAL_RESOLUTION), "--seed", str(seed),
              "--end", str(sim_seconds), "--tripinfo-output", tripinfo.name,
              "--no-step-log", "true", "--no-warnings", "true"]
        _run(sm, SUMO_TIMEOUT_S, d)
        trips = _parse_tripinfo(tripinfo)

    if ctl.type == "roundabout":
        warnings.append("roundabout approximated by a priority node in SUMO (no circulating ring)")
    elif ctl.type == "uncontrolled":
        warnings.append("uncontrolled junction simulated as right_before_left; treat results as indicative")
    warnings.append(f"SUMO run: {sim_seconds} s, seed {seed}; stochastic, results vary with seed")
    return _assemble(scenario, keep, trips, sim_seconds, warnings)


def _parse_tripinfo(path: Path) -> dict[int, tuple[int, float]]:
    """flow index -> (completed trips, summed delay s)."""
    acc: dict[int, list[float]] = {}
    for _ev, el in ET.iterparse(path, events=("end",)):
        if el.tag != "tripinfo":
            continue
        vid = el.get("id", "")
        flow = vid.rsplit(".", 1)[0]  # m<idx>_<cls>
        try:
            idx = int(flow.split("_", 1)[0][1:].split("d", 1)[0])
        except ValueError:
            el.clear()
            continue
        delay = float(el.get("timeLoss", "0")) + max(0.0, float(el.get("departDelay", "0")))
        a = acc.setdefault(idx, [0.0, 0.0])
        a[0] += 1
        a[1] += delay
        el.clear()
    return {k: (int(v[0]), v[1]) for k, v in acc.items()}


def _assemble(
    scenario: Scenario,
    keep: list[analytic._Mov],
    trips: dict[int, tuple[int, float]],
    sim_seconds: int,
    warnings: list[str],
) -> Results:
    ctl = scenario.control
    table = analytic.LOS_SIGNAL if ctl.type == "signal" else analytic.LOS_UNSIG
    scale = 3600.0 / sim_seconds
    cap = analytic._finite

    # lane share per approach among simulated "main" movements (as in the analytic engine)
    sim_idx = {id(m): i for i, m in enumerate(keep)}
    results: list[MovementResult] = []
    rows: list[tuple[analytic._Mov, float, float]] = []  # mov, delay, v/c

    analytic_movs, _ = analytic._build(scenario)
    gs = [m for m in analytic_movs if m.kind == "gs"]
    for m in keep:
        n, tot = trips.get(sim_idx[id(m)], (0, 0.0))
        served = n * scale
        delay = tot / n if n else 0.0
        if m.v_veh <= 0:
            vc, delay = 0.0, 0.0
        elif served <= 0:
            vc, delay = analytic.VC_CAP, analytic.DELAY_CAP_S
        else:
            vc = m.v_veh / served
            if vc <= VC_NOISE_TOL:
                vc = min(vc, 1.0)
        vc = cap(vc, analytic.VC_CAP)
        delay = cap(delay, analytic.DELAY_CAP_S)
        los = "A" if m.v_veh <= 0 else analytic._los(delay, vc if vc > VC_NOISE_TOL else 0.0, table)
        capacity = m.v_pcu / vc if vc > 1e-9 else 0.0
        lane_share = max(m.lane_share, 1.0) if m.kind == "main" else 1.0
        queue = cap(m.v_pcu * delay / 3600.0 * analytic.QUEUE_M_PER_VEH / lane_share, 1e6)
        results.append(MovementResult(
            from_approach=m.from_id, turn=m.turn, to_approach=m.to_id, split=analytic._split_report(m),
            volume_vph=m.v_veh, volume_pcu=m.v_pcu, capacity_pcu=cap(capacity, 1e9), v_c=vc, delay_s=delay,
            queue_m=queue, los=los,
        ))
        rows.append((m, delay, vc))
    # grade-separated: analytic fixed values (not simulated)
    for m in gs:
        c = analytic.GS_CAPACITY_PER_LANE * analytic.GS_LANES
        x = m.v_pcu / c
        delay = analytic.GS_DELAY_S if m.v_veh > 0 else 0.0
        results.append(MovementResult(
            from_approach=m.from_id, turn=m.turn, to_approach=m.to_id, split=analytic._split_report(m),
            volume_vph=m.v_veh, volume_pcu=m.v_pcu, capacity_pcu=c, v_c=cap(x, analytic.VC_CAP), delay_s=delay,
            queue_m=0.0, los=analytic._los(delay, x, analytic.LOS_SIGNAL), grade_separated=True,
        ))
        rows.append((m, delay, x))

    over = [f"{r.from_approach}:{r.turn}" for r in results if r.v_c > VC_NOISE_TOL and not r.grade_separated]
    if over:
        warnings.append("movements not fully served in the simulation (demand/served > 1): " + ", ".join(over))

    approaches: list[ApproachResult] = []
    for a in scenario.approaches:
        ms = [r for r in results if r.from_approach == a.id]
        if not ms:
            continue
        vol = sum(r.volume_vph for r in ms)
        d = sum(r.volume_vph * r.delay_s for r in ms) / vol if vol > 0 else 0.0
        vc = max(r.v_c for r in ms)
        approaches.append(ApproachResult(
            approach=a.id, volume_vph=vol, delay_s=d, v_c=vc,
            queue_m=sum(r.queue_m for r in ms),
            los=analytic._los(d, vc if vc > VC_NOISE_TOL else 0.0, table),
        ))

    total_v = sum(r.volume_vph for r in results)
    avg = sum(r.volume_vph * r.delay_s for r in results) / total_v if total_v > 0 else 0.0
    total_delay = sum(r.volume_vph * r.delay_s / 3600.0 for r in results)
    thr = sum(r.volume_vph / max(r.v_c, 1.0) if r.v_c > 0 else 0.0 for r in results)
    worst = max((r.v_c for r in results), default=0.0)

    timing = None
    if ctl.type == "signal":
        greens = _greens(scenario)
        timing = SignalTiming(cycle_s=sum(g + ctl.amber_s + ctl.all_red_s for g in greens), greens_s=greens)
    return Results(
        scenario_name=scenario.name, engine="sumo", movements=results, approaches=approaches,
        avg_delay_s=cap(avg, analytic.DELAY_CAP_S), total_delay_veh_h=cap(total_delay, 1e9),
        throughput_vph=cap(thr, 1e9), worst_v_c=cap(worst, analytic.VC_CAP),
        los=analytic._los(avg, 0.0, table), signal_timing=timing, warnings=warnings,
    )
