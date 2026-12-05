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
- Analytic engine based on HCM and IRC methods, with an optional SUMO microsimulation.
- Baseline versus proposed comparison with deltas, per-movement LOS and a plain-English summary.
- Web UI, JSON import and export, a REST API and a command-line tool.
- **Visuals** (v0.2): a lane-level junction view with a signal-phase stepper, an engineering flow diagram
  (PCU and vehicle boxes, volume ribbons, V/C and LOS, SVG and PNG export), and a live in-browser
  simulation of Indian mixed traffic, with baseline and proposed running side by side on one clock.

## What's new in v0.4

- **Curved roads**: select a road, tap **+** to add bend points, drag them to shape the road, and double-click or long-press one
  to remove it. **Straighten road** resets the shape. Imports from OpenStreetMap pick up real road bends automatically.
- **Lane discipline**: in the Tune panel, set each design to Strict, Moderate or Chaotic (a 0–1 slider). At low discipline,
  vehicles use the whole carriageway, two-wheelers and autos fill gaps and creep to the front, and cars straddle lanes. This
  affects the live simulation only. The analytic numbers already size capacity by carriageway width (IRC:SP:41).

## Screenshots

**Map workspace (v0.3)**: draw or import a junction and vehicles start moving immediately. Split view runs Design A
and Design B on the same random traffic. Here the signal is replaced with a roundabout.

![Workspace split view](docs/img/workspace-split.png)

**Edit roads on the map**: tap a road to change lanes, divider, one-way, free left or length, or to delete it. Drag its
end to rotate or extend it, add new roads, and undo or redo. Layers: OpenStreetMap, satellite, or your own image to trace.

![Map editor](docs/img/map-editor.png)

**Flow diagram**: an engineering flow sheet generated from the scenario and results.

![Flow diagram](docs/img/flow-diagram.png)

**Junction view**: lanes tinted by level of service. Here the proposed design adds a flyover.

![Junction view](docs/img/junction-view.png)

**Live simulation**: the same random traffic through both designs. Queues build at red lights and
jammed vehicles turn red. Sliders set demand and the two-wheeler share live.

![Live simulation](docs/img/live-simulation.png)

## Quick start

```sh
git clone https://github.com/sankethguru/imvt.git
cd imvt
```

### Docker

```sh
docker build -t imvt .
docker run --rm -p 8080:8080 imvt
```

Or with Compose:

```sh
docker compose up -d --build
```

To include the SUMO microsimulator:

```sh
docker compose -f docker-compose.yml -f docker-compose.sumo.yml up -d --build
```

Open http://localhost:8080.

### Linux installer

```sh
./install.sh                     # into ~/.local/share/imvt, linked as ~/.local/bin/imvt
sudo ./install.sh --service      # as root: /opt/imvt plus a systemd service on 127.0.0.1:8080
./install.sh --with-sumo         # optional: also installs SUMO (as root it does so automatically)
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

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `IMVT_HOST` | `0.0.0.0` | Address the server binds to |
| `IMVT_PORT` | `8080` | Port the server listens on |
| `IMVT_OVERPASS_URL` | `https://overpass-api.de/api/interpreter` | Overpass API endpoint used for OpenStreetMap queries |
| `IMVT_CORS_ORIGINS` | none | Comma-separated origins allowed to call the API from a browser |
| `IMVT_IMAGERY_URL` | Esri World Imagery tile URL (`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}`) | Leaflet tile URL template using `{z}`, `{x}` and `{y}` placeholders for the satellite background. Set to `off` to hide the satellite layer; reported by `/api/health` as `imagery_url` |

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

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the test gate, the pre-push hook and the pull request flow.

## Licence

IMVT is released under the [MIT licence](LICENSE). Copyright (c) 2026 Sanketh Reddy and IMVT contributors.

## Data attribution

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, available under the
Open Database Licence (ODbL). Map tiles are shown with the attribution the web UI displays.
Google Maps and Apple Maps links are only used to read the coordinates they contain. IMVT does not
store or redistribute map imagery from either provider.
