"""OpenStreetMap (Overpass) fetch and junction extraction.

``extract_junction`` turns a raw Overpass JSON document into a
:class:`imvt.models.Scenario`.  ``list_junctions`` returns the nearby
candidate junctions so a caller can offer alternatives.  The algorithm is
deliberately simple and is documented in docs/methodology.md; known
limitations are listed in the docstring of :func:`extract_junction`.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import re
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import httpx

from imvt import __version__
from imvt.engine.geometry import assign_legacy_groups, destination
from imvt.models import (
    Approach,
    Control,
    ControlType,
    Movement,
    MovementRef,
    Placement,
    Scenario,
    SignalPhase,
)

# Public Overpass instances tried in order. Only well-known, documented public endpoints are listed here; set
# IMVT_OVERPASS_URL (comma-separated) to use others, e.g. your own server.
DEFAULT_OVERPASS_URLS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
)
BACKOFF_S = (0.5, 1.0, 2.0)  # waits before the 2nd, 3rd and 4th try on one server
OVERALL_TIMEOUT_S = 45.0  # budget for one fetch across all servers and retries
REQUEST_TIMEOUT_S = 25.0
MAP_SERVER_UNAVAILABLE_MSG = (
    "The OpenStreetMap servers are busy or unreachable right now. "
    "Try again in a moment, or start from a blank junction."
)
CACHE_TTL_S = 7 * 24 * 3600.0
CACHE_MAX_BYTES = 200 * 1024 * 1024
CACHE_KEY_DECIMALS = 4  # about 11 m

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
CLUSTER_MAX_FROM_SEED_M = 180.0  # adaptive clustering stops growing this far from the seed
ATTACH_OFFSET_MIN_M = 10.0  # a mouth closer than this to the centroid gets no attach_offset_m
ATTACH_OFFSET_MAX_M = 150.0  # Approach.attach_offset_m limit
MAX_ROADS = 12
FLYOVER_BEARING_TOL_DEG = 25.0
SERVICE_MIN_GAP_M = 8.0  # a parallel road this far (laterally) from a flyover-marked road is a service road
SERVICE_MAX_GAP_M = 40.0
JUNCTION_FETCH_MIN_RADIUS_M = 200  # /api/junction fetches at least this far so big junctions are complete
NEARBY_ROADS_RADIUS_M = 200
FALLBACK_MAX_ARMS = 4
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
# Speed limit (km/h) when a way has no usable ``maxspeed`` tag, by highway class (links and other classes: 40).
DEFAULT_SPEED_KMH: dict[str, float] = {"motorway": 100.0, "trunk": 80.0, "primary": 60.0, "secondary": 50.0}
FALLBACK_SPEED_KMH = 40.0
MPH_TO_KMH = 1.609344
MIN_SPEED_KMH = 10.0  # Approach.speed_kmh bounds
MAX_SPEED_KMH = 120.0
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


def _align_first_segment(
    shape: list[tuple[float, float]], bearing: float, origin: tuple[float, float] = (0.0, 0.0)
) -> list[tuple[float, float]]:
    """Re-anchor a curved shape so its first segment runs along ``bearing``.

    Prepends a point SHAPE_ALIGN_M out along ``bearing``; the next simplified point is dropped if it lies
    within SHAPE_ALIGN_MERGE_M of the anchor. If that leaves more than SHAPE_MAX_POINTS points, the interior
    point that deviates least from its neighbours is removed until the limit holds. The anchor and the arm
    end are never removed.
    """
    b = math.radians(bearing)
    anchor = (round(origin[0] + SHAPE_ALIGN_M * math.sin(b), 2), round(origin[1] + SHAPE_ALIGN_M * math.cos(b), 2))
    rest = list(shape)
    if rest and math.dist(rest[0], anchor) <= SHAPE_ALIGN_MERGE_M and len(rest) > 1:
        rest = rest[1:]
    out = [anchor, *rest]
    while len(out) > SHAPE_MAX_POINTS:
        i = min(range(1, len(out) - 1), key=lambda k: _point_line_distance(out[k], out[k - 1], out[k + 1]))
        del out[i]
    return out


def _shape_bearing(shape: list[tuple[float, float]], origin: tuple[float, float] = (0.0, 0.0)) -> float:
    """Bearing (degrees clockwise from north) of the first segment, from the arm's mouth (default: the centre)."""
    x, y = shape[0][0] - origin[0], shape[0][1] - origin[1]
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
        f'  node["highway"="bus_stop"](around:{int(radius_m)},{lat:.6f},{lon:.6f});\n'
        f'  node["public_transport"="platform"](around:{int(radius_m)},{lat:.6f},{lon:.6f});\n'
        f'  way["highway"="service"]["bus"="yes"](around:{int(radius_m)},{lat:.6f},{lon:.6f});\n'
        ");\n"
        "(._;>;);\n"
        "out body;"
    )


class MapServerUnavailable(Exception):
    """Every Overpass server failed (or the overall time budget ran out). The message is user-friendly."""


def overpass_urls() -> list[str]:
    """Servers to try, in order: ``IMVT_OVERPASS_URL`` (comma-separated) or the built-in public list."""
    raw = os.environ.get("IMVT_OVERPASS_URL", "")
    urls = [u.strip() for u in raw.split(",") if u.strip()]
    return urls or list(DEFAULT_OVERPASS_URLS)


OVERPASS_URL = overpass_urls()[0]  # first server at import time; kept for backwards compatibility

_sleep = asyncio.sleep  # indirection so tests can run the backoff without waiting
_monotonic = time.monotonic


