"""OpenStreetMap (Overpass) fetch and junction extraction.

``extract_junction`` turns a raw Overpass JSON document into a
:class:`imvt.models.Scenario`.  The algorithm is deliberately simple and is
documented in SPEC.md; known limitations are listed in the docstring of
:func:`extract_junction`.
"""

from __future__ import annotations

import math
import os
import re
from dataclasses import dataclass

import httpx

from imvt import __version__
from imvt.engine.geometry import destination
from imvt.models import Approach, Control, Movement, MovementRef, Scenario, SignalPhase

OVERPASS_URL = os.environ.get("IMVT_OVERPASS_URL", "https://overpass-api.de/api/interpreter")

EARTH_RADIUS_M = 6371000.0
CLUSTER_RADIUS_M = 30.0
ARM_REACH_M = 50.0  # arm bearing is measured to the point this far along the way
CLUSTER_MAX_FROM_SEED_M = 60.0
MAX_SELECT_DISTANCE_M = 80.0
MERGE_BEARING_DEG = 25.0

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


# --------------------------------------------------------------------------- extraction


@dataclass
class _Arm:
    bearing: float
    inbound: int
    outbound: int
    name: str
    rank: int


def _merge_arms(arms: list[_Arm]) -> list[_Arm]:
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
        merged.append(
            _Arm(
                bearing=_circular_mean([a.bearing for a in g]),
                inbound=sum(a.inbound for a in g),
                outbound=sum(a.outbound for a in g),
                name=named,
                rank=best.rank,
            )
        )
    return sorted(merged, key=lambda a: a.bearing)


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
    spokes become arms. The returned ``lat``/``lon`` are the cluster centroid
    (centroid of the ring for roundabouts), not the query point.

    Known limitations: roundabout ring ways are not turned into arms (only
    their spokes are); ``service`` roads are ignored; turn lanes, restrictions
    and slip lanes are not read; lane counts for odd two-way totals are
    rounded up per direction; bearings use the first node >= 15 m along the
    way, so strongly curved approaches are approximated.
    """
    elements = osm.get("elements", []) if isinstance(osm, dict) else []
    coords: dict[int, tuple[float, float]] = {}
    for el in elements:
        if el.get("type") == "node" and "lat" in el and "lon" in el:
            coords[el["id"]] = (float(el["lat"]), float(el["lon"]))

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
    if not candidates:
        raise LookupError("no junction found near this location")

    def dist_to_point(n: int) -> float:
        return haversine_m(lat, lon, *coords[n])

    nearest = min(candidates, key=lambda n: (dist_to_point(n), n))
    if dist_to_point(nearest) > MAX_SELECT_DISTANCE_M:
        raise LookupError("no junction within 80 m of the point")
    cluster = {nearest}
    queue = [nearest]
    while queue:
        cur = queue.pop()
        for n in candidates:
            if (
                n not in cluster
                and haversine_m(*coords[cur], *coords[n]) <= CLUSTER_RADIUS_M
                and haversine_m(*coords[nearest], *coords[n]) <= CLUSTER_MAX_FROM_SEED_M
            ):
                cluster.add(n)
                queue.append(n)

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
    for ids, tags in ways:
        if tags.get("junction") in ("roundabout", "circular"):
            continue
        ow = _oneway(tags)
        fwd, bwd = _directional_lanes(tags, ow)
        rank = _RANK[tags["highway"]]
        name = str(tags.get("name") or tags.get("ref") or "")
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
                raw.append(_Arm(bearing_deg(o_lat, o_lon, *target), in_l, out_l, name, rank))

    arms = _merge_arms(raw)
    if len(arms) < 3:
        raise LookupError("no junction found near this location")

    approaches = []
    for arm, aid in zip(arms, _unique_ids([a.bearing for a in arms]), strict=True):
        approaches.append(
            Approach(
                id=aid,
                name=arm.name,
                bearing_deg=round(arm.bearing, 1) % 360.0,
                lanes=min(8, arm.inbound),
                exit_lanes=min(8, arm.outbound),
                exit_only=arm.inbound == 0,
            )
        )
    sc = default_scenario(approaches, lat=c_lat, lon=c_lon, junction_name=_junction_name(arms))
    if ring_nodes:
        radius = sum(haversine_m(c_lat, c_lon, *coords[n]) for n in ring_nodes) / len(ring_nodes)
        control = Control(type="roundabout", inscribed_diameter_m=min(200.0, max(10.0, round(2 * radius, 1))))
        if ring_lanes is not None:
            control.circulating_lanes = min(4, max(1, ring_lanes))
        sc = sc.model_copy(update={"control": control})
    return sc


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
) -> Scenario:
    """Zero-volume movements for every approach/turn with a destination, split-phase signal."""
    probe = Scenario(approaches=approaches)
    movements: list[Movement] = []
    phases: list[SignalPhase] = []
    for a in approaches:
        if a.exit_only:
            continue
        refs = []
        for turn in ("left", "through", "right"):
            if destination(probe, a.id, turn) is not None:
                movements.append(Movement(from_approach=a.id, turn=turn, volume_vph=0, allowed=True))
                refs.append(MovementRef(from_approach=a.id, turn=turn))
        phases.append(SignalPhase(name=f"{a.id} approach", green_s=30, movements=refs))
    return Scenario(
        name=name,
        junction_name=junction_name,
        lat=lat,
        lon=lon,
        approaches=approaches,
        movements=movements,
        control=Control(type="signal", phases=phases),
    )


def blank_junction(arms: int = 4) -> Scenario:
    """Template: 3 arms = T (N, E, W), 4 = N/E/S/W, 5 = N, E, SE, SW, W (72 degree spacing)."""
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
