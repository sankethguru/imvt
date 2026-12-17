# Changelog

All notable changes to IMVT are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). To cut a release see "Releasing" in
[CONTRIBUTING.md](CONTRIBUTING.md).

## [Unreleased]

## [0.18.1] - 2026-12-17

### Changed
- Merge and split points are real merges: no junction box, stop line or zebra. A ramp joins as an extra kerb lane (merge lane, 120 m by default, adjustable 60–250 m in the M/S card) that tapers into the road; cars zip in using gaps without stopping. A split gets a 100 m exit lane. The analytic engine uses merge capacity.
- A new junction can sit as close as about 42 m to another junction's stop line (was 92 m).

### Fixed
- Drawing a road with the pen from a merge or split point adds a road to it instead of failing.
- A ramp that starts or ends within 60 m of a junction becomes a road of that junction; on a median, IMVT picks the carriageway going the ramp's way.
- Vehicles no longer slow down or jerk where a link joins two junctions (including flyover to ground); the speed limit changes gradually.

## [0.18.0] - 2026-12-17

### Added
- Flyovers toolbar section. Flyover block: draw a flyover (Flyover 1 or 2, Underpass 1 or 2) along the map; it looks like a normal road with lanes and markings, in a lighter tone (darker for underpasses), with its traffic on top. Ramp block: climbs one or two levels. Where a ramp joins or leaves a flyover, a merge (M1) or split (S1) junction appears in its own colour, with the normal junction card.

### Changed
- Only ramp traffic uses a flyover; junction through traffic stays at ground. The road card's "Level at this junction" control is replaced by the flyover blocks (older files show a note with a Remove button).
- Road shapes can hold up to 200 points, and drawn roads are simplified automatically.

### Fixed
- The Connect tool returns to Select after linking two junctions, and only the active tool is highlighted.

## [0.17.2] - 2026-12-17

### Changed
- Road card: one clear "Level at this junction: At grade / Flyover / Underpass" control. The ramp settings (Starts at / Ends at) are under "Make this a ramp…".

### Added
- Putting a road on a flyover or underpass offers to do the same for the opposite road, so both directions go over (one undo step).
- Flyovers over a junction are drawn as a raised deck with the through traffic on top; underpasses are shown tinted beneath.

### Fixed
- Ctrl+Z / Ctrl+Y now work while the road card has focus.

## [0.17.1] - 2026-12-17

### Added
- Roads without junctions carry traffic: a road that meets nothing at its level (for example a flyover passing over everything) is simulated end to end, with an entry box at its start (both ends if two-way). It doesn't add a junction chip. Networks can hold 16 junctions plus such roads (24 in all).

### Changed
- One editor: the separate Draw roads mode is retired. Its drawing, levels and flyover tools live in the junction editor. Files saved from Draw roads are converted to the junction editor when you open them.
- Analytic engine: two roads meeting end to end with no signal or roundabout are treated as continuous flow (no junction delay).

## [0.17.0] - 2026-12-16

### Added
- Junction editor: the Draw road pen now creates junctions. Where a drawn road meets or crosses a road at the same level, IMVT adds a full junction there. Roads can start in empty space, snap anywhere across a road's width, and the road you will join lights up.
- Junction editor: road levels. "Starts at" and "Ends at" (Ground, Flyover, Underpass) in the road panel and pen bar; different levels make a ramp. Roads on different levels cross without a junction.
- Junction editor: flyovers are drawn as raised decks with their traffic on top; ramps are shaded between levels. A ramp joining a flyover at a shallow angle merges at the kerb edge and gives way.
- Junction editor: tracing guide (faint map with an opacity slider) and a "Levels" key.

## [0.16.0] - 2026-12-16

### Changed
- Draw roads: junctions IMVT finds get the same shape as the 3-arm and 4-arm templates: zebra crossings, automatic corner radius and clockwise roads.
- Draw roads: two one-way roads drawn side by side in opposite directions become one divided road with a median.
- Draw roads: a ramp that comes down near a junction now joins at least 60 m before it, not inside the junction.
- Draw roads: junctions with three or more roads start as signals with automatic timing (you can change this).

### Added
- Draw roads: pick a junction, then a road, to open the same road panel as the template editor (free left, bus lane, flare, zebra, dividers, corner radius, flyover). Your settings and the junction's control are kept when IMVT rebuilds the junctions.

