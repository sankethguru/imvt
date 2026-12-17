"""FastAPI application for IMVT.

Endpoints are documented in SPEC.md (``imvt.api`` section). Dependencies are
referenced as module attributes (``osm.fetch_osm``, ``engine_pkg.evaluate``,
``sumo.is_available``...) so tests can monkeypatch them.
"""

import os
import re
import subprocess
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import asdict
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from imvt import __version__, greenwave, linkparse, osm
from imvt import engine as engine_pkg
from imvt import network as network_pkg
from imvt.engine import sumo
from imvt.models import (
    MAX_NETWORK_JUNCTIONS,
    Comparison,
    LatLon,
    Network,
    NetworkComparison,
    NetworkResults,
    Results,
    Scenario,
)

WEB_DIR = Path(__file__).resolve().parent / "web"
JUNCTION_CACHE_TTL_S = 600.0
_SUMO_VERSION_RE = re.compile(r"Version\s+(\S+)", re.IGNORECASE)


@lru_cache(maxsize=1)
def _read_sumo_version(binary: str) -> str | None:
    """Run ``<binary> --version`` once and pull out the version number (cached per process)."""
    try:
        proc = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=10, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    match = _SUMO_VERSION_RE.search(proc.stdout or "")
    return match.group(1) if match else None


def sumo_version() -> str | None:
    """SUMO version string, or None when SUMO is not installed or its version cannot be read."""
    if not sumo.is_available():
        return None
    binary = sumo._find_binary("sumo")
    return _read_sumo_version(binary) if binary else None
JUNCTION_CACHE_MAX_ENTRIES = 256
DEFAULT_IMAGERY_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
TEMPLATE_ARMS = (3, 4, 5)
JUNCTION_OPTIONS_LIMIT = osm.JUNCTION_OPTIONS_LIMIT
MAX_APPROACHES = 12
MAX_MOVEMENTS = 48
MAX_OBJECTS = 40
MAX_MOVEMENT_VPH = 30000.0  # per movement: a 6-lane motorway carries about 12,000 veh/h per direction
ENGINE_NAMES = Literal["analytic", "sumo"]

_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)

_PLACEHOLDER_HTML = """<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>IMVT</title></head>
<body>
<h1>IMVT</h1>
<p>Infrastructure Modeller for Vehicular Traffic. The web frontend is not installed.</p>
<p>API: <a href="/api/health">/api/health</a></p>
</body>
</html>
"""


class LocateBody(BaseModel):
    text: str = Field(min_length=1, max_length=4000, description="Coordinates or a map link, possibly short")


class EvaluateBody(BaseModel):
    scenario: Scenario
    engine: ENGINE_NAMES = "analytic"


class CompareBody(BaseModel):
    baseline: Scenario
    proposed: Scenario
    engine: ENGINE_NAMES = "analytic"


class NetworkEvaluateBody(BaseModel):
    network: Network
    engine: ENGINE_NAMES = "analytic"


class NetworkCompareBody(BaseModel):
    baseline: Network
    proposed: Network
    engine: ENGINE_NAMES = "analytic"


class NetworkBody(BaseModel):
    network: Network


class LinkVolume(BaseModel):
    id: str
    length_m: float
    volume_ab_vph: float
    volume_ba_vph: float


class NetworkSolveResponse(BaseModel):
    network: Network = Field(description="the network with every movement volume derived from inflows and turns")
    links: list[LinkVolume]
    boundary_in_vph: float
    boundary_out_vph: float
    converged: bool
    iterations: int
    warnings: list[str] = Field(default_factory=list)


class GreenWaveResponse(BaseModel):
    network: Network = Field(description="the network with offsets and greens applied and green_wave.enabled set")
    cycle_s: float
    offsets_s: dict[str, float]
    greens_s: dict[str, list[float]]
    distances_m: dict[str, float]
    travel_s: dict[str, float]
    warnings: list[str] = Field(default_factory=list)
    suggested_speed_kmh: float | None = Field(
        default=None, description="slowest speed limit on the route's links (the speed to suggest for the wave)"
    )


class NearbyPoint(BaseModel):
    lat: float
    lon: float


class NearbyArm(BaseModel):
    index: int = Field(description="index into `junctions` (0 = the found junction)")
    arm: str


class NearbyLinkOut(BaseModel):
    a: NearbyArm
    b: NearbyArm
    length_m: float
    a_length_m: float
    b_length_m: float
    meeting_point: NearbyPoint
    path: list[NearbyPoint]