class OverpassCache:
    """On-disk cache of Overpass responses.

    One JSON file per query, named from the rounded lat/lon and radius. Entries older than ``ttl_s`` are
    ignored (the age is stored in the file). Reads touch the file's mtime and, after each write, the oldest
    files by mtime are removed until the directory is within ``max_bytes`` (least recently used first).
    """

    def __init__(
        self,
        root: Path,
        ttl_s: float = CACHE_TTL_S,
        max_bytes: int = CACHE_MAX_BYTES,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.root = Path(root)
        self.ttl_s = ttl_s
        self.max_bytes = max_bytes
        self.clock = clock

    @staticmethod
    def key(lat: float, lon: float, radius_m: int) -> str:
        d = CACHE_KEY_DECIMALS
        return f"osm_{round(lat, d):.{d}f}_{round(lon, d):.{d}f}_{int(radius_m)}.json"

    def path(self, lat: float, lon: float, radius_m: int) -> Path:
        return self.root / self.key(lat, lon, radius_m)

    def get(self, lat: float, lon: float, radius_m: int) -> dict | None:
        path = self.path(lat, lon, radius_m)
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
            if self.clock() - float(doc["fetched_at"]) > self.ttl_s:
                path.unlink(missing_ok=True)
                return None
            data = doc["data"]
            os.utime(path)
        except (OSError, ValueError, KeyError, TypeError):
            return None
        return data if isinstance(data, dict) else None

    def put(self, lat: float, lon: float, radius_m: int, data: dict) -> None:
        try:
            self.root.mkdir(parents=True, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=self.root, suffix=".tmp")
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump({"fetched_at": self.clock(), "data": data}, fh, separators=(",", ":"))
            os.replace(tmp, self.path(lat, lon, radius_m))
            self.prune()
        except OSError:
            pass  # a cache that cannot be written is simply skipped

    def prune(self) -> None:
        """Delete least recently used entries until the directory fits ``max_bytes``."""
        entries = []
        for p in self.root.glob("osm_*.json"):
            try:
                st = p.stat()
            except OSError:
                continue
            entries.append((st.st_mtime, st.st_size, p))
        total = sum(size for _, size, _ in entries)
        for _, size, p in sorted(entries, key=lambda e: e[0]):
            if total <= self.max_bytes:
                break
            try:
                p.unlink()
            except OSError:
                continue
            total -= size


def default_cache() -> OverpassCache | None:
    """Cache from ``IMVT_CACHE_DIR`` (default ``~/.cache/imvt``); ``off`` disables it."""
    raw = os.environ.get("IMVT_CACHE_DIR", "").strip()
    if raw.lower() == "off":
        return None
    if raw:
        return OverpassCache(Path(raw).expanduser())
    if os.environ.get("VERCEL"):
        # serverless: only /tmp is writable, and it lasts as long as the warm instance
        return OverpassCache(Path(tempfile.gettempdir()) / "imvt-cache")
    return OverpassCache(Path.home() / ".cache" / "imvt")


def _retryable_status(code: int) -> bool:
    return code == 429 or code >= 500


async def _query_server(
    http: httpx.AsyncClient, url: str, query: str, headers: dict, deadline: float
) -> dict | None:
    """Query one server with retries. Returns the JSON, or None to move on to the next server."""
    for attempt in range(len(BACKOFF_S) + 1):
        remaining = deadline - _monotonic()
        if remaining <= 0:
            return None
        retry = False
        try:
            resp = await http.post(
                url, data={"data": query}, headers=headers, timeout=min(REQUEST_TIMEOUT_S, remaining)
            )
            if resp.status_code == 200:
                data = resp.json()
                if not isinstance(data, dict):
                    return None
                remark = str(data.get("remark", ""))
                if "runtime error" in remark and not data.get("elements"):
                    retry = True  # the server gave up on the query (load or timeout)
                else:
                    return data
            else:
                retry = _retryable_status(resp.status_code)
        except httpx.TimeoutException:
            retry = True
        except (httpx.HTTPError, ValueError):
            return None  # connection failure or a body that is not JSON: another server may do better
        if not retry or attempt >= len(BACKOFF_S):
            return None
        wait = BACKOFF_S[attempt]
        if deadline - _monotonic() <= wait:
            return None
        await _sleep(wait)
    return None


async def fetch_osm(
    lat: float,
    lon: float,
    radius_m: int = 120,
    client: httpx.AsyncClient | None = None,
    cache: OverpassCache | None | bool = True,
    urls: list[str] | None = None,
    overall_timeout_s: float = OVERALL_TIMEOUT_S,
) -> dict:
    """Overpass JSON for the area, from the disk cache or the first server that answers.

    Each server gets up to four tries (waits of 0.5, 1 and 2 s after a 429, a 5xx or a timeout), then the
    next server is tried. The whole fetch is limited to ``overall_timeout_s``. Raises
    :class:`MapServerUnavailable` with a friendly message when nothing answers. ``cache=True`` uses
    :func:`default_cache`, ``False``/``None`` skips the cache, or pass an :class:`OverpassCache`.
    """
    store = default_cache() if cache is True else (cache or None)
    if store is not None:
        hit = store.get(lat, lon, radius_m)
        if hit is not None:
            return hit
    query = overpass_query(lat, lon, radius_m)
    headers = {"User-Agent": f"IMVT/{__version__}"}
    deadline = _monotonic() + overall_timeout_s
    data: dict | None = None
    own = client is None
    http = client if client is not None else httpx.AsyncClient(timeout=REQUEST_TIMEOUT_S, headers=headers)
    try:
        for url in urls or overpass_urls():
            data = await _query_server(http, url, query, headers, deadline)
            if data is not None:
                break
    finally:
        if own:
            await http.aclose()
    if data is None:
        raise MapServerUnavailable(MAP_SERVER_UNAVAILABLE_MSG)
    if store is not None:
        store.put(lat, lon, radius_m, data)
    return data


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


def parse_maxspeed(value: object) -> float | None:
    """A ``maxspeed`` tag in km/h, or None when it has no number (``none``, ``signals``, ``walk``, empty).

    Plain numbers are km/h (``"50"``, ``"50 km/h"``); ``"30 mph"`` is converted (x 1.609344, rounded to a whole
    km/h). Lists such as ``"50;60"`` give the lowest. The result is clamped to 10-120 km/h (``Approach.speed_kmh``).
    """
    if value is None:
        return None
    speeds: list[float] = []
    for part in str(value).split(";"):
        m = re.fullmatch(r"\s*(\d+(?:[.,]\d+)?)\s*(km/h|kmh|kph|mph)?\s*", part.lower())
        if not m:
            continue
        v = float(m.group(1).replace(",", "."))
        if m.group(2) == "mph":
            v *= MPH_TO_KMH
        speeds.append(round(v))
    if not speeds:
        return None
    return float(min(MAX_SPEED_KMH, max(MIN_SPEED_KMH, min(speeds))))


def default_speed_kmh(highway: str) -> float:
    """Class default speed limit: motorway 100, trunk 80, primary 60, secondary 50, everything else 40 km/h."""
    return DEFAULT_SPEED_KMH.get(highway, FALLBACK_SPEED_KMH)


def way_speed_kmh(tags: dict) -> float:
    """Speed limit of a way: ``maxspeed`` (else the lower directional tag), else the class default."""
    tagged = parse_maxspeed(tags.get("maxspeed"))
    if tagged is None:
        both = [v for v in (parse_maxspeed(tags.get("maxspeed:forward")), parse_maxspeed(tags.get("maxspeed:backward")))
                if v is not None]
        tagged = min(both) if both else None
    return tagged if tagged is not None else default_speed_kmh(str(tags.get("highway", "")))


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
    paths: list[list[tuple[float, float]]] = field(default_factory=list)  # local metres, mouth first
    mouth: tuple[float, float] = (0.0, 0.0)  # where the way leaves the cluster, local metres from the centroid
    role: str = "main"
    side: int = 0  # service roads: -1 / +1 for the side of the flyover axis they lie on
    lateral: float | None = None  # signed distance (m) of the arm's far point from the nearest flyover axis
    corridor: int = -1  # index of the flyover corridor the arm runs along, -1 for none
    flyover: bool = False
    speed_kmh: float = FALLBACK_SPEED_KMH  # from the way's maxspeed tag, else the class default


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


def _group_by_bearing(arms: list[_Arm]) -> list[list[_Arm]]:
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
    return groups


def _merge_arms(arms: list[_Arm], centre: tuple[float, float] = (0.0, 0.0)) -> list[_Arm]:
    """Merge ways leaving the cluster in nearly the same direction into one arm.

    Main roads and service roads (and service roads on opposite sides of a flyover axis) never merge.
    """
    groups: list[list[_Arm]] = []
    for key in sorted({(a.role, a.side) for a in arms}):
        groups.extend(_group_by_bearing([a for a in arms if (a.role, a.side) == key]))
    merged = []
    for g in groups:
        best = min(g, key=lambda a: (a.rank, not a.name, a.name))
        named = best.name or next((a.name for a in g if a.name), "")
        bearing = _circular_mean([a.bearing for a in g])
        laterals = [a.lateral for a in g if a.lateral is not None]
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
                mouth=(sum(a.mouth[0] for a in g) / len(g), sum(a.mouth[1] for a in g) / len(g)),
                role=g[0].role,
                side=g[0].side,
                lateral=sum(laterals) / len(laterals) if laterals else None,
                corridor=g[0].corridor,
                speed_kmh=best.speed_kmh,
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
    """Adaptive cluster: grow while candidates keep appearing within 30 m of a member, up to 180 m from the seed."""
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


def _signed_layer(tags: dict) -> int:
    m = re.search(r"-?\d+", str(tags.get("layer", "")))
    return int(m.group()) if m else 0


def _is_grade_separated_way(tags: dict) -> bool:
    """A way tagged ``bridge``, ``tunnel`` (not ``no``) or with ``layer`` other than 0."""
    for key in ("bridge", "tunnel"):
        if str(tags.get(key, "no")).strip().lower() not in ("", "no", "false", "0"):
            return True
    return _signed_layer(tags) != 0


def _nearest_on_polyline(
    pts: list[tuple[float, float]], p: tuple[float, float] = (0.0, 0.0)
) -> tuple[float, tuple[float, float], float]:
    """(distance, nearest point, bearing of that segment) from ``p`` to a polyline in local metres."""
    best = (math.inf, pts[0], 0.0)
    for a, b in zip(pts, pts[1:], strict=False):
        dx, dy = b[0] - a[0], b[1] - a[1]
        seg2 = dx * dx + dy * dy
        t = 0.0 if seg2 == 0 else max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / seg2))
        q = (a[0] + t * dx, a[1] + t * dy)
        d = math.dist(p, q)
        if d < best[0]:
            best = (d, q, math.degrees(math.atan2(dx, dy)) % 360.0)
    return best