## [0.15.2] - 2026-12-16

### Added
- Junction editor: a Draw road pen. Start at a road end to extend that road along your clicks, or at a junction's centre to add a new road. Finish on another junction's free road end to link the two. Double-click or Enter finishes, Esc cancels, and undo works. Flyover and Underpass stay in the road panel.

## [0.15.1] - 2026-12-16

### Added
- Draw roads: roads are cut into pieces at junctions, so you can delete the stretch before a junction or give one side its own lanes and direction. Where two pieces just meet end to end, they stay one road (with a lane change if the lane counts differ).
- Draw roads: "Split here" cuts a selected road where you tap, to change lanes partway along.
- Draw roads: "Delete Jx and its links" removes the road pieces that only lead to that junction, and dragging a junction marker moves all the joined road ends. Both can be undone.

### Fixed
- Draw roads: ramps join and leave at the kerb edge of the road (left side), run alongside it and taper in, instead of meeting the middle of a flyover. Merging traffic enters the kerb lane.

## [0.15.0] - 2026-12-16

### Changed
- Draw roads: one Draw road tool. Each end of a road takes the level of the road it snaps to, so a road from a flyover down to a ground road becomes a ramp by itself. "Starts at" and "Ends at" let you change either end.
- Draw roads: merges and splits are found from the road's shape (a one-way road or ramp joining at a shallow angle), whichever tool drew it.
- Draw roads: roads are drawn and simulated as smooth curves through the points you click.
- Draw roads: the Junctions panel sits below the map buttons and folds down to a "Junctions (n)" button.

### Added
- Draw roads: Two-way / One-way switch, a Reverse button, lanes for each direction, and direction arrows on the road.

### Fixed
- Draw roads: any road can be selected and edited (lanes, direction, levels) after IMVT has found the junctions; tap again to reach a road under a flyover.

## [0.14.2] - 2026-12-15

### Fixed
- Draw roads: opening a saved or imported file rebuilds the model from the drawing straight away (your traffic counts and turn percentages are kept), so fixes apply without editing first.
- Draw roads: ground roads are no longer drawn twice while traffic runs; flyover decks still sit over the ground traffic.
- Draw roads: the road-levels legend is now a small "Levels" button and no longer covers the play controls.

## [0.14.1] - 2026-12-15

### Fixed
- Draw roads: cars on flyovers and ramps no longer disappear under the grey road; vehicles are drawn level by level (underpass, ground, flyover).
- Draw roads: a ramp that starts or ends partway along another road now joins it as a merge or split instead of becoming a loose road with its own traffic.
- Draw roads: traffic now takes exit ramps (20% by default, editable).
- Draw roads: ramp merges and splits default to give way.
- Draw roads: distances are measured from your drawing, not from a far-away point, so lengths are accurate.

## [0.14.0] - 2026-12-15

### Added
- **Draw roads (new way to build junctions)**: start from a blank map, or trace over a faint map, and draw the roads
  yourself. Give each road a level (Ground, Flyover or Underpass), lanes, one-way and speed; ramps climb between levels.
  IMVT finds the junctions wherever roads meet at the same level, lists them, and asks how each is controlled (Signal,
  Roundabout, Give way or Uncontrolled). Ramp merges and splits are handled automatically, and roads on different
  levels pass over each other with no junction. The animation, the numbers, SUMO and the signal plan all work on
  drawn roads. Start it from **New → Draw roads…**. The junction-by-junction editor is still there.
- Networks can now have up to 16 junctions (was 4).

### Changed
- Automatic deployments of the public demo are paused for now.

## [0.13.2] - 2026-12-10

### Changed
- **Roads can be up to 2 km long** (was 400 m), so link roads between junctions can be up to about 4 km. Lane changes,
  bus lanes and Build objects work along the whole length. Long roads start with traffic already on them, so the
  junction is busy as soon as it loads.
- SUMO warns when a run is too short for traffic to cross the longest road, which would undercount flow.

### Fixed
- Vehicles flickered between detailed drawings and plain colour blocks in heavy traffic. The switch now waits for a
  clear change in load and stays put for at least 2 seconds, and a whole network switches together.
- The Length box kept showing a value above the limit after it was corrected.

## [0.13.1] - 2026-12-09

### Added
- **Visitor counts on the public demo** via Vercel Web Analytics (cookieless page-view counting; only when the app runs
  on Vercel, and it can be switched off with `IMVT_ANALYTICS=off`).
