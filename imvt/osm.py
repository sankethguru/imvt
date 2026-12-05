"""OpenStreetMap (Overpass) fetch and junction extraction.

``extract_junction`` turns a raw Overpass JSON document into a
:class:`imvt.models.Scenario`.  ``list_junctions`` returns the nearby
candidate junctions so a caller can offer alternatives.  The algorithm is
deliberately simple and is documented in docs/methodology.md; known
limitations are listed in the docstring of :func:`extract_junction`.
"""

from __future__ import annotations

import math
import os
import re
from dataclasses import dataclass, field

import httpx

from imvt import __version__
from imvt.engine.geometry import destination
from imvt.models import Approach, Control, ControlType, Movement, MovementRef, Scenario, SignalPhase

OVERPASS_URL = os.environ.get("IMVT_OVERPASS_URL", "https://overpass-api.de/api/interpreter")

EARTH_RADIUS_M = 6371000.0
_M_PER_DEG_LAT = math.pi * EARTH_RADIUS_M / 180.0
CLUSTER_RADIUS_M = 30.0
ARM_REACH_M = 50.0  # arm bearing is measured to the point this far along the way
SHAPE_LENGTH_M = 120.0  # arm centreline is imported out to this distance (Approach.length_m default)
SHAPE_SAMPLE_M = 1.0  # resampling step before simplification
SHAPE_TOLERANCE_M = 2.0  # Douglas-Peucker tolerance
SHAPE_MIN_DEVIATION_M = 3.0  # arms straighter than this keep an empty shape
SHAPE_MAX_POINTS = 12
SHAPE_BEARING_TOL_DEG = 15.0  # a first segment further off the arm bearing than this is re-anchored
SHAPE_ALIGN_M = 15.0  # distance out along bearing_deg of the point that re-anchors the first segment
SHAPE_ALIGN_MERGE_M = 5.0  # a simplified point this close to the anchor is dropped
CLUSTER_MAX_FROM_SEED_M = 60.0
MAX_SELECT_DISTANCE_M = 80.0
MERGE_BEARING_DEG = 25.0
LANE_WIDTH_M = 3.5  # OSM rarely tags lane width; matches Approach.lane_width_m default
DUAL_CARRIAGEWAY_MAX_M = 40.0  # two one-way ways further apart than this are not one divided road
MAX_MEDIAN_M = 30.0
DEFAULT_DIVIDER_M = 3.0  # median width when a divider tag says "yes" but the geometry gives none
JUNCTION_OPTIONS_LIMIT = 5

# Estimated default volumes (veh/h per entry lane) by highway class. Placeholders, not counts.
LANE_VPH_BY_CLASS: dict[str, float] = {
    "motorway": 700,
    "trunk": 700,
    "primary": 600,
    "secondary": 450,
    "tertiary": 300,
    "residential": 150,
    "unclassified": 150,
    "living_street": 150,
}
DEFAULT_LANE_VPH = 450.0  # secondary; used for blank templates and unknown classes
# Share of an approach's flow by turn, renormalised over the turns that exist.
ESTIMATED_TURN_SPLIT: dict[str, float] = {"through": 0.6, "left": 0.2, "right": 0.2}

# Drivable classes (service/track are intentionally excluded: driveways add noise).
_BASE_CLASSES = (
    "motorway",
    "trunk",
    "primary",
    "secondary",
    "tertiary",
    "unclassified",
    "residential",
    "living_street",
)
_LINK_CLASSES = ("motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link")
DRIVABLE = frozenset(_BASE_CLASSES) | frozenset(_LINK_CLASSES)

# Lower rank = more important.  Links rank just below their parent class.
_RANK = {c: 2 * i for i, c in enumerate(_BASE_CLASSES)}
_RANK.update({f"{c}_link": 2 * i + 1 for i, c in enumerate(_BASE_CLASSES) if f"{c}_link" in _LINK_CLASSES})

_DEFAULT_LANES = {"motorway": 2, "trunk": 2, "primary": 2, "secondary": 2}

_COMPASS = ("N", "NE", "E", "SE", "S", "SW", "W", "NW")


# --------------------------------------------------------------------------- geometry helpers


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Initial bearing from point 1 to point 2, degrees clockwise from north in [0, 360)."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return math.degrees(math.atan2(y, x)) % 360.0


