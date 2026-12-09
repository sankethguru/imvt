// v0.12 entry / exit flares and corner radius: pure scenario edits (no DOM). Every function returns a NEW scenario (the same object when nothing
// changes), like scenario-edit.js.
//
// A flare is not stored as such: "+N lanes over the last L m" is the lane count at the junction being base + N plus a v0.11 lane change at s_m = L that
// drops back to `base` (incoming change for the entry side, outgoing for the exit side). The panel derives the flare from the NEAREST change within
// 150 m whose lane count is smaller than the count at the junction, so the Lane changes section and the flare row always agree.
import { cloneScenario } from "./logic.js";
import * as E from "./scenario-edit.js";

export const FLARE = { maxExtra: 3, lenMin: 10, lenMax: 150, lenDefault: 30, windowM: 150, maxLanes: 8, taperGap: 4 };
export const FLARE_TOAST = "Added a 1-lane entry flare on each road — change it in the road panel.";
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const dirOf = (side) => (side === "exit" ? "out" : "in");
const armOf = (s, id) => (s.approaches || []).find((a) => a.id === id);

/** Corner presets of the panel: Auto (null) | Sharp 6 m | Normal 12 m | Smooth 25 m | Custom (any other number, 3-50 m). */
export const CORNER_PRESETS = [["auto", null], ["sharp", 6], ["normal", 12], ["smooth", 25]];
export const CORNER_LIMITS = [3, 50];
export const CORNER_CUSTOM_DEFAULT = 15;

/** Which preset a road's radius is: "auto" | "sharp" | "normal" | "smooth" | "custom". */
export function cornerPresetOf(arm) {
  const r = arm && arm.corner_radius_m;
  if (r == null) return "auto";
  const p = CORNER_PRESETS.find(([, v]) => v === r);
  return p ? p[0] : "custom";
}

/** Set a road's corner radius in metres (3-50, null = automatic). */
export function setCornerRadius(scenario, id, metres) {
  const arm = armOf(scenario, id);
  if (!arm) return scenario;
  let v = null;
  if (metres != null) {
    const n = Number(metres);
    if (!Number.isFinite(n)) return scenario;
    v = clamp(Math.round(n * 10) / 10, ...CORNER_LIMITS);
  }
  if ((arm.corner_radius_m ?? null) === v) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  if (v == null) delete a.corner_radius_m; else a.corner_radius_m = v;
  return s;
}

/**
 * The flare of one side of a road ("entry" | "exit"): { extra, length, base, index } or null.
 *   extra   lanes added at the junction (count at the junction minus the count beyond the change)
 *   length  metres from the stop line to where the extra lanes have gone (the change's s_m)
 *   base    lane count beyond the flare
 *   index   position of the change in the road's lane_changes list
 */
export function flareOf(arm, side) {
  const dir = dirOf(side);
  const n0 = E.laneCountAt(arm, dir);
  if (!(n0 > 0)) return null;
  const c = E.laneChangesOf(arm, dir).find((x) => x.s_m <= FLARE.windowM && x.lanes < n0);
  if (!c) return null;
  return { extra: n0 - c.lanes, length: c.s_m, base: c.lanes, index: arm.lane_changes.findIndex((x) => x.direction === dir && x.s_m === c.s_m) };
}

/** Why a side cannot have a flare (plain words) or null. */
export const flareBlock = (arm, side) => E.laneChangeBlock(arm, dirOf(side));

/** Most extra lanes the side can have now (3, and the road never goes over 8 lanes). */
export function flareMaxExtra(arm, side) {
  const f = flareOf(arm, side);
  const base = f ? f.base : E.laneCountAt(arm, dirOf(side));
  return Math.max(0, Math.min(FLARE.maxExtra, FLARE.maxLanes - base));
}

/**
 * Set the flare of one side. patch: { extra?, length? }. Extra 0 removes the flare (back to the lanes beyond it); more extra widens the road at the junction
 * (the lanes beyond stay as they were). A flare of N lanes over L metres is the lane change at L m with the taper L - 4 m (so the extra lane is full width
 * 4 m from the stop line and has gone at L). Same scenario when nothing changes or the edit is not allowed.
 */
export function setFlare(scenario, id, side, patch = {}) {
  const arm = armOf(scenario, id);
  if (!arm || flareBlock(arm, side)) return scenario;
  const dir = dirOf(side);
  const cur = flareOf(arm, side);
  const n0 = E.laneCountAt(arm, dir);
  const base = cur ? cur.base : n0;
  const extra = clamp(Math.round(patch.extra !== undefined ? Number(patch.extra) : cur ? cur.extra : 0), 0, Math.max(0, Math.min(FLARE.maxExtra, FLARE.maxLanes - base)));
  const length = clamp(Math.round(patch.length !== undefined ? Number(patch.length) : cur ? cur.length : FLARE.lenDefault), FLARE.lenMin, Math.min(FLARE.lenMax, E.laneChangeMax(arm)));
  if (!Number.isFinite(extra) || !Number.isFinite(length)) return scenario;
  if (extra === 0 && !cur) return scenario;
  if (cur && cur.extra === extra && cur.length === length) return scenario;
  const others = (arm.lane_changes || []).filter((c, i) => !(cur && i === cur.index));
  if (extra > 0 && others.some((c) => c.direction === dir && c.s_m === length)) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  a.lane_changes = others.map((c) => ({ ...c }));
  if (extra > 0) a.lane_changes.push({ s_m: length, direction: dir, lanes: base, taper_m: Math.max(E.LANE_CHANGE.taper[0], length - FLARE.taperGap) });
  if (dir === "in") a.lanes = base + extra; else a.exit_lanes = base + extra;
  if (a.lanes < 2 && a.kerb_lane_left_only) a.kerb_lane_left_only = false;
  E.sanitizeLaneChanges(s);
  return s;
}

/**
 * Switching a junction to a roundabout (UI action only, not on import): every road with entry lanes and no lane change within 150 m on its entry side gets
 * a +1 lane flare over 30 m (the 8-lane cap is respected). -> { scenario, added } with the number of roads that got one (the same scenario when 0).
 */
export function addRoundaboutFlares(scenario) {
  let s = scenario, added = 0;
  for (const a of scenario.approaches || []) {
    if (flareBlock(a, "entry")) continue;
    if (E.laneChangesOf(a, "in").some((c) => c.s_m <= FLARE.windowM)) continue;
    if (E.laneCountAt(a, "in") + 1 > FLARE.maxLanes) continue;
    const next = setFlare(s, a.id, "entry", { extra: 1, length: FLARE.lenDefault });
    if (next !== s) { s = next; added++; }
  }
  return { scenario: s, added };
}