- The map and satellite sources can be changed at deploy time (`IMVT_TILE_URL`, `IMVT_IMAGERY_URL` and their
  attributions, or `IMVT_IMAGERY=off`) without a new release.
- **THIRD_PARTY_NOTICES.md** lists the libraries, map data and services IMVT uses, with their licences.

### Changed
- Map credits: the satellite layer now shows "Powered by Esri" with its imagery sources, and the map shows a
  "Report a map problem" link for OpenStreetMap.

## [0.13.0] - 2026-12-09

### Added
- **Warnings when traffic has nowhere to go**: if a turn has traffic but no road leaves in that direction (or the
  road has no outgoing lanes), the junction chip shows an amber "!" and the results explain it with the fix. Before,
  that traffic was silently left out.
- The numbers now handle **roundabouts with 3–4 entry and circulating lanes**, with a small, conservative credit for
  large rings (1–2 lane results are unchanged).

### Changed
- **Roundabouts behave realistically in the animation**: every ring lane is a real lane; vehicles pick a ring lane on
  entry (following the textbook rule as strictly as the lane-discipline slider says), move outward before their exit,
  and give way only to the lanes they cross. Circulating traffic keeps priority and the ring runs at a speed suited to
  its size. On a large 4-lane ring at 1.5× demand, no vehicle stalls on the ring any more and every entry flows.
- **SUMO models a real ring** at roundabouts instead of a plain junction.

### Fixed
- Minor roundabout entries could get no traffic through at all, because the ring was driven as a single lane.
- Vehicles that had been given a gap stopped in the roundabout mouth, and ring traffic crawled at the speed of the entry
  corner.
- Vehicles jumped backwards and bunched up where a link road meets the next junction's road, when the two roads
  overlap slightly; they now cross the joint smoothly.

## [0.12.0] - 2026-12-09

### Added
- **Entry and exit flares** at any junction: in the road panel, widen a road by up to 3 lanes for its last stretch
  before the junction (for example "+1 lane over 30 m"), and the same on the way out. Flares show up as lane changes
  too, so the animation, the numbers and SUMO all use the extra lanes.
- **New roundabouts get an entry flare automatically** (+1 lane over 30 m on each road), with Undo.
- **Corner radius** per road: Auto, Sharp, Normal, Smooth or a custom size. Kerbs curve accordingly, roundabouts get
  curved entries and exits with proper splitter islands, and vehicles take wider corners faster (in the animation,
  the numbers and SUMO).
- **Zebra crossing switch** for each road, to hide the zebra where there isn't one (it's visual only for now).
- **Lane divider** in the Build palette: place it on any lane line and drag its ends. Choose painted, bollards or
  concrete. Bollards and concrete stop all lane changes across it; a painted line is respected as well as the
  junction's lane discipline says. Works in the animation, the numbers and SUMO.

## [0.11.0] - 2026-12-09

### Added
- **Lane changes along a road**: roads can widen or narrow partway along, for example 2 lanes at the junction and 1
  lane beyond 80 m. Incoming and outgoing lanes change independently, at their own points, each with a smooth taper
  (automatic from the speed limit, or a length you set). Add them in the road panel's **Lane changes** section or
  drag the diamond handles on the map. Where lanes drop, traffic merges in turn and a bottleneck forms, in the
  animation, the numbers and SUMO.
- **Link roads taper smoothly** where the roads at each end have different numbers of lanes, instead of a hard step.
- **Resize roundabouts**: drag the handle on the edge of the ring, or set **Diameter** and **Circulating lanes** in the
  Control menu.
- **Fit roundabout to map**: matches the roundabout's centre and size to OpenStreetMap. If it sees a bridge over the
  roundabout it suggests setting that road to Flyover (it never changes it for you).
- **Rotary flyovers**: set a road at a roundabout to Flyover or Underpass and its straight-through traffic passes over
  (or under) the ring, in the animation, the numbers and SUMO.

### Changed
- Better readability everywhere: text now has enough contrast in light and dark mode, and labels on the map always
  have a solid backing. An automated check keeps it that way.

### Fixed
- Roads at a roundabout kept only a straight line: their bends, length and editing tools are back, and they meet the
  ring at their real angle.
- The **Add a junction here** popup was unreadable in dark mode, and the prompt covered its title.
- The "Tap a road to edit it" hint covered the Option B badge.