@dataclass
class _Corridor:
    """A through road that passes over/under the cluster: a direction and the flyover axis lines (point, bearing)."""

    bearing: float
    lines: list[tuple[tuple[float, float], float]] = field(default_factory=list)


def _lateral(point: tuple[float, float], line: tuple[tuple[float, float], float]) -> float:
    """Signed distance (m) of ``point`` from an axis line; positive to the right of its bearing."""
    (px, py), brg = line
    b = math.radians(brg)
    return (point[0] - px) * math.cos(b) - (point[1] - py) * math.sin(b)


def _parallel(a: float, b: float, tol: float = FLYOVER_BEARING_TOL_DEG) -> bool:
    d = _angle_diff(a, b)
    return min(d, 180.0 - d) <= tol


def _flyover_corridors(net: _Network, cluster: set[int], c_lat: float, c_lon: float) -> list[_Corridor]:
    """Bridge/tunnel/layer ways that cross the cluster without sharing a node with it, grouped by direction."""
    coords = net.coords
    extent = max(haversine_m(c_lat, c_lon, *coords[n]) for n in cluster)
    reach = max(40.0, extent + 15.0)
    corridors: list[_Corridor] = []
    for ids, tags in net.ways:
        if cluster.intersection(ids) or not _is_grade_separated_way(tags):
            continue
        if tags.get("junction") in ("roundabout", "circular"):
            continue
        pts = [_local_xy(*coords[n], c_lat, c_lon) for n in ids]
        dist, point, brg = _nearest_on_polyline(pts)
        if dist > reach:
            continue
        for c in corridors:
            if _parallel(c.bearing, brg):
                c.lines.append((point, brg))
                break
        else:
            corridors.append(_Corridor(bearing=brg, lines=[(point, brg)]))
    return corridors


def _classify_service_arms(raw: list[_Arm], corridors: list[_Corridor]) -> None:
    """Mark parallel roads 8-40 m beside a flyover road as service roads (in place).

    The road must have a main arm (within 8 m of a flyover axis) at the same end; otherwise a wide divided
    road would be mistaken for service roads.
    """
    for arm in raw:
        if arm.target is None:
            continue
        for ci, c in enumerate(corridors):
            if not _parallel(c.bearing, arm.bearing):
                continue
            far = arm.paths[0][-1] if arm.paths and arm.paths[0] else arm.mouth
            lats = [_lateral(far, line) for line in c.lines]
            arm.lateral = min(lats, key=abs)
            arm.corridor = ci
            break
    ends: dict[tuple[int, int], list[_Arm]] = {}
    for arm in raw:
        if arm.corridor >= 0:
            end = 0 if _angle_diff(arm.bearing, corridors[arm.corridor].bearing) <= 90.0 else 1
            ends.setdefault((arm.corridor, end), []).append(arm)
    for group in ends.values():
        if not any(abs(a.lateral or 0.0) < SERVICE_MIN_GAP_M for a in group):
            continue
        for a in group:
            gap = abs(a.lateral or 0.0)
            if SERVICE_MIN_GAP_M <= gap <= SERVICE_MAX_GAP_M:
                a.role = "service"
                a.side = 1 if (a.lateral or 0.0) > 0 else -1


def _limit_arms(arms: list[_Arm], limit: int = MAX_ROADS) -> list[_Arm]:
    """Keep at most ``limit`` roads: drop the least important by highway class (then fewer lanes, service first)."""
    if len(arms) <= limit:
        return arms
    ranked = sorted(arms, key=lambda a: (a.rank, a.role == "service", -(a.inbound + a.outbound)))
    keep = {id(a) for a in ranked[:limit]}
    return [a for a in arms if id(a) in keep]


