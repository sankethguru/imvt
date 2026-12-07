// Where a movement's traffic goes: the single best destination road (v0.5 rule) and, since v0.6, every parallel destination road
// with its share. Mirrors imvt/engine/geometry.py (`destination`, `destinations`); web-tests/destinations-v05.json and
// destinations-v06.json are checked by both implementations.
const DEG = Math.PI / 180;
const TURN_OFFSET = { left: 90, through: 180, right: 270 };
export const MAX_TARGET_GAP_DEG = 60;
export const PARALLEL_TIE_DEG = 2;
export const PARALLEL_SPLIT_DEG = 12;

const mod = (x, m) => ((x % m) + m) % m;
function angDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}
const q3 = (x, k = 1000) => Math.floor(x * k + 0.5);
export const offsetOf = (arm) => (Array.isArray(arm.attach_offset_m) ? arm.attach_offset_m : [0, 0]);
/** "none" | "flyover" | "underpass": `grade_sep`, or "flyover" for an older road that only has `flyover: true`. */
export const gradeSepOf = (a) => (a.grade_sep && a.grade_sep !== "none" ? a.grade_sep : a.flyover ? "flyover" : "none");
export const isOver = (a) => gradeSepOf(a) !== "none";
const isMain = (a) => (a.role || "main") === "main";

/**
 * Destination arm id for a movement, mirroring imvt/engine/geometry.py:destination.
 * Nearest bearing wins; arms within 2 degrees of the best (a main road and its service roads) are ranked by the
 * distance between joining points. The through movement of a flyover road goes to the opposite *main* road; any other
 * movement that would land on a flyover main road with service roads lands on the service road nearest the origin's side.
 */
export function destination(scenario, fromId, turn) {
  const arms = scenario.approaches;
  const origin = arms.find((a) => a.id === fromId);
  if (!origin) return null;
  if (turn === "u_turn") return origin.exit_lanes > 0 ? fromId : null;
  const off = TURN_OFFSET[turn];
  if (off == null) return null;
  const target = mod(origin.bearing_deg + off, 360);
  const over = turn === "through" && isOver(origin);
  const cands = [];
  arms.forEach((arm, idx) => {
    if (arm.id === fromId || arm.exit_lanes === 0) return;
    if (over && !isMain(arm)) return;
    cands.push({ gap: angDiff(arm.bearing_deg, target), idx, arm });
  });
  if (!cands.length) return null;
  const bestGap = Math.min(...cands.map((c) => c.gap));
  if (bestGap > MAX_TARGET_GAP_DEG) return null;
  const o0 = offsetOf(origin);
  const dOff = (arm) => { const o = offsetOf(arm); return Math.hypot(o0[0] - o[0], o0[1] - o[1]); };
  const group = cands.filter((c) => c.gap <= bestGap + PARALLEL_TIE_DEG)
    .map((c) => ({ ...c, k1: q3(dOff(c.arm)), k2: q3(c.gap, 1e9) }));
  group.sort((x, y) => x.k1 - y.k1 || x.k2 - y.k2 || x.idx - y.idx);
  const best = group[0].arm;
  if (!over && isMain(best) && isOver(best)) {
    const svc = serviceFor(arms, origin, best);
    if (svc) return svc.id;
  }
  return best.id;
}

/** The service road of flyover main road `main` that takes an at-grade turn from `origin` (nearest its side). */
function serviceFor(arms, origin, main) {
  const ob = origin.bearing_deg * DEG;
  const ux = Math.sin(ob), uy = Math.cos(ob);
  const services = [];
  arms.forEach((a, idx) => {
    if (a.role === "service" && a.service_of === main.id && a.id !== origin.id && a.exit_lanes > 0) {
      const o = offsetOf(a);
      services.push({ k: q3(-(o[0] * ux + o[1] * uy)), idx, arm: a });
    }
  });
  if (!services.length) return null;
  services.sort((x, y) => x.k - y.k || x.idx - y.idx);
  return services[0].arm;
}

/** True if any road has a `parallel_group` (explicit grouping); false for legacy files (the automatic 12-degree rule). */
export const hasExplicitGroups = (scenario) => (scenario.approaches || []).some((a) => !!a.parallel_group);

/**
 * Groups the automatic rule would form (mirrors geometry.py `legacy_groups`): roads within PARALLEL_SPLIT_DEG of each other
 * (chained) and service roads with their main road. Returns `{ roadId: "P1" | "P2" | ... }` for roads that share a group with
 * another road, numbered in road order.
 */
export function legacyGroups(scenario) {
  const arms = scenario.approaches || [];
  const parent = arms.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const index = new Map(arms.map((a, i) => [a.id, i]));
  arms.forEach((a, i) => {
    for (let j = i + 1; j < arms.length; j++) if (angDiff(a.bearing_deg, arms[j].bearing_deg) <= PARALLEL_SPLIT_DEG) parent[find(j)] = find(i);
    if (a.role === "service" && index.has(a.service_of)) parent[find(i)] = find(index.get(a.service_of));
  });
  const members = new Map();
  arms.forEach((_, i) => { const r = find(i); if (!members.has(r)) members.set(r, []); members.get(r).push(i); });
  const out = {};
  let n = 0;
  arms.forEach((_, i) => {
    const grp = members.get(find(i));
    if (grp.length > 1 && grp[0] === i) { n++; for (const k of grp) out[arms[k].id] = `P${n}`; }
  });
  return out;
}

