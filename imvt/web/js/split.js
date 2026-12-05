// Traffic split over parallel destination roads (v0.6): pure helpers for the road panel and the Advanced table. No DOM.
import { destinations } from "./destinations.js";

/**
 * Movements whose traffic reaches road `roadId` together with other parallel roads.
 * Returns `[{ from, turn, dests: [{ to, share }], auto: boolean }]` (shares as used by the engines).
 */
export function splitGroupsFor(scenario, roadId) {
  const out = [];
  for (const a of scenario.approaches || []) {
    if (a.exit_only || a.lanes === 0) continue;
    for (const t of ["left", "through", "right"]) {
      const mv = (scenario.movements || []).find((m) => m.from_approach === a.id && m.turn === t);
      if (mv && mv.allowed === false) continue;
      const cands = candidateRoads(scenario, a.id, t);
      if (cands.length < 2 || !cands.includes(roadId)) continue;
      const dests = destinations(scenario, a.id, t);
      out.push({ from: a.id, turn: t, dests, cands, auto: !(mv && mv.split && Object.keys(mv.split).length) });
    }
  }
  return out;
}

/** Candidate roads of a movement ignoring any explicit split (what the automatic rule would use). */
export function candidateRoads(scenario, from, turn) {
  const bare = { ...scenario, movements: [] };
  return destinations(bare, from, turn).map((d) => d.to);
}

/** Movements with parallel destinations (for the Advanced table's split column). */
export function splitSummary(scenario, from, turn) {
  const cands = candidateRoads(scenario, from, turn);
  if (cands.length < 2) return null;
  const dests = destinations(scenario, from, turn);
  const mv = (scenario.movements || []).find((m) => m.from_approach === from && m.turn === turn);
  return { cands, dests, auto: !(mv && mv.split && Object.keys(mv.split).length) };
}

/** Set (shares: {id: weight}) or clear (null) a movement's split. Mutates and returns the scenario. */
export function setSplit(scenario, from, turn, shares) {
  let mv = (scenario.movements || []).find((m) => m.from_approach === from && m.turn === turn);
  if (!mv) {
    if (!shares) return scenario;
    mv = { from_approach: from, turn, volume_vph: 0, allowed: true, grade_separated: false, volume_source: "estimated" };
    (scenario.movements = scenario.movements || []).push(mv);
  }
  if (!shares) { mv.split = null; return scenario; }
  const clean = {};
  for (const [k, v] of Object.entries(shares)) if (Number.isFinite(v) && v >= 0) clean[k] = Math.round(v * 1000) / 1000;
  mv.split = Object.values(clean).some((v) => v > 0) ? clean : null;
  return scenario;
}

/**
 * Change one destination's percentage; the others share the remainder in proportion to their current shares.
 * `current` is `[{to, share}]`; returns `{id: weight}` summing to 100.
 */
export function rebalance(current, changedTo, pct) {
  const p = Math.max(0, Math.min(100, pct));
  const others = current.filter((d) => d.to !== changedTo);
  const sumOthers = others.reduce((a, d) => a + d.share, 0);
  const out = { [changedTo]: p };
  for (const d of others) out[d.to] = sumOthers > 0 ? ((100 - p) * d.share) / sumOthers : (100 - p) / others.length;
  return out;
}

/** Drop split entries that name roads that no longer exist (the API rejects them) and empty splits. Mutates `scenario`. */
export function pruneSplits(scenario) {
  const ids = new Set((scenario.approaches || []).map((a) => a.id));
  for (const m of scenario.movements || []) {
    if (!m.split) continue;
    const keep = Object.entries(m.split || {}).filter(([k]) => ids.has(k));
    m.split = keep.length ? Object.fromEntries(keep) : null;
  }
  return scenario;
}
