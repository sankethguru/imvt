# IMVT: Infrastructure Modeller for Vehicular Traffic

![IMVT](imvt/web/img/logo-wordmark.svg)

IMVT helps you judge a road junction before anyone pours concrete. Pick a junction on a map or
from a pasted map link, describe its approaches and traffic, then edit the design (lanes, free
left turns, banned turns, a flyover, signal timing or a roundabout). IMVT compares the baseline
and the proposed layout on delay, volume-to-capacity ratio, queue length and level of service.
It is built for Indian mixed traffic and left-hand driving.

## Features

- Locate a junction from coordinates, a pasted Google Maps or Apple Maps link, a map pin or a blank 3- or 4-arm template.
- Pull the junction geometry from OpenStreetMap (arms, bearings, lanes, one-way streets).
- Edit lanes, exit lanes, free-left slip lanes, allowed and banned turns, flyovers and vehicle mix.
- Model signals with fixed or Webster-optimised timing, and roundabouts and uncontrolled junctions.
- Analytic engine based on HCM and IRC methods, plus the SUMO microsimulation (included in the Docker image and installed by `install.sh` by default).
- Baseline versus proposed comparison with deltas, per-movement LOS and a plain-English summary.
- Web UI, JSON import and export, a REST API and a command-line tool.
- **Visuals** (v0.2): a lane-level junction view with a signal-phase stepper, an engineering flow diagram
  (PCU and vehicle boxes, volume ribbons, V/C and LOS, SVG and PNG export), and a live in-browser
  simulation of Indian mixed traffic, with baseline and proposed running side by side on one clock.

## What's new in v0.9

- **Precise alignment**: free dragging, an exact bearing field with 0.1° nudges, and **Fit to map road**.
- **Parallel with…**: you choose parallel roads; traffic splits no longer jump around while you align.
- **Speed limits** per road and **highway volumes** up to 15,000 veh/h with a vehicles-on-screen counter.
- **Free left** without a slip road, plus **Kerbside lane: left turns only**.
- **Start fresh** with an option to save first.

## What's new in v0.8

- **Junction networks**: up to 4 junctions (a 2×2 grid) joined by link roads, built by hand or imported from OpenStreetMap.
- **Traffic panel**: entry volumes at the outer roads plus turn percentages; link and junction volumes are worked out.
- **Spillback** and **Green wave** signal coordination, in the live simulation, the numbers and SUMO.
- **What's new** panel: click the version number to see each release's features, changes and fixes.

![Junction network](docs/img/network-grid.png)

## What's new in v0.7

- **Build palette**: place bus stops (kerbside or bay), barricades, median barriers, kerb railings and speed breakers
  straight onto the map, with a ghost preview that snaps into place. Each has a real effect on traffic in the live
  simulation, the numbers and SUMO.
- **Who stops at a bus stop**: buses, autos, taxis, cars and two-wheelers, each with its own share and dwell time.
- **Taxi** is now its own vehicle type.

![Build palette](docs/img/build-palette.png)

## What's new in v0.6

- **One-way roads and underpasses**: an entry-only or exit-only road is drawn as one carriageway with direction arrows, and each
  road can be at grade, a flyover or an underpass.
- **Parallel roads**: turning traffic can be split over parallel destination roads, such as the two carriageways of a
  split road.
- **SUMO by default**: the Docker image and `install.sh` include it. `/api/health` reports `sumo_version`.
- **Automatic releases**: every version that passes CI on `main` gets a tag and a GitHub Release. See the
  [CHANGELOG](CHANGELOG.md) for every version.

## What's new in v0.5

- **Cleaner layout**: one search box with **Go**, a **New** menu (pick on the map, paste a link, blank templates, import),
  a slim tool rail, a road panel docked beside the map, a compact simulation pill and friendly toasts.
- **One design by default**: press **+ Compare with another option** to add Option B. The tabs, split view and comparison
  only appear then.
- **Fix geometry on the map**: move the junction centre only (road ends stay put) or everything, rotate the junction, and
  drag each road's joining point to offset it. Arrow keys nudge by 1 m.
