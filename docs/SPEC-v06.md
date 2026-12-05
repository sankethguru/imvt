# IMVT v0.6: one-way roads, underpasses, parallel-road splits, SUMO by default, automatic releases

## Data contract (done by the PM in `imvt/models.py`)
- `Approach.grade_sep: "none" | "flyover" | "underpass"`. `flyover: bool` is kept as a synced alias: old files with
  `flyover: true` load as `grade_sep="flyover"`, and `flyover` = `grade_sep != "none"`, so existing traffic logic keeps working.
- `Movement.split: dict[approach_id, weight] | None`: shares of a movement across **parallel destination roads**. `None`
  means automatic. `MovementResult.split` reports the normalised shares used.

## A. One-way roads and underpasses (owner: Agent O)
Owns `geom.js`, `draw-roads.js`, `junction-view.js`, `map-editor.js`, `map-editor.css` and `scenario-edit.js`.
- **One-way geometry**: when a road has 0 entry lanes (exit only) or 0 exit lanes (entry only), it is a single carriageway
  **centred on the road line**. There is no centre line or median, lanes spread evenly across the width, the kerbs sit at
  ±(n × lane width)/2, and the mouth, stop line and paths are recomputed to match.
- **Two-way roads** with unequal lanes: each half is sized by its own lane count (kerbs asymmetric), no longer by the larger
  of the two.
- Draw **direction arrows** on one-way roads (white chevrons every ~25 m) in draw-roads, junction-view and the map editor's
  road outline.
- **Underpass**: the road panel's toggle becomes a 3-way segmented control **At grade / Flyover / Underpass** (sets
  `grade_sep` and keeps `flyover` plus the through movement's `grade_separated` in sync).
  - Drawing in draw-roads and junction-view: on each side of the junction the through lanes descend in a cutting (darker
    asphalt, retaining-wall edges drawn as thick dark lines with short hatch ticks, tapering ramp 40–60 m long) ending at a
    tunnel portal (a thick bar) at the junction box edge.
  - Under the junction, the tunnel's through lanes are drawn as a dashed outline **beneath** the at-grade surface.
  - Vehicles on underpass movements are drawn **under** the at-grade layer at ~45% opacity while in the tunnel.
  - At-grade turns still use the main road's surface lanes (or its service roads when present, as with flyovers).
- A flyover on one road and an underpass on the crossing road must both render correctly at the same junction.
- Tests (node): one-way kerbs symmetric about the axis and lane count correct; unequal two-way halves; underpass
  `grade_sep` sync; `scenario-edit` helpers (`setGradeSep(s, id, mode)`); old `flyover: true` data still works.

## B. Splitting traffic over parallel roads (owner: Agent P)
Owns `imvt/engine/geometry.py`, `analytic.py`, `sumo.py`, `sim.js`, `sim-layer.js`, `flow-diagram.js`, the movement and
road panel UI bits in `app.js`, and their tests. **Do not edit `geom.js` until Agent O has finished.** O creates the file
`/tmp/imvt-geom-free` when done; then you may extend `geom.js` to build one path per (movement, destination).
- Candidate destinations: all roads whose bearing is within **12°** of the best match (and within the existing 60° limit),
  that have exit lanes, excluding the origin, and respecting the flyover/service tie-break (service roads take a flyover
  road's at-grade turns). This covers split carriageways (two one-way roads) and separate parallel roads.
- Shares: `movement.split` if set (normalised over valid candidates; unknown or zero entries are ignored), else proportional
  to the candidates' `exit_lanes`.
- Python: add `destinations(scenario, from_id, turn) -> list[(to_id, share)]`. `destination()` stays (returns the
  largest share) for backward compatibility.
- Analytic: the movement's volume is unchanged at its origin. Exit-side effects only matter for roundabout circulating
  flow, so use the shares there. Report `MovementResult.split`.
- SUMO: routes or flows split by share.
- Sim: spawn chooses a destination by share (seeded RNG). geom provides one path per destination as
  `movement.paths: [{to, share, path, stopS, exitS, length}]` (keep `movement.path` = the largest share for compatibility).
  Conflicts are computed per path.
- Flow diagram: one ribbon per destination share.
- UI: the road panel gets a **Traffic split** section when a road has parallel siblings. It lists inbound turns that reach
  this road group with a slider per destination (e.g. "Left turns from E → N 60% · NR 40%"). The Advanced table gets
  a split column. Writes `movement.split`; "Auto" resets it to None.
- Tests: Python + node parity table (shared JSON) for split carriageways and parallel roads, analytic roundabout
  circulating shares, sim destination frequencies within ±5% of the shares over 2000 spawns, and SUMO route split
  (run SUMO if installed).

## C. SUMO by default and automatic releases (owner: Agent D)
Owns `Dockerfile`, `docker-compose*.yml`, `install.sh`, `.github/workflows/*`, `scripts/*`, `README.md`,
`packaging/*`, `CHANGELOG.md` (new) and `imvt/api.py` (health only).
- **SUMO by default**:
  - `Dockerfile` `WITH_SUMO` defaults to **true** (install `sumo sumo-tools`, set `SUMO_HOME`).
  - The default `docker-compose.yml` builds with SUMO.
  - Replace `docker-compose.sumo.yml` with `docker-compose.slim.yml` (`WITH_SUMO=false`) for small images.
  - `install.sh` installs SUMO by default when a supported package manager is available and root or sudo can be used,
    with `--no-sumo` to skip and a clear message when it can't.
  - `/api/health` adds `sumo_version` (from `sumo --version`, cached), or null.
  - In the UI, the engine select shows "SUMO (not installed)" disabled with a tooltip when missing.
  - README: Portainer instructions (the stack from the repo just works and includes SUMO; slim option), image size note.
- **Automatic version and releases on GitHub**:
  - A workflow `release.yml` runs on push to `main` after CI passes (use `workflow_run` on the CI workflow, success only).
    It reads `__version__` from `imvt/__init__.py`. If tag `v<version>` doesn't exist, it creates the annotated tag and a
    GitHub Release.
    - Title `IMVT v<version>`.
    - The body is that version's section from `CHANGELOG.md`, or else the commit subjects since the previous tag.
    - Permissions are `contents: write` only.
  - A one-off backfill step creates missing tags and releases for **v0.1.0–v0.5.0** at the commits that set those
    versions (find them via `git log -S'__version__ = "0.X.0"' -- imvt/__init__.py`). It is idempotent and skips tags that exist.
  - `CHANGELOG.md` covers 0.1.0–0.6.0 (Keep a Changelog style). Write it from git history and the README "What's new"
    sections, using generic wording only.
  - `scripts/bump-version.sh <major|minor|patch>` updates `__version__`, adds a dated CHANGELOG heading and prints
    next steps. Document the release flow in CONTRIBUTING.md.
  - CI must also check that `__version__` in `imvt/__init__.py` matches the top CHANGELOG entry.
- Tests: actionlint (pip or binary, if obtainable), shellcheck, YAML parse, `bash -n`, and pytest for the health field.
  The SUMO docker build can't run here, because Docker Hub is blocked. CI covers it, so make the CI docker job build the
  default (SUMO) image and smoke-test `/api/health` reporting a non-null `sumo_version`.

## PM acceptance
- Full gate green.
- A browser hands-on run of a split-carriageway road (two one-way roads) with turning traffic visibly using both.
- A one-way road drawn as a single carriageway with arrows.
- An underpass and a flyover at the same junction.
- After the push: CI green, the release workflow creates v0.6.0, and v0.1.0–v0.5.0 are backfilled.