def _angle_diff(a: float, b: float) -> float:
    d = abs(a - b) % 360.0
    return min(d, 360.0 - d)


def _circular_mean(angles: list[float]) -> float:
    s = sum(math.sin(math.radians(a)) for a in angles)
    c = sum(math.cos(math.radians(a)) for a in angles)
    if abs(s) < 1e-12 and abs(c) < 1e-12:
        return angles[0] % 360.0
    return math.degrees(math.atan2(s, c)) % 360.0


def _local_xy(lat: float, lon: float, lat0: float, lon0: float) -> tuple[float, float]:
    """Local metres (x east, y north) of a lat/lon relative to (lat0, lon0)."""
    return (
        (lon - lon0) * _M_PER_DEG_LAT * math.cos(math.radians(lat0)),
        (lat - lat0) * _M_PER_DEG_LAT,
    )


def _polyline_length(pts: list[tuple[float, float]]) -> float:
    return sum(math.dist(a, b) for a, b in zip(pts, pts[1:], strict=False))


def _resample(pts: list[tuple[float, float]], step: float) -> list[tuple[float, float]]:
    """Points at arc lengths 0, step, 2 step, ... along ``pts`` (the last point is not forced in)."""
    out = [pts[0]]
    next_s = step  # next arc length to emit
    cum = 0.0  # arc length at the start of the current segment
    for a, b in zip(pts, pts[1:], strict=False):
        seg = math.dist(a, b)
        while seg > 0 and next_s <= cum + seg:
            t = (next_s - cum) / seg
            out.append((a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])))
            next_s += step
        cum += seg
    return out


