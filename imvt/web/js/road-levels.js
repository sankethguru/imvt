// Road levels of the template editor (v0.17): pure rules, no DOM. Mirrors Draw roads' levels (roadnet/levels.js) for junction arms.
// An arm's `level` is its level at the JUNCTION end, `level_to` its level at the FAR end (null / equal = a plain road, different = a ramp).
import { kerbEdgeOffset } from "./roadnet/compile.js";
export { kerbEdgeOffset };

// v0.18: two levels above and two below the ground. Older files only know "flyover" / "underpass": they read as level 1 (the same strings).
export const LEVELS = ["ground", "flyover", "flyover2", "underpass", "underpass2"];
export const LEVEL_LABEL = { ground: "Ground", flyover: "Flyover 1", flyover2: "Flyover 2", underpass: "Underpass 1", underpass2: "Underpass 2" };
export const LEVEL_RANK = { ground: 0, flyover: 1, flyover2: 2, underpass: -1, underpass2: -2 };
/** Height rank of a level (ground 0, flyovers +1 / +2, underpasses -1 / -2); anything unknown is ground. */
export const levelRank = (l) => LEVEL_RANK[l] ?? 0;
/** Backward-compatible parse of a stored level: the old "flyover" / "underpass" are level 1; unknown values are ground. */
export const parseLevel = (v) => (LEVELS.includes(v) ? v : "ground");
export const isRaised = (l) => levelRank(l) > 0;
export const isSunk = (l) => levelRank(l) < 0;
/** Of two levels, the one farther from the ground (a flyover wins a tie with an underpass). */
export const outerLevel = (a, b) => { const [x, y] = [levelRank(a), levelRank(b)]; return Math.abs(y) > Math.abs(x) || (Math.abs(y) === Math.abs(x) && y > x) ? b : a; };
export const MERGE_MAX_DEG = 45;      // a flyover road meeting another flyover road at up to this angle merges / diverges
export const RAMP_END_FRAC = 0.12;    // the first / last share of a ramp that counts as "at" that end's level
export const RAMP_RUN_M = 40;         // a ramp rides alongside its host this far before tapering in

const lv = parseLevel;
/** The level a whole junction sits at: the junction-end level shared by every non-service road, else "ground" (mixed junctions are drawn at grade, their raised roads as decks). */
export function junctionLevel(sc) {
  const arms = ((sc && sc.approaches) || []).filter((a) => a.role !== "service");
  if (!arms.length) return "ground";
  const l = armLevels(arms[0]).from;
  return arms.every((a) => armLevels(a).from === l) ? l : "ground";
}
/** { from, to } levels of an arm (from = junction end, to = far end). */
export const armLevels = (a) => { const f = lv(a && a.level); const t = a && a.level_to ? lv(a.level_to) : f; return { from: f, to: t }; };
export const isRampArm = (a) => { const l = armLevels(a); return l.from !== l.to; };
/** The level that sets the draw order of an arm: the one farthest from the ground over both ends (flyover 2 beats flyover 1 beats underpass beats ground). */
export const topLevel = (a) => { const l = armLevels(a); return outerLevel(l.from, l.to); };
export const isLayered = (a) => topLevel(a) !== "ground";
/** Level of an arm at fraction f (0 = junction end, 1 = far end) of its length: a ramp's middle belongs to no level (null), so nothing joins there. */
export function levelAtFrac(a, f) {
  const l = armLevels(a);
  if (l.from === l.to) return l.from;
  if (f <= RAMP_END_FRAC) return l.from;
  if (f >= 1 - RAMP_END_FRAC) return l.to;
  return null;
}
/** Level of a road being drawn (start level -> end level) at fraction f of its length. */
export const drawnLevelAt = (start, end, f) => levelAtFrac({ level: start, level_to: end }, f);
/** Do two roads meet (get a junction) at a point? Only when both are at the SAME level there; a ramp's middle never meets anything. */
export const levelsMeet = (a, b) => a != null && b != null && a === b;

/** New scenario with arm `id` running from level `from` to level `to` (equal = plain road). The input is not mutated. */
export function setArmLevels(scenario, id, from, to) {
  const f = lv(from), t = lv(to == null ? from : to);
  const s = JSON.parse(JSON.stringify(scenario));
  const a = s.approaches.find((x) => x.id === id);
  if (!a) return scenario;
  a.level = f; a.level_to = t === f ? null : t;
  return s;
}

/** Colour of a road at fraction f for the gradient of a ramp (hex mix of the two level colours). */
export const LEVEL_COL = { ground: "#78909c", flyover: "#f4a261", flyover2: "#ffd166", underpass: "#5aa9e6", underpass2: "#3d6fb0" };
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
export function levelColour(a, b, t) {
  const [x, y] = [hex(LEVEL_COL[a]), hex(LEVEL_COL[b])];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Merge / diverge: a road meeting another road of the SAME level at a shallow angle (<= 45 deg) attaches at the host's LEFT kerb edge for the host's
 * direction of travel (left-hand traffic) and runs alongside RAMP_RUN_M before tapering in. `travel` = bearing (deg) the host carriageway runs in,
 * `heading` = bearing (deg) the ramp's traffic travels in. Returns { offset: [x, y] (from the junction centre), lat, bearing_deg (the ramp arm's
 * bearing, away from the junction) } or null when the angle is wider than MERGE_MAX_DEG. merge = the ramp's traffic enters the host.
 */
export function mergeAttach(host, ramp, travel, heading, merge) {
  const d = Math.abs((((heading - travel) % 360) + 540) % 360 - 180);
  if (d > MERGE_MAX_DEG) return null;
  const lat = kerbEdgeOffset(host, ramp, merge);
  const b = (travel * Math.PI) / 180, left = [-Math.cos(b), Math.sin(b)];
  const bearing = (((merge ? travel + 180 : travel) % 360) + 360) % 360;
  return { offset: [Math.round(left[0] * lat * 100) / 100, Math.round(left[1] * lat * 100) / 100], lat, bearing_deg: bearing };
}
