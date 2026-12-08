// Signal plan: pure helpers (no DOM). The conflict check mirrors imvt/engine/signal_conflicts.py; the two are parity-tested
// against web-tests/signal-conflicts-v10.json. Everything that edits a plan mutates `scenario.control` in place and
// returns what it did, so the view can snapshot for undo.
import { destination, gradeSepOf } from "./destinations.js";

export const LANE_DEG = 5;
export const OPPOSING_TOL_DEG = 30;
export const TURN_ORDER = ["left", "through", "right", "u_turn"];
export const TURN_WORD = { left: "left", through: "straight", right: "right", u_turn: "U-turn" };
export const TURN_TITLE = { left: "Left", through: "Straight", right: "Right", u_turn: "U-turn" };
export const TURN_ARROW = { left: "←", through: "↑", right: "→", u_turn: "↶" };
export const MIN_GREEN_S = 5;
export const MAX_GREEN_S = 180;
export const DEFAULT_GREEN_S = 30;

const mod360 = (x) => ((x % 360) + 360) % 360;
const r6 = (x) => mod360(Math.floor(x * 1e6 + 0.5) / 1e6);
const angDiff = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
const COMPASS_WORDS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];

export const keyOf = (from, turn) => `${from}:${turn}`;
const isGradeSep = (sc, m) => !!m.grade_separated || (m.turn === "through" && sc.approaches.some((a) => a.id === m.from_approach && (a.flyover || gradeSepOf(a) !== "none")));

/** Allowed, at-grade movements in stable order (road order, then left/through/right/u-turn) with their exit road and chord. */
function chords(sc) {
  const arms = new Map(sc.approaches.map((a, i) => [a.id, { i, a }]));
  const out = [];
  for (const m of sc.movements || []) {
    if (m.allowed === false || !arms.has(m.from_approach)) continue;
    const origin = arms.get(m.from_approach).a;
    if (isGradeSep(sc, m) || (m.turn === "left" && origin.free_left)) continue;
    const to = destination(sc, m.from_approach, m.turn);
    if (to == null) continue;
    const dest = arms.get(to).a;
    out.push({ from: m.from_approach, turn: m.turn, to, order: arms.get(m.from_approach).i * 10 + TURN_ORDER.indexOf(m.turn), bearing: origin.bearing_deg,
      chord: [r6(origin.bearing_deg + LANE_DEG), r6(dest.bearing_deg - LANE_DEG)] });
  }
  return out;
}

function interleave(a, b) {
  const len = mod360(a[1] - a[0]);
  const inside = [];
  for (const p of b) {
    const d = mod360(p - a[0]);
    if (d === 0 || d === len) return false;
    inside.push(d > 0 && d < len);
  }
  return inside[0] !== inside[1];
}

function kindOf(a, b) {
  if (a.to === b.to) return "merge";
  if (!interleave(a.chord, b.chord)) return null;
  for (const [r, t] of [[a, b], [b, a]]) {
    if (r.turn === "right" && t.turn === "through" && angDiff(t.bearing, r.bearing + 180) <= OPPOSING_TOL_DEG) return "gives_way";
  }
  return "cross";
}

/**
 * Conflicting green pairs per phase (left-hand traffic): `[{ phase, a: {from_approach, turn}, b: {...}, kind }]`, phase 0-based,
 * kind "merge" (same exit road) | "cross" (paths cross) | "gives_way" (right turn against the opposing straight).
 * Free-left, grade-separated and banned movements and the movements of one road never conflict. Empty unless control is a signal.
 */