## [0.10.0] - 2026-12-08

### Added
- **Signal plan editor**: a **Map | Signal plan** switch in the junction bar. A grid shows every road's left, straight
  and right turns against the phases; click a cell to make it green or red. Amber and all-red run automatically between
  phases. Each road's signal head shows arrow lamps for the selected phase, and you can click a lamp too. Add, copy,
  move or delete phases, set green times, start from a preset (one road at a time, opposite roads together, leading
  right turn), and see the whole cycle as a bar. The animation, the numbers and SUMO all run the same plan.
- **Conflict warnings** in the signal plan: turns whose paths cross, or that feed the same exit road, while both are
  green are outlined in orange and explained. The plan still runs; the numbers list the same warnings.
- **Bus lanes**: a kerbside, buses-only lane on any road with two or more entry lanes, painted red with BUS ONLY
  markings. Run it along the whole road or part of it (drag the handles or type the distances); it stops before the
  junction so left-turning traffic can move across. An **Obeyed by other traffic** slider sets how many other vehicles
  keep out. Works in the animation, the numbers and SUMO. Signals stay the same for everyone.
- **Bus vs other-traffic delay**: when a road has a bus lane, the metric strip and the numbers show average delay for
  buses and for other traffic separately.

### Changed
- The phase checkboxes in the advanced table editor are replaced by a summary and an **Edit in Signal plan** button.

## [0.9.1] - 2026-12-07

### Added
- **Demo network on first visit**: a four-junction network loads by itself the first time you open IMVT and starts
  playing. Saved work still wins, and Start fresh still gives an empty map.
- **Load demo data** button in the top bar (in the More menu on phones). It asks whether to save your current work first.
- Footer credit ("Built by Sanketh & Claude") and a link to the project on GitHub.

## [0.9.0] - 2026-12-07

### Added
- **Precise road alignment**: free dragging by default (an optional 1° or 5° snap), an exact **Bearing** field to 0.1°
  with ◀ ▶ nudges (0.5°, Shift 0.1°), arrow-key nudges, finer dragging as you zoom in, and an exact **Length** field.
- **Fit to map road**: lines a road up with the real street from OpenStreetMap (angle, bends and joining point), with
  Undo. **Fit all roads to map** is in the Control menu.
- **Rotate the whole junction precisely**: a "Rotate by" field and ◀ ▶ nudges in Rotate mode, arrow keys, and an Alt
  fine mode for ring dragging.
- **Parallel with…**: you choose which roads are parallel (split carriageways, service roads, parallel roads), with
  suggestions. Groups and traffic split percentages stay fixed however you rotate roads, also on phones.
- **Speed limit per road** (10–120 km/h), used by the live simulation, the numbers and SUMO. Imports read speed limits
  from OpenStreetMap.
- **Kerbside lane: left turns only**, with LEFT ONLY lane markings.
- **Highway volumes**: 15,000 veh/h per road runs smoothly (60 fps at 1× and 5× in testing). A "N on screen · M waiting
  to enter" counter shows in the metric strip, and vehicles are drawn simply when there are very many.
- **Start fresh** button: Save and start fresh, Start fresh without saving, or Cancel, with a summary of what will be lost.

### Changed
- **Free left** no longer builds a separate slip road. Left-turning traffic uses the normal junction corner without
  waiting for the signal, gives way to crossing traffic, and can be held up by a through vehicle waiting at red in the
  kerbside lane. The numbers report how often that happens. Older designs open the new way automatically.
- Older designs are converted once to explicit parallel groups when opened or imported.

### Fixed
- The traffic split section appeared and disappeared while aligning roads, because parallel roads were decided by angle.
- Roads couldn't be rotated to within 15° of a parallel road, even when grouped or joining the junction apart.
- SUMO could switch the wrong turning movements at signals under left-hand traffic, which skewed some SUMO results.
- SUMO roads now use each road's length (at least 60 m) instead of a fixed 200 m, so long queues have room.

## [0.8.0] - 2026-12-06

### Added
- **Junction networks**: up to four junctions (a 2×2 grid) joined by link roads. Add a junction on the map (blank or found
  from OpenStreetMap), **Connect** two roads to make a link road, or **Import nearby junctions** from OpenStreetMap.
  A junction picker switches which one you edit.
