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
* Free left (v0.9, no slip road or island): the left connection leaves the kerbside lane through the normal
  junction corner and is permissive ``g`` in every phase of the tlLogic, so it ignores the signal but yields to
  conflicting streams (it has no ``pass`` flag). Unless ``kerb_lane_left_only`` is set the kerbside lane is shared with
  through traffic, so a through vehicle stopped at red can block it. With ``kerb_lane_left_only`` the kerbside lane
  connects only to the left turn (also without ``free_left``, where the left stays signalised); through and right
  traffic use the other lanes.
* Speed limits: every edge gets ``Approach.speed_kmh`` as its speed (breakers still lower their stretch), and the
  vehicle types' ``maxSpeed`` are the type caps (two-wheeler 90, car/taxi 120, auto 50, bus 80, truck 70,
  bicycle 20 km/h), so the limit, not the type, governs on a highway. Vehicles drive at about the limit +-10%
  (SUMO's default ``speedDev`` 0.1). Flows use ``departLane="best"`` and ``departSpeed="max"`` so high demand
  (15,000 veh/h on six lanes) inserts; vehicles that cannot enter yet wait in SUMO's insertion backlog and the
  wait is counted as delay.
* Roundabout (v0.13): a real ring. One ring node ``R_<id>`` per road (on the circle of radius
  ``inscribed_diameter_m / 2 - circulating_lanes x lane width / 2``, at the road's bearing), joined clockwise by
  ``ring_<id>`` edges with ``circulating_lanes`` lanes (arc shapes), and a ``<roundabout edges="...">`` element so
  netconvert gives ring traffic priority and entries yield. ``in_<id>`` ends at its ring node and ``out_<id>`` starts
  there; entry lanes are spread over the ring lanes, ring lanes feed the exit lanes. Routes go round the ring
  (a U-turn goes all the way round). The junction mouth (where object positions are measured from) is the ring node.
  A grade-separated (rotary flyover) movement keeps its own deck edge between the far nodes. Fewer than two roads
  fall back to a ``priority`` node with a warning. Uncontrolled junctions use ``right_before_left``.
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

Networks (:func:`evaluate_network`, v0.8): every junction is built exactly as above (same layout, objects,
signals) with ids prefixed by the junction id (``J1_C``, ``J1_in_N``, ...) and placed in one metric frame (local
metres from the first junction's lat/lon; without coordinates the links place the junctions). A link joins two
arms at one shared node ``M_<link>``: the two arms' shapes are joined at the meeting point (the midpoint of their
far ends), so ``out_A`` of one junction continues into ``in_B`` of the other and vice versa. Boundary arms keep
their stub edges. Signal offsets go into ``tlLogic offset``. Routes are enumerated: each boundary arm's inflow is
split along every path (up to ``MAX_PATH_JUNCTIONS`` junctions deep) with the products of the solved turn shares
(``imvt.network.solve_volumes``), as explicit-route flows (so built objects' stops work on any path). Delay per
junction is read from the vehicles' per-edge exit times (time on the approach edges, and on the upstream part of
a link, above free flow), link queues come from lane-area (e2) detectors over the link edges, and spillback is
flagged when the jam reaches the link's far end (length minus 10 m).
"""

from __future__ import annotations

import math
import os
import random
import re
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field, replace
from pathlib import Path

from imvt.engine import analytic, lane_changes
from imvt.models import (
    DEFAULT_DWELL_S,
    DEFAULT_VEHICLE_MIX,
    Approach,
    ApproachResult,
    Link,
    LinkResult,
    MovementResult,
    Network,
    NetworkResults,
    Placement,
    Results,
    Scenario,
    SignalTiming,
)

ARM_LENGTH_M = 200.0  # fallback; arms use Approach.length_m
MIN_ARM_M = 60.0
MOUTH_M = 10.0  # arm distance (from the centre node) of the junction mouth; object positions are measured from it
BUS_STOP_LEN_M = 14.0
BAY_RUNWAY_M = 30.0  # a bay adds one kerbside lane from this far before the stop (travel direction) ...
BAY_APPROACH_M = 30.0  # ... to this far after it, so vehicles can merge back out
BREAKER_HALF_M = 10.0  # a speed breaker slows the edge segment [s - 10, s + 10]
MIN_SEG_M = 2.0
MAX_STOPS_PER_ROUTE = 3
def road_speed_ms(a: Approach) -> float:
    """Edge speed of a road in m/s: its speed limit (``Approach.speed_kmh``)."""
    return a.speed_kmh / 3.6


def _speed_attr(v: float) -> str:
    return f"{v:.3f}"


# v0.12 corner radius -------------------------------------------------------------------------------------------
# A road's ``corner_radius_m`` becomes the node's ``radius`` (netconvert rounds the junction with it: a larger radius
# sets the stop lines back, as in the sim); a left turn between roads with an explicit radius gets the connection
# speed v = sqrt(a_lat * R).
CORNER_A_LAT = 2.5


def _node_radius(sc: Scenario) -> float | None:
    """Node ``radius``: the mean of the roads' radii (automatic counts as 10 m); None when every road is automatic."""
    if all(a.corner_radius_m is None for a in sc.approaches):
        return None
    vals = [analytic.CORNER_REF_RADIUS_M if a.corner_radius_m is None else a.corner_radius_m for a in sc.approaches]
    return round(sum(vals) / len(vals), 2)


def _corner_speed_attr(sc: Scenario, lk: _Link) -> str | None:
    """Connection ``speed`` of a left turn with an explicit kerb radius (sqrt(a_lat * R), capped), else None."""
    if lk.turn != "left":
        return None
    appr = {a.id: a for a in sc.approaches}
    a, b = appr.get(lk.from_id), appr.get(lk.to_id)
    r = analytic.corner_radius_m(a, b) if a is not None else None
    if r is None:
        return None
    return _speed_attr(min(road_speed_ms(a), math.sqrt(CORNER_A_LAT * r)))


# v0.12 end of corner radius
NETCONVERT_TIMEOUT_S = 120
SUMO_TIMEOUT_S = 600
LATERAL_RESOLUTION = 0.8
# A v/c this close to 1 is treated as measurement noise (trips in flight at the end).
VC_NOISE_TOL = 1.05

# vehicle class -> (vClass, length, width, maxSpeed m/s, accel, decel, extra attrs)
VTYPES: dict[str, dict[str, str]] = {
    "two_wheeler": dict(vClass="motorcycle", length="2.0", width="0.8", maxSpeed="25.0",
                        accel="3.0", decel="4.5", minGap="1.0", minGapLat="0.2",
                        latAlignment="compact", guiShape="motorcycle"),
    "auto": dict(vClass="passenger", length="2.8", width="1.4", maxSpeed="13.889",
                 accel="1.8", decel="4.0", minGap="1.5", minGapLat="0.3",
                 latAlignment="center", guiShape="passenger"),
    "car": dict(vClass="passenger", length="4.5", width="1.8", maxSpeed="33.333",
                accel="2.6", decel="4.5", minGap="2.0", minGapLat="0.3",
                latAlignment="center", guiShape="passenger"),
    "taxi": dict(vClass="passenger", length="4.3", width="1.8", maxSpeed="33.333",
                 accel="2.6", decel="4.5", minGap="2.0", minGapLat="0.3",
                 latAlignment="center", guiShape="passenger", color="1,0.85,0"),
    "bus": dict(vClass="bus", length="12.0", width="2.5", maxSpeed="22.222",
                accel="1.2", decel="4.0", minGap="2.5", minGapLat="0.3",
                latAlignment="center", guiShape="bus"),
    "truck": dict(vClass="truck", length="8.0", width="2.4", maxSpeed="19.444",
                  accel="1.0", decel="4.0", minGap="2.5", minGapLat="0.3",
                  latAlignment="center", guiShape="truck"),
    "bicycle": dict(vClass="bicycle", length="1.8", width="0.6", maxSpeed="5.556",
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

    With ``shape`` empty the arm is straight along ``bearing_deg`` for ``length_m`` (at least MIN_ARM_M).
    """
    if a.shape:
        return [(0.0, 0.0)] + [(round(x, 3), round(y, 3)) for x, y in a.shape]
    return [(0.0, 0.0), _arm_xy(a.bearing_deg, max(MIN_ARM_M, a.length_m))]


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
    bus: bool = False  # the kerbside lane of this segment is a bus lane (``allow="bus"``)
    lanes: int = 0  # lane count of this segment (v0.11 lane changes; 0 = the count at the junction)
    divide: list[tuple[int, str]] = field(default_factory=list)  # v0.12 lane dividers: (SUMO lane index, style)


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
    bus_only: bool = False  # sits in a bus lane: only buses (and vehicles that ignore the bus lane) may stop here


@dataclass
class _Layout:
    cuts: dict[str, list[float]]  # road -> sorted mouth distances where the arm is split
    chains: dict[tuple[str, str], list[_Seg]]  # (road, "in"|"out") -> segments ordered along travel
    stops: dict[tuple[str, str], list[_StopObj]]  # (road, "in"|"out") -> stops ordered along travel
    warnings: list[str]
    notes: list[str]
    mouth: float = MOUTH_M  # arm distance of the stop line: MOUTH_M, or the ring radius at a roundabout (v0.13)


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


# --- v0.13 roundabout ring ---------------------------------------------------------------
RING_MIN_RADIUS_M = 6.0
RING_ARM_CLEARANCE_M = 12.0  # an arm keeps at least this much road outside the ring
RING_MIN_ARC_M = 14.0  # ring nodes of two roads are at least this far apart along the circle
RING_A_LAT = 3.0  # ring speed v = sqrt(a_lat R), capped by the road speed limit
RING_MIN_SPEED_MS = 5.5
RING_ARC_STEP_DEG = 6.0


@dataclass
class _Ring:
    radius: float  # centreline radius, m
    lanes: int
    order: list[str]  # road ids clockwise (increasing bearing)
    theta: dict[str, float]  # road id -> ring node angle, radians clockwise from north
    speed: float  # m/s
    width: float  # lane width, m

    def node_xy(self, rid: str) -> tuple[float, float]:
        t = self.theta[rid]
        return round(self.radius * math.sin(t), 3), round(self.radius * math.cos(t), 3)

    def next_of(self, rid: str) -> str:
        return self.order[(self.order.index(rid) + 1) % len(self.order)]

    def arc(self, rid: str) -> list[tuple[float, float]]:
        """Points of the ring edge that leaves ``rid``'s node and ends at the next node (clockwise)."""
        t0 = self.theta[rid]
        t1 = self.theta[self.next_of(rid)]
        sweep = (t1 - t0) % (2 * math.pi) or 2 * math.pi
        n = max(2, math.ceil(math.degrees(sweep) / RING_ARC_STEP_DEG))
        pts = [
            (round(self.radius * math.sin(t0 + sweep * k / n), 3), round(self.radius * math.cos(t0 + sweep * k / n), 3))
            for k in range(n + 1)
        ]
        pts[0], pts[-1] = self.node_xy(rid), self.node_xy(self.next_of(rid))
        return pts

    def route(self, frm: str, to: str) -> list[str]:
        """Ring edges (ids without prefix) from ``frm``'s node round to ``to``'s node (a U-turn goes all the way)."""
        out = [f"ring_{frm}"]
        cur = self.next_of(frm)
        while cur != to:
            out.append(f"ring_{cur}")
            cur = self.next_of(cur)
        return out


def _ring_for(scenario: Scenario) -> _Ring | None:
    """The ring of a roundabout scenario, or None (not a roundabout, fewer than two roads, or no room for it)."""
    ctl = scenario.control
    if ctl.type != "roundabout":
        return None
    arms = [a for a in scenario.approaches if a.lanes > 0 or a.exit_lanes > 0]
    if len(arms) < 2:
        return None
    width = sum(a.lane_width_m for a in arms) / len(arms)
    radius = ctl.inscribed_diameter_m / 2.0 - ctl.circulating_lanes * width / 2.0
    radius = min(radius, min(_path_len(_arm_path(a)) for a in arms) - RING_ARM_CLEARANCE_M)
    if radius < RING_MIN_RADIUS_M:
        return None
    theta: dict[str, float] = {}
    for a in arms:
        if a.shape:
            x, y = _point_at(_arm_path(a), radius)
            theta[a.id] = math.atan2(x, y) % (2 * math.pi)
        else:
            theta[a.id] = math.radians(a.bearing_deg) % (2 * math.pi)
    order = sorted(theta, key=lambda k: (theta[k], k))
    min_gap = max(math.radians(8.0), RING_MIN_ARC_M / radius)
    n = len(order)
    for _ in range(40):
        moved = False
        for i in range(n):
            a_id, b_id = order[i], order[(i + 1) % n]
            gap = (theta[b_id] - theta[a_id]) % (2 * math.pi) if n > 1 else 2 * math.pi
            if gap < min_gap - 1e-9:
                push = (min_gap - gap) / 2
                theta[a_id] -= push
                theta[b_id] += push
                moved = True
        if not moved:
            break
    for k in theta:
        theta[k] %= 2 * math.pi
    speed = max(RING_MIN_SPEED_MS, min(min(a.speed_kmh for a in arms) / 3.6, math.sqrt(RING_A_LAT * radius)))
    return _Ring(radius, ctl.circulating_lanes, order, theta, speed, width)


def _mouth_of(scenario: Scenario) -> float:
    ring = _ring_for(scenario)
    return ring.radius if ring else MOUTH_M


def _spread(n_from: int, n_to: int) -> list[tuple[int, int]]:
    """Lane pairs that spread ``n_from`` lanes over ``n_to`` lanes, first and last lane to first and last lane."""
    if n_from == 1:
        return [(0, j) for j in range(n_to)] if n_to > 0 else []
    pairs = {(i, round(i * (n_to - 1) / (n_from - 1))) for i in range(n_from)}
    if n_to > 1:
        pairs |= {(round(j * (n_from - 1) / (n_to - 1)), j) for j in range(n_to)}
    return sorted(pairs)


def _entry_pairs(n_entry: int, n_ring: int) -> list[tuple[int, int]]:
    """Entry lane -> ring lane. Lane 0 is the outer (kerbside) lane of every edge here: ``--lefthand`` makes netconvert
    mirror the frame, so lane 0 is the lane on the outside of a clockwise ring (checked: only lane 0 diverges to an
    exit without yielding). One entry lane enters the outer ring lane; several are spread over the ring."""
    if n_entry == 1:
        return [(0, 0)]
    return sorted({(i, round(i * (n_ring - 1) / (n_entry - 1))) for i in range(n_entry)})


def _ring_edges_xml(
    ring: _Ring, edges: ET.Element, *, prefix: str = "", origin: tuple[float, float] = (0.0, 0.0)
) -> None:
    """The ring edges and the ``<roundabout>`` element of one roundabout."""
    ox, oy = origin
    for rid in ring.order:
        pts = [(ox + x, oy + y) for x, y in ring.arc(rid)]
        ET.SubElement(
            edges, "edge", {"from": f"{prefix}R_{rid}", "to": f"{prefix}R_{ring.next_of(rid)}",
                            "shape": _shape_attr(pts)},
            id=f"{prefix}ring_{rid}", numLanes=str(ring.lanes), width=str(ring.width),
            speed=_speed_attr(ring.speed), priority="1",
        )
    ET.SubElement(edges, "roundabout", edges=" ".join(f"{prefix}ring_{rid}" for rid in ring.order))


def _ring_connections_xml(
    ring: _Ring, lay: _Layout, cons: ET.Element, scenario: Scenario, *, prefix: str = ""
) -> None:
    """Entry -> ring, ring -> ring and ring -> exit lane connections of one roundabout."""
    pick = {a.id: a for a in scenario.approaches}
    c = ring.lanes
    for rid in ring.order:
        prev = next(k for k in ring.order if ring.next_of(k) == rid)
        a_in = lay.chains.get((rid, "in"))
        a_out = lay.chains.get((rid, "out"))
        if a_in:
            seg = a_in[-1]
            n = seg.lanes or pick[rid].lanes
            for fl, tl in _entry_pairs(n, c):
                ET.SubElement(cons, "connection", {"from": f"{prefix}{seg.edge}", "to": f"{prefix}ring_{rid}",
                                                   "fromLane": str(fl), "toLane": str(tl)})
        for j in range(c):
            ET.SubElement(cons, "connection", {"from": f"{prefix}ring_{prev}", "to": f"{prefix}ring_{rid}",
                                               "fromLane": str(j), "toLane": str(j)})
        if a_out:
            seg = a_out[0]
            e = seg.lanes or pick[rid].exit_lanes
            # the outer min(exit lanes, ring lanes) ring lanes leave the ring, spread over the exit lanes; a vehicle on
            # a more inner lane changes outward first
            k = min(c, max(1, e))
            for fl, tl in _spread(k, e):
                ET.SubElement(cons, "connection", {"from": f"{prefix}ring_{prev}", "to": f"{prefix}{seg.edge}",
                                                   "fromLane": str(fl), "toLane": str(tl)})


def _ring_node_xml(nodes: ET.Element, ring: _Ring, prefix: str = "", origin: tuple[float, float] = (0.0, 0.0)) -> None:
    for rid in ring.order:
        x, y = ring.node_xy(rid)
        ET.SubElement(nodes, "node", id=f"{prefix}R_{rid}", x=f"{origin[0] + x:.3f}", y=f"{origin[1] + y:.3f}",
                      type="priority")


def _lane_count(a: Approach, side: str) -> int:
    return a.lanes if side == "in" else a.exit_lanes


def _layout(scenario: Scenario) -> _Layout:
    """Split every arm that carries a barricade or speed breaker into edge segments and place bus stops."""
    warnings: list[str] = []
    notes: list[str] = []
    mouth = _mouth_of(scenario)
    appr = {a.id: a for a in scenario.approaches}
    cuts: dict[str, set[float]] = {}
    for o in scenario.objects:
        if o.type == "barricade":
            pts = {o.s_m, o.s_m + o.length_m}
        elif o.type == "speed_breaker":
            pts = {o.s_m - BREAKER_HALF_M, o.s_m + BREAKER_HALF_M}
        elif o.type == "bus_stop" and o.stop_kind == "bay":
            pts = {o.s_m - BAY_RUNWAY_M, o.s_m + BAY_APPROACH_M}
        elif o.type == "lane_divider":
            pts = {o.s_m, o.s_m + o.length_m}   # v0.12: the arm is split at both ends of a divider
        else:
            continue
        cuts.setdefault(o.road, set()).update(round(x, 1) for x in pts)
    bus_span: dict[str, tuple[float, float]] = {}
    for a in scenario.approaches:
        if analytic.bus_lane_active(scenario, a):
            far, near = analytic.bus_stretch(a)
            if a.bus_lane is not None and a.bus_lane.start_m is None:
                far = math.inf  # the whole road
            bus_span[a.id] = (near, far)
            cuts.setdefault(a.id, set()).update(round(x, 1) for x in (near, far) if MIN_SEG_M <= x < math.inf)
    # v0.11 lane changes: every change splits the arm at the middle of its taper
    for a in scenario.approaches:
        pts_lc = lane_change_cuts(a)
        if pts_lc:
            cuts.setdefault(a.id, set()).update(pts_lc)
    cut_list: dict[str, list[float]] = {}
    for road, pts in cuts.items():
        limit = _path_len(_arm_path(appr[road])) - mouth - MIN_SEG_M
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
        length = _path_len(_arm_path(a)) - mouth
        bounds = [0.0, *cut_list.get(a.id, []), length]
        for side in ("in", "out"):
            n_junction = _lane_count(a, side)
            if n_junction <= 0:
                continue
            segs: list[_Seg] = []
            for k in range(len(bounds) - 1):
                lo, hi = bounds[k], bounds[k + 1]
                mid = (lo + hi) / 2
                n = segment_lanes(a, side, mid)
                closed: set[int] = set()
                speed = road_speed_ms(a)
                bay = False
                bus = side == "in" and a.id in bus_span and bus_span[a.id][0] - 1e-6 <= mid <= bus_span[a.id][1] + 1e-6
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
                segs.append(_Seg(edge, lo, hi, closed, speed, k, bay, bus and (n - 1) not in closed, n))
            _mark_dividers(scenario, a, side, segs)   # v0.12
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
        n = seg.lanes or _lane_count(a, side)
        lane = n if (o.stop_kind == "bay" and seg.bay) else n - 1  # kerbside = left-most lane (left-hand traffic)
        seg_len = max(seg.hi - seg.lo, BUS_STOP_LEN_M + 1)
        if side == "in":
            end_off = min(max(o.s_m - seg.lo, 1.0), seg_len - 0.5)
            start, end = -(end_off + BUS_STOP_LEN_M), -end_off
        else:
            start = min(max(o.s_m - seg.lo, 0.5), seg_len - BUS_STOP_LEN_M - 0.5)
            end = start + BUS_STOP_LEN_M
        stops.setdefault((o.road, side), []).append(
            _StopObj(o, side, o.road, f"bs_{o.id}", f"{seg.edge}_{lane}", start, end, False, seg.bus and lane == n - 1)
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
    for a in scenario.approaches:
        if a.free_left:
            notes.append(
                f"Free left on {a.id} simulated as a permissive green (yielding) left connection in every phase, "
                "through the normal junction corner (no slip road)"
                + ("; the kerbside lane connects only to the left turn" if analytic.kerb_left_only(a) else
                   "; the kerbside lane is shared with through traffic")
            )
        elif analytic.kerb_left_only(a):
            notes.append(f"Kerbside lane on {a.id} connects only to the left turn; other movements use the other lanes")
        if a.speed_kmh != 40:
            notes.append(f"Speed limit on {a.id}: {a.speed_kmh:.0f} km/h (the edge speed in the simulation)")
    for a in scenario.approaches:
        if a.bus_lane is None:
            continue
        if a.id in bus_span:
            near, far = bus_span[a.id]
            bl = a.bus_lane
            where = "the whole road" if far == math.inf else f"{far:.0f} m before the junction"
            notes.append(
                f"Bus lane on {a.id}: the kerbside lane is bus-only (SUMO allow=\"bus\") from {where} to {near:.0f} m "
                f"before the junction; the last {near:.0f} m are open to everyone. "
                f"{round((1 - bl.compliance) * 100)}% of other vehicles are of a type that is allowed in it "
                "(they ignore the bus lane); buses stopping in it no longer block the other lanes"
            )
        elif a.lanes >= 2 and scenario.control.type != "signal":
            notes.append(f"Bus lane on {a.id}: bus lanes are modelled at signalised junctions only; ignored here")
        elif a.lanes >= 2 and a.kerb_lane_left_only:
            notes.append(f"Bus lane on {a.id} ignored: the kerbside lane is reserved for left turns")
    notes += lane_change_notes(scenario)
    notes += divider_notes(scenario, chains)
    notes = analytic.ban_notes(scenario) + notes
    return _Layout(cut_list, chains, stops, warnings, notes, mouth)


def _shape_for(
    a: Approach, lo: float, hi: float, mouth: float = MOUTH_M, ring: _Ring | None = None
) -> list[tuple[float, float]]:
    """Centreline points of the arm between mouth distances ``lo`` and ``hi`` (outward)."""
    # the segment next to the junction starts at the centre node itself, or at its ring node
    if ring is not None and lo <= 0 and a.id in ring.theta:
        pts = _slice(_arm_path(a), mouth, hi + mouth)
        pts[0] = ring.node_xy(a.id)
        return pts
    return _slice(_arm_path(a), 0.0 if lo <= 0 else lo + mouth, hi + mouth)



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
        has_l = any(m.turn == "left" and m.kind != "free" for m in group)  # a free left shares the kerbside lane
        has_r = any(m.turn == "right" for m in group)
        left_only = analytic.kerb_left_only(a)
        taken = set()
        if n > 1:
            if has_l or left_only:
                taken.add(n - 1)
            if has_r:
                taken.add(0)
        through_lanes = [i for i in range(n) if i not in taken] or (
            [i for i in range(n) if not (left_only and i == n - 1)] or list(range(n))
        )
        bus_lane = analytic.bus_lane_active(scenario, a)
        if bus_lane and (n - 1) not in through_lanes:
            through_lanes = [*through_lanes, n - 1]  # buses go straight on from the bus lane
        for m, to_id in [(mv, d) for mv in group for d, _sh in mv.dests]:
            e = appr[to_id].exit_lanes
            if m.turn == "left":
                lanes = [n - 1]
                if bus_lane and m.kind != "free":
                    lanes = [n - 1, n - 2]  # a vehicle that keeps out of the bus lane turns left from the next lane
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


# --- v0.11 rotary flyover: the deck of a flyover/underpass road at a roundabout is its own edge ---
@dataclass
class _Deck:
    edge: str
    from_node: str
    to_node: str
    shape: list[tuple[float, float]]
    lanes: int
    speed: float
    vph: float


def _rotary_decks(scenario: Scenario) -> list[_Deck]:
    """One deck edge per grade-separated movement destination at a roundabout.

    It runs from the far end of the road over to the far end of the destination road (through the centre point, but
    sharing no node with the priority node that stands for the ring), so its traffic never meets the ring's. Results
    for these movements stay the fixed grade-separated values (as in the analytic engine).
    """
    if scenario.control.type != "roundabout":
        return []
    appr = {a.id: a for a in scenario.approaches}
    movs, _w = analytic._build(scenario)
    out: list[_Deck] = []
    for m in movs:
        if m.kind != "gs" or m.v_veh <= 0:
            continue
        a = appr[m.from_id]
        if a.lanes <= 0:
            continue
        for to_id, share in m.dests:
            b = appr[to_id]
            if b.exit_lanes <= 0 or share <= 0:
                continue
            deck_lanes = max(1, math.ceil(a.lanes / 2)) if a.grade_sep == "flyover" else a.lanes
            shape = list(reversed(_arm_path(a))) + _arm_path(b)[1:]
            lanes = max(1, min(deck_lanes, b.exit_lanes))
            ids = (f"deck_{a.id}_{to_id}", f"n_{a.id}", f"n_{to_id}")
            out.append(_Deck(*ids, shape, lanes, road_speed_ms(a), m.v_veh * share))
    return out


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
    ring = _ring_for(scenario)
    if ring is None:
        centre = ET.SubElement(nodes, "node", id="C", x="0", y="0", type=ntype)
        if (rad := _node_radius(scenario)) is not None:   # v0.12 corner radius
            centre.set("radius", str(rad))
        if ctl.type == "signal":
            centre.set("tl", "C")
    else:
        _ring_node_xml(nodes, ring)
    lay = _layout(scenario)
    mouth = lay.mouth
    for a in scenario.approaches:
        x, y = _arm_path(a)[-1]
        ET.SubElement(nodes, "node", id=f"n_{a.id}", x=str(x), y=str(y), type="priority")
        for k, b in enumerate(lay.cuts.get(a.id, []), start=1):
            px, py = _point_at(_arm_path(a), b + mouth)
            ET.SubElement(nodes, "node", id=f"x_{a.id}_{k}", x=str(px), y=str(py), type="priority")
    nod = outdir / "imvt.nod.xml"
    _write(nodes, nod)

    painted_allow = _painted_allow(bool(_bus_compliance(scenario)))   # v0.12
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
            for g in chain:
                n = g.lanes or _lane_count(a, side)
                k = g.k
                near = ("C" if ring is None else f"R_{a.id}") if k == 0 else f"x_{a.id}_{k}"
                far = node_at(k)
                attrs = {"from": far, "to": near} if side == "in" else {"from": near, "to": far}
                if curved:
                    pts = _shape_for(a, g.lo, g.hi, mouth, ring)
                    attrs["shape"] = _shape_attr(list(reversed(pts)) if side == "in" else pts)
                speed = _speed_attr(g.speed)
                el = ET.SubElement(edges, "edge", attrs, id=g.edge, numLanes=str(n + 1 if g.bay else n),
                                   width=str(a.lane_width_m), speed=speed, priority="1")
                for ln in sorted(g.closed):
                    ET.SubElement(el, "lane", index=str(ln), disallow="all")
                if g.bus:
                    ET.SubElement(el, "lane", index=str(n - 1), allow="bus")   # the bus lane: kerbside = left-most lane
                _divider_lane_attrs(el, g, painted_allow)
    decks = _rotary_decks(scenario)
    for dk in decks:
        attrs = {"from": dk.from_node, "to": dk.to_node, "shape": _shape_attr(dk.shape)}
        ET.SubElement(edges, "edge", attrs, id=dk.edge, numLanes=str(dk.lanes), speed=_speed_attr(dk.speed),
                      priority="1")
    if ring is not None:
        _ring_edges_xml(ring, edges)
    edg = outdir / "imvt.edg.xml"
    _write(edges, edg)

    # ---- connections ----
    cons = ET.Element("connections")
    if ring is not None:
        _ring_connections_xml(ring, lay, cons, scenario)
    for lk in ([] if ring is not None else links):
        attrs = {"from": f"in_{lk.from_id}", "to": f"out_{lk.to_id}",
                 "fromLane": str(lk.from_lane), "toLane": str(lk.to_lane)}
        if (spd := _corner_speed_attr(scenario, lk)) is not None:   # v0.12 corner radius
            attrs["speed"] = spd
        if ctl.type == "signal":
            attrs["tl"] = "C"
            attrs["linkIndex"] = str(lk.index)
        ET.SubElement(cons, "connection", attrs)
    for chain in lay.chains.values():  # v0.11 lane changes: lane i continues as lane i
        for g_from, g_to in zip(chain, chain[1:], strict=False):
            if g_from.lanes != g_to.lanes:
                for fl, tl_ in _lane_pairs(g_from.lanes, g_to.lanes):
                    ca = {"from": g_from.edge, "to": g_to.edge, "fromLane": str(fl), "toLane": str(tl_)}
                    ET.SubElement(cons, "connection", ca)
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
    bus_c = _bus_compliance(scenario)
    if bus_c:  # vehicles that ignore a bus lane: the same vehicle with vClass "bus", which the lane allows
        for cls in classes:
            if cls != "bus":
                ET.SubElement(routes, "vType", id=f"{cls}_ig", **{**VTYPES[cls], "vClass": "bus"})
    painted = _painted_keys(lay)
    if painted and scenario.lane_discipline < 1.0:  # v0.12: ignorers of painted lines get a vClass they may cross with
        for cls in classes:
            if cls != "bus":
                ET.SubElement(routes, "vType", id=f"{cls}_pd", **{**VTYPES[cls], "vClass": PAINTED_IGNORER_CLASS})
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
                splits = [
                    (tag0 + ptag, part0 * ppart, tag0 != "")
                    for tag0, part0 in _bus_lane_split(cls, m.from_id, bus_c)
                    for ptag, ppart in _painted_split(scenario, painted, cls, tag0, {(m.from_id, "in"), (to_id, "out")})
                ]
                for tag, part, ign in splits:
                    for suffix, p, chosen in _stop_variants(route_stops, cls, ignores=ign):
                        r = rate * part * p
                        if r <= 1e-9:
                            continue
                        fl = ET.SubElement(
                            routes, "flow", {"from": first, "to": last},
                            id=f"m{idx}d{k}_{cls}{suffix}{tag}", type=cls + tag,
                            begin="0", end=str(sim_seconds), vehsPerHour=f"{r:.6f}",
                            departLane="free" if ring is not None else "best", departSpeed="max",
                        )
                        for so in chosen:
                            dur = so.obj.dwell_s.get(cls, DEFAULT_DWELL_S.get(cls, 0.0))
                            st = {"busStop": so.bus_stop_id, "duration": f"{dur:g}"}
                            if so.parking:
                                st["parking"] = "true"
                            ET.SubElement(fl, "stop", st)
    for k, dk in enumerate(decks):   # the flyover deck's own flows (not counted in any at-grade movement)
        for cls in classes:
            r = dk.vph * mix.get(cls, 0.0)
            if r > 1e-9:
                ET.SubElement(routes, "flow", {"from": dk.edge, "to": dk.edge}, id=f"deck{k}_{cls}", type=cls,
                              begin="0", end=str(sim_seconds), vehsPerHour=f"{r:.6f}", departLane="best",
                              departSpeed="max")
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


def _bus_compliance(scenario: Scenario) -> dict[str, float]:
    """Road -> share of non-bus vehicles that keep out of its (active) bus lane."""
    return {
        a.id: a.bus_lane.compliance
        for a in scenario.approaches
        if a.bus_lane is not None and analytic.bus_lane_active(scenario, a)
    }


def _bus_lane_split(cls: str, road: str, bus_c: dict[str, float]) -> list[tuple[str, float]]:
    """(vType suffix, share) of a class's flow on ``road``: ``""`` obeys the bus lane, ``"_ig"`` ignores it."""
    c = bus_c.get(road)
    if c is None or cls == "bus":
        return [("", 1.0)]
    return [(tag, part) for tag, part in (("", c), ("_ig", 1.0 - c)) if part > 1e-9]


def _stop_variants(
    stops: list[_StopObj], cls: str, ignores: bool = False
) -> list[tuple[str, float, list[_StopObj]]]:
    """(flow-id suffix, probability, stops visited) for every subset of the route's stops that ``cls`` makes.

    A vehicle of class ``cls`` stops at each stop independently with probability ``stop_share[cls]``; the
    non-stopping flow has an empty suffix. A stop inside a bus lane is used by buses and by vehicles that ignore
    the bus lane (``ignores``) only.
    """
    if not stops:
        return [("", 1.0, [])]
    probs = [
        0.0 if so.bus_only and cls != "bus" and not ignores else min(1.0, max(0.0, so.obj.stop_share.get(cls, 0.0)))
        for so in stops
    ]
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


def _remap_tl_states(net: Path, orders: dict[str, list[tuple[str, str, int, int]]]) -> None:
    """Reorder every tlLogic phase state in ``net`` from our link order to the order netconvert gave the links.

    netconvert ignores the ``linkIndex`` of the connections file and numbers the links itself (with ``--lefthand`` the
    order differs from ours), so a state written in our order would switch the wrong links. ``orders`` maps a
    traffic-light id to its links in our order, as ``(from edge, to edge, from lane, to lane)``.
    """
    index: dict[tuple[str, str, str, int, int], int] = {}
    count: dict[str, int] = {}
    for _ev, el in ET.iterparse(net, events=("end",)):
        if el.tag == "connection" and el.get("tl"):
            tl = el.get("tl", "")
            i = int(el.get("linkIndex", "0"))
            index[(tl, el.get("from", ""), el.get("to", ""), int(el.get("fromLane", "0")),
                   int(el.get("toLane", "0")))] = i
            count[tl] = max(count.get(tl, 0), i + 1)
    text = net.read_text(encoding="utf-8")

    def fix_logic(m: re.Match[str]) -> str:
        tl = m.group("id")
        order = orders.get(tl)
        if order is None:
            return m.group(0)
        pos = [index.get((tl, *key)) for key in order]

        def fix_state(sm: re.Match[str]) -> str:
            old = sm.group(2)
            new = ["r"] * max(count.get(tl, 0), len(old))
            for i, j in enumerate(pos):
                if j is not None and i < len(old):
                    new[j] = old[i]
            return f'{sm.group(1)}{"".join(new)}{sm.group(3)}'

        body = re.sub(r'(\bstate=")([^"]*)(")', fix_state, m.group("body"))
        return f"{m.group('head')}{body}{m.group('tail')}"

    text = re.sub(r'(?P<head><tlLogic\b[^>]*\bid="(?P<id>[^"]+)"[^>]*>)(?P<body>.*?)(?P<tail></tlLogic>)',
                  fix_logic, text, flags=re.S)
    net.write_text(text, encoding="utf-8")


def _tl_orders(njs: dict[str, tuple[str, list[_Link]]]) -> dict[str, list[tuple[str, str, int, int]]]:
    """``{tl id: [(from edge, to edge, from lane, to lane) per link in our order]}`` from (prefix, links) pairs."""
    return {
        f"{prefix}C": [(f"{prefix}in_{lk.from_id}", f"{prefix}out_{lk.to_id}", lk.from_lane, lk.to_lane)
                       for lk in sorted(links, key=lambda k: k.index)]
        for prefix, links in njs.values()
    }


LONG_ROAD_RUN_FRACTION = 0.25  # warn when crossing the longest road or link takes this share of the run


def _drive_s(a: Approach) -> float:
    """Seconds to drive an arm at its speed limit."""
    return a.length_m / (a.speed_kmh / 3.6)


def _long_road_warning(scenarios: list[Scenario], link_s: float, sim_seconds: int) -> str | None:
    """v0.13.2: roads are up to 2 km. Traffic starts at the far end, so a short run measures a half-empty network
    (flows and delay come out low). Say so when the first vehicles need more than a quarter of the run to arrive."""
    arm_s = max((_drive_s(a) for sc in scenarios for a in sc.approaches if a.lanes > 0), default=0.0)
    need = arm_s + link_s
    if need <= LONG_ROAD_RUN_FRACTION * sim_seconds:
        return None
    return (
        f"Long roads: vehicles need about {need:.0f} s to drive the longest road and link, so a {sim_seconds} s run "
        f"under-counts flow and delay; run at least {4 * need:.0f} s"
    )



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
    ring = _ring_for(scenario)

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
        if not has_u or ring is not None:  # a U-turn at a ring goes round it
            nc += ["--no-turnarounds", "true"]
        _run(nc, NETCONVERT_TIMEOUT_S, d)
        if ctl.type == "signal":
            _remap_tl_states(files["net"], _tl_orders({"C": ("", links)}))

        tripinfo = d / "tripinfo.xml"
        sm = [_find_binary("sumo") or "sumo", "-c", files["sumocfg"].name,
              "--lateral-resolution", str(LATERAL_RESOLUTION), "--seed", str(seed),
              "--end", str(sim_seconds), "--tripinfo-output", tripinfo.name,
              "--stop-output", "stopinfo.xml", "--statistic-output", "stats.xml",
              "--no-step-log", "true", "--no-warnings", "true"]
        _run(sm, SUMO_TIMEOUT_S, d)
        trips = _parse_tripinfo(tripinfo)
        by_class = _parse_class_delays(tripinfo)
        stopped = _count_stops(d / "stopinfo.xml")
        teleports = _read_teleports(d / "stats.xml")

    if ctl.type == "roundabout" and ring is None:
        warnings.append("roundabout with fewer than two roads (or no room for a ring) simulated as a priority node")
    elif ctl.type == "uncontrolled":
        warnings.append("uncontrolled junction simulated as right_before_left; treat results as indicative")
    warnings.append(f"SUMO run: {sim_seconds} s, seed {seed}; stochastic, results vary with seed")
    if (lw := _long_road_warning([scenario], 0.0, sim_seconds)):
        warnings.append(lw)
    if teleports:
        warnings.append(f"{teleports} vehicles were teleported by SUMO after waiting too long (gridlock)")
    res = _assemble(scenario, keep, trips, sim_seconds, warnings, by_class)
    res.notes = _sumo_notes(lay, stopped, sim_seconds)
    if ring is not None:
        res.notes.append(_ring_note(ring))
    return res


def _read_teleports(stats: Path) -> int:
    if not stats.exists():
        return 0
    tp = ET.parse(stats).getroot().find("teleports")
    return int(float(tp.get("total", "0"))) if tp is not None else 0


def _ring_note(ring: _Ring) -> str:
    return (
        f"Roundabout simulated as a real ring in SUMO: {ring.lanes} circulating lane(s) at radius {ring.radius:.0f} m, "
        f"{ring.speed * 3.6:.0f} km/h; ring traffic has priority and entering vehicles yield"
    )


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


def _parse_class_delays(path: Path) -> tuple[float, float, float, float]:
    """(buses, bus delay sum, other vehicles, other delay sum) over the completed trips of a tripinfo file."""
    bn = bs = on = os_ = 0.0
    for _ev, el in ET.iterparse(path, events=("end",)):
        if el.tag != "tripinfo":
            continue
        loss = max(0.0, float(el.get("timeLoss", "0")) - float(el.get("stopTime", "0")))
        delay = loss + max(0.0, float(el.get("departDelay", "0")))
        if el.get("vType") == "bus":
            bn += 1
            bs += delay
        else:
            on += 1
            os_ += delay
        el.clear()
    return bn, bs, on, os_


def _assemble(
    scenario: Scenario,
    keep: list[analytic._Mov],
    trips: dict[int, tuple[int, float]],
    sim_seconds: int,
    warnings: list[str],
    by_class: tuple[float, float, float, float] | None = None,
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
        capacity = (m.v_pcu + m.bus_pcu) / vc if vc > 1e-9 else 0.0
        lane_share = max(m.lane_share, 1.0) if m.kind == "main" else 1.0
        queue = cap((m.v_pcu + m.bus_pcu) * delay / 3600.0 * analytic.QUEUE_M_PER_VEH / lane_share, 1e6)
        results.append(MovementResult(
            from_approach=m.from_id, turn=m.turn, to_approach=m.to_id, split=analytic._split_report(m),
            volume_vph=m.v_veh, volume_pcu=m.v_pcu + m.bus_pcu, capacity_pcu=cap(capacity, 1e9), v_c=vc, delay_s=delay,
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
    bus_delay = other_delay = None
    if by_class and by_class[0] > 0:
        bus_delay = cap(by_class[1] / by_class[0], analytic.DELAY_CAP_S)
        if by_class[2] > 0:
            other_delay = cap(by_class[3] / by_class[2], analytic.DELAY_CAP_S)
    return Results(
        scenario_name=scenario.name, engine="sumo", movements=results, approaches=approaches,
        avg_delay_s=cap(avg, analytic.DELAY_CAP_S), total_delay_veh_h=cap(total_delay, 1e9),
        throughput_vph=cap(thr, 1e9), worst_v_c=cap(worst, analytic.VC_CAP),
        los=analytic._los(avg, 0.0, table), signal_timing=timing, warnings=warnings,
        bus_delay_s=bus_delay, other_delay_s=other_delay,
    )


# ---------------------------------------------------------------------------
# networks (v0.8)
# ---------------------------------------------------------------------------
EARTH_R_M = 6371000.0
LINK_MARGIN_M = 10.0  # spillback: the jam reaches within this distance of the link's far end
MAX_PATH_JUNCTIONS = 4  # routes are enumerated this many junctions deep; longer paths end at the next link
MAX_PATHS_PER_ARM = 60
PATH_MASS_KEPT = 0.995
MIN_PATH_VPH = 0.25
DETECTOR_PERIOD_S = 60
MAX_GAP_WARN_M = 20.0


@dataclass
class _NJ:
    """One junction of a network, ready to build."""

    jid: str
    sc: Scenario  # copy with the linked arms' shapes ending at the meeting point
    offset: float
    origin: tuple[float, float]
    keep: list[analytic._Mov]
    links: list[_Link]
    lay: _Layout
    warnings: list[str]
    arm_total: dict[str, float]  # veh/h on each arm over every movement (flyover ones included)
    linked: dict[str, tuple[str, str]]  # arm -> (other junction, other arm)
    link_id: dict[str, str]  # arm -> link id


@dataclass
class _LinkInfo:
    link: Link
    meeting: tuple[float, float]
    gap_m: float
    length_m: float
    ab: list[str]  # edges in travel order from a's junction to b's
    ba: list[str]
    n_out_ab: int = 0  # how many of ``ab`` are a's exit edges (the rest are b's entry edges)
    n_out_ba: int = 0


@dataclass
class _NetPlan:
    njs: dict[str, _NJ]
    links: list[_LinkInfo]
    entries: dict[tuple[str, str], float]  # boundary arm -> veh/h
    warnings: list[str]


def _link_end(a: Approach) -> tuple[float, float]:
    """Far end of a linked arm (local metres): its shape's last point, else along the bearing for length_m."""
    if a.shape:
        return float(a.shape[-1][0]), float(a.shape[-1][1])
    b = math.radians(a.bearing_deg)
    return a.length_m * math.sin(b), a.length_m * math.cos(b)


def _origins(network: Network, warnings: list[str]) -> dict[str, tuple[float, float]]:
    """Junction centres in the common metric frame (x east, y north, metres)."""
    js = network.junctions
    if all(j.scenario.lat is not None and j.scenario.lon is not None for j in js):
        lat0 = js[0].scenario.lat or 0.0
        lon0 = js[0].scenario.lon or 0.0
        out = {}
        for j in js:
            x = math.radians((j.scenario.lon or 0.0) - lon0) * EARTH_R_M * math.cos(math.radians(lat0))
            y = math.radians((j.scenario.lat or 0.0) - lat0) * EARTH_R_M
            out[j.id] = (round(x, 3), round(y, 3))
        return out
    arms = {j.id: {a.id: a for a in j.scenario.approaches} for j in js}
    out = {js[0].id: (0.0, 0.0)}
    changed = True
    while changed:
        changed = False
        for ln in network.links:
            ja, jb = ln.a.junction, ln.b.junction
            ea, eb = _link_end(arms[ja][ln.a.arm]), _link_end(arms[jb][ln.b.arm])
            if ja in out and jb not in out:
                out[jb] = (out[ja][0] + ea[0] - eb[0], out[ja][1] + ea[1] - eb[1])
                changed = True
            elif jb in out and ja not in out:
                out[ja] = (out[jb][0] + eb[0] - ea[0], out[jb][1] + eb[1] - ea[1])
                changed = True
    for k, j in enumerate(js):
        if j.id not in out:
            out[j.id] = (1500.0 * (k + 1), 0.0)
            warnings.append(f"junction {j.id} is not connected to the others and has no coordinates; placed apart")
    return out


def _prepare_network(network: Network) -> _NetPlan:
    """Place the junctions, join the linked arms and enumerate nothing yet: geometry, movements, layouts."""
    warnings: list[str] = []
    origins = _origins(network, warnings)
    scs = {j.id: j.scenario.model_copy(deep=True) for j in network.junctions}
    arms = {jid: {a.id: a for a in sc.approaches} for jid, sc in scs.items()}
    linked: dict[str, dict[str, tuple[str, str]]] = {jid: {} for jid in scs}
    link_id: dict[str, dict[str, str]] = {jid: {} for jid in scs}
    meetings: dict[str, tuple[tuple[float, float], float]] = {}
    for ln in network.links:
        (ja, aa), (jb, ab) = (ln.a.junction, ln.a.arm), (ln.b.junction, ln.b.arm)
        oa, ob = origins[ja], origins[jb]
        ea, eb = _link_end(arms[ja][aa]), _link_end(arms[jb][ab])
        pa, pb = (oa[0] + ea[0], oa[1] + ea[1]), (ob[0] + eb[0], ob[1] + eb[1])
        meet = ((pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2)
        gap = math.dist(pa, pb)
        if gap > MAX_GAP_WARN_M:
            warnings.append(
                f"link {ln.id}: the far ends of {ja}:{aa} and {jb}:{ab} are {gap:.0f} m apart; joined at their midpoint"
            )
        meetings[ln.id] = (meet, gap)
        for jid, aid, o in ((ja, aa, oa), (jb, ab, ob)):
            arm = arms[jid][aid]
            local = (meet[0] - o[0], meet[1] - o[1])
            pts = [(float(x), float(y)) for x, y in arm.shape] or [_link_end(arm)]
            if math.dist(pts[-1], local) < 3.0:
                pts[-1] = local
            else:
                pts.append(local)
            arm.shape = [(round(x, 3), round(y, 3)) for x, y in pts]
        linked[ja][aa] = (jb, ab)
        linked[jb][ab] = (ja, aa)
        link_id[ja][aa] = ln.id
        link_id[jb][ab] = ln.id

    njs: dict[str, _NJ] = {}
    for j in network.junctions:
        sc = scs[j.id]
        keep, lks, warn = _plan(sc)
        if not lks:
            raise ValueError(f"junction {j.id} has no simulable at-grade movements")
        lay = _layout(sc)
        totals: dict[str, float] = {}
        for m in analytic._build(sc)[0]:
            totals[m.from_id] = totals.get(m.from_id, 0.0) + m.v_veh
        njs[j.id] = _NJ(
            j.id, sc, j.offset_s, origins[j.id], keep, lks, lay, warn + lay.warnings, totals,
            linked[j.id], link_id[j.id],
        )

    infos: list[_LinkInfo] = []
    for ln in network.links:
        (ja, aa), (jb, ab) = (ln.a.junction, ln.a.arm), (ln.b.junction, ln.b.arm)
        la, lb = njs[ja], njs[jb]
        arm_a = next(a for a in la.sc.approaches if a.id == aa)
        arm_b = next(a for a in lb.sc.approaches if a.id == ab)

        def chain(src: _NJ, sarm: str, dst: _NJ, darm: str) -> list[str]:
            out_c, in_c = src.lay.chains.get((sarm, "out")), dst.lay.chains.get((darm, "in"))
            if not out_c or not in_c:
                return []
            return [f"{src.jid}_{g.edge}" for g in out_c] + [f"{dst.jid}_{g.edge}" for g in in_c]

        meet, gap = meetings[ln.id]
        length = _path_len(_arm_path(arm_a)) + _path_len(_arm_path(arm_b))
        c_ab, c_ba = chain(la, aa, lb, ab), chain(lb, ab, la, aa)
        n_ab = len(la.lay.chains.get((aa, "out"), [])) if c_ab else 0
        n_ba = len(lb.lay.chains.get((ab, "out"), [])) if c_ba else 0
        infos.append(_LinkInfo(ln, meet, gap, length, c_ab, c_ba, n_ab, n_ba))

    entries: dict[tuple[str, str], float] = {}
    for jid, nj in njs.items():
        for a in nj.sc.approaches:
            if a.id in nj.linked or a.lanes <= 0:
                continue
            if network.inflows:
                rate = network.inflows.get(f"{jid}:{a.id}", 0.0)
            else:
                rate = nj.arm_total.get(a.id, 0.0)
            if rate > 0:
                entries[(jid, a.id)] = rate
    return _NetPlan(njs, infos, entries, warnings)


@dataclass
class _Path:
    entry: tuple[str, str]
    steps: list[tuple[str, str, str, int]]  # (junction, from arm, destination arm, keep index)
    prob: float
    rate: float = 0.0


def _enumerate_paths(plan: _NetPlan) -> list[_Path]:
    """Every route from each boundary arm, with the product of turn shares along it (routes keep the top mass)."""
    paths: list[_Path] = []
    for entry, rate in plan.entries.items():
        found: list[tuple[float, list[tuple[str, str, str, int]]]] = []

        def rec(jid: str, arm: str, prob: float, steps: list[tuple[str, str, str, int]],
                rate: float = rate, found: list = found) -> None:  # noqa: B023
            nj = plan.njs[jid]
            tot = nj.arm_total.get(arm, 0.0)
            if tot <= 0:
                return
            for i, m in enumerate(nj.keep):
                if m.from_id != arm or m.v_veh <= 0:
                    continue
                for dest, share in m.dests:
                    p = prob * m.v_veh / tot * share
                    if p * rate < 0.02:
                        continue
                    st = [*steps, (jid, arm, dest, i)]
                    nxt = nj.linked.get(dest)
                    if nxt is None or len(st) >= MAX_PATH_JUNCTIONS:
                        found.append((p, st))
                    else:
                        rec(nxt[0], nxt[1], p, st)

        rec(entry[0], entry[1], 1.0, [])
        found.sort(key=lambda t: -t[0])
        mass = sum(p for p, _ in found)
        acc = 0.0
        for p, st in found[:MAX_PATHS_PER_ARM]:
            if acc >= PATH_MASS_KEPT * mass:
                break
            acc += p
            if p * rate >= MIN_PATH_VPH:
                paths.append(_Path(entry, st, p, p * rate))
    return paths


def _path_edges(plan: _NetPlan, path: _Path) -> list[str]:
    edges: list[str] = []
    for jid, arm, dest, _i in path.steps:
        lay = plan.njs[jid].lay
        edges += [f"{jid}_{g.edge}" for g in lay.chains[(arm, "in")]]
        ring = _ring_for(plan.njs[jid].sc)
        if ring is not None:
            edges += [f"{jid}_{e}" for e in ring.route(arm, dest)]
        edges += [f"{jid}_{g.edge}" for g in lay.chains[(dest, "out")]]
    return edges


def _path_stops(plan: _NetPlan, path: _Path) -> list[_StopObj]:
    out: list[_StopObj] = []
    for jid, arm, dest, _i in path.steps:
        lay = plan.njs[jid].lay
        for so in [*lay.stops.get((arm, "in"), []), *lay.stops.get((dest, "out"), [])]:
            out.append(replace(so, bus_stop_id=f"{jid}_{so.bus_stop_id}", lane_id=f"{jid}_{so.lane_id}"))
    return out[:MAX_STOPS_PER_ROUTE]


def build_network_files(
    network: Network, outdir: Path, sim_seconds: int = 3600, seed: int = 42, _plan_in: _NetPlan | None = None
) -> dict[str, Path]:
    """Write the SUMO plain-XML inputs of a whole network (volumes must already be solved)."""
    outdir = Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    plan = _plan_in or _prepare_network(network)
    njs = plan.njs

    # ---- nodes ----
    nodes = ET.Element("nodes")
    for jid, nj in njs.items():
        ox, oy = nj.origin
        ctl = nj.sc.control
        ntype = {"signal": "traffic_light", "roundabout": "priority", "uncontrolled": "right_before_left"}[ctl.type]
        ring = _ring_for(nj.sc)
        if ring is None:
            c = ET.SubElement(nodes, "node", id=f"{jid}_C", x=f"{ox:.3f}", y=f"{oy:.3f}", type=ntype)
            if (rad := _node_radius(nj.sc)) is not None:   # v0.12 corner radius
                c.set("radius", str(rad))
            if ctl.type == "signal":
                c.set("tl", f"{jid}_C")
        else:
            _ring_node_xml(nodes, ring, f"{jid}_", nj.origin)
        for a in nj.sc.approaches:
            path = _arm_path(a)
            if a.id not in nj.linked:
                x, y = path[-1]
                ET.SubElement(nodes, "node", id=f"{jid}_n_{a.id}", x=f"{ox + x:.3f}", y=f"{oy + y:.3f}",
                              type="priority")
            for k, b in enumerate(nj.lay.cuts.get(a.id, []), start=1):
                px, py = _point_at(path, b + nj.lay.mouth)
                ET.SubElement(nodes, "node", id=f"{jid}_x_{a.id}_{k}", x=f"{ox + px:.3f}", y=f"{oy + py:.3f}",
                              type="priority")
    for li in plan.links:
        ET.SubElement(nodes, "node", id=f"M_{li.link.id}", x=f"{li.meeting[0]:.3f}", y=f"{li.meeting[1]:.3f}",
                      type="priority")
    nod = outdir / "imvt.nod.xml"
    _write(nodes, nod)

    painted_allow = _painted_allow(any(_bus_compliance(nj.sc) for nj in njs.values()))   # v0.12
    # ---- edges ----
    edges = ET.Element("edges")
    nlanes: dict[str, int] = {}
    for jid, nj in njs.items():
        ox, oy = nj.origin
        ring = _ring_for(nj.sc)
        if ring is not None:
            _ring_edges_xml(ring, edges, prefix=f"{jid}_", origin=nj.origin)
        for a in nj.sc.approaches:
            ncut = len(nj.lay.cuts.get(a.id, []))
            far_node = f"M_{nj.link_id[a.id]}" if a.id in nj.linked else f"{jid}_n_{a.id}"
            curved = bool(a.shape)
            for side in ("in", "out"):
                chain = nj.lay.chains.get((a.id, side))
                if not chain:
                    continue
                for g in chain:
                    n = g.lanes or _lane_count(a, side)
                    k = g.k
                    near = (f"{jid}_C" if ring is None else f"{jid}_R_{a.id}") if k == 0 else f"{jid}_x_{a.id}_{k}"
                    far = far_node if k == ncut else f"{jid}_x_{a.id}_{k + 1}"
                    attrs = {"from": far, "to": near} if side == "in" else {"from": near, "to": far}
                    if curved:
                        pts = [(ox + x, oy + y) for x, y in _shape_for(a, g.lo, g.hi, nj.lay.mouth, ring)]
                        attrs["shape"] = _shape_attr(list(reversed(pts)) if side == "in" else pts)
                    speed = _speed_attr(g.speed)
                    ne = n + 1 if g.bay else n
                    nlanes[f"{jid}_{g.edge}"] = ne
                    el = ET.SubElement(edges, "edge", attrs, id=f"{jid}_{g.edge}", numLanes=str(ne),
                                       width=str(a.lane_width_m), speed=speed, priority="1")
                    for ln in sorted(g.closed):
                        ET.SubElement(el, "lane", index=str(ln), disallow="all")
                    if g.bus:
                        ET.SubElement(el, "lane", index=str(n - 1), allow="bus")
                    _divider_lane_attrs(el, g, painted_allow)
    edg = outdir / "imvt.edg.xml"
    _write(edges, edg)

    # ---- connections ----
    cons = ET.Element("connections")
    for jid, nj in njs.items():
        for chain in nj.lay.chains.values():   # v0.11 lane changes inside an arm
            for g_from, g_to in zip(chain, chain[1:], strict=False):
                if g_from.lanes != g_to.lanes:
                    for fl, tl_ in _lane_pairs(g_from.lanes, g_to.lanes):
                        ET.SubElement(cons, "connection", {"from": f"{jid}_{g_from.edge}", "to": f"{jid}_{g_to.edge}",
                                                           "fromLane": str(fl), "toLane": str(tl_)})
        signal = nj.sc.control.type == "signal"
        ring = _ring_for(nj.sc)
        if ring is not None:
            _ring_connections_xml(ring, nj.lay, cons, nj.sc, prefix=f"{jid}_")
        for lk in ([] if ring is not None else nj.links):
            attrs = {"from": f"{jid}_in_{lk.from_id}", "to": f"{jid}_out_{lk.to_id}",
                     "fromLane": str(lk.from_lane), "toLane": str(lk.to_lane)}
            if (spd := _corner_speed_attr(nj.sc, lk)) is not None:   # v0.12 corner radius
                attrs["speed"] = spd
            if signal:
                attrs["tl"] = f"{jid}_C"
                attrs["linkIndex"] = str(lk.index)
            ET.SubElement(cons, "connection", attrs)
    for li in plan.links:
        for chain, half in ((li.ab, li.n_out_ab), (li.ba, li.n_out_ba)):
            if not chain:
                continue
            src, dst = chain[half - 1], chain[half]
            ns, nd = nlanes[src], nlanes[dst]
            pairs = {(i, min(i, nd - 1)) for i in range(ns)} | {(ns - 1, j) for j in range(ns, nd)}
            for fl, tl_ in sorted(pairs):
                ET.SubElement(cons, "connection", {"from": src, "to": dst, "fromLane": str(fl), "toLane": str(tl_)})
    con = outdir / "imvt.con.xml"
    _write(cons, con)

    # ---- traffic lights (with offsets) ----
    tll = outdir / "imvt.tll.xml"
    tls = ET.Element("additional")
    for jid, nj in njs.items():
        ctl = nj.sc.control
        if ctl.type != "signal":
            continue
        if not ctl.phases:
            raise ValueError(f"junction {jid}: signal control has no phases")
        served_all = {(r.from_approach, r.turn) for p in ctl.phases for r in p.movements}
        for m in nj.keep:
            if m.kind == "main" and m.v_veh > 0 and (m.from_id, m.turn) not in served_all:
                raise ValueError(f"junction {jid}: movement {m.from_id}:{m.turn} not served by any phase")
        logic = ET.SubElement(tls, "tlLogic", id=f"{jid}_C", type="static", programID="0",
                              offset=f"{nj.offset:g}")
        for dur, state in _phase_states(nj.sc, nj.links, _greens(nj.sc)):
            ET.SubElement(logic, "phase", duration=f"{dur:g}", state=state)
    _write(tls, tll)

    # ---- routes: every enumerated path, per vehicle class (and stop variant) ----
    paths = _enumerate_paths(plan)
    through: dict[tuple[str, str, str], float] = {}
    for p in paths:
        for jid, arm, dest, _i in p.steps:
            through[(jid, arm, "in")] = through.get((jid, arm, "in"), 0.0) + p.rate
            through[(jid, dest, "out")] = through.get((jid, dest, "out"), 0.0) + p.rate
    overrides = {(jid, road, side): bph for jid, nj in njs.items()
                 for (road, side), bph in _bus_overrides(nj.lay, nj.keep).items()}
    all_classes: list[str] = []
    for nj in njs.values():
        for cls, f in (nj.sc.vehicle_mix or DEFAULT_VEHICLE_MIX).items():
            if f > 0 and cls not in all_classes:
                all_classes.append(cls)
    if overrides and "bus" not in all_classes:
        all_classes.append("bus")
    rou = outdir / "imvt.rou.xml"
    routes = ET.Element("routes")
    for cls in all_classes:
        ET.SubElement(routes, "vType", id=cls, **VTYPES[cls])
    net_bus_c = {(jid, road): c for jid, nj in njs.items() for road, c in _bus_compliance(nj.sc).items()}
    if net_bus_c:
        for cls in all_classes:
            if cls != "bus":
                ET.SubElement(routes, "vType", id=f"{cls}_ig", **{**VTYPES[cls], "vClass": "bus"})
    net_painted = {(jid, road, side) for jid, nj in njs.items() for road, side in _painted_keys(nj.lay)}   # v0.12
    if net_painted and any(nj.sc.lane_discipline < 1.0 for nj in njs.values()):
        for cls in all_classes:
            if cls != "bus":
                ET.SubElement(routes, "vType", id=f"{cls}_pd", **{**VTYPES[cls], "vClass": PAINTED_IGNORER_CLASS})
    rng = random.Random(seed)
    flows: list[tuple[float, ET.Element]] = []
    for pi, p in enumerate(paths):
        rid = f"r{pi}"
        ET.SubElement(routes, "route", id=rid, edges=" ".join(_path_edges(plan, p)))
        mix = njs[p.entry[0]].sc.vehicle_mix or DEFAULT_VEHICLE_MIX
        stops = _path_stops(plan, p)
        for cls in all_classes:
            rate = p.rate * mix.get(cls, 0.0)
            if cls == "bus" and overrides:
                for jid, arm, dest, _i in p.steps:
                    key = next((k for k in ((jid, arm, "in"), (jid, dest, "out")) if k in overrides), None)
                    if key is not None:
                        rate = overrides[key] * p.rate / through[key] if through[key] > 0 else 0.0
                        break
            if rate <= 0:
                continue
            # a vehicle that ignores any bus lane on its path is of the "ignores bus lanes" type for the whole trip
            path_c = [net_bus_c[(jid, arm)] for jid, arm, _d, _i in p.steps if (jid, arm) in net_bus_c]
            split = [("", 1.0)] if cls == "bus" or not path_c else [
                (tag, part) for tag, part in (("", min(path_c)), ("_ig", 1.0 - min(path_c))) if part > 1e-9
            ]
            on_path = [
                njs[jid].sc.lane_discipline
                for jid, arm, dest, _i in p.steps
                if (jid, arm, "in") in net_painted or (jid, dest, "out") in net_painted
            ]
            if cls != "bus" and on_path:   # v0.12: ignoring a painted line = the "_pd" type for the whole trip
                d = min(on_path)
                split = [
                    (tag + ptag, part * pp)
                    for tag, part in split
                    for ptag, pp in ((("", d), ("_pd", 1.0 - d)) if tag == "" else (("", 1.0),))
                    if pp > 1e-9
                ]
            for tag, part in split:
                for suffix, prob, chosen in _stop_variants(stops, cls, ignores=tag.startswith("_ig")):
                    r = rate * part * prob
                    if r <= 1e-9:
                        continue
                    # exactly `number` vehicles, evenly spaced from a random start (unbiased rounding): a vehsPerHour
                    # flow would round every small flow up and inflate the demand
                    x = r * sim_seconds / 3600.0
                    number = int(x) + (1 if rng.random() < x - int(x) else 0)
                    if number <= 0:
                        continue
                    begin = round(rng.uniform(0.0, sim_seconds / number), 1)
                    fl = ET.Element("flow", id=f"p{pi}_{cls}{suffix}{tag}", type=cls + tag, route=rid,
                                    begin=str(begin), end=str(sim_seconds), number=str(number),
                                    departLane="free" if _ring_for(njs[p.entry[0]].sc) is not None else "best",
                                    departSpeed="max")
                    for so in chosen:
                        dur = so.obj.dwell_s.get(cls, DEFAULT_DWELL_S.get(cls, 0.0))
                        ET.SubElement(fl, "stop", {"busStop": so.bus_stop_id, "duration": f"{dur:g}"})
                    flows.append((begin, fl))
    for _b, fl in sorted(flows, key=lambda t: t[0]):
        routes.append(fl)
    _write(routes, rou)

    # ---- bus stops ----
    add = outdir / "imvt.add.xml"
    additional = ET.Element("additional")
    for jid, nj in njs.items():
        for items in nj.lay.stops.values():
            for so in items:
                ET.SubElement(additional, "busStop", id=f"{jid}_{so.bus_stop_id}", lane=f"{jid}_{so.lane_id}",
                              startPos=f"{so.start:.2f}", endPos=f"{so.end:.2f}", friendlyPos="true")
    _write(additional, add)

    net = outdir / "imvt.net.xml"
    cfg = outdir / "imvt.sumocfg"
    conf = ET.Element("configuration")
    inp = ET.SubElement(conf, "input")
    ET.SubElement(inp, "net-file", value=net.name)
    ET.SubElement(inp, "route-files", value=rou.name)
    ET.SubElement(inp, "additional-files", value=add.name)
    tm = ET.SubElement(conf, "time")
    ET.SubElement(tm, "begin", value="0")
    ET.SubElement(tm, "end", value=str(sim_seconds))
    pr = ET.SubElement(conf, "processing")
    ET.SubElement(pr, "lateral-resolution", value=str(LATERAL_RESOLUTION))
    ET.SubElement(conf, "random_number").append(ET.Element("seed", value=str(seed)))
    _write(conf, cfg)
    return {"nod": nod, "edg": edg, "con": con, "tll": tll, "rou": rou, "add": add, "net": net, "sumocfg": cfg}


def _read_net(path: Path) -> dict[str, tuple[float, float, int]]:
    """edge id -> (length m, speed m/s, lanes) of every normal edge in a SUMO net file."""
    out: dict[str, tuple[float, float, int]] = {}
    for _ev, el in ET.iterparse(path, events=("end",)):
        if el.tag == "edge" and el.get("function") != "internal":
            lanes = el.findall("lane")
            if lanes:
                out[el.get("id", "")] = (float(lanes[0].get("length", "0")), float(lanes[0].get("speed", "13.9")),
                                         len(lanes))
        if el.tag in ("edge", "junction"):
            el.clear()
    return out


def _write_detectors(add: Path, plan: _NetPlan, netinfo: dict[str, tuple[float, float, int]]) -> None:
    """Append one e2 lane-area detector per lane of every link edge to the additional file."""
    root = ET.parse(add).getroot()
    for li_i, li in enumerate(plan.links):
        for d, chain in (("ab", li.ab), ("ba", li.ba)):
            for si, edge in enumerate(reversed(chain)):  # downstream edge first
                length, _spd, n = netinfo[edge]
                for lane in range(n):
                    ET.SubElement(
                        root, "laneAreaDetector", id=f"q|{li_i}|{d}|{si}|{lane}", lane=f"{edge}_{lane}", pos="0",
                        length=f"{max(length - 0.5, 1.0):.2f}", freq=str(DETECTOR_PERIOD_S),
                        file="e2.xml", friendlyPos="true",
                    )
    _write(root, add)


def _parse_queues(
    path: Path, plan: _NetPlan, netinfo: dict[str, tuple[float, float, int]]
) -> list[dict[str, tuple[float, bool]]]:
    """Per link and direction: (mean queue m, spilled back) from the e2 jam lengths."""
    jam: dict[tuple[int, str, int, float], float] = {}
    if path.exists():
        for _ev, el in ET.iterparse(path, events=("end",)):
            if el.tag == "interval":
                _q, li, d, si, _lane = (el.get("id") or "|||").split("|")
                key = (int(li), d, int(si), float(el.get("begin", "0")))
                jam[key] = max(jam.get(key, 0.0), float(el.get("maxJamLengthInMeters", "0")))
            el.clear()
    out: list[dict[str, tuple[float, bool]]] = []
    for li_i, li in enumerate(plan.links):
        res: dict[str, tuple[float, bool]] = {}
        for d, chain in (("ab", li.ab), ("ba", li.ba)):
            if not chain:
                res[d] = (0.0, False)
                continue
            begins = sorted({k[3] for k in jam if k[0] == li_i and k[1] == d})
            qs: list[float] = []
            for b in begins:
                q = 0.0
                for si, edge in enumerate(reversed(chain)):
                    j = jam.get((li_i, d, si, b), 0.0)
                    q += j
                    if j < netinfo[edge][0] - 5.0:
                        break
                qs.append(q)
            mean_q = sum(qs) / len(qs) if qs else 0.0
            # the detectors cover the link's edges (the junction boxes are not part of them), so compare with that
            reach = sum(netinfo[e][0] for e in chain)
            spilled = any(q >= min(li.length_m, reach) - LINK_MARGIN_M for q in qs)
            res[d] = (mean_q, spilled)
        out.append(res)
    return out


@dataclass
class _Event:
    jid: str
    frm: str
    to: str
    delay: float
    bus: bool = False


def _read_events(
    path: Path, tripinfo: Path, plan: _NetPlan, netinfo: dict[str, tuple[float, float, int]]
) -> tuple[list[_Event], int]:
    """Movements completed per junction (with their delay, s) from the vehicles' trips.

    A vehicle's delay is its tripinfo delay (timeLoss - stopTime + departDelay, as for a single junction). It is
    split over the junctions it crossed by the time spent on each edge above free flow (edge exit times from the
    route output); departure delay goes to the first junction.
    """
    info: dict[str, tuple[str, str, str]] = {}  # edge -> (junction, in|out, arm)
    for jid, nj in plan.njs.items():
        for (arm, side), chain in nj.lay.chains.items():
            for g in chain:
                info[f"{jid}_{g.edge}"] = (jid, side, arm)
        ring = _ring_for(nj.sc)
        if ring is not None:
            for rid in ring.order:
                info[f"{jid}_ring_{rid}"] = (jid, "ring", rid)
    total: dict[str, tuple[float, float]] = {}  # vehicle -> (delay excluding departure delay, departure delay)
    for _ev, el in ET.iterparse(tripinfo, events=("end",)):
        if el.tag == "tripinfo":
            loss = max(0.0, float(el.get("timeLoss", "0")) - float(el.get("stopTime", "0")))
            total[el.get("id", "")] = (loss, max(0.0, float(el.get("departDelay", "0"))))
            el.clear()
    events: list[_Event] = []
    completed = 0
    for _ev, el in ET.iterparse(path, events=("end",)):
        if el.tag != "vehicle":
            continue
        rt = el.find("route")
        vid = el.get("id", "")
        if rt is not None and rt.get("exitTimes") and vid in total:
            edges = (rt.get("edges") or "").split()
            times = [float(t) for t in (rt.get("exitTimes") or "").split()]
            if len(edges) == len(times):
                completed += 1
                vtype = (el.get("type") or "car").removesuffix("_ig")
                vmax = float(VTYPES[vtype]["maxSpeed"]) if vtype in VTYPES else 13.9
                excess: list[float] = []
                prev = float(el.get("depart", "0"))
                for e, t in zip(edges, times, strict=True):
                    length, spd, _n = netinfo.get(e, (0.0, 13.9, 1))
                    excess.append(max(0.0, (t - prev) - length / max(min(vmax, spd), 1.0)))
                    prev = t
                loss, dep_delay = total[vid]
                tot_ex = sum(excess)
                delays = [loss * x / tot_ex if tot_ex > 0 else 0.0 for x in excess]
                evs = _vehicle_events(edges, delays, dep_delay, info, plan)
                if vtype == "bus":
                    for ev in evs:
                        ev.bus = True
                events += evs
        el.clear()
    return events, completed


def _vehicle_events(
    edges: list[str], delays: list[float], dep_delay: float, info: dict[str, tuple[str, str, str]], plan: _NetPlan
) -> list[_Event]:
    out: list[_Event] = []
    for i, e in enumerate(edges):
        cur = info.get(e)
        if cur is None or cur[1] != "in" or e != f"{cur[0]}_in_{cur[2]}" or i + 1 >= len(edges):
            continue
        r = i + 1
        ring_delay = 0.0
        while r < len(edges) and (info.get(edges[r]) or ("", ""))[1] == "ring" and info[edges[r]][0] == cur[0]:
            ring_delay += delays[r]  # time lost on the ring belongs to the junction
            r += 1
        if r >= len(edges):
            continue
        nxt = info.get(edges[r])
        if nxt is None or nxt[1] != "out" or nxt[0] != cur[0] or edges[r] != f"{nxt[0]}_out_{nxt[2]}":
            continue
        d = ring_delay
        j = i
        while j >= 0 and info.get(edges[j]) == cur:
            d += delays[j]
            j -= 1
        # the upstream part of a link road belongs to the junction whose queue it is
        while j >= 0:
            up = info.get(edges[j])
            if up is None or up[1] != "out" or plan.njs[up[0]].linked.get(up[2]) != (cur[0], cur[2]):
                break
            d += delays[j]
            j -= 1
        if j < 0:
            d += dep_delay
        out.append(_Event(cur[0], cur[2], nxt[2], d))
    return out


def _network_trips(plan: _NetPlan, events: list[_Event]) -> dict[str, dict[int, tuple[int, float]]]:
    trips: dict[str, dict[int, list[float]]] = {jid: {} for jid in plan.njs}
    for ev in events:
        nj = plan.njs[ev.jid]
        cands = [(i, m.v_veh * sh) for i, m in enumerate(nj.keep) if m.from_id == ev.frm
                 for d, sh in m.dests if d == ev.to]
        tot = sum(w for _, w in cands)
        for i, w in cands:
            f = w / tot if tot > 0 else 1.0 / len(cands)
            a = trips[ev.jid].setdefault(i, [0.0, 0.0])
            a[0] += f
            a[1] += f * ev.delay
    return {jid: {i: (int(round(v[0])), v[1]) for i, v in t.items()} for jid, t in trips.items()}


def evaluate_network(network: Network, sim_seconds: int = 3600, seed: int = 42) -> NetworkResults:
    """Simulate a whole network in SUMO (engine="sumo"). Entry point used by ``imvt.network.evaluate_network``.

    Volumes come from ``imvt.network.solve_volumes`` (entry volumes + turn percentages); each junction's
    ``offset_s`` becomes its ``tlLogic`` offset; objects apply per junction exactly as in :func:`evaluate`.
    """
    if not is_available():
        raise RuntimeError("SUMO is not available (sumo/netconvert not found on PATH or $SUMO_HOME/bin)")
    if sim_seconds < 60:
        raise ValueError("sim_seconds must be at least 60")
    net_in = network.model_copy(deep=True)
    if net_in.inflows or net_in.links:
        from imvt.network import solve_volumes

        net_in = solve_volumes(net_in)
    plan = _prepare_network(net_in)
    if not plan.entries:
        raise ValueError("the network has no traffic entering from outside (set entry volumes)")

    with tempfile.TemporaryDirectory(prefix="imvt-sumo-net-") as tmp:
        d = Path(tmp)
        files = build_network_files(net_in, d, sim_seconds=sim_seconds, seed=seed, _plan_in=plan)
        has_u = any(m.turn == "u_turn" for nj in plan.njs.values() for m in nj.keep)
        nc = [_find_binary("netconvert") or "netconvert",
              "--node-files", files["nod"].name, "--edge-files", files["edg"].name,
              "--connection-files", files["con"].name, "--output-file", files["net"].name,
              "--lefthand", "true", "--no-warnings", "true"]
        if any(nj.sc.control.type == "signal" for nj in plan.njs.values()):
            nc += ["--tllogic-files", files["tll"].name]
        if not has_u or any(_ring_for(nj.sc) is not None for nj in plan.njs.values()):
            nc += ["--no-turnarounds", "true"]
        _run(nc, NETCONVERT_TIMEOUT_S, d)
        _remap_tl_states(files["net"], _tl_orders(
            {jid: (f"{jid}_", nj.links) for jid, nj in plan.njs.items() if nj.sc.control.type == "signal"}))
        netinfo = _read_net(files["net"])
        _write_detectors(files["add"], plan, netinfo)
        sm = [_find_binary("sumo") or "sumo", "-c", files["sumocfg"].name,
              "--lateral-resolution", str(LATERAL_RESOLUTION), "--seed", str(seed),
              "--end", str(sim_seconds), "--vehroute-output", "vehroute.xml",
              "--vehroute-output.exit-times", "true", "--tripinfo-output", "tripinfo.xml",
              "--stop-output", "stopinfo.xml",
              "--statistic-output", "stats.xml", "--no-step-log", "true", "--no-warnings", "true"]
        _run(sm, SUMO_TIMEOUT_S, d)
        events, completed = _read_events(d / "vehroute.xml", d / "tripinfo.xml", plan, netinfo)
        queues = _parse_queues(d / "e2.xml", plan, netinfo)
        stopped = _count_stops(d / "stopinfo.xml")
        teleports = 0
        if (d / "stats.xml").exists():
            tp = ET.parse(d / "stats.xml").getroot().find("teleports")
            teleports = int(float(tp.get("total", "0"))) if tp is not None else 0

    trips = _network_trips(plan, events)
    warnings = list(plan.warnings)
    results: dict[str, Results] = {}
    for jid, nj in plan.njs.items():
        jw = list(nj.warnings)
        ctl = nj.sc.control
        ring = _ring_for(nj.sc)
        if ctl.type == "roundabout" and ring is None:
            jw.append("roundabout with fewer than two roads (or no room for a ring) simulated as a priority node")
        elif ctl.type == "uncontrolled":
            jw.append("uncontrolled junction simulated as right_before_left; treat results as indicative")
        jw.append(f"SUMO run: {sim_seconds} s, seed {seed}; stochastic, results vary with seed")
        cls = [0.0, 0.0, 0.0, 0.0]
        for ev in events:
            if ev.jid == jid:
                cls[0 if ev.bus else 2] += 1
                cls[1 if ev.bus else 3] += ev.delay
        res = _assemble(nj.sc, nj.keep, trips.get(jid, {}), sim_seconds, jw, (cls[0], cls[1], cls[2], cls[3]))
        own = {k[len(jid) + 1:]: v for k, v in stopped.items() if k.startswith(f"{jid}_")}
        res.notes = _sumo_notes(nj.lay, own, sim_seconds)
        if ring is not None:
            res.notes.append(_ring_note(ring))
        results[jid] = res

    scale = 3600.0 / sim_seconds
    counts: dict[tuple[str, str], int] = {}
    for ev in events:
        link = plan.njs[ev.jid].link_id.get(ev.to)
        if link:
            li = next(x for x in plan.links if x.link.id == link)
            side = "ab" if (li.link.a.junction, li.link.a.arm) == (ev.jid, ev.to) else "ba"
            counts[(link, side)] = counts.get((link, side), 0) + 1
    link_results: list[LinkResult] = []
    for li_i, li in enumerate(plan.links):
        q = queues[li_i]
        lr = LinkResult(
            id=li.link.id, length_m=round(li.length_m, 1),
            volume_ab_vph=counts.get((li.link.id, "ab"), 0) * scale,
            volume_ba_vph=counts.get((li.link.id, "ba"), 0) * scale,
            queue_ab_m=round(q["ab"][0], 1), queue_ba_m=round(q["ba"][0], 1),
            spillback_ab=q["ab"][1], spillback_ba=q["ba"][1],
        )
        link_results.append(lr)
        for flag, up, down in ((lr.spillback_ab, li.link.a.junction, li.link.b.junction),
                               (lr.spillback_ba, li.link.b.junction, li.link.a.junction)):
            if flag:
                warnings.append(
                    f"Queue on {li.link.id} towards {down} reaches {up}: {up}'s exits towards {down} are blocked"
                )
    if teleports:
        warnings.append(f"{teleports} vehicles were teleported by SUMO after waiting too long (gridlock)")
    warnings.append(f"SUMO network run: {sim_seconds} s, seed {seed}; delay is measured per junction approach")
    arms = {(j.id, a.id): a for j in network.junctions for a in j.scenario.approaches}
    link_s = max(
        (_drive_s(arms[(li.link.a.junction, li.link.a.arm)]) + _drive_s(arms[(li.link.b.junction, li.link.b.arm)])
         for li in plan.links),
        default=0.0,
    )
    if (lw := _long_road_warning([j.scenario for j in network.junctions], link_s, sim_seconds)):
        warnings.append(lw)

    vol = sum(r.throughput_vph for r in results.values())
    vol_w = sum(m.volume_vph for r in results.values() for m in r.movements)
    wsum = sum(r.avg_delay_s * sum(m.volume_vph for m in r.movements) for r in results.values())
    avg = wsum / vol_w if vol_w else 0.0
    table = analytic.LOS_SIGNAL
    bus_n = sum(1 for ev in events if ev.bus)
    bus_delay = sum(ev.delay for ev in events if ev.bus) / bus_n if bus_n else None
    oth = [ev.delay for ev in events if not ev.bus]
    other_delay = sum(oth) / len(oth) if bus_n and oth else None
    notes = [
        "Delay is measured per junction (approach edges plus the upstream part of its link roads), "
        "averaged by movement volume; throughput is the vehicles that completed their trip, per hour",
    ]
    return NetworkResults(
        network_name=network.name, engine="sumo", junctions=results, links=link_results,
        avg_delay_s=analytic._finite(avg, analytic.DELAY_CAP_S),
        total_delay_veh_h=analytic._finite(sum(r.total_delay_veh_h for r in results.values()), 1e9),
        throughput_vph=completed * scale if completed else vol,
        worst_v_c=max((r.worst_v_c for r in results.values()), default=0.0),
        los=analytic._los(avg, 0.0, table),
        offsets_s={j.id: j.offset_s for j in network.junctions},
        warnings=warnings, notes=notes,
        bus_delay_s=analytic._finite(bus_delay, analytic.DELAY_CAP_S) if bus_delay is not None else None,
        other_delay_s=analytic._finite(other_delay, analytic.DELAY_CAP_S) if other_delay is not None else None,
    )


# --- v0.11 lane changes: edges are split at each change, with the lane counts of each stretch ------------------------
def lane_change_cuts(a: Approach) -> set[float]:
    """Mouth distances (m) where an arm is split for its lane changes: the middle of each taper."""
    out: set[float] = set()
    for side in ("in", "out"):
        if _lane_count(a, side) <= 0:
            continue
        for st in lane_changes.steps(a, side):
            out.add(round(st.start + st.taper / 2.0, 1))
    return out


def segment_lanes(a: Approach, side: str, mid: float) -> int:
    """Lane count of the edge segment whose middle is ``mid`` m from the junction."""
    n = _lane_count(a, side)
    for st in lane_changes.steps(a, side):
        if mid >= st.start + st.taper / 2.0:
            n = st.lanes
    return n


def _lane_pairs(n_from: int, n_to: int) -> list[tuple[int, int]]:
    """Lane connections between two stretches of different width. SUMO lane 0 is the one next to the centre line, so
    lane i continues as lane i; a lane that ends joins the outermost lane that goes on (the kerbside lane), and an
    added lane starts beside the outermost lane."""
    pairs = {(i, min(i, n_to - 1)) for i in range(n_from)}
    pairs |= {(n_from - 1, j) for j in range(n_from, n_to)}
    return sorted(pairs)


def lane_change_notes(scenario: Scenario) -> list[str]:
    notes: list[str] = []
    for a in scenario.approaches:
        for c in a.lane_changes:
            side = "in" if c.direction == "in" else "out"
            st = next((x for x in lane_changes.steps(a, side) if abs(x.s - c.s_m) < 1e-6), None)
            if st is None:
                continue
            notes.append(
                f"Lane change on {a.id} ({'incoming' if side == 'in' else 'outgoing'}, {c.s_m:.0f} m): "
                f"the road is split into edges there, with {c.lanes} lane{'s' if c.lanes != 1 else ''} beyond it; "
                f"the edge changes in the middle of the {st.taper:.0f} m taper, where traffic merges"
            )
    return notes


# ---------------------------------------------------------------------------
# v0.12 lane dividers
# ---------------------------------------------------------------------------
# A divider forbids lane changes across the line between two lanes, over its stretch, with SUMO's per-lane
# ``changeLeft`` / ``changeRight`` (the vehicle classes that MAY change). Concrete and bollards allow only the class
# "authority", which no vType uses: nobody crosses. Painted is advisory: the non-bus vehicles that ignore it are the
# same vType with the vClass "custom1", which the painted lanes allow (the share is 1 - lane discipline, like the
# bus-lane compliance split); buses and vehicles that ignore a bus lane (vClass "bus") are allowed to cross only when
# the scenario has a bus lane. Edges are split at both ends of the divider by ``_layout``; only segments whose two lanes
# both exist (and keep existing into the next segment, so a merging lane is never trapped) carry the restriction.
PAINTED_IGNORER_CLASS = "custom1"
HARD_DIVIDER_CLASS = "authority"


def _painted_allow(has_bus_lane: bool) -> str:
    """The vehicle classes that may change lane across a painted line."""
    return f"{PAINTED_IGNORER_CLASS} bus" if has_bus_lane else PAINTED_IGNORER_CLASS


def _mark_dividers(scenario: Scenario, a: Approach, side: str, segs: list[_Seg]) -> None:
    """Record on each segment of one direction (``segs`` nearest the junction first) the divider lines it carries."""
    want = "entry" if side == "in" else "exit"
    n0 = _lane_count(a, side)
    for o in scenario.objects:
        if o.type != "lane_divider" or o.road != a.id or o.side != want or not analytic.valid_divider(a, o):
            continue
        lo_idx = n0 - 1 - o.lane_line  # SUMO lane index of the lane on the centre-line side of the line
        for k, g in enumerate(segs):
            if not o.s_m <= (g.lo + g.hi) / 2 <= o.s_m + o.length_m:
                continue
            if lo_idx + 1 > (g.lanes or n0) - 1:
                continue  # one of the two lanes does not exist here
            nxt = (segs[k - 1] if k > 0 else None) if side == "in" else (segs[k + 1] if k + 1 < len(segs) else None)
            if nxt is not None and lo_idx + 1 > (nxt.lanes or n0) - 1:
                continue  # the kerbside lane of the pair ends into the next segment: it must be free to merge
            g.divide = [d for d in g.divide if d[0] != lo_idx or d[1] == "painted"] + [(lo_idx, o.divider_style)]


def _divider_lane_attrs(el: ET.Element, g: _Seg, painted_allow: str) -> None:
    """Write the lane-change restrictions for segment ``g``'s dividers: lane ``lo`` (centre-line side of the line)
    may not change towards ``lo + 1`` and lane ``lo + 1`` not towards ``lo``. The network is built with ``--lefthand``,
    where SUMO reads ``changeLeft`` as "towards the lower lane index" (measured: right-hand ones are ignored)."""
    for lo, style in g.divide:
        allow = painted_allow if style == "painted" else HARD_DIVIDER_CLASS
        for idx, attr in ((lo, "changeRight"), (lo + 1, "changeLeft")):
            lane = next((e for e in el.findall("lane") if e.get("index") == str(idx)), None)
            if lane is None:
                lane = ET.SubElement(el, "lane", index=str(idx))
            lane.set(attr, allow)


def _painted_keys(lay: _Layout) -> set[tuple[str, str]]:
    """(road, "in" | "out") directions that carry a painted divider in the SUMO network."""
    return {key for key, segs in lay.chains.items() if any(st == "painted" for g in segs for _, st in g.divide)}


def _painted_split(
    scenario: Scenario, painted: set[tuple[str, str]], cls: str, bus_tag: str, route: set[tuple[str, str]]
) -> list[tuple[str, float]]:
    """(vType suffix, share): ``""`` keeps to painted lines, ``"_pd"`` ignores them (share = 1 - lane discipline)."""
    if cls == "bus" or bus_tag != "" or not (route & painted):
        return [("", 1.0)]
    d = scenario.lane_discipline
    return [(t, p) for t, p in (("", d), ("_pd", 1.0 - d)) if p > 1e-9]


def divider_notes(scenario: Scenario, chains: dict[tuple[str, str], list[_Seg]]) -> list[str]:
    """Plain sentences about how lane dividers are simulated."""
    notes: list[str] = []
    appr = {a.id: a for a in scenario.approaches}
    for o in scenario.objects:
        if o.type != "lane_divider":
            continue
        a = appr[o.road]
        what = f"Lane divider ({o.divider_style}) on {o.road} between lanes {o.lane_line} and {o.lane_line + 1}"
        if not analytic.valid_divider(a, o):
            notes.append(f"{what} ignored: its direction has fewer than two lanes")
            continue
        side = "in" if o.side == "entry" else "out"
        if not any(g.divide for g in chains.get((o.road, side), [])):
            notes.append(f"{what} is not simulated: it is too short or one of its two lanes does not exist there")
        elif o.divider_style == "painted":
            share = round(scenario.lane_discipline * 100)
            notes.append(
                f"{what} is advisory: {share}% of cars, taxis, autos, two-wheelers, trucks and bicycles keep to it "
                "(SUMO changeLeft/changeRight); the rest ignore it. Buses always keep to it"
            )
        else:
            notes.append(f"{what} blocks lane changes over {o.length_m:.0f} m (SUMO changeLeft/changeRight)")
    return notes
