// Flyover deck layout (pure). A deck is centred on the road's centre line / median and carries both directions' through lanes,
// so the outer lanes of the road stay at grade beside it. One deck per pair of roads (A over to B and B over to A share it).
import { armLine } from "./geom.js";

export const DECK_LEAD = 46;   // m of each road covered beyond the stop line (ramps included)

/** [{ key, from, to, spine: [[x,y],...] (axis of the road, A far end -> junction -> B far end), half (m), mvKeys }] */
export const deckSpines = (geometry) => gradeSepSpines(geometry, "flyover");

/** Like deckSpines, for `kind` "flyover" (raised decks) or "underpass" (the roads that dive beneath the junction). Entries carry `kind`. */
export function gradeSepSpines(geometry, kind = "flyover") {
  const out = new Map();
  for (const m of geometry.movements) {
    if (!m.gradeSeparated || (m.gradeSep === "underpass") !== (kind === "underpass") || !m.allowed || !m.path || m.path.length < 2) continue;
    const A = geometry.arms.find((a) => a.id === m.from), B = geometry.arms.find((a) => a.id === m.to);
    if (!A || !B) continue;
    const key = [A.id, B.id].sort().join("|");
    const prev = out.get(key);
    if (prev) { prev.mvKeys.push(m.key); continue; }
    const n = m.deckLanes || Math.max(1, Math.ceil(A.nEntry / 2));
    const lead = (a) => Math.min(DECK_LEAD, a.length);
    const spine = [...armLine(A, A.stopDist, A.stopDist + lead(A), 0).reverse(), ...armLine(B, B.stopDist, B.stopDist + lead(B), 0)];
    out.set(key, { key, kind, from: A.id, to: B.id, spine, half: n * A.laneWidth + 0.3, lanes: n, laneWidth: A.laneWidth, mvKeys: [m.key] });
  }
  return [...out.values()];
}
