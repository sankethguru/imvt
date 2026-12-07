// Pure helper functions for the IMVT frontend. No DOM access: importable from Node.

export const TURNS = ["left", "through", "right", "u_turn"];
export const VEHICLE_CLASSES = ["two_wheeler", "auto", "car", "taxi", "bus", "truck", "bicycle"];
export const VEHICLE_LABELS = {
  two_wheeler: "Two-wheeler", auto: "Auto-rickshaw", car: "Car", taxi: "Taxi",
  bus: "Bus", truck: "Truck", bicycle: "Bicycle",
};
export const TURN_LABELS = { left: "Left", through: "Through", right: "Right", u_turn: "U-turn" };

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/** Deep copy of a JSON-compatible scenario. */
export function cloneScenario(s) {
  return s == null ? s : JSON.parse(JSON.stringify(s));
}

/** 8-point compass label for a bearing in degrees (any real number). */
export function compassLabel(deg) {
  const d = ((Number(deg) % 360) + 360) % 360;
  return COMPASS[Math.round(d / 45) % 8];
}

/** Key for a movement. */
export function moveKey(from, turn) {
  return `${from}|${turn}`;
}

/** Find a movement in the scenario, or undefined. */
export function findMovement(scenario, from, turn) {
  return (scenario.movements || []).find((m) => m.from_approach === from && m.turn === turn);
}

/**
 * Rows for the movement editor: one per (approach, turn). Movements missing
 * from the scenario appear with exists=false, allowed=false, volume 0.
 * Exit-only approaches (lanes 0 or exit_only) have no entry movements and are skipped.
 */
export function buildMovementTable(scenario) {
  const rows = [];
  for (const a of scenario.approaches || []) {
    if (a.exit_only || a.lanes === 0) continue;
    for (const turn of TURNS) {
      const m = findMovement(scenario, a.id, turn);
      rows.push({
        from_approach: a.id,
        turn,
        exists: !!m,
        volume_vph: m ? m.volume_vph : 0,
        allowed: m ? m.allowed !== false : false,
        grade_separated: m ? !!m.grade_separated : false,
      });
    }
  }
  return rows;
}

/** Patch (or create) a movement; returns the movement. Mutates the scenario. */
export function upsertMovement(scenario, from, turn, patch) {
  let m = findMovement(scenario, from, turn);
  if (!m) {
    m = { from_approach: from, turn, volume_vph: 0, allowed: true, grade_separated: false };
    scenario.movements.push(m);
  }
  Object.assign(m, patch);
  return m;
}

/** Remove phase references to movements that no longer exist/are allowed. */
export function pruneAndFixPhases(scenario) {
  const ok = new Set((scenario.movements || []).filter((m) => m.allowed).map((m) => moveKey(m.from_approach, m.turn)));
  for (const p of scenario.control?.phases || []) {
    p.movements = p.movements.filter((r) => ok.has(moveKey(r.from_approach, r.turn)));
  }
}

/**
 * Signal phase validation: returns the at-grade, allowed movements with volume > 0
 * that no phase serves (the engine rejects these). Free-left lefts and flyover
 * movements bypass the signal and are exempt. Empty for non-signal control.
 */
const isGradeSep = (scenario, m) => !!m.grade_separated || (m.turn === "through" && scenario.approaches.some((a) => a.id === m.from_approach && a.flyover));
export function unservedMovements(scenario) {
  if (!scenario || scenario.control?.type !== "signal") return [];
  const served = new Set();
  for (const p of scenario.control.phases || []) {
    for (const r of p.movements || []) served.add(moveKey(r.from_approach, r.turn));
  }
  const free = new Set((scenario.approaches || []).filter((a) => a.free_left).map((a) => a.id));
  return (scenario.movements || [])
    .filter((m) => m.allowed && m.volume_vph > 0 && !isGradeSep(scenario, m) && !(m.turn === "left" && free.has(m.from_approach)))
    .filter((m) => !served.has(moveKey(m.from_approach, m.turn)))
    .map((m) => ({ from_approach: m.from_approach, turn: m.turn }));
}

/** Human-readable validation problems for a scenario (empty = OK to evaluate). */
export function validateScenario(s) {
  const problems = [];
  if (!s || !Array.isArray(s.approaches) || s.approaches.length < 2) {
    problems.push("A junction needs at least 2 approaches.");
    return problems;
  }
  for (const u of unservedMovements(s)) {
    problems.push(`Movement ${u.from_approach} ${u.turn} is not served by any signal phase.`);
  }
  if (!mixStatus(s.vehicle_mix).ok) problems.push("Vehicle mix must sum to 100%.");
  return problems;
}

/** Sum of mix fractions and whether it is within the API tolerance (0.02). */
export function mixSum(mix) {
  return Object.values(mix || {}).reduce((a, b) => a + (Number(b) || 0), 0);
}
export function mixStatus(mix) {
  const sum = mixSum(mix);
  return { sum, percent: Math.round(sum * 1000) / 10, ok: Math.abs(sum - 1) <= 0.02 + 1e-9 };
}
/** Scale a mix so fractions sum to exactly 1 (rounded to 4 dp). */
export function normalizeMix(mix) {
  const sum = mixSum(mix);
  if (sum <= 0) return { ...mix };
  const out = {};
  for (const [k, v] of Object.entries(mix)) out[k] = Math.round(((Number(v) || 0) / sum) * 10000) / 10000;
  return out;
}