export function phaseConflicts(scenario) {
  if (!scenario || scenario.control?.type !== "signal") return [];
  const byKey = new Map(chords(scenario).map((m) => [keyOf(m.from, m.turn), m]));
  const out = [];
  (scenario.control.phases || []).forEach((p, pi) => {
    const seen = new Set((p.movements || []).map((r) => keyOf(r.from_approach, r.turn)));
    const movs = [...seen].map((k) => byKey.get(k)).filter(Boolean).sort((x, y) => x.order - y.order);
    for (let i = 0; i < movs.length; i++) for (let j = i + 1; j < movs.length; j++) {
      const a = movs[i], b = movs[j];
      if (a.from === b.from) continue;
      const kind = kindOf(a, b);
      if (kind) out.push({ phase: pi, a: { from_approach: a.from, turn: a.turn }, b: { from_approach: b.from, turn: b.turn }, kind });
    }
  });
  return out;
}

/* ---------- labels ---------- */
export function roadLabel(sc, id) {
  const a = sc.approaches.find((x) => x.id === id);
  return a && a.name ? a.name : `Road ${id}`;
}
export const fromWord = (bearing) => `from ${COMPASS_WORDS[Math.round(mod360(Number(bearing)) / 45) % 8]}`;
export const phaseLabel = (p, i) => (p.name ? p.name : `Phase ${i + 1}`);
export const moveLabel = (sc, ref) => `${roadLabel(sc, ref.from_approach)} ${TURN_WORD[ref.turn]}`;

/** Plain-language sentence for one conflict (same wording as the Python twin, used in Results.warnings). */
export function describeConflict(sc, c) {
  const p = sc.control.phases[c.phase];
  const pname = `phase ${c.phase + 1}${p && p.name ? ` (${p.name})` : ""}`;
  const how = { merge: "run into the same exit road", cross: "cross each other", gives_way: "meet, so the right turn has to give way" }[c.kind];
  return `Conflicting greens in ${pname}: ${moveLabel(sc, c.a)} and ${moveLabel(sc, c.b)} ${how}`;
}

/* ---------- the grid ---------- */
/** Roads with a signalised entry, each with its movements: `[{ id, label, subtitle, rows: [{ key, from, turn, free }] }]`. */
export function planRoads(sc) {
  const roads = [];
  for (const a of sc.approaches || []) {
    if (a.exit_only || !(a.lanes > 0)) continue;
    const rows = [];
    for (const turn of TURN_ORDER) {
      const m = (sc.movements || []).find((x) => x.from_approach === a.id && x.turn === turn);
      if (!m || m.allowed === false || isGradeSep(sc, m)) continue;
      rows.push({ key: keyOf(a.id, turn), from: a.id, turn, free: turn === "left" && !!a.free_left });
    }
    if (rows.length) roads.push({ id: a.id, label: roadLabel(sc, a.id), subtitle: fromWord(a.bearing_deg), rows });
  }
  return roads;
}
export const servedBy = (phase, from, turn) => (phase.movements || []).some((r) => r.from_approach === from && r.turn === turn);

/** Set one cell Green (true) or Red (false). */
export function setGreen(phase, from, turn, on) {
  phase.movements = (phase.movements || []).filter((r) => !(r.from_approach === from && r.turn === turn));
  if (on) phase.movements.push({ from_approach: from, turn });
}

/* ---------- editing phases ---------- */
export function addPhase(control) {
  control.phases.push({ name: `Phase ${control.phases.length + 1}`, green_s: DEFAULT_GREEN_S, movements: [] });
  return control.phases.length - 1;
}
export function copyPhase(control, i) {
  const src = control.phases[i];
  control.phases.splice(i + 1, 0, { name: src.name ? `${src.name} copy` : "", green_s: src.green_s, movements: src.movements.map((r) => ({ ...r })) });
  return i + 1;
}
/** Delete a phase; the plan keeps at least one. Returns false if refused. */
export function deletePhase(control, i) {
  if (control.phases.length <= 1) return false;
  control.phases.splice(i, 1);
  return true;
}
/** Move a phase by dir (-1 / +1); returns its new index (unchanged at the ends). */
export function movePhase(control, i, dir) {
  const j = i + dir;
  if (j < 0 || j >= control.phases.length) return i;
  [control.phases[i], control.phases[j]] = [control.phases[j], control.phases[i]];
  return j;
}
export const clampGreen = (v) => Math.max(MIN_GREEN_S, Math.min(MAX_GREEN_S, Math.round(Number(v) || DEFAULT_GREEN_S)));