def _service_parents(arms: list[_Arm]) -> list[int | None]:
    """For each arm, the index of the main road a service road runs beside (None for main roads)."""
    out: list[int | None] = []
    mains = [i for i, a in enumerate(arms) if a.role == "main"]
    for a in arms:
        if a.role != "service":
            out.append(None)
            continue
        near = [i for i in mains if _angle_diff(arms[i].bearing, a.bearing) <= FLYOVER_BEARING_TOL_DEG]
        out.append(min(near, key=lambda i: _angle_diff(arms[i].bearing, a.bearing)) if near else None)
    return out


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
                mouth = _local_xy(o_lat, o_lon, c_lat, c_lon)
                if math.hypot(*mouth) <= ATTACH_OFFSET_MIN_M:
                    path = [(0.0, 0.0)] + [_local_xy(la, lo, c_lat, c_lon) for la, lo in reach_pts]
                else:
                    path = [mouth] + [_local_xy(la, lo, c_lat, c_lon) for la, lo in reach_pts[1:]]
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
                        mouth=mouth,
                        speed_kmh=way_speed_kmh(tags),
                    )
                )

    corridors = _flyover_corridors(net, cluster, c_lat, c_lon)
    if corridors:
        _classify_service_arms(raw, corridors)
    arms = _limit_arms(_merge_arms(raw, (c_lat, c_lon)))
    if len(arms) < 3:
        raise LookupError("no junction found near this location")
    for arm in arms:
        arm.flyover = arm.role == "main" and any(_parallel(c.bearing, arm.bearing) for c in corridors)
    parents = _service_parents(arms)
    ids = _unique_ids([a.bearing for a in arms])

    approaches = []
    for idx, (arm, aid) in enumerate(zip(arms, ids, strict=True)):
        mouth = arm.mouth
        offset = (0.0, 0.0)
        if math.hypot(*mouth) > ATTACH_OFFSET_MIN_M:
            scale = min(1.0, ATTACH_OFFSET_MAX_M / math.hypot(*mouth))
            mouth = (mouth[0] * scale, mouth[1] * scale)
            offset = (round(mouth[0], 1), round(mouth[1], 1))
            mouth = offset
        shape = _arm_shape(arm.paths)
        bearing = arm.bearing
        if shape:
            # the first segment must run along bearing_deg (turn assignment uses it); a curve that
            # disagrees by more than the tolerance is re-anchored 15 m out on the arm bearing
            if _angle_diff(_shape_bearing(shape, mouth), arm.bearing) > SHAPE_BEARING_TOL_DEG:
                shape = _align_first_segment(shape, arm.bearing, mouth)
            bearing = _shape_bearing(shape, mouth)
        parent = parents[idx]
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
                attach_offset_m=offset,
                role="service" if arm.role == "service" and parent is not None else "main",
                service_of=ids[parent] if parent is not None else None,
                flyover=arm.flyover,
                speed_kmh=arm.speed_kmh,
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
        junction_name=_junction_name([a for a in arms if a.role == "main"] or arms),
        lane_vph=lane_vph,
        control_type="signal" if has_signals else "uncontrolled",
    )
    _apply_flyover_movements(sc)
    # explicit parallel groups, chosen once here: roads within 12 degrees of each other (split carriageways that were
    # not merged, parallel roads) and service roads with their main road
    sc = assign_legacy_groups(sc)
    if ring_nodes:
        radius = sum(haversine_m(c_lat, c_lon, *coords[n]) for n in ring_nodes) / len(ring_nodes)
        control = Control(type="roundabout", inscribed_diameter_m=min(200.0, max(10.0, round(2 * radius, 1))))
        if ring_lanes is not None:
            control.circulating_lanes = min(4, max(1, ring_lanes))
        sc = sc.model_copy(update={"control": control})
    return sc


def _apply_flyover_movements(sc: Scenario) -> None:
    """Keep movements in step with ``Approach.flyover``: the through movement is grade-separated, and when a
    service road runs beside the flyover road its at-grade left and right turns are disallowed (the service road
    carries them)."""
    with_service = {a.service_of for a in sc.approaches if a.role == "service" and a.service_of}
    flyovers = {a.id for a in sc.approaches if a.flyover}
    for m in sc.movements:
        if m.from_approach not in flyovers:
            continue
        if m.turn == "through":
            m.grade_separated = True
        elif m.from_approach in with_service:
            m.allowed = False
            m.volume_vph = 0.0


