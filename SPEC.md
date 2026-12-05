# IMVT — Infrastructure Modeller for Vehicular Traffic

Engineering spec for contributors. The data contract lives in `imvt/models.py`.
Read it first. Don't change its field names. If you think it needs changing, raise it.

## Goal
A user picks a city junction (map pin, a pasted Google Maps or Apple Maps link, or a
blank template), describes its approaches and traffic, edits the design
(lanes, free left, banned turns, flyover, signal timing, roundabout), and
compares **baseline vs proposed** congestion metrics (delay, v/c, queue, LOS).
The app is self-hostable (Docker) and installable on Linux. Traffic is left-hand (India).

## Layout
```
imvt/
  __init__.py          __version__
  models.py            data contract (owned by PM)
  linkparse.py         map-link / coordinate parsing
  osm.py               OSM Overpass fetch + junction extraction + default scenario
  engine/
    __init__.py        evaluate(scenario, engine="analytic") dispatcher, compare()
    analytic.py        closed-form HCM/Webster/IRC model (default engine)
    geometry.py        turn destination + roundabout circulating-flow helpers
    sumo.py            optional SUMO microsimulation (if `sumo` binary present)
  api.py               FastAPI app (create_app()), serves web/ at /
  cli.py               `imvt` console entry point
  web/                 static frontend (no build step)
tests/                 pytest suite (+ tests/fixtures/)
web-tests/             node --test tests for pure frontend logic
packaging/, scripts/, Dockerfile, docker-compose.yml, install.sh
```

## Module interfaces (must match exactly)

### `imvt.linkparse`
```python
def parse_location(text: str) -> LatLon            # raises ValueError if no coords found
def is_short_link(text: str) -> bool               # maps.app.goo.gl, goo.gl/maps, maps.apple/...
async def resolve_short_link(url: str, client: httpx.AsyncClient | None = None) -> str  # follows redirects, returns final URL
```
Must handle:
- Plain coordinates: `12.9716, 77.5946`, `12.9716 77.5946`, `12.9716,77.5946`
- Google: `/@12.97,77.59,17z`, `?q=12.97,77.59`, `query=`, `ll=`, `center=`, `!3d12.97!4d77.59` (prefer `!3d!4d` over `@`, because that is the place pin)
- Apple: `maps.apple.com/?ll=..`, `q=lat,lon`, `sll=`, `coordinate=`, `address=` (no coords → ValueError)
- URL-encoded commas (`%2C`), whitespace, surrounding text
- Reject out-of-range lat/lon.

### `imvt.engine.geometry`
```python
def destination(scenario: Scenario, from_id: str, turn: Turn) -> str | None
    # left: arm whose bearing is nearest (from.bearing+90)%360, excluding from-arm; through: +180; right: +270;
    # u_turn: same arm. Return None if the nearest arm is >60° away from the target bearing
    # (e.g. 'through' at a T where no opposite arm). Exit-only arms are valid destinations; arms with exit_lanes==0 are not.
def clockwise_order(scenario) -> list[str]          # approach ids sorted by bearing
def passes_in_front_of(scenario, from_id, to_id, entry_id) -> bool
    # clockwise circulation: True if entry_id is strictly between from and to going clockwise;
    # u-turn (from==to) passes every other arm.
```

### `imvt.engine.analytic`
```python
def evaluate(scenario: Scenario) -> Results        # engine="analytic"
def webster_timing(scenario: Scenario) -> SignalTiming
```
Rules (document in `docs/methodology.md`):
- PCU/h = veh/h × `scenario.mean_pcu_per_vehicle()`.
- Saturation flow per lane `S = 525 × lane_width_m` PCU/h (IRC:SP:41 width-based, ≈1840 at 3.5 m).
  Turn factors: through 1.0, left 0.90, right 0.85, u_turn 0.70.
- Movements with `allowed=False` or volume 0 are skipped (not in results unless allowed with 0 volume → include with v/c 0, delay 0, LOS A).
  A movement whose `destination()` is None → warning, skipped.
- `grade_separated` movements: capacity 1800 PCU/h/lane × 2 lanes, delay 5 s, LOS from that, they do not load the at-grade junction.
- `free_left` left movements: slip lane capacity 1200 PCU/h, unsignalized delay formula, not part of signal/roundabout.
- Lane sharing: the remaining at-grade movements on an approach share its `lanes`; movement m gets
  `lanes × v_m / V_approach` lanes (V over at-grade, non-free-left, non-grade-separated movements of that approach).