/** LOS -> semantic class: A-B good, C-D warn, E-F bad. */
export function losClass(los) {
  switch (String(los || "").toUpperCase()) {
    case "A": case "B": return "good";
    case "C": case "D": return "warn";
    case "E": case "F": return "bad";
    default: return "none";
  }
}
const LOS_COLOURS = { good: "#2BB673", warn: "#F5A623", bad: "#E5484D", none: "#8A99A0" };
export function losColor(los) {
  return LOS_COLOURS[losClass(los)];
}
const LOS_ORDER = "ABCDEF";
export function losIndex(los) {
  return LOS_ORDER.indexOf(String(los || "").toUpperCase());
}

/**
 * Format a proposed-minus-baseline delta.
 * opts: { digits=1, unit="", higherIsBetter=false, pct=null }
 * Returns { text, direction: "better"|"worse"|"same" }.
 */
export function formatDelta(delta, opts = {}) {
  const { digits = 1, unit = "", higherIsBetter = false, pct = null } = opts;
  if (delta == null || !Number.isFinite(delta)) return { text: "n/a", direction: "same" };
  const rounded = Number(delta.toFixed(digits));
  if (rounded === 0) return { text: `0${unit ? " " + unit : ""}`, direction: "same" };
  const sign = rounded > 0 ? "+" : "−";
  let text = `${sign}${Math.abs(rounded).toFixed(digits)}${unit ? " " + unit : ""}`;
  if (pct != null && Number.isFinite(pct)) {
    text += ` (${pct > 0 ? "+" : pct < 0 ? "−" : ""}${Math.abs(pct).toFixed(0)}%)`;
  }
  const good = higherIsBetter ? rounded > 0 : rounded < 0;
  return { text, direction: good ? "better" : "worse" };
}

/** LOS change direction for a comparison (lower letter = better). */
export function losDelta(baseLos, propLos) {
  const a = losIndex(baseLos), b = losIndex(propLos);
  if (a < 0 || b < 0 || a === b) return { text: a === b && a >= 0 ? "no change" : "n/a", direction: "same" };
  return { text: `${baseLos} → ${propLos}`, direction: b < a ? "better" : "worse" };
}

/** Point `meters` away from (lat, lon) along a bearing. Returns [lat, lon]. */
export function destinationPoint(lat, lon, bearingDeg, meters) {
  const R = 6371008.8;
  const br = (bearingDeg * Math.PI) / 180;
  const p1 = (lat * Math.PI) / 180;
  const l1 = (lon * Math.PI) / 180;
  const dr = meters / R;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(dr) + Math.cos(p1) * Math.sin(dr) * Math.cos(br));
  const l2 = l1 + Math.atan2(Math.sin(br) * Math.sin(dr) * Math.cos(p1), Math.cos(dr) - Math.sin(p1) * Math.sin(p2));
  return [(p2 * 180) / Math.PI, ((((l2 * 180) / Math.PI) + 540) % 360) - 180];
}

/** Parse "lat, lon" quickly on the client (the server does the full parsing). */
export function parseLatLon(text) {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text || "");
  if (!m) return null;
  const lat = Number(m[1]), lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

/** Accept an exported {baseline, proposed} file or a bare scenario. `proposed` may be null or missing (single-design export):
 * it is then null in the result. Throws Error if invalid. */
export function normalizeImport(obj) {
  if (!obj || typeof obj !== "object") throw new Error("File is not a JSON object.");
  const base = obj.baseline ?? (Array.isArray(obj.approaches) ? obj : null);
  if (!base || !Array.isArray(base.approaches)) throw new Error("No baseline scenario with approaches found.");
  const prop = obj.proposed && Array.isArray(obj.proposed.approaches) ? obj.proposed : null;
  for (const s of [base, prop]) {
    if (!s) continue;
    s.movements = Array.isArray(s.movements) ? s.movements : [];
    s.control = s.control || { type: "signal", phases: [] };
    s.control.phases = Array.isArray(s.control.phases) ? s.control.phases : [];
  }
  return { baseline: cloneScenario(base), proposed: prop ? cloneScenario(prop) : null };
}

/** Join baseline and proposed movement results for the comparison table. */
export function joinMovementResults(base, prop) {
  const map = new Map();
  for (const m of base?.movements || []) map.set(moveKey(m.from_approach, m.turn), { base: m, prop: null });
  for (const m of prop?.movements || []) {
    const k = moveKey(m.from_approach, m.turn);
    const e = map.get(k) || { base: null, prop: null };
    e.prop = m;
    map.set(k, e);
  }
  return [...map.entries()].map(([key, v]) => {
    const [from_approach, turn] = key.split("|");
    return { key, from_approach, turn, base: v.base, prop: v.prop };
  });
}

/**
 * What "Start fresh" will throw away, in one line: "Option A and B · 4 junctions · 4 link roads · 7 objects · image overlay".
 * `networks` = { baseline, proposed } (either may be null); `overlay` = whether a My image overlay is on the map.
 * Returns "" when there is nothing to lose.
 */
export function freshSummary(networks, { compare = false, overlay = false } = {}) {
  const designs = [networks && networks.baseline, compare ? networks && networks.proposed : null].filter(Boolean);
  if (!designs.length && !overlay) return "";
  const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
  const most = (f) => Math.max(0, ...designs.map(f));
  const junctions = most((n) => (n.junctions || []).length);
  const links = most((n) => (n.links || []).length);
  const objects = most((n) => (n.junctions || []).reduce((a, j) => a + (((j.scenario || {}).objects || []).length), 0));
  const parts = [];
  if (designs.length) parts.push(designs.length > 1 ? "Option A and B" : "Your design");
  if (junctions) parts.push(plural(junctions, "junction"));
  if (links) parts.push(plural(links, "link road"));
  if (objects) parts.push(plural(objects, "object"));
  if (overlay) parts.push("image overlay");
  return parts.join(" \u00b7 ");
}