class NearbyResponse(BaseModel):
    junctions: list[Scenario]
    links: list[NearbyLinkOut]


class FitRoundaboutResponse(BaseModel):
    found: bool
    lat: float | None = Field(default=None, description="centre of the fitted ring")
    lon: float | None = None
    diameter_m: float | None = Field(default=None, description="outer edge of the circulating carriageway, 10-200 m")
    fitted_radius_m: float | None = Field(default=None, description="radius of the OpenStreetMap line itself")
    lanes: int | None = None
    rms_m: float | None = None
    ways: list[int] = Field(default_factory=list)
    bridge_detected: bool = Field(default=False, description="a bridge or layer>=1 highway crosses the ring area")
    bridge_ways: list[int] = Field(default_factory=list)


class JunctionOption(BaseModel):
    lat: float
    lon: float
    arms: int
    name: str
    distance_m: float


def imagery_url_from_env() -> str | None:
    """Satellite tile URL from IMVT_IMAGERY_URL. Unset or empty gives the Esri default; ``off`` gives None."""
    if os.environ.get("IMVT_IMAGERY", "").strip().lower() == "off":
        return None
    raw = os.environ.get("IMVT_IMAGERY_URL", "").strip()
    if not raw:
        return DEFAULT_IMAGERY_URL
    if raw.lower() == "off":
        return None
    return raw


def map_config_from_env() -> dict[str, Any]:
    """Map sources for the page. A null/absent value means "use the built-in default" (the page falls back too)."""
    env = os.environ

    def get(name: str) -> str | None:
        return (env.get(name) or "").strip() or None

    return {
        "tile_url": get("IMVT_TILE_URL"),
        "tile_attribution": get("IMVT_TILE_ATTRIBUTION"),
        "imagery_url": get("IMVT_IMAGERY_URL"),
        "imagery_attribution": get("IMVT_IMAGERY_ATTRIBUTION"),
        "imagery": "off" if imagery_url_from_env() is None else "on",
    }


def analytics_enabled() -> bool:
    """Vercel Web Analytics snippet: only on Vercel (it sets VERCEL), and never with IMVT_ANALYTICS=off."""
    if not os.environ.get("VERCEL"):
        return False
    return os.environ.get("IMVT_ANALYTICS", "").strip().lower() != "off"


VERCEL_ANALYTICS_SNIPPET = (
    "<script>window.va = window.va || function () { (window.vaq = window.vaq || []).push(arguments); };</script>"
    '<script defer src="/_vercel/insights/script.js"></script>'
)


class JunctionCache:
    """Small TTL + LRU cache for Overpass-derived junctions."""

    def __init__(
        self,
        ttl_s: float = JUNCTION_CACHE_TTL_S,
        max_entries: int = JUNCTION_CACHE_MAX_ENTRIES,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.ttl_s = ttl_s
        self.max_entries = max_entries
        self.clock = clock
        self._data: OrderedDict[tuple[Any, ...], tuple[float, Any]] = OrderedDict()

    def get(self, key: tuple[Any, ...]) -> Any:
        item = self._data.get(key)
        if item is None:
            return None
        stored_at, scenario = item
        if self.clock() - stored_at > self.ttl_s:
            del self._data[key]
            return None
        self._data.move_to_end(key)
        return scenario

    def put(self, key: tuple[Any, ...], scenario: Any) -> None:
        self._data[key] = (self.clock(), scenario)
        self._data.move_to_end(key)
        while len(self._data) > self.max_entries:
            self._data.popitem(last=False)

    def __len__(self) -> int:
        return len(self._data)


def _cors_origins_from_env() -> list[str]:
    raw = os.environ.get("IMVT_CORS_ORIGINS", "")
    return [o.strip() for o in raw.split(",") if o.strip()]


def _ensure_engine(name: str) -> None:
    if name == "sumo" and not sumo.is_available():
        raise HTTPException(
            status_code=400,
            detail="engine 'sumo' is not available: the sumo and netconvert binaries were not found",
        )


def _map_unavailable(exc: Exception) -> JSONResponse:
    """503 with a stable code so the UI can show its 'couldn't reach the map server' toast."""
    detail = str(exc) if isinstance(exc, osm.MapServerUnavailable) else osm.MAP_SERVER_UNAVAILABLE_MSG
    return JSONResponse(status_code=503, content={"detail": detail, "code": "map_server_unavailable"})


def _check_size(scenario: Scenario, label: str) -> None:
    """Reject oversized scenarios so public hosts cannot run very large SUMO networks."""
    if len(scenario.approaches) > MAX_APPROACHES:
        raise HTTPException(
            status_code=422,
            detail=f"{label}: at most {MAX_APPROACHES} approaches allowed, got {len(scenario.approaches)}",
        )
    if len(scenario.movements) > MAX_MOVEMENTS:
        raise HTTPException(
            status_code=422,
            detail=f"{label}: at most {MAX_MOVEMENTS} movements allowed, got {len(scenario.movements)}",
        )
    if len(scenario.objects) > MAX_OBJECTS:
        raise HTTPException(
            status_code=422,
            detail=f"{label}: at most {MAX_OBJECTS} built objects allowed, got {len(scenario.objects)}",
        )
    for m in scenario.movements:
        if m.volume_vph > MAX_MOVEMENT_VPH:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"{label}: movement {m.from_approach}:{m.turn} has {m.volume_vph:.0f} veh/h; "
                    f"at most {MAX_MOVEMENT_VPH:.0f} veh/h per movement is allowed"
                ),
            )