/** Assign `legacyGroups` to a scenario that has no group yet (mutates and returns it; a no-op if any road is grouped). */
export function assignLegacyGroups(scenario) {
  if (hasExplicitGroups(scenario)) return scenario;
  const g = legacyGroups(scenario);
  for (const a of scenario.approaches || []) if (g[a.id]) a.parallel_group = g[a.id];
  return scenario;
}

/**
 * Every destination road of a movement with its share, largest first: `[{ to, share }]` (shares sum to 1; empty if none).
 * With explicit grouping (any road has `parallel_group`): the best-matching road plus every other road of its group that has exit
 * lanes, at any angle. Otherwise (legacy) candidates are the roads within PARALLEL_SPLIT_DEG of the best-matching road (and MAX_TARGET_GAP_DEG of the target) that have
 * exit lanes, excluding the origin: split carriageways and parallel roads. A flyover road's through movement only considers main
 * roads; a flyover main road with service roads is replaced by the one service road `destination` picks.
 * Shares come from `movement.split` when set (restricted to the candidates, unknown or zero entries ignored, normalised), otherwise
 * proportional to `exit_lanes`. Ties keep the `destination` road first, then list order.
 */
export function destinations(scenario, fromId, turn) {
  const arms = scenario.approaches;
  const origin = arms.find((a) => a.id === fromId);
  if (!origin) return [];
  if (turn === "u_turn") return origin.exit_lanes > 0 ? [{ to: fromId, share: 1 }] : [];
  const primary = destination(scenario, fromId, turn);
  if (primary == null) return [];
  const over = turn === "through" && isOver(origin);
  let list;
  if (hasExplicitGroups(scenario)) {
    // explicit grouping: the best-matching road plus every other road of its parallel_group, at any angle
    const first = arms.find((a) => a.id === primary);
    list = [first];
    if (first.parallel_group) {
      for (const a of arms) {
        if (a.id === fromId || a.id === primary || a.parallel_group !== first.parallel_group || a.exit_lanes === 0) continue;
        if (over && !isMain(a)) continue;
        list.push(a);
      }
    }
  } else {
    const target = mod(origin.bearing_deg + TURN_OFFSET[turn], 360);
    const cands = [];
    arms.forEach((arm, idx) => {
      if (arm.id === fromId || arm.exit_lanes === 0) return;
      if (over && !isMain(arm)) return;
      cands.push({ gap: angDiff(arm.bearing_deg, target), idx, arm });
    });
    let best = cands[0];
    for (const c of cands) if (q3(c.gap, 1e9) < q3(best.gap, 1e9) || (q3(c.gap, 1e9) === q3(best.gap, 1e9) && c.idx < best.idx)) best = c;
    list = cands.filter((c) => c.gap <= MAX_TARGET_GAP_DEG && angDiff(c.arm.bearing_deg, best.arm.bearing_deg) <= PARALLEL_SPLIT_DEG).map((c) => c.arm);
  }
  if (!over) {
    for (const main of list.filter((a) => isMain(a) && isOver(a))) {
      let svc = serviceFor(arms, origin, main);
      if (!svc) continue;
      const inFamily = (a) => a.id === main.id || (a.role === "service" && a.service_of === main.id);
      if (inFamily(arms.find((a) => a.id === primary))) svc = arms.find((a) => a.id === primary);  // `destination` already chose the member
      list = list.filter((a) => !inFamily(a));
      list.push(svc);
    }
  }
  if (!list.some((a) => a.id === primary)) list.push(arms.find((a) => a.id === primary));
  const order = new Map(arms.map((a, i) => [a.id, i]));
  list.sort((a, b) => order.get(a.id) - order.get(b.id));
  const mv = (scenario.movements || []).find((m) => m.from_approach === fromId && m.turn === turn && m.split && Object.keys(m.split).length);
  let weights = new Map(list.map((a) => [a.id, a.exit_lanes]));
  if (mv) {
    const chosen = new Map(Object.entries(mv.split).filter(([k, v]) => weights.has(k) && Number(v) > 0).map(([k, v]) => [k, Number(v)]));
    if (chosen.size) weights = chosen;
  }
  let total = 0;
  for (const w of weights.values()) total += w;
  const out = list.filter((a) => weights.has(a.id)).map((a) => ({ to: a.id, share: weights.get(a.id) / total }));
  out.sort((x, y) => q3(y.share, 1e9) - q3(x.share, 1e9) || (x.to === primary ? 0 : 1) - (y.to === primary ? 0 : 1));
  return out;
}
