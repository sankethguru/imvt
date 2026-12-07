// Explicit parallel groups (v0.9): pure helpers, no DOM. Roads that share an `approach.parallel_group` are parallel destinations:
// turning traffic is shared among them. The user chooses the groups; a rotation never changes them. Legacy files (no group anywhere)
// are converted once on load or import with the old automatic rule (roads within 12 degrees, service roads with their main road).
export const SUGGEST_DEG = 12;   // the old automatic rule: this close in bearing means "side by side"
export const NEAR_DEG = 45;      // roads listed under "Parallel with..."

export function angDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}
const arms = (sc) => (sc && Array.isArray(sc.approaches) ? sc.approaches : []);
export const hasAnyGroup = (sc) => arms(sc).some((a) => a.parallel_group);
export const groupOf = (sc, id) => { const a = arms(sc).find((x) => x.id === id); return (a && a.parallel_group) || null; };
export const membersOf = (sc, gid) => (gid ? arms(sc).filter((a) => a.parallel_group === gid) : []);
/** A group with two or more roads: the only kind that shares traffic. */
export const isShared = (sc, gid) => membersOf(sc, gid).length >= 2;

/** Next unused group id: P1, P2, ... */
export function nextGroupId(sc) {
  const used = new Set(arms(sc).map((a) => a.parallel_group).filter(Boolean));
  for (let i = 1; ; i++) if (!used.has(`P${i}`)) return `P${i}`;
}

/**
 * Keep the scenario in explicit-grouping mode: the engines fall back to the angle rule when no road has a group, so a scenario
 * that has none gets a single-road group (it shares nothing; it only records that grouping is the user's choice). Returns true if changed.
 */
export function ensureExplicit(sc) {
  if (!arms(sc).length || hasAnyGroup(sc)) return false;
  sc.approaches[0].parallel_group = nextGroupId(sc);
  return true;
}

/**
 * Legacy conversion, run once on load or import: when no road has a group, group the roads that the old rule treated as parallel
 * destinations (exit lanes, bearings within 12 degrees of each other) and every service road with its main road. Returns the number
 * of groups made (0 when the scenario already had groups: it never runs again).
 */
export function migrateLegacy(sc) {
  const list = arms(sc);
  if (!list.length || hasAnyGroup(sc)) return 0;
  const parent = new Map(list.map((a) => [a.id, a.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (a.exit_lanes > 0 && b.exit_lanes > 0 && angDiff(a.bearing_deg, b.bearing_deg) <= SUGGEST_DEG) union(a.id, b.id);
    }
    const a = list[i];
    if (a.role === "service" && a.service_of && parent.has(a.service_of)) union(a.id, a.service_of);
  }
  const clusters = new Map();
  for (const a of list) {
    const r = find(a.id);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(a);
  }
  let n = 0;
  for (const members of clusters.values()) {
    if (members.length < 2) continue;
    const gid = nextGroupId(sc);
    for (const m of members) m.parallel_group = gid;
    n++;
  }
  ensureExplicit(sc);
  return n;
}

/** Run the legacy conversion on every junction of a network. Returns the number of groups made. */
export function migrateNetwork(net) {
  let n = 0;
  for (const j of (net && net.junctions) || []) n += migrateLegacy(j.scenario);
  return n;
}

/**
 * Roads that run in a similar direction to `roadId` (bearing within 45 degrees), nearest bearing first:
 * `[{ id, name, deg, checked, suggested, exits }]`. `checked` = already in this road's group; `suggested` = within 12 degrees and in no
 * shared group yet (so the user may want to pair them). Roads without exit lanes are listed but flagged `exits: false`.
 */
export function nearbyRoads(sc, roadId) {
  const me = arms(sc).find((a) => a.id === roadId);
  if (!me) return [];
  const mine = me.parallel_group || null;
  const out = [];
  for (const a of arms(sc)) {
    if (a.id === roadId) continue;
    const deg = angDiff(me.bearing_deg, a.bearing_deg);
    if (deg > NEAR_DEG) continue;
    const checked = !!mine && a.parallel_group === mine;
    const grouped = !!a.parallel_group && isShared(sc, a.parallel_group);
    out.push({ id: a.id, name: a.name || "", deg, checked, suggested: !checked && deg <= SUGGEST_DEG && !grouped, exits: a.exit_lanes > 0 });
  }
  out.sort((x, y) => x.deg - y.deg);
  return out;
}

/** Put road `otherId` into `roadId`'s group (creating one if needed). Only `otherId` moves out of any group it had. Mutates `sc`. */
export function joinGroup(sc, roadId, otherId) {
  const me = arms(sc).find((a) => a.id === roadId), other = arms(sc).find((a) => a.id === otherId);
  if (!me || !other || me === other) return sc;
  if (!me.parallel_group) {
    // an existing shared group of the other road is joined; otherwise a new group
    me.parallel_group = other.parallel_group && isShared(sc, other.parallel_group) ? other.parallel_group : nextGroupId(sc);
  }
  other.parallel_group = me.parallel_group;
  return sc;
}

/** Take road `id` out of its group. If that would leave the scenario with no group at all, it keeps a group of its own. */
export function leaveGroup(sc, id) {
  const a = arms(sc).find((x) => x.id === id);
  if (!a || !a.parallel_group) return sc;
  a.parallel_group = null;
  if (!hasAnyGroup(sc)) a.parallel_group = nextGroupId(sc);
  return sc;
}

/** Tick or untick `otherId` in `roadId`'s "Parallel with..." list. */
export function setParallel(sc, roadId, otherId, on) {
  if (on) return joinGroup(sc, roadId, otherId);
  const other = arms(sc).find((a) => a.id === otherId);
  if (other && other.parallel_group && other.parallel_group === groupOf(sc, roadId)) leaveGroup(sc, otherId);
  return sc;
}