def _check_network(network: Network, label: str = "network") -> None:
    """Guards: the model's junction cap, and per junction at most 12 roads, 48 movements, 40 objects."""
    if sum(1 for j in network.junctions if j.kind != "road") > MAX_NETWORK_JUNCTIONS:
        raise HTTPException(status_code=422, detail=f"{label}: at most {MAX_NETWORK_JUNCTIONS} junctions allowed")
    for j in network.junctions:
        _check_size(j.scenario, f"{label} junction {j.id}")
    for key, vph in network.inflows.items():
        if vph > MAX_MOVEMENT_VPH:
            raise HTTPException(
                status_code=422,
                detail=f"{label}: inflow {key} has {vph:.0f} veh/h; at most {MAX_MOVEMENT_VPH:.0f} veh/h is allowed",
            )


def create_app() -> FastAPI:
    app = FastAPI(title="IMVT", version=__version__)
    app.state.junction_cache = JunctionCache()

    origins = _cors_origins_from_env()
    if origins:
        app.add_middleware(CORSMiddleware, allow_origins=origins, allow_methods=["*"], allow_headers=["*"])

    app.mount("/static", StaticFiles(directory=str(WEB_DIR), check_dir=False), name="static")

    @app.get("/", response_class=HTMLResponse)
    def index() -> Any:
        index_path = WEB_DIR / "index.html"
        if index_path.is_file():
            html = index_path.read_text(encoding="utf-8")
            if analytics_enabled() and "</head>" in html:
                html = html.replace("</head>", VERCEL_ANALYTICS_SNIPPET + "\n</head>", 1)
            return HTMLResponse(html, headers={"Cache-Control": "no-cache"})
        return HTMLResponse(_PLACEHOLDER_HTML)

    @app.get("/api/config")
    def config() -> JSONResponse:
        return JSONResponse(map_config_from_env(), headers={"Cache-Control": "no-cache"})

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "version": __version__,
            "sumo": bool(sumo.is_available()),
            "sumo_version": sumo_version(),
            "imagery_url": imagery_url_from_env(),
        }

    @app.post("/api/locate", response_model=LatLon)
    async def locate(body: LocateBody) -> LatLon:
        target = body.text.strip()
        if linkparse.is_short_link(target):
            match = _URL_RE.search(target)
            url = match.group(0) if match else target
            try:
                target = await linkparse.resolve_short_link(url)
            except httpx.HTTPError as exc:
                raise HTTPException(status_code=502, detail=f"could not resolve short link: {exc}") from exc
        try:
            return linkparse.parse_location(target)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.get("/api/junction", response_model=Scenario, responses={404: {"description": "code no_junction + fallback"}})
    async def junction(
        request: Request,
        lat: float = Query(ge=-90, le=90),
        lon: float = Query(ge=-180, le=180),
        radius_m: int = Query(default=120, ge=10, le=500),
    ) -> Scenario:
        cache: JunctionCache = request.app.state.junction_cache
        key = (round(lat, 4), round(lon, 4), radius_m)
        cached = cache.get(key)
        if cached is not None:
            return cached
        try:
            raw = await osm.fetch_osm(lat, lon, max(radius_m, osm.JUNCTION_FETCH_MIN_RADIUS_M))
        except (osm.MapServerUnavailable, httpx.HTTPError, ValueError) as exc:
            return _map_unavailable(exc)  # type: ignore[return-value]
        try:
            scenario = osm.extract_junction(raw, lat, lon)
        except LookupError as exc:
            detail = str(exc) or "no junction found near this point"
            fallback = osm.fallback_scenario(raw, lat, lon)
            return JSONResponse(  # type: ignore[return-value]
                status_code=404,
                content={"detail": detail, "code": "no_junction", "fallback": fallback.model_dump(mode="json")},
            )
        cache.put(key, scenario)
        return scenario

    @app.get("/api/junctions", response_model=list[JunctionOption])
    async def junctions(
        request: Request,
        lat: float = Query(ge=-90, le=90),
        lon: float = Query(ge=-180, le=180),
        radius_m: int = Query(default=150, ge=10, le=500),
    ) -> list[JunctionOption]:
        """Up to 5 candidate junctions near the point, nearest first. Empty list if none."""
        cache: JunctionCache = request.app.state.junction_cache
        key = ("junctions", round(lat, 4), round(lon, 4), radius_m)
        cached = cache.get(key)
        if cached is not None:
            return cached
        try:
            raw = await osm.fetch_osm(lat, lon, radius_m)
        except (osm.MapServerUnavailable, httpx.HTTPError, ValueError) as exc:
            return _map_unavailable(exc)  # type: ignore[return-value]
        options = [
            JunctionOption(**asdict(c))
            for c in osm.list_junctions(raw, lat, lon, radius_m, limit=JUNCTION_OPTIONS_LIMIT)
        ]
        cache.put(key, options)
        return options

    @app.get("/api/nearby_roads")
    async def nearby_roads(
        lat: float = Query(ge=-90, le=90),
        lon: float = Query(ge=-180, le=180),
        radius_m: int = Query(default=osm.NEARBY_ROADS_RADIUS_M, ge=10, le=500),
    ) -> Any:
        """Drivable ways around the point as GeoJSON LineStrings (highway class, bridge/tunnel flags)."""
        try:
            raw = await osm.fetch_osm(lat, lon, radius_m)
        except (osm.MapServerUnavailable, httpx.HTTPError, ValueError) as exc:
            return _map_unavailable(exc)
        return osm.nearby_roads(raw, lat, lon, radius_m)

    @app.get("/api/fit_roundabout", response_model=FitRoundaboutResponse)
    async def fit_roundabout(
        lat: float = Query(ge=-90, le=90),
        lon: float = Query(ge=-180, le=180),
        radius_m: int = Query(default=int(osm.FIT_ROUNDABOUT_RADIUS_M), ge=10, le=300),
    ) -> Any:
        """Centre and outer diameter of the nearest OpenStreetMap roundabout ring (``found: false`` if none)."""
        try:
            raw = await osm.fetch_osm(lat, lon, osm.FIT_ROUNDABOUT_FETCH_M)
        except (osm.MapServerUnavailable, httpx.HTTPError, ValueError) as exc:
            return _map_unavailable(exc)
        return osm.fit_roundabout(raw, lat, lon, radius_m)

    @app.get("/api/template", response_model=Scenario)
    def template(arms: int = Query(default=4)) -> Scenario:
        if arms not in TEMPLATE_ARMS:
            raise HTTPException(status_code=422, detail=f"arms must be one of {list(TEMPLATE_ARMS)}")
        return osm.blank_junction(arms)

    @app.post("/api/evaluate", response_model=Results)
    def evaluate(body: EvaluateBody) -> Results:
        _check_size(body.scenario, "scenario")
        _ensure_engine(body.engine)
        try:
            return engine_pkg.evaluate(body.scenario, engine=body.engine)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/compare", response_model=Comparison)
    def compare(body: CompareBody) -> Comparison:
        _check_size(body.baseline, "baseline")
        _check_size(body.proposed, "proposed")
        _ensure_engine(body.engine)
        try:
            return engine_pkg.compare(body.baseline, body.proposed, engine=body.engine)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    def _run(fn: Callable[[], Any]) -> Any:
        try:
            return fn()
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/network/evaluate", response_model=NetworkResults)
    def network_evaluate(body: NetworkEvaluateBody) -> NetworkResults:
        _check_network(body.network)
        _ensure_engine(body.engine)
        return _run(lambda: network_pkg.evaluate_network(body.network, engine=body.engine))

    @app.post("/api/network/compare", response_model=NetworkComparison)
    def network_compare(body: NetworkCompareBody) -> NetworkComparison:
        _check_network(body.baseline, "baseline")
        _check_network(body.proposed, "proposed")
        _ensure_engine(body.engine)
        return _run(lambda: network_pkg.compare_networks(body.baseline, body.proposed, engine=body.engine))

    @app.post("/api/network/solve", response_model=NetworkSolveResponse)
    def network_solve(body: NetworkBody) -> NetworkSolveResponse:
        """Volumes only: every movement volume derived from inflows and turn percentages (no engine run)."""
        _check_network(body.network)

        def go() -> NetworkSolveResponse:
            solved, flow = network_pkg.solve(body.network)
            return NetworkSolveResponse(
                network=solved,
                links=[
                    LinkVolume(
                        id=lk.id,
                        length_m=network_pkg.link_length_m(body.network, lk),
                        volume_ab_vph=flow.exits.get((lk.a.junction, lk.a.arm), 0.0),
                        volume_ba_vph=flow.exits.get((lk.b.junction, lk.b.arm), 0.0),
                    )
                    for lk in body.network.links
                ],
                boundary_in_vph=flow.boundary_in,
                boundary_out_vph=flow.boundary_out,
                converged=flow.converged,
                iterations=flow.iterations,
                warnings=flow.warnings,
            )

        return _run(go)

    @app.post("/api/network/greenwave", response_model=GreenWaveResponse)
    def network_greenwave(body: NetworkBody) -> GreenWaveResponse:
        """Offsets and scaled greens for ``network.green_wave`` (route, speed, direction); ``enabled`` is set on."""
        _check_network(body.network)

        def go() -> GreenWaveResponse:
            updated, plan = greenwave.apply_green_wave(body.network)
            return GreenWaveResponse(
                network=updated,
                cycle_s=plan.cycle_s,
                offsets_s=plan.offsets_s,
                greens_s=plan.greens_s,
                distances_m=plan.distances_m,
                travel_s=plan.travel_s,
                warnings=plan.warnings,
                suggested_speed_kmh=plan.suggested_speed_kmh,
            )

        return _run(go)

    @app.get(
        "/api/network/nearby",
        response_model=NearbyResponse,
        responses={404: {"description": "code no_junction"}},
    )
    async def network_nearby(
        request: Request,
        lat: float = Query(ge=-90, le=90),
        lon: float = Query(ge=-180, le=180),
        radius_m: int = Query(default=400, ge=100, le=600),
        max_n: int = Query(default=3, alias="max", ge=1, le=3),
    ) -> Any:
        """The junction at the point plus up to ``max`` adjacent ones along its arms, with suggested links."""
        cache: JunctionCache = request.app.state.junction_cache
        key = ("nearby", round(lat, 4), round(lon, 4), radius_m, max_n)
        cached = cache.get(key)
        if cached is not None:
            return cached
        fetch_r = min(1000, int(radius_m * 1.5) + osm.NEARBY_FETCH_PAD_M)
        try:
            raw = await osm.fetch_osm(lat, lon, fetch_r)
        except (osm.MapServerUnavailable, httpx.HTTPError, ValueError) as exc:
            return _map_unavailable(exc)
        try:
            found = osm.nearby_junctions(raw, lat, lon, float(radius_m), max_n)
        except LookupError as exc:
            detail = str(exc) or "no junction found near this point"
            return JSONResponse(status_code=404, content={"detail": detail, "code": "no_junction"})
        out = NearbyResponse(
            junctions=found.junctions,
            links=[
                NearbyLinkOut(
                    a=NearbyArm(index=lk.a_index, arm=lk.a_arm),
                    b=NearbyArm(index=lk.b_index, arm=lk.b_arm),
                    length_m=lk.length_m,
                    a_length_m=lk.a_length_m,
                    b_length_m=lk.b_length_m,
                    meeting_point=NearbyPoint(lat=lk.meeting_point[0], lon=lk.meeting_point[1]),
                    path=[NearbyPoint(lat=p[0], lon=p[1]) for p in lk.path],
                )
                for lk in found.links
            ],
        )
        cache.put(key, out)
        return out

    return app


app = create_app()