- **Signal**: phase time = green + amber + all_red; cycle C = Σ. Lost time per phase = 2 s start-up + all_red.
  Effective green of a phase g = green + amber − 2. A movement's g = Σ effective green of phases serving it.
  A movement not served by any phase → ValueError("movement X not served by any phase").
  Capacity c = S × f_turn × lane_share × g / C. x = v/c.
  Delay (HCM 2000): d1 = 0.5·C·(1−g/C)² / (1 − min(1,x)·g/C);
  d2 = 900·T·[(x−1) + √((x−1)² + 8·k·I·x/(c·T))] with k=0.5, I=1, T = analysis_period_h. d = d1 + d2.
  LOS signal: A≤10, B≤20, C≤35, D≤55, E≤80, else F; x>1 ⇒ F.
  `auto_timing=True`: Webster. Critical flow ratio per phase y_i = max over its movements of v/(S·f·lane_share);
  L = Σ lost time; Y = Σ y_i; C0 = (1.5L+5)/(1−Y), clamp to [40,180] (Y≥0.95 ⇒ C=180 + warning);
  effective greens split ∝ y_i (min 7 s green each); then evaluate with those greens. Report `signal_timing` always for signals.
- **Roundabout**: entry lanes n = min(approach.lanes, circulating_lanes, 2). Circulating flow v_c(entry) = Σ PCU of
  movements that pass in front of it. HCM 6: n=1: c = 1380·e^(−1.02e−3·v_c); n=2: c = (1420·e^(−0.85e−3·v_c) + 1350·e^(−0.92e−3·v_c)).
  If circulating_lanes==1, use n=1 formula. Approach capacity split to movements ∝ volume.
  Delay (HCM unsignalized): d = 3600/c + 900T[(x−1)+√((x−1)² + (3600/c)·x/(450T))] + 5·min(x,1).
  LOS unsignalized: A≤10, B≤15, C≤25, D≤35, E≤50, else F; x>1 ⇒ F.
- **Uncontrolled** (crude, flag in warnings): conflicting flow v_c = 0.5 × Σ PCU of all other approaches' at-grade movements;
  per-lane c = 1200·e^(−1.1e−3·v_c) × lanes; same unsignalized delay/LOS.
