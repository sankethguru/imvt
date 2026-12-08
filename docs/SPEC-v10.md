# IMVT v0.10 spec: signal plan editor + bus lanes

Agreed with the user on 2026-12-08. Mockups: the "IMVT layout v0.5 mockup" design canvas, boards
"Signal plan editor · desktop" and "Bus lane · desktop". Keep the app generic (no real street or city names).

## Contract (PM-owned, `imvt/models.py`, already in place)

- `BusLane { start_m: float|None (0–400, None = whole road), end_m: float = 30 (0–200, setback before the
  junction), compliance: float = 0.7 (0..1, share of non-bus vehicles that keep out) }`. Valid only if
  `start_m is None or start_m >= end_m + 10`.
- `Approach.bus_lane: BusLane | None = None`. Requires `lanes >= 2`. The bus lane is the **kerbside entry lane**
  (leftmost, left-hand traffic). **Buses only.** No bus priority at signals: signals are the same for everyone.
- `Results.bus_delay_s`, `Results.other_delay_s` (and the same on `NetworkResults`): average delay per bus /
  per non-bus vehicle. `None` when there are no buses.
- Signals keep the existing format: `Control.phases[].movements` lists the green movements of each phase.
  Each cell is Green (listed) or Red (not listed). Amber + all-red are automatic between phases, set once per
  junction (`amber_s`, `all_red_s`). No new fields.

## A. Signal plan editor (frontend + one shared check)

1. **View switch** "Map | Signal plan" in the junction bar (desktop and mobile). Signal plan replaces the map
   area for the active junction (network: the active junction chip). Only for `control.type == "signal"`;
   otherwise show a short note with a button to switch the junction to signals.
2. **Grid**: rows = each road's allowed, non-grade-separated movements (Left / Straight / Right / U-turn if
   allowed), grouped by road ("Road N" uses the road's name if set, else its id), with turn arrows. Columns =
   phases. Each cell is a real `<button>` toggling Green ↔ Red, with an aria-label like "Road E straight, phase
   2: green". A free-left movement shows a fixed "Free left" cell (not a toggle). Banned movements are not
   listed.
3. **Phase columns**: name (editable), green seconds (5–180), ⋯ menu (Copy, Move left, Move right, Delete),
   "+ Add phase" (new phase all red). The selected phase column is highlighted and drives the preview.
4. **Junction preview** beside the grid (reuse `junction-view.js` with `phaseIndex`) + ◀ ▶ phase stepper, and
   a signal head per road: three arrow lamps (left / straight / right) lit green or red for the selected phase
   ("FREE" for a free left). Clicking a lamp toggles the same cell.
5. **Controls**: "Start from" presets (One road at a time; Opposite roads together; Leading right turn) that
   rebuild phases after a confirm; Amber s; All-red s; Auto timing (Webster) checkbox; Undo for plan edits.
   Cycle bar: each phase green + amber + all-red, proportional, labelled "P1 · 35s".
6. **Checks (warning only, never blocking)**: (a) conflicting greens: two movements from different roads both
   green in the same phase whose paths cross (use the existing conflict geometry / `destinations` helpers; a
   right turn against opposing straight counts — it still runs, giving way); (b) a movement green in no phase
   (existing "not served" message). Show a warning box naming the phase and both movements, and outline the
   cells in orange. Put the conflict logic in a pure module (`imvt/web/js/signal-plan.js` exports
   `phaseConflicts(scenario)`) with a Python twin in `imvt/engine/` and a shared parity table
   (`web-tests/signal-conflicts-v10.json`) like the green-wave one. The analytic engine adds a plain-language
   entry to `Results.warnings` for each conflict.
7. All three engines already read `control.phases`; verify by test that a plan edited in the UI changes the
   browser sim's signal states, the analytic delays and the SUMO program (SUMO test may skip without SUMO).
8. Replaces the old checkbox phase list in the advanced editor (keep a link "Edit in Signal plan").

## B. Bus lane

1. **Road panel**: a "Bus lane" section (red swatch, checkbox). Sub-line: "Kerbside lane · buses only · same
   signals as everyone". Length: "Whole road" / "Part of the road"; for part: "Starts from the junction (m)"
   and "Ends before the junction (m)" fields (defaults 290 / 30, clamped to the road length). "Obeyed by other
   traffic" slider 0–100 % (default 70 %) with a plain hint ("About 3 in 10 other vehicles drive in it
   anyway"). Disabled with a reason when the road has < 2 entry lanes or is exit-only.
2. **Map**: the kerbside entry lane between start and end painted red-tinted with repeated "BUS ONLY"
   markings (draw-roads), solid white line beside it; two draggable blue handles at the ends on the selected
   road (snap 1 m); works on curved roads (use the road polyline).
3. **Browser sim** (`sim.js`): buses use the bus lane over its stretch; other vehicles keep out of it with
   probability = compliance (decided per vehicle at spawn), else may use it; everyone may enter it within the
   last `end_m` (setback) to turn left. Buses still obey signals. Bus stops inside the stretch no longer block
   general traffic. Keep the 15k veh/h performance guard.
4. **Analytic**: general traffic loses one entry lane over the stretch (saturation flow of the approach lane
   groups without the kerbside lane, adjusted by non-compliance: effective general lanes = lanes − compliance);
   buses get their own lane group (bus flow only) through the shared signal; bus stop blockage on general
   lanes removed inside the stretch. Fill `bus_delay_s` / `other_delay_s`. Add a `notes` line, e.g. "Road W:
   bus lane over 260 m — other traffic has 2 lanes there".
5. **SUMO**: the kerbside lane gets `allow="bus"` over the stretch (split the edge at start/end); compliance
   below 1 → that share of non-bus vehicles get a vType that is allowed there (or model with `disallow`
   variants). Report bus vs other delay from tripinfo.
6. **Results strip**: when any bus lane exists (or always when buses are present), show "Avg delay · buses"
   and "Avg delay · other traffic" tiles; the numbers panel lists both.

## Tests
- Model validation; JS + Python conflict parity; analytic bus-lane effect (general delay up, bus delay down vs
  no bus lane); sim (buses in the lane, compliance 1 keeps others out, 0 lets them in); SUMO (skips without
  SUMO); e2e: signal plan toggle → preview + sim change; bus lane on → red lane drawn, handles drag, results
  tiles. Full gate: `scripts/run-tests.sh`.