def _point_line_distance(p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
    dx, dy = b[0] - a[0], b[1] - a[1]
    norm = math.hypot(dx, dy)
    if norm == 0:
        return math.dist(p, a)
    return abs(dx * (a[1] - p[1]) - dy * (a[0] - p[0])) / norm


def _douglas_peucker(pts: list[tuple[float, float]], tol: float) -> list[tuple[float, float]]:
    """Ramer-Douglas-Peucker simplification; the first and last points are always kept."""
    if len(pts) < 3:
        return list(pts)
    dmax, idx = -1.0, 0
    for i in range(1, len(pts) - 1):
        d = _point_line_distance(pts[i], pts[0], pts[-1])
        if d > dmax:
            dmax, idx = d, i
    if dmax <= tol:
        return [pts[0], pts[-1]]
    left = _douglas_peucker(pts[: idx + 1], tol)
    right = _douglas_peucker(pts[idx:], tol)
    return left[:-1] + right


def _mean_centreline(paths: list[list[tuple[float, float]]]) -> list[tuple[float, float]]:
    """Mean of several arm polylines (all starting at the junction centre) sampled at equal arc length.

    A single path is returned as its own resampled centreline. For a merged divided arm the two
    carriageways are averaged, which puts the centreline midway between them.
    """
    sampled = [_resample(p, SHAPE_SAMPLE_M) for p in paths if len(p) >= 2]
    if not sampled:
        return []
    depth = max(len(s) for s in sampled)
    mean: list[tuple[float, float]] = []
    for k in range(depth):
        members = [s[k] for s in sampled if k < len(s)]
        mean.append((sum(p[0] for p in members) / len(members), sum(p[1] for p in members) / len(members)))
    ends = [p[-1] for p in paths if len(p) >= 2]
    end = (sum(p[0] for p in ends) / len(ends), sum(p[1] for p in ends) / len(ends))
    if math.dist(mean[-1], end) > 0.5:
        mean.append(end)
    return mean


def _arm_shape(paths: list[list[tuple[float, float]]]) -> list[tuple[float, float]]:
    """Approach.shape for an arm from its way polylines (local metres, junction centre excluded).

    Returns an empty list when the arm is straighter than SHAPE_MIN_DEVIATION_M, so straight arms
    keep the exact ``bearing_deg`` / ``length_m`` behaviour.
    """
    if not paths:
        return []
    centre = _mean_centreline(paths)
    if len(centre) < 2:
        return []
    origin, end = centre[0], centre[-1]
    if max(_point_line_distance(p, origin, end) for p in centre) < SHAPE_MIN_DEVIATION_M:
        return []
    tol = SHAPE_TOLERANCE_M
    simplified = _douglas_peucker(centre, tol)
    while len(simplified) - 1 > SHAPE_MAX_POINTS:
        tol *= 1.25
        simplified = _douglas_peucker(centre, tol)
    shape = [(round(x, 2), round(y, 2)) for x, y in simplified[1:]]
    return shape


def _align_first_segment(shape: list[tuple[float, float]], bearing: float) -> list[tuple[float, float]]:
    """Re-anchor a curved shape so its first segment runs along ``bearing``.

    Prepends a point SHAPE_ALIGN_M out along ``bearing``; the next simplified point is dropped if it lies
    within SHAPE_ALIGN_MERGE_M of the anchor. If that leaves more than SHAPE_MAX_POINTS points, the interior
    point that deviates least from its neighbours is removed until the limit holds. The anchor and the arm
    end are never removed.
    """
    b = math.radians(bearing)
    anchor = (round(SHAPE_ALIGN_M * math.sin(b), 2), round(SHAPE_ALIGN_M * math.cos(b), 2))
    rest = list(shape)
    if rest and math.dist(rest[0], anchor) <= SHAPE_ALIGN_MERGE_M and len(rest) > 1:
        rest = rest[1:]
    out = [anchor, *rest]
    while len(out) > SHAPE_MAX_POINTS:
        i = min(range(1, len(out) - 1), key=lambda k: _point_line_distance(out[k], out[k - 1], out[k + 1]))
        del out[i]
    return out


def _shape_bearing(shape: list[tuple[float, float]]) -> float:
    """Bearing (degrees clockwise from north) of the first segment, from the junction centre."""
    x, y = shape[0]
    return math.degrees(math.atan2(x, y)) % 360.0


def compass_label(bearing: float) -> str:
    return _COMPASS[int(((bearing % 360.0) + 22.5) // 45) % 8]


def _unique_ids(bearings: list[float]) -> list[str]:
    """8-point compass labels, duplicates suffixed 2, 3, ... in the given order."""
    seen: dict[str, int] = {}
    out = []
    for b in bearings:
        label = compass_label(b)
        seen[label] = seen.get(label, 0) + 1
        out.append(label if seen[label] == 1 else f"{label}{seen[label]}")
    return out


# --------------------------------------------------------------------------- Overpass


def overpass_query(lat: float, lon: float, radius_m: int = 120) -> str:
    classes = "|".join(sorted(DRIVABLE))
    return (
        "[out:json][timeout:25];\n"
        "(\n"
        f'  way["highway"~"^({classes})$"](around:{int(radius_m)},{lat:.6f},{lon:.6f});\n'
        ");\n"
        "(._;>;);\n"
        "out body;"
    )


async def fetch_osm(lat: float, lon: float, radius_m: int = 120, client: httpx.AsyncClient | None = None) -> dict:
    """POST the query to Overpass and return the decoded JSON. httpx errors propagate."""
    query = overpass_query(lat, lon, radius_m)
    headers = {"User-Agent": f"IMVT/{__version__}"}
    if client is not None:
        resp = await client.post(OVERPASS_URL, data={"data": query}, headers=headers, timeout=30)
    else:
        async with httpx.AsyncClient(timeout=30, headers=headers) as own:
            resp = await own.post(OVERPASS_URL, data={"data": query}, headers=headers, timeout=30)
    resp.raise_for_status()
    return resp.json()


# --------------------------------------------------------------------------- tag handling


def _parse_int(value: object) -> int | None:
    if value is None:
        return None
    m = re.search(r"\d+", str(value))
    return int(m.group()) if m else None


def _oneway(tags: dict) -> int:
    """+1 = along way direction, -1 = against, 0 = two-way."""
    v = str(tags.get("oneway", "")).strip().lower()
    if v in ("yes", "true", "1"):
        return 1
    if v in ("-1", "reverse"):
        return -1
    if v in ("no", "false", "0"):
        return 0
    if tags.get("junction") in ("roundabout", "circular"):
        return 1
    if tags.get("highway") in ("motorway", "motorway_link"):
        return 1
    return 0


def _directional_lanes(tags: dict, ow: int) -> tuple[int, int]:
    """(lanes along way direction, lanes against way direction)."""
    hw = str(tags.get("highway", ""))
    default = 1 if hw.endswith("_link") else _DEFAULT_LANES.get(hw, 1)
    total = _parse_int(tags.get("lanes"))
    fwd = _parse_int(tags.get("lanes:forward"))
    bwd = _parse_int(tags.get("lanes:backward"))
    if ow == 1:
        return (fwd if fwd is not None else total if total is not None else default), 0
    if ow == -1:
        return 0, (bwd if bwd is not None else total if total is not None else default)
    if fwd is None and bwd is None:
        if total is not None:
            half = max(1, math.ceil(total / 2))
            return half, half
        return default, default
    if fwd is None:
        fwd = max(1, (total - bwd) if total is not None and total > bwd else bwd)
    elif bwd is None:
        bwd = max(1, (total - fwd) if total is not None and total > fwd else fwd)
    return fwd, bwd


def _lane_vph(highway: str) -> float:
    """Estimated veh/h per entry lane for a highway class; ``*_link`` uses its parent class."""
    base = highway[: -len("_link")] if highway.endswith("_link") else highway
    return LANE_VPH_BY_CLASS.get(base, DEFAULT_LANE_VPH)


def _divider_tag(value: str) -> tuple[str, float]:
    """Interpret a ``divider`` / ``dual_carriageway`` tag as (kind, width_m).

    kind is ``"no"`` (explicitly none), ``"width"`` (a numeric width in metres),
    or ``"flag"`` (present but unquantified, e.g. ``yes``).
    """
    v = value.strip().lower()
    if v in ("no", "none", "0", "false"):
        return "no", 0.0
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*(?:m|metres?|meters?)?", v)
    if m:
        return "width", float(m.group(1))
    return "flag", DEFAULT_DIVIDER_M


# --------------------------------------------------------------------------- extraction


@dataclass
class _Arm:
    bearing: float
    inbound: int
    outbound: int
    name: str
    rank: int
    highway: str = ""
    way: int = -1
    target: tuple[float, float] | None = None
    divider_tag: str = ""
    median_m: float = 0.0
    paths: list[list[tuple[float, float]]] = field(default_factory=list)  # local metres, origin first


@dataclass
class _Network:
    coords: dict[int, tuple[float, float]]
    ways: list[tuple[list[int], dict]]
    candidates: list[int]
    signal_nodes: list[int]


@dataclass
class JunctionCandidate:
    """One junction returned by :func:`list_junctions`."""

    lat: float
    lon: float
    arms: int
    name: str
    distance_m: float


def _geometric_median(group: list[_Arm], bearing: float, centre: tuple[float, float]) -> float:
    """Median width from a pair of one-way ways roughly parallel and within 40 m of each other.

    Each carriageway is located by its point ~50 m along the way (``target``) and
    projected onto the arm axis. The gap is the lateral separation minus half the
    width of each carriageway (lanes x 3.5 m / 2), clamped to 0-30 m. Returns 0
    when no such pair exists.
    """
    located = [a for a in group if a.target is not None and a.way >= 0]
    lat0, lon0 = centre
    b = math.radians(bearing)

    def lateral(a: _Arm) -> float:
        lat, lon = a.target  # type: ignore[misc]
        x = (lon - lon0) * _M_PER_DEG_LAT * math.cos(math.radians(lat0))
        y = (lat - lat0) * _M_PER_DEG_LAT
        return x * math.cos(b) - y * math.sin(b)

    pairs = []
    for i, p in enumerate(located):
        for q in located[i + 1 :]:
            if p.way == q.way:
                continue
            sep = abs(lateral(p) - lateral(q))
            if 0 < sep <= DUAL_CARRIAGEWAY_MAX_M:
                pairs.append((sep, p, q))
    if not pairs:
        return 0.0
    sep, p, q = max(pairs, key=lambda t: t[0])
    lanes = p.inbound + p.outbound + q.inbound + q.outbound
    gap = sep - lanes * LANE_WIDTH_M / 2.0
    return round(min(MAX_MEDIAN_M, max(0.0, gap)), 1)


def _median_for_group(group: list[_Arm], bearing: float, centre: tuple[float, float]) -> float:
    """Explicit tags win over geometry; a bare ``yes`` tag falls back to a 3 m default."""
    kinds = [_divider_tag(a.divider_tag) for a in group if a.divider_tag]
    if any(kind == "no" for kind, _ in kinds):
        return 0.0
    for kind, width in kinds:
        if kind == "width":
            return min(MAX_MEDIAN_M, max(0.0, width))
    geometric = _geometric_median(group, bearing, centre)
    if geometric > 0:
        return geometric
    if any(kind == "flag" for kind, _ in kinds):
        return DEFAULT_DIVIDER_M
    return 0.0


def _merge_arms(arms: list[_Arm], centre: tuple[float, float] = (0.0, 0.0)) -> list[_Arm]:
    arms = sorted(arms, key=lambda a: a.bearing)
    groups: list[list[_Arm]] = []
    for arm in arms:
        if groups and _angle_diff(arm.bearing, _circular_mean([a.bearing for a in groups[-1]])) <= MERGE_BEARING_DEG:
            groups[-1].append(arm)
        else:
            groups.append([arm])
    if len(groups) > 1:
        first = _circular_mean([a.bearing for a in groups[0]])
        last = _circular_mean([a.bearing for a in groups[-1]])
        if _angle_diff(first, last) <= MERGE_BEARING_DEG:
            groups[0] = groups.pop() + groups[0]
    merged = []
    for g in groups:
        best = min(g, key=lambda a: (a.rank, not a.name, a.name))
        named = best.name or next((a.name for a in g if a.name), "")
        bearing = _circular_mean([a.bearing for a in g])
        merged.append(
            _Arm(
                bearing=bearing,
                inbound=sum(a.inbound for a in g),
                outbound=sum(a.outbound for a in g),
                name=named,
                rank=best.rank,
                highway=best.highway,
                median_m=_median_for_group(g, bearing, centre),
                paths=[p for a in g for p in a.paths],
            )
        )
    return sorted(merged, key=lambda a: a.bearing)


def _parse_network(osm: dict) -> _Network:
    elements = osm.get("elements", []) if isinstance(osm, dict) else []
    coords: dict[int, tuple[float, float]] = {}
    signal_nodes: list[int] = []
    for el in elements:
        if el.get("type") == "node" and "lat" in el and "lon" in el:
            coords[el["id"]] = (float(el["lat"]), float(el["lon"]))
            if (el.get("tags") or {}).get("highway") == "traffic_signals":
                signal_nodes.append(el["id"])

    ways: list[tuple[list[int], dict]] = []
    for el in elements:
        if el.get("type") != "way":
            continue
        tags = el.get("tags") or {}
        if tags.get("highway") not in DRIVABLE:
            continue
        ids = [n for n in el.get("nodes", []) if n in coords]
        if len(ids) >= 2:
            ways.append((ids, tags))

    neighbours: dict[int, set[int]] = {}
    for ids, _ in ways:
        for i, nid in enumerate(ids):
            for j in (i - 1, i + 1):
                if 0 <= j < len(ids) and ids[j] != nid:
                    neighbours.setdefault(nid, set()).add(ids[j])
    candidates = [n for n, nb in neighbours.items() if len(nb) >= 3]
    return _Network(coords=coords, ways=ways, candidates=candidates, signal_nodes=signal_nodes)


def _grow_cluster(net: _Network, seed: int) -> set[int]:
    """Candidates within 30 m of any member, chained, at most 60 m from the seed."""
    coords = net.coords
    cluster = {seed}
    queue = [seed]
    while queue:
        cur = queue.pop()
        for n in net.candidates:
            if (
                n not in cluster
                and haversine_m(*coords[cur], *coords[n]) <= CLUSTER_RADIUS_M
                and haversine_m(*coords[seed], *coords[n]) <= CLUSTER_MAX_FROM_SEED_M
            ):
                cluster.add(n)
                queue.append(n)
    return cluster


def _build_junction(net: _Network, cluster: set[int]) -> Scenario:
    """Turn one cluster of candidate nodes into a Scenario. Raises LookupError below 3 arms."""
    coords, ways = net.coords, net.ways

    ring_nodes: set[int] = set()
    ring_lanes: int | None = None
    for ids, tags in ways:
        if tags.get("junction") in ("roundabout", "circular") and cluster.intersection(ids):
            ring_nodes.update(ids)
            ring_lanes = ring_lanes or _parse_int(tags.get("lanes"))
    centre_nodes = ring_nodes or cluster
    c_lat = sum(coords[n][0] for n in centre_nodes) / len(centre_nodes)
    c_lon = sum(coords[n][1] for n in centre_nodes) / len(centre_nodes)

    raw: list[_Arm] = []
    for way_idx, (ids, tags) in enumerate(ways):
        if tags.get("junction") in ("roundabout", "circular"):
            continue
        ow = _oneway(tags)
        fwd, bwd = _directional_lanes(tags, ow)
        highway = tags["highway"]
        rank = _RANK[highway]
        name = str(tags.get("name") or tags.get("ref") or "")
        divider_tag = str(tags.get("divider") or tags.get("dual_carriageway") or "")
        for i, nid in enumerate(ids):
            if nid not in cluster:
                continue
            for step in (1, -1):
                target = _walk(ids, coords, cluster, i, step)
                if target is None:
                    continue
                o_lat, o_lon = coords[nid]
                if haversine_m(o_lat, o_lon, *target) < 1.0:
                    continue
                out_l, in_l = (fwd, bwd) if step == 1 else (bwd, fwd)
                reach_pts = _walk_path(ids, coords, cluster, i, step, SHAPE_LENGTH_M)
                path = [(0.0, 0.0)] + [_local_xy(la, lo, c_lat, c_lon) for la, lo in reach_pts]
                raw.append(
                    _Arm(
                        bearing=bearing_deg(o_lat, o_lon, *target),
                        inbound=in_l,
                        outbound=out_l,
                        name=name,
                        rank=rank,
                        highway=highway,
                        way=way_idx,
                        target=target,
                        divider_tag=divider_tag,
                        paths=[path],
                    )
                )

    arms = _merge_arms(raw, (c_lat, c_lon))
    if len(arms) < 3:
        raise LookupError("no junction found near this location")

    approaches = []
    for arm, aid in zip(arms, _unique_ids([a.bearing for a in arms]), strict=True):
        shape = _arm_shape(arm.paths)
        bearing = arm.bearing
        if shape:
            # the first segment must run along bearing_deg (turn assignment uses it); a curve that
            # disagrees by more than the tolerance is re-anchored 15 m out on the arm bearing
            if _angle_diff(_shape_bearing(shape), arm.bearing) > SHAPE_BEARING_TOL_DEG:
                shape = _align_first_segment(shape, arm.bearing)
            bearing = _shape_bearing(shape)
        approaches.append(
            Approach(
                id=aid,
                name=arm.name,
                bearing_deg=round(bearing, 1) % 360.0,
                lanes=min(8, arm.inbound),
                exit_lanes=min(8, arm.outbound),
                exit_only=arm.inbound == 0,
                median_m=round(arm.median_m, 1),
                shape=shape,
            )
        )
    lane_vph = {ap.id: _lane_vph(arm.highway) for ap, arm in zip(approaches, arms, strict=True)}
    has_signals = any(
        haversine_m(*coords[s], *coords[c]) <= CLUSTER_RADIUS_M for s in net.signal_nodes for c in cluster
    )
    sc = default_scenario(
        approaches,
        lat=c_lat,
        lon=c_lon,
        junction_name=_junction_name(arms),
        lane_vph=lane_vph,
        control_type="signal" if has_signals else "uncontrolled",
    )
    if ring_nodes:
        radius = sum(haversine_m(c_lat, c_lon, *coords[n]) for n in ring_nodes) / len(ring_nodes)
        control = Control(type="roundabout", inscribed_diameter_m=min(200.0, max(10.0, round(2 * radius, 1))))
        if ring_lanes is not None:
            control.circulating_lanes = min(4, max(1, ring_lanes))
        sc = sc.model_copy(update={"control": control})
    return sc


def extract_junction(osm: dict, lat: float, lon: float) -> Scenario:
    """Build a Scenario from Overpass JSON for the junction nearest ``(lat, lon)``.

    Raises ``LookupError`` if no node with three or more drivable arms exists
    or the nearest one is more than 80 m from the point.

    Candidates within 30 m of any cluster member (chained, at most 60 m from
    the nearest candidate, the "seed") form one junction. Arm bearing is the
    direction from the cluster node where the way leaves the junction to the
    point ~50 m along that way (or the way's end), which limits lateral error
    on divided roads and kinked approaches. If a roundabout way touches the
    cluster, ``control.type`` is ``"roundabout"`` (ring nodes are part of the
    junction; the inscribed diameter is estimated from them) and only the
    spokes become arms. Otherwise the control is ``"signal"`` when a
    ``highway=traffic_signals`` node lies within 30 m of the cluster, else
    ``"uncontrolled"``. The returned ``lat``/``lon`` are the cluster centroid
    (centroid of the ring for roundabouts), not the query point.

    Movements get estimated volumes (``volume_source="estimated"``): veh/h per
    entry lane by highway class, split 60/20/20 through/left/right and
    renormalised over the movements that exist. Dual carriageways (two one-way
    ways within 40 m, or a ``divider``/``dual_carriageway`` tag) get an
    estimated ``median_m``.

    Each arm's ``shape`` follows the way out to 120 m (the arm end is the way
    point at 120 m or its last node). For a merged divided arm the two
    carriageways are averaged. The shape is simplified (Douglas-Peucker,
    2 m tolerance, at most 12 points) and left empty when the arm deviates
    less than 3 m from a straight line. ``bearing_deg`` then equals the
    direction of the first shape segment. If the simplified first segment
    disagrees with the arm bearing by more than 15 degrees, the shape is
    re-anchored with a point 15 m out on the arm bearing, so the curve is kept.

    Known limitations: roundabout ring ways are not turned into arms (only
    their spokes are); ``service`` roads are ignored; turn lanes, restrictions
    and slip lanes are not read; lane counts for odd two-way totals are
    rounded up per direction; the arm bearing is still measured to the point
    about 50 m along the way; median widths assume 3.5 m lanes.
    """
    net = _parse_network(osm)
    if not net.candidates:
        raise LookupError("no junction found near this location")

    def dist_to_point(n: int) -> float:
        return haversine_m(lat, lon, *net.coords[n])

    nearest = min(net.candidates, key=lambda n: (dist_to_point(n), n))
    if dist_to_point(nearest) > MAX_SELECT_DISTANCE_M:
        raise LookupError("no junction within 80 m of the point")
    return _build_junction(net, _grow_cluster(net, nearest))


def list_junctions(
    osm: dict, lat: float, lon: float, radius_m: float = 150.0, limit: int = JUNCTION_OPTIONS_LIMIT
) -> list[JunctionCandidate]:
    """Every junction (3+ arms) whose seed node lies within ``radius_m`` of the point.

    Uses the same clustering as :func:`extract_junction`. Sorted by distance from
    the point to the junction centre, at most ``limit`` entries. An empty list
    means no junction was found.
    """
    net = _parse_network(osm)
    seeds = sorted(
        (n for n in net.candidates if haversine_m(lat, lon, *net.coords[n]) <= radius_m),
        key=lambda n: (haversine_m(lat, lon, *net.coords[n]), n),
    )
    taken: set[int] = set()
    found: list[JunctionCandidate] = []
    for seed in seeds:
        if seed in taken:
            continue
        cluster = _grow_cluster(net, seed)
        taken |= cluster
        try:
            sc = _build_junction(net, cluster)
        except LookupError:
            continue
        found.append(
            JunctionCandidate(
                lat=sc.lat or 0.0,
                lon=sc.lon or 0.0,
                arms=len(sc.approaches),
                name=sc.junction_name,
                distance_m=round(haversine_m(lat, lon, sc.lat or 0.0, sc.lon or 0.0), 1),
            )
        )
    found.sort(key=lambda c: c.distance_m)
    return found[:limit]


def _walk_path(
    ids: list[int], coords: dict[int, tuple[float, float]], cluster: set[int], i: int, step: int, reach: float
) -> list[tuple[float, float]]:
    """Every point of the way from cluster node ``ids[i]`` outward, up to ``reach`` metres of arc length.

    The last point is interpolated at ``reach`` when the way is longer, otherwise it is the way's
    last node before it re-enters the cluster or ends. Empty if the edge is internal to the cluster.
    """
    j = i + step
    if not 0 <= j < len(ids) or ids[j] in cluster:
        return []
    pts = [coords[ids[i]]]
    cum = 0.0
    prev = coords[ids[i]]
    while 0 <= j < len(ids) and ids[j] not in cluster:
        cur = coords[ids[j]]
        seg = haversine_m(*prev, *cur)
        if seg > 0 and cum + seg >= reach:
            t = (reach - cum) / seg
            pts.append((prev[0] + t * (cur[0] - prev[0]), prev[1] + t * (cur[1] - prev[1])))
            return pts
        cum += seg
        pts.append(cur)
        prev = cur
        j += step
    return pts


def _walk(
    ids: list[int], coords: dict[int, tuple[float, float]], cluster: set[int], i: int, step: int
) -> tuple[float, float] | None:
    """Walk from cluster node ``ids[i]`` away from the cluster.

    Returns the point ~ARM_REACH_M along the way (interpolated), or the last
    node if the way ends / re-enters the cluster sooner. None for an edge
    that ends immediately or is internal to the cluster.
    """
    j = i + step
    if not 0 <= j < len(ids) or ids[j] in cluster:
        return None
    cum = 0.0
    prev = coords[ids[i]]
    while 0 <= j < len(ids) and ids[j] not in cluster:
        cur = coords[ids[j]]
        seg = haversine_m(*prev, *cur)
        if seg > 0 and cum + seg >= ARM_REACH_M:
            t = (ARM_REACH_M - cum) / seg
            return (prev[0] + t * (cur[0] - prev[0]), prev[1] + t * (cur[1] - prev[1]))
        cum += seg
        prev = cur
        j += step
    return prev


def _junction_name(arms: list[_Arm]) -> str:
    names: list[str] = []
    for arm in sorted(arms, key=lambda a: (a.rank, a.name)):
        if arm.name and arm.name not in names:
            names.append(arm.name)
    return " × ".join(names[:2])


# --------------------------------------------------------------------------- scenarios


def default_scenario(
    approaches: list[Approach],
    name: str = "Baseline",
    lat: float | None = None,
    lon: float | None = None,
    junction_name: str = "",
    lane_vph: dict[str, float] | None = None,
    control_type: ControlType = "signal",
) -> Scenario:
    """Every approach/turn with a destination gets an estimated volume.

    ``lane_vph`` maps approach id to veh/h per entry lane (default 450, secondary).
    Each approach's total is that rate times its entry lanes, split 60/20/20
    through/left/right over the turns that exist. ``control_type="signal"`` gives
    a split-phase signal (one phase per approach, 30 s green); ``"uncontrolled"``
    gives no phases.
    """
    probe = Scenario(approaches=approaches)
    movements: list[Movement] = []
    phases: list[SignalPhase] = []
    for a in approaches:
        if a.exit_only:
            continue
        turns = [t for t in ("left", "through", "right") if destination(probe, a.id, t) is not None]
        total = (lane_vph or {}).get(a.id, DEFAULT_LANE_VPH) * a.lanes
        weight = sum(ESTIMATED_TURN_SPLIT[t] for t in turns)
        refs = []
        for turn in turns:
            vol = total * ESTIMATED_TURN_SPLIT[turn] / weight if weight else 0.0
            movements.append(
                Movement(
                    from_approach=a.id,
                    turn=turn,
                    volume_vph=vol,
                    allowed=True,
                    volume_source="estimated",
                )
            )
            refs.append(MovementRef(from_approach=a.id, turn=turn))
        phases.append(SignalPhase(name=f"{a.id} approach", green_s=30, movements=refs))
    if control_type != "signal":
        phases = []
    return Scenario(
        name=name,
        junction_name=junction_name,
        lat=lat,
        lon=lon,
        approaches=approaches,
        movements=movements,
        control=Control(type=control_type, phases=phases),
    )


def blank_junction(arms: int = 4) -> Scenario:
    """Template: 3 arms = T (N, E, W), 4 = N/E/S/W, 5 = N, E, SE, SW, W (72 degree spacing).

    Two entry lanes per arm, secondary-class estimated volumes, signal control.
    """
    if arms == 3:
        bearings = [0.0, 90.0, 270.0]
    elif arms == 4:
        bearings = [0.0, 90.0, 180.0, 270.0]
    elif arms == 5:
        bearings = [0.0, 72.0, 144.0, 216.0, 288.0]
    else:
        raise ValueError("arms must be 3, 4 or 5")
    approaches = [
        Approach(id=aid, name="", bearing_deg=b)
        for aid, b in zip(_unique_ids(bearings), bearings, strict=True)
    ]
    return default_scenario(approaches, name="Baseline", junction_name=f"Blank {arms}-arm junction")