- **Big junctions**: up to 12 roads, a **Flyover / underpass** toggle per road, and **service roads** beside a main road
  (left, right or both) that carry the turning traffic.
- **Reliable import**: retries, backup map servers (`IMVT_OVERPASS_URL` takes a list), an on-disk cache, wider search for big
  junctions, bridges detected as flyovers and parallel roads as service roads, and a suggested layout when no clear
  junction is found.

## What's new in v0.4

- **Curved roads**: select a road, tap **+** to add bend points, drag them, double-click or long-press to remove one.
  **Straighten road** resets the shape. OpenStreetMap imports pick up real road bends.
- **Lane discipline**: Strict, Moderate or Chaotic per design in the Tune panel (live simulation only).

## Screenshots

**Map workspace**: an interchange with flyovers on the north–south road and service roads on both sides, with vehicles
already moving. Option B was added with **+ Compare with another option**.

![Workspace](docs/img/workspace-split.png)

**Edit roads on the map**: the road panel docks beside the map: lanes, divider, traffic direction, free left, flyover,
service roads and shape.

![Map editor](docs/img/map-editor.png)

**Flow diagram**: an engineering flow sheet generated from the scenario and results.

![Flow diagram](docs/img/flow-diagram.png)

**Junction view**: an interchange with flyover decks, service roads and signal phases.

![Junction view](docs/img/junction-view.png)

**Live simulation**: queues build at red lights, flyover traffic passes over the junction, and jammed vehicles turn red.

![Live simulation](docs/img/live-simulation.png)

## Quick start

```sh
git clone https://github.com/sankethguru/imvt.git
cd imvt
```

### Docker

The default image includes the SUMO microsimulator:

```sh
docker build -t imvt .
docker run --rm -p 8080:8080 imvt
```

Or with Compose:

```sh
docker compose up -d --build
```

For a much smaller image with the analytic engine only (no SUMO):

```sh
docker compose -f docker-compose.yml -f docker-compose.slim.yml up -d --build
# or: docker build --build-arg WITH_SUMO=false -t imvt:slim .
```

Open http://localhost:8080. The image with SUMO is roughly 1 GB (the slim image is a few hundred MB), so the first build
takes a few minutes. Check `http://localhost:8080/api/health`: `sumo_version` is null when SUMO is missing.

### Portainer

1. In Portainer choose **Stacks > Add stack > Repository**.
2. Repository URL `https://github.com/sankethguru/imvt`, reference `refs/heads/main`, compose path `docker-compose.yml`.
3. Press **Deploy the stack**. The stack builds the image from the repository, includes SUMO and keeps the map cache in the
   `imvt-cache` volume. Nothing else is needed.
4. For the slim image, add the environment variable `WITH_SUMO` with value `false` under **Environment variables**
   before deploying.