- Queue (approx., Little's law): queue_m = (v_pcu × d / 3600) × 6.0 m / max(lane_share, 1).
- Approach result: volume-weighted delay; max v/c; sum queue. Overall: avg_delay = volume-weighted (veh) over all
  movements; total_delay_veh_h = Σ v_veh·d/3600; throughput = Σ min(v, c) in veh/h; worst_v_c = max;
  overall LOS from avg_delay using the control type's table (signal table for signal).
- Results must be JSON-safe: no inf/NaN (cap v/c at 9.99, delay at 3600 s).

### `imvt.engine` (package `__init__`)
```python
def evaluate(scenario: Scenario, engine: Literal["analytic","sumo"]="analytic") -> Results
def compare(baseline: Scenario, proposed: Scenario, engine="analytic") -> Comparison
    # deltas = proposed − baseline; pct None if baseline avg delay == 0; summary is a 1–2 sentence plain-English string
```

### `imvt.engine.sumo`
```python
def is_available() -> bool                              # `sumo` and `netconvert` on PATH (or $SUMO_HOME/bin)
def build_files(scenario: Scenario, outdir: Path) -> dict[str, Path]  # nod/edg/con/tll/rou/sumocfg paths
def evaluate(scenario: Scenario, sim_seconds: int = 3600, seed: int = 42) -> Results   # engine="sumo"
```
Synthetic geometry: centre node at (0,0); each approach arm 200 m along its bearing; edges in/out per arm with
lane counts; netconvert with `--lefthand`; connections only for allowed, non-grade-separated movements; free-left
via connection without signal (`--tls.uncontrolled-within` not needed, use `tlType` with `uncontrolled` connection
`pass="true"` or a separate slip edge, your choice, document it); vehicle types per mix (2W: length 2 m, `latAlignment`, sublane
model `--lateral-resolution 0.8`); flows from volumes; tripinfo output → delay = timeLoss per movement.
Grade-separated movements reported analytically (as in analytic engine). Raise RuntimeError if SUMO unavailable.

### `imvt.osm`
```python
OVERPASS_URL = overpass_urls()[0]   # IMVT_OVERPASS_URL is a comma-separated list; default: overpass-api.de, overpass.kumi.systems
def overpass_query(lat: float, lon: float, radius_m: int = 120) -> str
async def fetch_osm(lat, lon, radius_m=120, client=None) -> dict    # Overpass JSON; retries, failover, disk cache (IMVT_CACHE_DIR); raises MapServerUnavailable
def nearby_roads(osm, lat, lon, radius_m=200) -> dict               # GeoJSON FeatureCollection of LineStrings
def fallback_scenario(osm, lat, lon) -> Scenario                    # template along the nearest ways
def extract_junction(osm: dict, lat: float, lon: float) -> Scenario   # raises LookupError if no junction
def default_scenario(approaches: list[Approach], name="Baseline", lat=None, lon=None, junction_name="") -> Scenario
def blank_junction(arms: int = 4) -> Scenario          # template for manual/image mode: N/E/S/W (3 → N/E/S? use N,E,W T)
```
extract_junction: highway ways of drivable classes; candidate nodes where ≥3 arms meet (interior node = 2 arms,
end node = 1); choose candidate nearest the point; cluster candidates within 30 m of it (divided roads) into one
junction; arms = way segments leaving the cluster; arm bearing = bearing from cluster centroid to the first node
outside the cluster, ≥ 15 m away along the way. Merge arms with bearings within 25° (sum lanes). Lanes from `lanes`,
`lanes:forward/backward`, oneway handling (inbound vs outbound arm → `exit_only` / `lanes=0`), else defaults by class
(trunk/primary 2, secondary 2, tertiary 1, others 1 per direction). ids = 8-point compass label of bearing, dedupe with
suffix `2`, `3`. name from `name` tag. junction_name = "A × B" from the two most important distinct names.
default_scenario: movements for every (approach, turn ∈ left/through/right) with a destination, volume 0, allowed;
u_turn not added by default. Signal control with one phase per non-exit-only approach (split phasing), green 30 s.

### `imvt.api` — `create_app() -> FastAPI`; module-level `app = create_app()`
| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/api/health` | | `{"status":"ok","version":..., "sumo": bool}` |
| POST | `/api/locate` | `{"text": str}` | `LatLon` (resolves short links; 422 on parse failure with message) |
| GET | `/api/junction` | `lat, lon, radius_m=120` | `Scenario` (503 `map_server_unavailable` on Overpass failure; 404 `no_junction` with a `fallback` Scenario) |
| GET | `/api/nearby_roads` | `lat, lon, radius_m=200` | GeoJSON `FeatureCollection` of drivable ways (highway class, bridge/tunnel flags) |
| GET | `/api/template` | `arms=4` (3 or 4, or 5) | `Scenario` |
| POST | `/api/evaluate` | `{"scenario": Scenario, "engine": "analytic"}` | `Results` |
| POST | `/api/compare` | `{"baseline": Scenario, "proposed": Scenario, "engine": "analytic"}` | `Comparison` |
| GET | `/` | | `web/index.html`; static at `/static/...` |
Engine ValueError → 422 with `detail`. `engine="sumo"` when unavailable → 400.
Config via env: `IMVT_HOST` (0.0.0.0), `IMVT_PORT` (8080), `IMVT_OVERPASS_URL` (comma-separated), `IMVT_CACHE_DIR` (~/.cache/imvt).

### `imvt.cli`
`imvt serve [--host] [--port] [--reload]`, `imvt evaluate scenario.json [--engine] [--json]`,
`imvt compare base.json proposed.json [--engine] [--json]`, `imvt version`.
Human output = compact table; `--json` = model JSON.

## Frontend (`imvt/web/`)
Vanilla ES modules, no build step. Leaflet from unpkg CDN with SRI, OSM tiles with attribution.
`index.html`, `css/style.css`, `js/app.js` (DOM/UI), `js/logic.js` (pure functions, no DOM: scenario cloning,
movement table building, delta formatting, LOS colours, phase validation, compass labels), `js/api.js` (fetch wrappers).
Features: paste link / coords → locate; click map to drop pin; "Find junction" → load OSM scenario, draw arms;
"Blank 3-/4-arm template"; two tabs Baseline / Proposed with "copy baseline → proposed"; editors for approaches
(name, lanes, exit lanes, free-left), movements (volume, allowed, flyover), control (type, phases with green + movement
checkboxes, amber, all-red, auto-timing; roundabout diameter/lanes), vehicle mix; Compare → summary cards with deltas
(green = better), per-movement table coloured by LOS, simple bar chart (plain DOM or canvas); import/export JSON;
remember last scenario in localStorage (try/catch). Mobile-friendly. Light/dark via prefers-color-scheme. Icon in header + favicon.

## Tests
`scripts/run-tests.sh` = `ruff check .` + `pytest -q` + `node --test web-tests/` (skip if node missing).
Network is never hit in tests (mock httpx / use fixtures). SUMO run tests `skipif not sumo.is_available()`.
`scripts/install-hooks.sh` installs a git pre-push hook that runs `scripts/run-tests.sh`.