def extract_junction(osm: dict, lat: float, lon: float) -> Scenario:
    """Build a Scenario from Overpass JSON for the junction nearest ``(lat, lon)``.

    Raises ``LookupError`` if no node with three or more drivable arms exists
    or the nearest one is more than 80 m from the point.

    Candidates within 30 m of any cluster member form one junction; the cluster keeps growing while new
    candidates appear, up to 180 m from the nearest candidate (the "seed"), so interchanges with service roads
    are one junction. Arm bearing is the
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

    Big junctions: an arm whose mouth is more than 10 m from the centroid gets ``attach_offset_m`` (the shape
    stays in centre-relative metres and starts after the mouth). A way tagged ``bridge``, ``tunnel`` or a
    ``layer`` other than 0 that crosses the cluster without sharing a node sets ``flyover`` on the main arms
    whose bearing matches it (25 degrees); the through movement of those arms is marked grade-separated. A road
    8-40 m to the side of a flyover road, running parallel to it, becomes ``role="service"`` with ``service_of``
    (when the flyover road has a service road, its at-grade left and right movements are disallowed). At most
    12 roads are kept, dropping the least important highway classes first.

    Known limitations: roundabout ring ways are not turned into arms (only
    their spokes are); ``highway=service`` ways are ignored (parallel roads of a drivable class are what
    becomes a service road); turn lanes, restrictions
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
    sc = _build_junction(net, _grow_cluster(net, nearest))
    stops = bus_stops(osm, sc)
    if stops:
        sc = sc.model_copy(update={"objects": stops})
    return sc


# --------------------------------------------------------------------------- bus stops
BUS_STOP_MAX_OFFSET_M = 15.0  # a stop further than this from an arm's centreline is not on that arm
BUS_BAY_SERVICE_GAP_M = 15.0  # a bus=yes service way this close and parallel to the road marks a bay
BUS_BAY_PARALLEL_DEG = 25.0
BUS_STOP_DEDUPE_M = 12.0  # a bus_stop node and its platform node beside each other are one stop
BUS_STOP_LIMIT = 40


def _arm_polyline(a: Approach) -> list[tuple[float, float]]:
    """Centreline of an arm in local metres from its mouth outwards (joining point first)."""
    start = (float(a.attach_offset_m[0]), float(a.attach_offset_m[1]))
    if a.shape:
        return [start] + [(float(x), float(y)) for x, y in a.shape]
    b = math.radians(a.bearing_deg)
    return [start, (start[0] + a.length_m * math.sin(b), start[1] + a.length_m * math.cos(b))]


def _project(p: tuple[float, float], pts: list[tuple[float, float]]) -> tuple[float, float, float, tuple[float, float]]:
    """Nearest point of a polyline to ``p``: (distance, arc length from the first point, lateral, unit tangent).

    ``lateral`` is positive on the left of the polyline's direction of travel *towards* its first point
    (the junction), which is the entry side in left-hand traffic.
    """
    best: tuple[float, float, float, tuple[float, float]] | None = None
    acc = 0.0
    for a, b in zip(pts, pts[1:], strict=False):
        dx, dy = b[0] - a[0], b[1] - a[1]
        seg = math.hypot(dx, dy)
        if seg < 1e-9:
            continue
        t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (seg * seg)))
        q = (a[0] + dx * t, a[1] + dy * t)
        dist = math.dist(p, q)
        if best is None or dist < best[0]:
            tx, ty = dx / seg, dy / seg  # outward
            # left of the inbound direction (-t) is (t_y, -t_x)
            lateral = (p[0] - q[0]) * ty - (p[1] - q[1]) * tx
            best = (dist, acc + t * seg, lateral, (tx, ty))
        acc += seg
    if best is None:
        return (math.inf, 0.0, 0.0, (0.0, 1.0))
    return best


def bus_stops(osm: dict, sc: Scenario) -> list[Placement]:
    """``bus_stop`` objects for the OSM bus stops near the junction's arms.

    ``highway=bus_stop`` and ``public_transport=platform`` nodes within 15 m of an arm's centreline and within
    the arm's length become stops on the nearest arm. The side follows the travel direction: left of the
    inbound direction (left-hand traffic) is the entry carriageway, the other side the exit. Stops are
    kerbside unless the node carries a ``bus_bay`` tag or a ``highway=service`` + ``bus=yes`` way runs
    parallel within 15 m (then ``stop_kind="bay"``). A stop beside another on the same arm and side
    (within 12 m) is dropped; at most 40 are returned.
    """
    if sc.lat is None or sc.lon is None:
        return []
    elements = osm.get("elements", []) if isinstance(osm, dict) else []
    coords = {
        el["id"]: _local_xy(float(el["lat"]), float(el["lon"]), sc.lat, sc.lon)
        for el in elements
        if el.get("type") == "node" and "lat" in el and "lon" in el
    }
    service_ways = [
        [coords[n] for n in el.get("nodes", []) if n in coords]
        for el in elements
        if el.get("type") == "way"
        and (el.get("tags") or {}).get("highway") == "service"
        and (el.get("tags") or {}).get("bus") == "yes"
    ]
    polylines = {a.id: _arm_polyline(a) for a in sc.approaches}
    found: list[tuple[str, str, float, str, int]] = []
    for el in sorted((e for e in elements if e.get("type") == "node"), key=lambda e: e["id"]):
        tags = el.get("tags") or {}
        if tags.get("highway") != "bus_stop" and tags.get("public_transport") != "platform":
            continue
        p = coords[el["id"]]
        best = None
        for a in sc.approaches:
            dist, s, lateral, tan = _project(p, polylines[a.id])
            if dist > BUS_STOP_MAX_OFFSET_M or s > _polyline_length(polylines[a.id]) + 1e-6:
                continue
            if best is None or dist < best[0]:
                best = (dist, a, s, lateral, tan)
        if best is None:
            continue
        _dist, arm, s, lateral, tan = best
        side = "entry" if lateral > 0 else "exit"
        if side == "entry" and arm.lanes == 0:
            side = "exit"
        elif side == "exit" and arm.exit_lanes == 0:
            side = "entry"
        bay = tags.get("bus_bay") not in (None, "no") or any(
            _parallel_service(p, w, tan) for w in service_ways
        )
        found.append((arm.id, side, s, "bay" if bay else "kerbside", el["id"]))
    out: list[Placement] = []
    for road, side, s, kind, _nid in sorted(found, key=lambda t: (t[0], t[1], t[2], t[4])):
        if any(o.road == road and o.side == side and abs(o.s_m - s) < BUS_STOP_DEDUPE_M for o in out):
            continue
        out.append(
            Placement(
                id=f"bus_stop_{len(out) + 1}", type="bus_stop", road=road, side=side,  # type: ignore[arg-type]
                s_m=round(min(2000.0, max(0.0, s)), 1), stop_kind=kind,  # type: ignore[arg-type]
            )
        )
        if len(out) >= BUS_STOP_LIMIT:
            break
    return out


def _parallel_service(p: tuple[float, float], way: list[tuple[float, float]], tan: tuple[float, float]) -> bool:
    """True if a polyline passes within the bay gap of ``p`` running parallel to the road tangent ``tan``."""
    heading = math.degrees(math.atan2(tan[0], tan[1]))
    for a, b in zip(way, way[1:], strict=False):
        dx, dy = b[0] - a[0], b[1] - a[1]
        seg = math.hypot(dx, dy)
        if seg < 1e-9:
            continue
        t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (seg * seg)))
        if math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t)) > BUS_BAY_SERVICE_GAP_M:
            continue
        bearing = math.degrees(math.atan2(dx, dy))
        diff = abs(bearing - heading) % 180.0
        if min(diff, 180.0 - diff) <= BUS_BAY_PARALLEL_DEG:
            return True
    return False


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


# --------------------------------------------------------------------------- neighbouring junctions (v0.8 networks)
NEARBY_RADIUS_M = 400.0  # longest road chain followed from a junction to the next one
NEARBY_MAX = 3  # junctions added around the found one (a 2x2 grid has 3)
NEARBY_MAX_JUNCTIONS = 4
NEARBY_ARM_MATCH_DEG = 40.0  # a chain leaves/enters along the arm whose bearing is this close
NEARBY_FETCH_PAD_M = 250  # extra fetch radius beyond the chain length (second-ring junctions, clusters)
NEARBY_MIN_ARM_M = 40.0  # Approach.length_m lower bound


@dataclass
class NearbyLink:
    """A suggested link between two junctions of a :class:`NearbyResult` (indices into ``junctions``)."""

    a_index: int
    a_arm: str
    b_index: int
    b_arm: str
    length_m: float  # centre to centre along the road
    a_length_m: float
    b_length_m: float
    meeting_point: tuple[float, float]  # (lat, lon), halfway along the road
    path: list[tuple[float, float]]  # (lat, lon) from junction a's centre to junction b's centre


@dataclass
class NearbyResult:
    junctions: list[Scenario]  # [0] is the found junction
    links: list[NearbyLink]


@dataclass
class _Chain:
    target: int  # candidate node reached
    nodes: list[int]  # from the cluster node to the target
    dist_m: float
    dep_bearing: float
    arr_bearing: float


def _point_along(pts: list[tuple[float, float]], reach: float) -> tuple[float, float]:
    """The point ``reach`` metres along a polyline of (lat, lon) (its last point when shorter)."""
    cum = 0.0
    for p, q in zip(pts, pts[1:], strict=False):
        seg = haversine_m(*p, *q)
        if seg > 0 and cum + seg >= reach:
            t = (reach - cum) / seg
            return (p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]))
        cum += seg
    return pts[-1]


def _chains_from(net: _Network, adj: dict[int, list[int]], cluster: set[int], radius_m: float) -> list[_Chain]:
    """Road chains from the cluster out to the next candidate junction within ``radius_m`` (arc length)."""
    coords = net.coords
    found: dict[int, _Chain] = {}
    for n0 in sorted(cluster):
        for nb in adj.get(n0, []):
            if nb in cluster:
                continue
            nodes, dist, prev, cur = [n0, nb], haversine_m(*coords[n0], *coords[nb]), n0, nb
            ok = False
            while dist <= radius_m:
                if cur in cluster:
                    break
                if cur in net.candidates:
                    ok = True
                    break
                nxt = [x for x in adj.get(cur, []) if x != prev]
                if len(nxt) != 1 or nxt[0] in nodes:
                    break
                prev, cur = cur, nxt[0]
                nodes.append(cur)
                dist += haversine_m(*coords[prev], *coords[cur])
            if not ok or dist > radius_m:
                continue
            pts = [coords[n] for n in nodes]
            dep = bearing_deg(*pts[0], *_point_along(pts, ARM_REACH_M))
            rev = pts[::-1]
            arr = bearing_deg(*rev[0], *_point_along(rev, ARM_REACH_M))
            old = found.get(cur)
            if old is None or dist < old.dist_m:
                found[cur] = _Chain(cur, nodes, dist, dep, arr)
    return sorted(found.values(), key=lambda c: (c.dist_m, c.target))


def _arm_for_bearing(sc: Scenario, bearing: float, used: set[str]) -> str | None:
    best: tuple[float, str] | None = None
    for a in sc.approaches:
        if a.id in used or a.role != "main":
            continue
        d = _angle_diff(a.bearing_deg, bearing)
        if d <= NEARBY_ARM_MATCH_DEG and (best is None or d < best[0]):
            best = (d, a.id)
    return best[1] if best else None


def nearby_junctions(
    osm: dict, lat: float, lon: float, radius_m: float = NEARBY_RADIUS_M, limit: int = NEARBY_MAX
) -> NearbyResult:
    """The junction nearest the point plus up to ``limit`` adjacent ones reached along its arms.

    Each arm's way chain is followed (through nodes with only two neighbours) up to ``radius_m`` metres to the next
    candidate junction. Neighbours are taken nearest first, one per arm. If there is room (at most 4 junctions in
    total), a junction adjacent to two members is added to close a 2x2 grid, and links are suggested between any
    adjacent members. A link joins the arms facing each other (bearing within 40 degrees of the road's direction at
    that end); its length is the road distance between the two junction centres, split evenly between the arms (each
    at least 40 m), and the meeting point is halfway along the road.

    Raises ``LookupError`` like :func:`extract_junction` when there is no junction at the point.
    """
    net = _parse_network(osm)
    if not net.candidates:
        raise LookupError("no junction found near this location")
    nearest = min(net.candidates, key=lambda n: (haversine_m(lat, lon, *net.coords[n]), n))
    if haversine_m(lat, lon, *net.coords[nearest]) > MAX_SELECT_DISTANCE_M:
        raise LookupError("no junction within 80 m of the point")
    adj: dict[int, list[int]] = {}
    for ids, _ in net.ways:
        for a, b in zip(ids, ids[1:], strict=False):
            if a != b:
                adj.setdefault(a, [])
                adj.setdefault(b, [])
                if b not in adj[a]:
                    adj[a].append(b)
                if a not in adj[b]:
                    adj[b].append(a)
    limit = max(0, min(limit, NEARBY_MAX_JUNCTIONS - 1))

    clusters: list[set[int]] = [_grow_cluster(net, nearest)]
    scenarios: list[Scenario] = [_build_junction(net, clusters[0])]
    stops = bus_stops(osm, scenarios[0])
    if stops:
        scenarios[0] = scenarios[0].model_copy(update={"objects": stops})
    chain_cache: dict[int, list[_Chain]] = {}

    def chains(i: int) -> list[_Chain]:
        if i not in chain_cache:
            chain_cache[i] = _chains_from(net, adj, clusters[i], radius_m)
        return chain_cache[i]

    def index_of(target: int) -> int | None:
        return next((i for i, c in enumerate(clusters) if target in c), None)

    def add(target: int) -> int | None:
        cl = _grow_cluster(net, target)
        if cl & set().union(*clusters):
            return None
        try:
            sc = _build_junction(net, cl)
        except LookupError:
            return None
        clusters.append(cl)
        scenarios.append(sc)
        return len(scenarios) - 1

    # ring 1: one neighbour per arm of the found junction, nearest first
    used_arms: dict[int, set[str]] = {0: set()}
    for ch in chains(0):
        if len(scenarios) - 1 >= limit:
            break
        arm = _arm_for_bearing(scenarios[0], ch.dep_bearing, used_arms[0])
        if arm is None:
            continue
        idx = index_of(ch.target)
        if idx is None:
            idx = add(ch.target)
        if idx is None:
            continue
        used_arms[0].add(arm)
    # closing junctions: adjacent to two members of the set (completes a 2x2 grid)
    if len(scenarios) < NEARBY_MAX_JUNCTIONS and len(scenarios) > 2:
        reach: dict[int, int] = {}
        for i in range(1, len(scenarios)):
            for ch in chains(i):
                if index_of(ch.target) is None:
                    reach[ch.target] = reach.get(ch.target, 0) + 1
        closers = sorted((t for t, n in reach.items() if n >= 2), key=lambda t: (-reach[t], t))
        if closers:
            add(closers[0])

    # links between every adjacent pair with free arms (centre first)
    used_arms = {}
    links: list[NearbyLink] = []
    made: set[tuple[int, int]] = set()
    seen_pairs: list[tuple[int, _Chain, int, str, str]] = []
    for i in range(len(scenarios)):
        for ch in chains(i):
            j = index_of(ch.target)
            if j is None or j == i or (min(i, j), max(i, j)) in made:
                continue
            a_arm = _arm_for_bearing(scenarios[i], ch.dep_bearing, used_arms.setdefault(i, set()))
            b_arm = _arm_for_bearing(scenarios[j], ch.arr_bearing, used_arms.setdefault(j, set()))
            if a_arm is None or b_arm is None:
                continue
            used_arms[i].add(a_arm)
            used_arms[j].add(b_arm)
            made.add((min(i, j), max(i, j)))
            seen_pairs.append((i, ch, j, a_arm, b_arm))
    for i, ch, j, a_arm, b_arm in seen_pairs:
        ca = (scenarios[i].lat or 0.0, scenarios[i].lon or 0.0)
        cb = (scenarios[j].lat or 0.0, scenarios[j].lon or 0.0)
        path = [ca, *[net.coords[n] for n in ch.nodes], cb]
        total = sum(haversine_m(*p, *q) for p, q in zip(path, path[1:], strict=False))
        half = min(2000.0, max(NEARBY_MIN_ARM_M, total / 2.0))
        mid = _point_along(path, total / 2.0)
        links.append(
            NearbyLink(
                a_index=i,
                a_arm=a_arm,
                b_index=j,
                b_arm=b_arm,
                length_m=round(total, 1),
                a_length_m=round(half, 1),
                b_length_m=round(half, 1),
                meeting_point=(round(mid[0], 7), round(mid[1], 7)),
                path=[(round(p[0], 7), round(p[1], 7)) for p in path],
            )
        )
    # arms of linked roads take the half-length so link length = a + b
    out = [s.model_copy(deep=True) for s in scenarios]
    for link in links:
        for idx, arm, length in (
            (link.a_index, link.a_arm, link.a_length_m),
            (link.b_index, link.b_arm, link.b_length_m),
        ):
            for a in out[idx].approaches:
                if a.id == arm:
                    a.length_m = length
    return NearbyResult(junctions=out, links=links)


def _way_points(net: _Network, ids: list[int]) -> list[tuple[float, float]]:
    return [net.coords[n] for n in ids]


def nearby_roads(osm: dict, lat: float, lon: float, radius_m: float = NEARBY_ROADS_RADIUS_M) -> dict:
    """Drivable ways within ``radius_m`` of the point as a GeoJSON FeatureCollection of LineStrings.

    Properties: ``id``, ``name``, ``highway`` class, ``oneway`` (bool), ``bridge``, ``tunnel`` (bool flags) and
    ``layer`` (int) and ``maxspeed_kmh`` (the ``maxspeed`` tag or the class default). Coordinates are ``[lon, lat]``.
    """
    net = _parse_network(osm)
    features = []
    for ids, tags in net.ways:
        pts = [_local_xy(*net.coords[n], lat, lon) for n in ids]
        if _nearest_on_polyline(pts)[0] > radius_m:
            continue
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "name": str(tags.get("name") or tags.get("ref") or ""),
                    "highway": tags["highway"],
                    "oneway": _oneway(tags) != 0,
                    "bridge": str(tags.get("bridge", "no")).lower() not in ("", "no", "false", "0"),
                    "tunnel": str(tags.get("tunnel", "no")).lower() not in ("", "no", "false", "0"),
                    "layer": _signed_layer(tags),
                    "maxspeed_kmh": way_speed_kmh(tags),
                },
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[round(lo, 7), round(la, 7)] for la, lo in _way_points(net, ids)],
                },
            }
        )
    return {"type": "FeatureCollection", "features": features}


def fallback_scenario(osm: dict, lat: float, lon: float) -> Scenario:
    """A template junction at the pin for when none was found.

    Roads follow the bearings of the nearest drivable ways (up to 4 arms: two distinct directions, both
    ways along each), with their names, lane counts and class-based estimated volumes. With no drivable way
    nearby it is the blank 4-arm template at the pin.
    """
    net = _parse_network(osm)
    scored = []
    for ids, tags in net.ways:
        pts = [_local_xy(*net.coords[n], lat, lon) for n in ids]
        dist, _, brg = _nearest_on_polyline(pts)
        scored.append((dist, ids, tags, brg))
    scored.sort(key=lambda t: t[0])
    axes: list[tuple[float, dict]] = []
    for dist, _, tags, brg in scored:
        if dist > MAX_SELECT_DISTANCE_M * 2 or len(axes) >= FALLBACK_MAX_ARMS // 2:
            break
        if all(not _parallel(a, brg) for a, _ in axes):
            axes.append((brg % 180.0, tags))
    if not axes:
        sc = blank_junction(4)
        return sc.model_copy(update={"lat": lat, "lon": lon})
    bearings: list[float] = []
    arm_tags: list[dict] = []
    for brg, tags in axes:
        for b in (brg, (brg + 180.0) % 360.0):
            bearings.append(round(b, 1) % 360.0)
            arm_tags.append(tags)
    order = sorted(range(len(bearings)), key=lambda i: bearings[i])
    bearings = [bearings[i] for i in order]
    arm_tags = [arm_tags[i] for i in order]
    approaches = []
    for aid, b, tags in zip(_unique_ids(bearings), bearings, arm_tags, strict=True):
        fwd, bwd = _directional_lanes(tags, 0)
        lanes = max(1, min(8, max(fwd, bwd)))
        name = str(tags.get("name") or tags.get("ref") or "")
        approaches.append(Approach(id=aid, name=name, bearing_deg=b, lanes=lanes, exit_lanes=lanes))
    lane_vph = {ap.id: _lane_vph(t["highway"]) for ap, t in zip(approaches, arm_tags, strict=True)}
    names = []
    for ap in approaches:
        if ap.name and ap.name not in names:
            names.append(ap.name)
    return default_scenario(approaches, lat=lat, lon=lon, junction_name=" × ".join(names[:2]), lane_vph=lane_vph)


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


# --------------------------------------------------------------------------- v0.11 roundabout


FIT_ROUNDABOUT_RADIUS_M = 150.0  # a ring whose circle is this close to the point counts as "near"
FIT_ROUNDABOUT_FETCH_M = 260  # fetch radius: the point + the search radius + the ring's own size
RING_LANE_WIDTH_M = 3.5  # IMVT's circulating lane width (geom.js: rInner = rOuter - lanes * 3.5)
_RING_JUNCTIONS = ("roundabout", "circular")


def _fit_circle(pts: list[tuple[float, float]]) -> tuple[float, float, float, float] | None:
    """Least-squares circle through ``pts`` (algebraic / Kasa fit): ``(cx, cy, radius, rms_residual)`` or None."""
    n = len(pts)
    if n < 3:
        return None
    mx = sum(p[0] for p in pts) / n
    my = sum(p[1] for p in pts) / n
    suu = suv = svv = suuu = svvv = suvv = svuu = 0.0
    for x, y in pts:
        u, v = x - mx, y - my
        suu += u * u
        suv += u * v
        svv += v * v
        suuu += u**3
        svvv += v**3
        suvv += u * v * v
        svuu += v * u * u
    det = suu * svv - suv * suv
    if abs(det) < 1e-9:
        return None
    rhs_u = 0.5 * (suuu + suvv)
    rhs_v = 0.5 * (svvv + svuu)
    uc = (rhs_u * svv - rhs_v * suv) / det
    vc = (suu * rhs_v - suv * rhs_u) / det
    r = math.sqrt(max(0.0, uc * uc + vc * vc + (suu + svv) / n))
    cx, cy = mx + uc, my + vc
    rms = math.sqrt(sum((math.hypot(x - cx, y - cy) - r) ** 2 for x, y in pts) / n)
    return cx, cy, r, rms


def _ring_groups(rings: list[tuple[int, list[int], dict]]) -> list[list[tuple[int, list[int], dict]]]:
    """Group roundabout ways that share nodes (a ring split into several ways is one ring)."""
    parent = list(range(len(rings)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    owner: dict[int, int] = {}
    for i, (_, nodes, _) in enumerate(rings):
        for n in nodes:
            if n in owner:
                parent[find(i)] = find(owner[n])
            else:
                owner[n] = i
    groups: dict[int, list[tuple[int, list[int], dict]]] = {}
    for i, r in enumerate(rings):
        groups.setdefault(find(i), []).append(r)
    return list(groups.values())


def _segment_min_distance(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Distance from the origin to the segment ab."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    l2 = dx * dx + dy * dy
    t = 0.0 if l2 < 1e-12 else max(0.0, min(1.0, -(a[0] * dx + a[1] * dy) / l2))
    return math.hypot(a[0] + dx * t, a[1] + dy * t)


def _is_over_way(tags: dict) -> bool:
    """A bridge (``bridge`` not no) or a way on ``layer`` >= 1: a flyover candidate."""
    if str(tags.get("bridge", "no")).strip().lower() not in ("", "no", "false", "0"):
        return True
    return _signed_layer(tags) >= 1


def fit_roundabout(osm: dict, lat: float, lon: float, radius_m: float = FIT_ROUNDABOUT_RADIUS_M) -> dict:
    """Fit a circle to the nearest ``junction=roundabout|circular`` ring within ``radius_m`` of the point.

    The ring's nodes (a ring split over several ways is joined through shared nodes) are fitted by least squares.
    OpenStreetMap draws the ring along the middle of the circulating carriageway, while IMVT's
    ``inscribed_diameter_m`` is the outer edge of the circulating carriageway, so half the carriageway width is
    added: ``diameter = 2 * (fitted radius + lanes * 3.5 / 2)`` with ``lanes`` from the ways' ``lanes`` tag
    (default 1, at most 4), clamped to the model's 10-200 m. A ring tagged ``junction=circular`` is treated alike.

    Returns ``{"found": False}`` when there is no ring, else ``found``, ``lat``, ``lon`` (centre), ``diameter_m``
    (outer edge, clamped), ``fitted_radius_m`` (OSM line), ``lanes`` (the tag, default 1), ``rms_m`` (fit
    residual), ``ways`` (way ids), and ``bridge_detected`` + ``bridge_ways``: highway ways that are bridges or on
    ``layer`` >= 1 and cross or overlap the ring area (never applied automatically; the UI only warns).
    """
    net = _parse_network(osm)
    elements = osm.get("elements", []) if isinstance(osm, dict) else []
    coords = net.coords if net.coords else {}
    if not coords:
        for el in elements:
            if el.get("type") == "node" and "lat" in el and "lon" in el:
                coords[el["id"]] = (float(el["lat"]), float(el["lon"]))
    rings: list[tuple[int, list[int], dict]] = []
    others: list[tuple[int, list[int], dict]] = []
    for el in elements:
        if el.get("type") != "way":
            continue
        tags = el.get("tags") or {}
        ids = [n for n in el.get("nodes", []) if n in coords]
        if len(ids) < 2:
            continue
        if str(tags.get("junction", "")).lower() in _RING_JUNCTIONS and tags.get("highway"):
            rings.append((el.get("id", 0), ids, tags))
        elif tags.get("highway") in DRIVABLE:
            others.append((el.get("id", 0), ids, tags))
    best: dict | None = None
    for group in _ring_groups(rings):
        node_ids = list(dict.fromkeys(n for _, ids, _ in group for n in ids))
        pts = [_local_xy(*coords[n], lat, lon) for n in node_ids]
        fit = _fit_circle(pts)
        if fit is None:
            continue
        cx, cy, r, rms = fit
        if r < 2.0 or r > 150.0 or rms > max(1.0, 0.2 * r):
            continue  # not a circle (a long curved road tagged by mistake)
        near = math.hypot(cx, cy)
        near = max(0.0, near - r) if near > r else 0.0  # distance from the point to the ring's area
        if near > radius_m:
            continue
        if best is None or near < best["near"]:
            best = {"near": near, "group": group, "fit": fit}
    if best is None:
        return {"found": False}
    cx, cy, r, rms = best["fit"]
    group = best["group"]
    lanes = 1
    for _, _, tags in group:
        m = re.search(r"\d+", str(tags.get("lanes", "")))
        if m:
            lanes = max(lanes, min(4, int(m.group())))
    r_outer = r + lanes * RING_LANE_WIDTH_M / 2
    diameter = min(200.0, max(10.0, 2 * r_outer))
    ring_ids = {i for i, _, _ in group}
    bridges: list[int] = []
    for wid, ids, tags in others:
        if wid in ring_ids or not _is_over_way(tags):
            continue
        pts = [(x - cx, y - cy) for x, y in (_local_xy(*coords[n], lat, lon) for n in ids)]
        if any(_segment_min_distance(pts[i], pts[i + 1]) < r_outer for i in range(len(pts) - 1)):
            bridges.append(wid)
    clat = lat + cy / _M_PER_DEG_LAT
    clon = lon + cx / (_M_PER_DEG_LAT * math.cos(math.radians(lat)))
    return {
        "found": True,
        "lat": round(clat, 7),
        "lon": round(clon, 7),
        "diameter_m": round(diameter, 1),
        "fitted_radius_m": round(r, 2),
        "lanes": lanes,
        "rms_m": round(rms, 2),
        "ways": sorted(ring_ids),
        "bridge_detected": bool(bridges),
        "bridge_ways": sorted(bridges),
    }