- **Traffic panel**: enter vehicles per hour where traffic enters the network and turn percentages at every road. Traffic
  on link roads and inside every junction is worked out for you, so what leaves one junction arrives at the next.
- **Spillback**: when a link road's queue fills it, the queue backs into the junction upstream, in the live simulation,
  the numbers and SUMO.
- **Signal offsets and Green wave**: set an offset per junction, or pick a route and speed and let IMVT set a common cycle
  and offsets. The numbers apply the standard progression benefit to coordinated traffic.
- **Network results**: totals for the whole network, results per junction, and a Links table with volumes, queues and
  spillback flags. Option A vs B compares whole networks.
- SUMO runs the whole network as one simulation.
- **What's new** panel: click the version number in the header (or "What's new" in the ⋯ menu on phones) to see every
  release's new features, changes and bug fixes. After an update, a dot and a one-time toast point to it.

### Changed
- Exported files use a new format (`version: 2`) holding networks. Older files and saved work open automatically as a
  one-junction network.

### Fixed
- Release notes for earlier versions now list the bug fixes each release actually shipped.

## [0.7.0] - 2026-12-06

### Added
- **Build palette** on the tool rail: Transit (kerbside bus stop, bus bay), Barriers (barricade/cones, median barrier,
  kerb railing) and Signs (speed breaker). A ghost follows the cursor, snaps to the kerb or lane, and is green where it
  can be placed or red with a reason. Stretch items are dragged along the road. Every object has its own panel, can be
  dragged and deleted, and is covered by undo/redo.
- **Bus stops** where buses, autos, taxis, cars and two-wheelers stop according to an editable share and dwell time.
  Kerbside stops block the lane; bays take vehicles off the road.
- **Barricades** close lanes (traffic merges before them), **median barriers** block right turns and U-turns,
  **speed breakers** slow traffic, and **kerb railings** are drawn ready for pedestrian crossings later.
- All three engines model the objects: the live simulation, the analytic numbers (bus-blockage capacity factor,
  lane-closure bottlenecks, turn bans, speed-breaker delay) and SUMO (real bus stops, closed lanes, speed limits).
  Results include plain-language notes such as "Kerbside bus stop on N reduces N's capacity by 13%".
- Bus stops are imported from OpenStreetMap.
- **Taxi** is a separate vehicle type (default mix: cars 21%, taxis 4%).

### Fixed
- The header subtitle no longer wraps at mid-size widths.
- The phone toolbar's Edit button is shown again.

## [0.6.1] - 2026-12-06

### Fixed
- Vercel deployments: `pyproject.toml` names the FastAPI entrypoint (`imvt.api:app`), so Vercel finds the app.
- On Vercel the map-data cache uses the temporary folder, because the home folder is read-only there.

### Added
- `.vercelignore` keeps the function bundle to the app itself.
- README section "Deploy on Vercel" (no SUMO there; short-lived cache).
- A test that the app starts without SUMO and with a read-only home folder.



## [0.6.0] - 2026-12-05

### Added
- One-way roads are drawn as a single carriageway centred on the road line, with direction arrows. Two-way roads with
  unequal lane counts size each half by its own lanes.
- Underpasses: each road can be at grade, a flyover or an underpass. An underpass is drawn as a cutting, a tunnel portal
  and a dashed tunnel outline beneath the junction, and vehicles inside it are drawn underneath. A flyover and an underpass
  can share one junction.
- Splitting a movement over parallel destination roads (for example the two carriageways of a split road), with automatic
  shares or user-set weights. Results report the shares used.
- `/api/health` reports `sumo_version` (null when SUMO is not installed).
- Automatic releases: when CI passes on `main`, a workflow tags the version in `imvt/__init__.py` and publishes a GitHub
  Release using the matching section of this file.
- `scripts/bump-version.sh` to bump the version and start a changelog entry. Releases for 0.1.0 to 0.5.0 are backfilled.
- CI checks that the version in `imvt/__init__.py` matches the newest changelog entry.

### Changed
- SUMO is now included by default. The Docker image and the default Compose file build with it, and `install.sh`
  installs it when it can (`--no-sumo` skips it).
- `docker-compose.sumo.yml` is replaced by `docker-compose.slim.yml`, which builds the small analytic-only image.
- The CI Docker job builds the default image and checks that `/api/health` reports a SUMO version.
- The engine selector shows "SUMO (not installed)", disabled, when SUMO is missing.