Pull and redeploy the stack to move to a newer version. Releases are listed on the
[GitHub releases page](https://github.com/sankethguru/imvt/releases).

### Linux installer

```sh
./install.sh                     # into ~/.local/share/imvt, linked as ~/.local/bin/imvt
sudo ./install.sh --service      # as root: /opt/imvt plus a systemd service on 127.0.0.1:8080
./install.sh --no-sumo           # skip installing SUMO (it is installed by default via apt, dnf or pacman, using sudo if needed)
./install.sh --desktop           # optional: adds an application launcher and icons
```

Run `./install.sh --help` for every option. See [packaging/README.md](packaging/README.md) for the
systemd unit and the desktop launcher.

### From source

```sh
python3 -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
imvt serve --host 127.0.0.1 --port 8080
```

## Usage walkthrough

1. **Find the junction.** Paste a map link or coordinates and press *Locate*, or click the map
   to drop a pin. Press *Find junction* to load the OpenStreetMap geometry, or start from a
   blank template.
2. **Check the approaches.** Each arm has a name, a bearing, entry and exit lanes and an optional
   free-left lane. Correct them where OpenStreetMap is wrong.
3. **Enter traffic.** Set the volume on each movement in vehicles per hour and the vehicle mix
   (two-wheelers, autos, cars, buses, trucks, bicycles).
4. **Set the control.** Choose a signal (phases, green, amber, all-red, or auto timing), a
   roundabout or an uncontrolled junction.
5. **Propose a change.** Switch to the *Proposed* tab, press *copy baseline → proposed*, then edit.
6. **Compare.** Press *Compare*. Green deltas mean the proposal is better.

## CLI

```sh
imvt version
imvt serve --host 127.0.0.1 --port 8080 [--reload]
imvt evaluate junction.json --engine analytic [--json]
imvt compare baseline.json proposed.json [--engine analytic] [--json]
```

Human-readable output is a compact table. `--json` prints the model JSON defined in
`imvt/models.py`.

## Deploy on Vercel

Import the GitHub repo in Vercel. No settings are needed: `pyproject.toml` tells Vercel the app is `imvt.api:app`,
and every push to `main` redeploys. Differences from Docker or a Linux install:

- **No SUMO**: Vercel can't install it, so the engine menu shows "SUMO (not installed)". The analytic engine, the
  map editor and the live simulation in the browser all work.
- **Short-lived cache**: fetched junctions are cached in `/tmp` only while an instance stays warm.
- **Visitor counts**: the page includes Vercel Web Analytics automatically (see [Privacy](#privacy)). Turn it on once
  under the project's **Analytics** tab in the Vercel dashboard; counts are kept per project across deployments.
- **Time limit**: Vercel's default function limit (300 s with Fluid compute, on every plan) comfortably covers map
  lookups (at most about 45 s across retries).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `IMVT_HOST` | `0.0.0.0` | Address the server binds to |
| `IMVT_PORT` | `8080` | Port the server listens on |
| `IMVT_OVERPASS_URL` | `https://overpass-api.de/api/interpreter,https://overpass.kumi.systems/api/interpreter` | Overpass API endpoints for OpenStreetMap queries: one URL or a comma-separated list, tried in order (see [Reliable map import](#reliable-map-import)) |
| `IMVT_CACHE_DIR` | `~/.cache/imvt` (`/data/cache` in Docker) | Directory for cached Overpass responses (7-day expiry, 200 MB cap, least recently used removed first). `off` disables the cache |
| `IMVT_CORS_ORIGINS` | none | Comma-separated origins allowed to call the API from a browser |
| `IMVT_TILE_URL` | OpenStreetMap standard tiles (`https://tile.openstreetmap.org/{z}/{x}/{y}.png`) | Tile URL template for the street map. The OSMF server is for light use only ([policy](https://operations.osmfoundation.org/policies/tiles/)); use another provider for a busy site |
| `IMVT_TILE_ATTRIBUTION` | "© OpenStreetMap contributors · Report a map problem" | Credit shown on the street map (HTML links allowed). Set it to your provider's required credit when you change `IMVT_TILE_URL` |
| `IMVT_IMAGERY` | on | Set to `off` to hide the satellite layer |
| `IMVT_IMAGERY_ATTRIBUTION` | "Powered by Esri \| Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community" | Credit shown on the satellite layer (HTML links allowed) |
| `IMVT_ANALYTICS` | on, on Vercel only | Set to `off` to leave out the Vercel Web Analytics script even on Vercel |
| `IMVT_IMAGERY_URL` | Esri World Imagery tile URL (`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}`) | Leaflet tile URL template using `{z}`, `{x}` and `{y}` placeholders for the satellite background. Set to `off` to hide the satellite layer; reported by `/api/health` as `imagery_url` |

The map settings reach the page through `GET /api/config`; if it is unreachable the page uses the defaults above.

### Reliable map import

Junctions are read from [OpenStreetMap](https://www.openstreetmap.org/) through the public
[Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API). IMVT tries each server in
`IMVT_OVERPASS_URL` in turn. On a 429, a 5xx or a timeout it retries the same server after 0.5 s, 1 s and 2 s, then
moves to the next server. A whole lookup is limited to 45 s. If nothing answers, `/api/junction` returns
`503` with `{"detail": "...", "code": "map_server_unavailable"}`.

The built-in list holds two well-known public instances from the OSM wiki's list of Overpass servers:
`https://overpass-api.de/api/interpreter` (the main instance) and `https://overpass.kumi.systems/api/interpreter`.
To add more, or to use your own server, set `IMVT_OVERPASS_URL` to a comma-separated list, for example
`IMVT_OVERPASS_URL="https://overpass.example.org/api/interpreter,https://overpass-api.de/api/interpreter"`.
Public servers have fair-use limits, so please keep the cache on.

Responses are cached on disk by rounded position and radius (`IMVT_CACHE_DIR`). With Docker Compose the cache lives in
the `imvt-cache` volume; `install.sh` creates the cache directory.

Big interchanges are handled too: the junction grows to cover candidates up to 180 m from the pin, bridges and tunnels
that cross it mark the matching road as a **flyover**, parallel roads 8-40 m beside a flyover road become **service
roads**, and roads that join far from the centre get a joining-point offset (up to 12 roads). If no junction is found,
`/api/junction` answers `404` with `code: "no_junction"` and a `fallback` template laid along the nearest roads.
`/api/nearby_roads?lat=&lon=&radius_m=200` returns the drivable ways around a point as GeoJSON.

## How the model works

The analytic engine follows HCM 2000 signal and unsignalised delay methods, with IRC:SP:41
width-based saturation flow and Webster timing. Every assumption, formula and default is in
[docs/methodology.md](docs/methodology.md).

## Limitations

- IMVT is a planning-level tool. It gives relative comparisons between designs and is not a substitute for a traffic impact study.
- Results depend on real counts. Default volumes are placeholders and should be replaced with surveyed turning counts.
- OpenStreetMap data quality varies. Lane counts, one-way tags and missing arms are common, so check the geometry first.
- Mixed traffic is approximated with PCU factors in the analytic engine. Lane discipline and informal crossings are not modelled explicitly.
- Lane-discipline mode can occasionally show small (<1 m) vehicle overlaps at very high demand.
- The live simulation is a visual, plausibility-level model (IDM car-following, gap reservation at conflicts, two-wheeler
  lateral offsets). There are no lane changes or pedestrians yet, and free-left slips are drawn with a generous radius. Use the
  analytic or SUMO engine for numbers.

## Roadmap

- Count vehicles from images and video with a detection model, to fill in turning volumes.
- Calibrate the SUMO model against observed queues and delays.
- Save and reopen projects.
- Windows support.

## Running the tests

```sh
bash scripts/run-tests.sh              # ruff, pytest, then node --test web-tests/
bash scripts/run-tests.sh --docker     # also build the image and check /api/health in a temporary container
bash scripts/run-tests.sh --install    # also run install.sh into a temporary prefix and check `imvt version`
```

The script exits non-zero if any step fails. It skips the node step with a notice when node is not installed.

To run the test gate automatically before every push, install the pre-push hook:

```sh
bash scripts/install-hooks.sh          # bypass once with: git push --no-verify
```

The browser end-to-end test is optional. It needs Playwright and a Chromium build:

```sh
pip install playwright && playwright install chromium
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the test gate, the pre-push hook, the pull request flow and how releases are cut.

## Privacy

The public demo on Vercel counts page views with Vercel Web Analytics (cookieless, no personal data). The script is
only added when the app runs on Vercel (`VERCEL` is set) and `IMVT_ANALYTICS` is not `off`; Docker and Linux
installs include no analytics.

## Licence

IMVT is released under the [MIT licence](LICENSE). Third-party software, data and imagery terms are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Copyright (c) 2026 Sanketh Reddy and IMVT contributors.

## Data attribution

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, available under the
Open Database Licence (ODbL). Map tiles are shown with the attribution the web UI displays.
Google Maps and Apple Maps links are only used to read the coordinates they contain. IMVT does not
store or redistribute map imagery from either provider.