/** Undo support: the editable part of a control as a JSON string, and putting it back. */
export const planSnapshot = (control) => JSON.stringify({ phases: control.phases, amber_s: control.amber_s, all_red_s: control.all_red_s, auto_timing: control.auto_timing });
export function planRestore(control, snap) { Object.assign(control, JSON.parse(snap)); }

/* ---------- presets ---------- */
export const PRESETS = [
  { id: "one_road", label: "One road at a time" },
  { id: "opposite", label: "Opposite roads together" },
  { id: "leading_right", label: "Leading right turn" },
];

/** Road pairs for the opposite-roads presets: each road with the unpaired road nearest to opposite (within 30 deg), in road order. */
function pairs(sc, roads) {
  const used = new Set(), out = [];
  for (const r of roads) {
    if (used.has(r.id)) continue;
    used.add(r.id);
    const b = sc.approaches.find((a) => a.id === r.id).bearing_deg;
    let best = null, gap = OPPOSING_TOL_DEG + 1e-9;
    for (const o of roads) {
      if (used.has(o.id)) continue;
      const g = angDiff(sc.approaches.find((a) => a.id === o.id).bearing_deg, b + 180);
      if (g < gap) { gap = g; best = o; }
    }
    if (best) used.add(best.id);
    out.push(best ? [r, best] : [r]);
  }
  return out;
}

/** The phases a preset builds for this scenario (free lefts are left out: they have no signal). */
export function presetPhases(sc, presetId) {
  const roads = planRoads(sc);
  const refs = (rs, filter = () => true) => rs.flatMap((r) => r.rows.filter((x) => !x.free && filter(x)).map((x) => ({ from_approach: x.from, turn: x.turn })));
  const name = (rs) => rs.map((r) => r.id).join("-");
  const out = [];
  if (presetId === "one_road") {
    for (const r of roads) out.push({ name: r.id, green_s: DEFAULT_GREEN_S, movements: refs([r]) });
  } else if (presetId === "opposite") {
    for (const g of pairs(sc, roads)) out.push({ name: name(g), green_s: DEFAULT_GREEN_S, movements: refs(g) });
  } else if (presetId === "leading_right") {
    for (const g of pairs(sc, roads)) {
      const rights = refs(g, (x) => x.turn === "right");
      const rest = refs(g, (x) => x.turn !== "right");
      if (rights.length && rest.length) {
        out.push({ name: `${name(g)} right`, green_s: Math.max(MIN_GREEN_S, Math.round(DEFAULT_GREEN_S / 2)), movements: rights });
        out.push({ name: name(g), green_s: DEFAULT_GREEN_S, movements: rest });
      } else out.push({ name: name(g), green_s: DEFAULT_GREEN_S, movements: refs(g) });
    }
  }
  return out.filter((p) => p.movements.length);
}
export function applyPreset(sc, presetId) {
  const phases = presetPhases(sc, presetId);
  if (!phases.length) return false;
  sc.control.phases = phases;
  return true;
}

/* ---------- cycle bar ---------- */
/** Segments of the cycle bar: each phase = green + amber + all-red, as shares of the cycle (sum 1). */
export function cycleBar(control) {
  const amber = control.amber_s ?? 3, allRed = control.all_red_s ?? 2;
  const segs = (control.phases || []).map((p, i) => ({ index: i, label: `P${i + 1} · ${Math.round(p.green_s)}s`, green_s: p.green_s, amber_s: amber, all_red_s: allRed, total_s: p.green_s + amber + allRed }));
  const cycle = segs.reduce((a, s) => a + s.total_s, 0);
  for (const s of segs) s.share = cycle > 0 ? s.total_s / cycle : 0;
  return { cycle_s: cycle, segments: segs };
}