### Fixed
- One-way roads were drawn as two-way roads with an empty, unmarked opposite half.
- Turning traffic used only one of two parallel roads (split carriageways or separate parallel roads).
- Release workflow: when GitHub refuses to create a tag for an old release, the run now publishes the current version
  first and skips the old tag with a warning instead of failing.

## [0.5.0] - 2026-12-05

### Added
- Cleaner layout: one search box with Go, a New menu (pick on the map, paste a link, blank templates, import), a slim tool
  rail, a road panel docked beside the map, a compact simulation pill and toasts.
- Movable geometry: move the junction centre only or everything, rotate the junction, offset each road's joining point,
  nudge with the arrow keys.
- Big junctions: up to 12 roads, a flyover toggle per road, and service roads beside a main road that carry turning traffic.
- Reliable import: several Overpass servers with retries and failover, an on-disk response cache, wider search for big
  junctions, bridges read as flyovers, parallel roads read as service roads, and a suggested layout when no clear junction
  is found.
- `/api/nearby_roads` returns the drivable ways around a point.

### Changed
- One design by default. Option B and the comparison appear when "Compare with another option" is pressed.
- `IMVT_OVERPASS_URL` accepts a comma-separated list. `/api/junction` answers 503 with `map_server_unavailable` when no
  server responds.

### Fixed
- There was no way to start over at a new location; the New menu now clears the junction and lets you pick another.
- A junction could not be moved independently of its roads. The centre can now be moved or rotated, and each road's
  joining point offset.
- Map lookups failed with a raw "502 Bad Gateway" error when the public map server was busy. Lookups now retry, fail over
  to a backup server and show a friendly message.
- The tool bar, road panel and simulation controls covered much of the map; they are now compact or docked beside it.

## [0.4.0] - 2026-12-05

### Added
- Curved roads: add, drag and remove bend points, straighten a road, and pick up real road bends from OpenStreetMap.
- Lane discipline (Strict, Moderate or Chaotic) per design for the live simulation, with continuous lateral positioning,
  gap filling by two-wheelers and autos, and stop-line creep.

### Changed
- The SUMO engine uses a road's bend points as its edge shape.

## [0.3.0] - 2026-12-05

### Added
- Visual-first map workspace: the junction is drawn to scale over OpenStreetMap, satellite imagery or your own image, and
  vehicles animate immediately.
- Map editor for roads: lanes, divider, one-way, free left, length, bearing and length handles, add and delete roads, move
  the junction, control type, undo and redo.
- Design A and B with a split view, linked clocks, metric strips and a "B vs A" headline.
- Image overlay with opacity, scale, rotation and position.
- Estimated default volumes on import and for templates, median and traffic-signal detection, `/api/junctions`
  candidates and a configurable imagery URL (`IMVT_IMAGERY_URL`).
- Mobile layout with an edit button and a bottom-sheet road card.

### Fixed
- Junctions imported from OpenStreetMap had no traffic (every volume was 0), so no vehicles moved. Imports and templates
  now come with estimated volumes, marked "Estimated volumes" until real counts are entered.
- The live animation was hidden behind Compare. It now runs on the map as soon as a junction loads.

## [0.2.0] - 2026-12-05

### Added
- Lane-level junction view with stop lines, zebra crossings, signal heads, a phase stepper, level-of-service tint, flyover
  decks, free-left islands and roundabout splitters.
- Engineering flow diagram with PCU and vehicle boxes, volume ribbons, V/C and LOS, exported as SVG or PNG.
- Live in-browser simulation of mixed traffic, with baseline and proposed on linked clocks, demand and two-wheeler-share
  sliders, a metric strip, jam highlighting and light and dark themes.
- Results tabs: Summary, Flow diagram, Junction and Live simulation.

### Changed
- Docker labels and the systemd unit point at the project repository. CI actions are updated to current versions.

### Fixed
- The Docker image build failed because of a pip option that the wheel step does not accept.

## [0.1.0] - 2026-12-05

### Added
- First release: locate a junction from coordinates, a pasted map link or a map pin; import geometry from OpenStreetMap.
- Analytic engine based on HCM and IRC methods for signals, roundabouts and uncontrolled junctions, with an optional SUMO
  microsimulation.
- Baseline versus proposed comparison with deltas, per-movement LOS and a plain-English summary.
- Web UI, JSON import and export, REST API, command-line tool, Docker image, Linux installer and systemd unit.
