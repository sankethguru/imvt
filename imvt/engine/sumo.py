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
* Built objects (``Scenario.objects``): a kerbside bus stop is a ``busStop`` on the kerbside lane and every
  flow through it is split into a non-stopping flow and stopping flows (``<stop busStop=... duration=...>``,
  probability = the class's ``stop_share``). A bay widens the road by one kerbside lane for 60 m around the
  stop (the busStop sits on that extra lane, so stopped vehicles do not block the through lanes;
  ``parking="true"`` stops were tried and blocked more than a kerbside stop). Barricades and speed breakers
  split the arm into edge segments (cut at the object's ends; speed breakers get +-10 m): closed lanes get
  ``disallow="all"``, breakers get a lower edge speed. Median barriers remove connections (right/U-turns),
  exactly as in the analytic engine. Kerb railings do nothing. App lane 0 (kerbside) is SUMO's left-most lane
  (``n - 1``) because traffic is left-hand. The junction mouth is taken ``MOUTH_M`` from the centre node.
* Per movement: ``delay_s`` = mean (timeLoss - stopTime + departDelay) of completed trips;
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
    DEFAULT_DWELL_S,
    DEFAULT_VEHICLE_MIX,
    Approach,
    ApproachResult,
    MovementResult,
    Placement,
    Results,
    Scenario,
    SignalTiming,
)

ARM_LENGTH_M = 200.0
MOUTH_M = 10.0  # arm distance (from the centre node) of the junction mouth; object positions are measured from it
BUS_STOP_LEN_M = 14.0
BAY_RUNWAY_M = 30.0  # a bay adds one kerbside lane from this far before the stop (travel direction) ...
BAY_APPROACH_M = 30.0  # ... to this far after it, so vehicles can merge back out
BREAKER_HALF_M = 10.0  # a speed breaker slows the edge segment [s - 10, s + 10]
MIN_SEG_M = 2.0
MAX_STOPS_PER_ROUTE = 3
KERB_SPEED = 13.9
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
    "taxi": dict(vClass="passenger", length="4.3", width="1.8", maxSpeed="16.7",
                 accel="2.6", decel="4.5", minGap="2.0", minGapLat="0.3",
                 latAlignment="center", guiShape="passenger", color="1,0.85,0"),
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


# ---------------------------------------------------------------------------
# built objects: edge chains (segments), bus stops
# ---------------------------------------------------------------------------
@dataclass
class _Seg:
    edge: str
    lo: float  # mouth distance of the end nearest the junction (m)
    hi: float  # mouth distance of the far end (m)
    closed: set[int]  # SUMO lane indices that are closed
    speed: float  # m/s
    k: int = 0  # index from the junction (0 = next to it)
    bay: bool = False  # carries an extra kerbside lane for a bus bay


@dataclass
class _StopObj:
    obj: Placement
    side: str
    road: str
    bus_stop_id: str
    lane_id: str
    start: float
    end: float
    parking: bool


@dataclass
class _Layout:
    cuts: dict[str, list[float]]  # road -> sorted mouth distances where the arm is split
    chains: dict[tuple[str, str], list[_Seg]]  # (road, "in"|"out") -> segments ordered along travel
    stops: dict[tuple[str, str], list[_StopObj]]  # (road, "in"|"out") -> stops ordered along travel
    warnings: list[str]
    notes: list[str]


def _path_len(pts: list[tuple[float, float]]) -> float:
    return sum(math.dist(a, b) for a, b in zip(pts, pts[1:], strict=False))


def _point_at(pts: list[tuple[float, float]], d: float) -> tuple[float, float]:
    """Point at distance ``d`` along the polyline from its first point (clamped to the ends)."""
    d = max(0.0, d)
    for a, b in zip(pts, pts[1:], strict=False):
        seg = math.dist(a, b)
        if seg > 0 and d <= seg + 1e-9:
            t = d / seg
            return (round(a[0] + (b[0] - a[0]) * t, 3), round(a[1] + (b[1] - a[1]) * t, 3))
        d -= seg
    return pts[-1]


def _slice(pts: list[tuple[float, float]], d0: float, d1: float) -> list[tuple[float, float]]:
    """The part of the polyline between distances ``d0 < d1`` from its start."""
    out = [_point_at(pts, d0)]
    acc = 0.0
    for a, b in zip(pts, pts[1:], strict=False):
        acc += math.dist(a, b)
        if d0 + 1e-6 < acc < d1 - 1e-6:
            out.append((round(b[0], 3), round(b[1], 3)))
    out.append(_point_at(pts, d1))
    return out


def _lane_count(a: Approach, side: str) -> int:
    return a.lanes if side == "in" else a.exit_lanes


def _layout(scenario: Scenario) -> _Layout:
    """Split every arm that carries a barricade or speed breaker into edge segments and place bus stops."""
    warnings: list[str] = []
    notes: list[str] = []
    appr = {a.id: a for a in scenario.approaches}
    cuts: dict[str, set[float]] = {}
    for o in scenario.objects:
        if o.type == "barricade":
            pts = {o.s_m, o.s_m + o.length_m}
        elif o.type == "speed_breaker":
            pts = {o.s_m - BREAKER_HALF_M, o.s_m + BREAKER_HALF_M}
        elif o.type == "bus_stop" and o.stop_kind == "bay":
            pts = {o.s_m - BAY_RUNWAY_M, o.s_m + BAY_APPROACH_M}
        else:
            continue
        cuts.setdefault(o.road, set()).update(round(x, 1) for x in pts)
    cut_list: dict[str, list[float]] = {}
    for road, pts in cuts.items():
        limit = _path_len(_arm_path(appr[road])) - MOUTH_M - MIN_SEG_M
        chosen: list[float] = []
        for x in sorted(pts):
            if x < MIN_SEG_M or x > limit:
                continue
            if chosen and x - chosen[-1] < MIN_SEG_M:
                continue
            chosen.append(x)
        cut_list[road] = chosen

    chains: dict[tuple[str, str], list[_Seg]] = {}
    for a in scenario.approaches:
        length = _path_len(_arm_path(a)) - MOUTH_M
        bounds = [0.0, *cut_list.get(a.id, []), length]
        for side in ("in", "out"):
            n = _lane_count(a, side)
            if n <= 0:
                continue
            segs: list[_Seg] = []
            for k in range(len(bounds) - 1):
                lo, hi = bounds[k], bounds[k + 1]
                mid = (lo + hi) / 2
                closed: set[int] = set()
                speed = KERB_SPEED
                bay = False
                for o in scenario.objects:
                    if o.road != a.id or (o.side == "entry") != (side == "in"):
                        continue
                    if o.type == "bus_stop" and o.stop_kind == "bay":
                        bay = bay or o.s_m - BAY_RUNWAY_M <= mid <= o.s_m + BAY_APPROACH_M
                    if o.type == "barricade" and o.s_m <= mid <= o.s_m + o.length_m:
                        closed |= {n - 1 - i for i in (o.lanes or [0]) if 0 <= i < n}
                    elif o.type == "speed_breaker" and abs(mid - o.s_m) <= BREAKER_HALF_M:
                        speed = min(speed, o.speed_kmh / 3.6)
                if len(closed) >= n:
                    closed = set(sorted(closed)[: n - 1])
                    warnings.append(f"barricade on {a.id} closes every lane; one lane is kept open in the simulation")
                base = "in_" if side == "in" else "out_"
                edge = f"{base}{a.id}" if k == 0 else f"{base}{a.id}_u{k}"
                segs.append(_Seg(edge, lo, hi, closed, speed, k, bay))
            if side == "in":
                segs.reverse()  # travel order: far end first, junction last
            chains[(a.id, side)] = segs

    stops: dict[tuple[str, str], list[_StopObj]] = {}
    for o in scenario.objects:
        if o.type != "bus_stop":
            continue
        a = appr[o.road]
        side = "in" if o.side == "entry" else "out"
        chain = chains.get((o.road, side))
        if not chain:
            warnings.append(f"bus stop {o.id} on {o.road} has no {'entry' if side == 'in' else 'exit'} lanes; skipped")
            continue
        seg = next((g for g in chain if g.lo <= o.s_m < g.hi), chain[-1] if side == "in" else chain[-1])
        n = _lane_count(a, side)
        lane = n if (o.stop_kind == "bay" and seg.bay) else n - 1  # kerbside = left-most lane (left-hand traffic)
        seg_len = max(seg.hi - seg.lo, BUS_STOP_LEN_M + 1)
        if side == "in":
            end_off = min(max(o.s_m - seg.lo, 1.0), seg_len - 0.5)
            start, end = -(end_off + BUS_STOP_LEN_M), -end_off
        else:
            start = min(max(o.s_m - seg.lo, 0.5), seg_len - BUS_STOP_LEN_M - 0.5)
            end = start + BUS_STOP_LEN_M
        stops.setdefault((o.road, side), []).append(
            _StopObj(o, side, o.road, f"bs_{o.id}", f"{seg.edge}_{lane}", start, end, False)
        )
    for (_road, side), items in stops.items():
        # along the direction of travel: entry stops farthest first, exit stops nearest first
        items.sort(key=lambda t: -t.obj.s_m if side == "in" else t.obj.s_m)

    for o in scenario.objects:
        where = f"{o.s_m:.0f} m from the stop line" if o.side == "entry" else f"{o.s_m:.0f} m past the junction"
        if o.type == "bus_stop":
            kind = "Kerbside bus stop" if o.stop_kind == "kerbside" else "Bus bay"
            how = (
                "stopping vehicles block the kerbside lane"
                if o.stop_kind == "kerbside"
                else "stopping vehicles pull into an extra kerbside lane"
            )
            notes.append(f"{kind} on {o.road} ({where}) simulated as a SUMO bus stop: {how}")
        elif o.type == "barricade":
            n = _lane_count(appr[o.road], "in" if o.side == "entry" else "out")
            closed = sorted({i for i in (o.lanes or [0]) if 0 <= i < n})
            notes.append(
                f"Barricade on {o.road} closes {len(closed)} of {n} lanes over {o.length_m:.0f} m starting "
                f"{where}: those lanes are closed to all vehicles on that road segment"
            )
        elif o.type == "speed_breaker":
            notes.append(f"Speed breaker on {o.road} ({where}) limits a 20 m stretch to {o.speed_kmh:.0f} km/h")
    notes = analytic.ban_notes(scenario) + notes
    return _Layout(cut_list, chains, stops, warnings, notes)


def _shape_for(a: Approach, lo: float, hi: float) -> list[tuple[float, float]]:
    """Centreline points of the arm between mouth distances ``lo`` and ``hi`` (outward)."""
    # the segment next to the junction starts at the centre node itself
    return _slice(_arm_path(a), 0.0 if lo <= 0 else lo + MOUTH_M, hi + MOUTH_M)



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
    lay = _layout(scenario)
    for a in scenario.approaches:
        x, y = _arm_path(a)[-1]
        ET.SubElement(nodes, "node", id=f"n_{a.id}", x=str(x), y=str(y), type="priority")
        for k, b in enumerate(lay.cuts.get(a.id, []), start=1):
            px, py = _point_at(_arm_path(a), b + MOUTH_M)
            ET.SubElement(nodes, "node", id=f"x_{a.id}_{k}", x=str(px), y=str(py), type="priority")
    nod = outdir / "imvt.nod.xml"
    _write(nodes, nod)

    # ---- edges ----
    edges = ET.Element("edges")
    for a in scenario.approaches:
        # SUMO shape attribute only for curved arms; straight arms keep the plain edge
        curved = bool(a.shape)
        ncut = len(lay.cuts.get(a.id, []))

        def node_at(k: int, a: Approach = a, ncut: int = ncut) -> str:
            """Node at the far end of segment k (k = 0 is the one next to the junction)."""
            return f"n_{a.id}" if k == ncut else f"x_{a.id}_{k + 1}"

        for side in ("in", "out"):
            chain = lay.chains.get((a.id, side))
            if not chain:
                continue
            n = _lane_count(a, side)
            for g in chain:
                k = g.k
                near = "C" if k == 0 else f"x_{a.id}_{k}"
                far = node_at(k)
                attrs = {"from": far, "to": near} if side == "in" else {"from": near, "to": far}
                if curved:
                    pts = _shape_for(a, g.lo, g.hi)
                    attrs["shape"] = _shape_attr(list(reversed(pts)) if side == "in" else pts)
                speed = f"{g.speed:.3f}" if g.speed != KERB_SPEED else "13.9"
                el = ET.SubElement(edges, "edge", attrs, id=g.edge, numLanes=str(n + 1 if g.bay else n),
                                   width=str(a.lane_width_m), speed=speed, priority="1")
                for ln in sorted(g.closed):
                    ET.SubElement(el, "lane", index=str(ln), disallow="all")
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
    mix = scenario.vehicle_mix or DEFAULT_VEHICLE_MIX
    classes = [c for c, f in mix.items() if f > 0]
    bus_override = _bus_overrides(lay, keep)
    if bus_override and "bus" not in classes:
        classes.append("bus")
    for cls in classes:
        ET.SubElement(routes, "vType", id=cls, **VTYPES[cls])
    for idx, m in enumerate(keep):
        if m.v_veh <= 0:
            continue
        for k, (to_id, share) in enumerate(m.dests):
            first = lay.chains[(m.from_id, "in")][0].edge
            last = lay.chains[(to_id, "out")][-1].edge
            route_stops = (lay.stops.get((m.from_id, "in"), []) + lay.stops.get((to_id, "out"), []))
            if len(route_stops) > MAX_STOPS_PER_ROUTE:
                route_stops = route_stops[:MAX_STOPS_PER_ROUTE]
            for cls in classes:
                rate = m.v_veh * mix.get(cls, 0.0) * share
                if cls == "bus" and bus_override:
                    rate = _override_rate(bus_override, lay, keep, m, to_id, share, rate)
                if rate <= 0 or share <= 0:
                    continue
                for suffix, p, chosen in _stop_variants(route_stops, cls):
                    r = rate * p
                    if r <= 1e-9:
                        continue
                    fl = ET.SubElement(
                        routes, "flow", {"from": first, "to": last},
                        id=f"m{idx}d{k}_{cls}{suffix}", type=cls,
                        begin="0", end=str(sim_seconds), vehsPerHour=f"{r:.6f}",
                        departLane="best", departSpeed="max",
                    )
                    for so in chosen:
                        dur = so.obj.dwell_s.get(cls, DEFAULT_DWELL_S.get(cls, 0.0))
                        st = {"busStop": so.bus_stop_id, "duration": f"{dur:g}"}
                        if so.parking:
                            st["parking"] = "true"
                        ET.SubElement(fl, "stop", st)
    _write(routes, rou)

    # ---- additional (bus stops) ----
    add = outdir / "imvt.add.xml"
    additional = ET.Element("additional")
    for items in lay.stops.values():
        for so in items:
            ET.SubElement(additional, "busStop", id=so.bus_stop_id, lane=so.lane_id,
                          startPos=f"{so.start:.2f}", endPos=f"{so.end:.2f}", friendlyPos="true")
    _write(additional, add)

    # ---- config ----
    net = outdir / "imvt.net.xml"
    cfg = outdir / "imvt.sumocfg"
    conf = ET.Element("configuration")
    inp = ET.SubElement(conf, "input")
    ET.SubElement(inp, "net-file", value=net.name)
    ET.SubElement(inp, "route-files", value=rou.name)
    if any(lay.stops.values()):
        ET.SubElement(inp, "additional-files", value=add.name)
    tm = ET.SubElement(conf, "time")
    ET.SubElement(tm, "begin", value="0")
    ET.SubElement(tm, "end", value=str(sim_seconds))
    pr = ET.SubElement(conf, "processing")
    ET.SubElement(pr, "lateral-resolution", value=str(LATERAL_RESOLUTION))
    ET.SubElement(conf, "random_number").append(ET.Element("seed", value=str(seed)))
    _write(conf, cfg)
    return {"nod": nod, "edg": edg, "con": con, "tll": tll, "rou": rou, "add": add, "net": net, "sumocfg": cfg}


def _stop_variants(stops: list[_StopObj], cls: str) -> list[tuple[str, float, list[_StopObj]]]:
    """(flow-id suffix, probability, stops visited) for every subset of the route's stops that ``cls`` makes.

    A vehicle of class ``cls`` stops at each stop independently with probability ``stop_share[cls]``; the
    non-stopping flow has an empty suffix.
    """
    if not stops:
        return [("", 1.0, [])]
    probs = [min(1.0, max(0.0, so.obj.stop_share.get(cls, 0.0))) for so in stops]
    out: list[tuple[str, float, list[_StopObj]]] = []
    for mask in range(1 << len(stops)):
        p = 1.0
        chosen: list[_StopObj] = []
        for i, so in enumerate(stops):
            if mask >> i & 1:
                p *= probs[i]
                chosen.append(so)
            else:
                p *= 1.0 - probs[i]
        if p > 0:
            out.append(("" if mask == 0 else f"_s{mask}", p, chosen))
    return out


def _bus_overrides(lay: _Layout, keep: list[analytic._Mov]) -> dict[tuple[str, str], float]:
    """Explicit ``buses_per_hour`` of bus stops: (road, "in"|"out") -> buses/h (the first stop that sets one)."""
    out: dict[tuple[str, str], float] = {}
    for key, items in lay.stops.items():
        for so in items:
            if so.obj.buses_per_hour is not None:
                out[key] = so.obj.buses_per_hour
                break
    return out


def _override_rate(
    over: dict[tuple[str, str], float], lay: _Layout, keep: list[analytic._Mov],
    m: analytic._Mov, to_id: str, share: float, default: float,
) -> float:
    """Bus rate of one (movement, destination) flow when a stop on its entry (or exit) road sets buses/h."""
    unit = m.v_veh * share
    if (m.from_id, "in") in over:
        total = sum(x.v_veh for x in keep if x.from_id == m.from_id)
        return over[(m.from_id, "in")] * unit / total if total > 0 else 0.0
    if (to_id, "out") in over:
        total = sum(x.v_veh * sh for x in keep for d, sh in x.dests if d == to_id)
        return over[(to_id, "out")] * unit / total if total > 0 else 0.0
    return default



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
    lay = _layout(scenario)
    warnings.extend(lay.warnings)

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
              "--stop-output", "stopinfo.xml", "--no-step-log", "true", "--no-warnings", "true"]
        _run(sm, SUMO_TIMEOUT_S, d)
        trips = _parse_tripinfo(tripinfo)
        stopped = _count_stops(d / "stopinfo.xml")

    if ctl.type == "roundabout":
        warnings.append("roundabout approximated by a priority node in SUMO (no circulating ring)")
    elif ctl.type == "uncontrolled":
        warnings.append("uncontrolled junction simulated as right_before_left; treat results as indicative")
    warnings.append(f"SUMO run: {sim_seconds} s, seed {seed}; stochastic, results vary with seed")
    res = _assemble(scenario, keep, trips, sim_seconds, warnings)
    res.notes = _sumo_notes(lay, stopped, sim_seconds)
    return res


def _count_stops(path: Path) -> dict[str, int]:
    """Completed stops per bus stop id (from SUMO's stop output)."""
    counts: dict[str, int] = {}
    if not path.exists():
        return counts
    for _ev, el in ET.iterparse(path, events=("end",)):
        if el.tag == "stopinfo" and el.get("busStop"):
            counts[el.get("busStop", "")] = counts.get(el.get("busStop", ""), 0) + 1
        el.clear()
    return counts


def _sumo_notes(lay: _Layout, stopped: dict[str, int], sim_seconds: int) -> list[str]:
    notes = list(lay.notes)
    for items in lay.stops.values():
        for so in items:
            n = stopped.get(so.bus_stop_id, 0)
            notes.append(
                f"Bus stop {so.obj.id} on {so.road}: {n} vehicles stopped in the {sim_seconds} s run "
                f"(about {n * 3600.0 / sim_seconds:.0f} per hour)"
            )
    return notes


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
        # own dwell at a stop (stopTime) is deliberate, not delay: leave it out, as the analytic engine does
        loss = max(0.0, float(el.get("timeLoss", "0")) - float(el.get("stopTime", "0")))
        delay = loss + max(0.0, float(el.get("departDelay", "0")))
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
