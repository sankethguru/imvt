// Merge / split points as real merges (v0.18.1): pure helpers, no DOM.
//
// A NetJunction of kind "merge" / "split" is where a ramp joins / leaves a road. It is no junction box any more: the ramp's lane continues as an extra kerb-side
// (left) lane beside the host road for an acceleration length (default 120 m, 60 - 250 m in the card) and tapers out over TAPER_M; a split has a deceleration lane
// that starts DECEL_M before the point. The browser sim and the drawing get the point through `rampNetwork(network)`: a copy of the network in which the host road
// carries the extra lane as an ordinary lane change (lane-changes.js), `scenario.ramp_point` marks the junction (no stop lines, no zebra, no conflict zones) and
// the saved network is never touched. Idempotent: a scenario that already has `ramp_point` is left alone.
import { isRampJ } from "./network-edit.js";

export const ACCEL_M = 120, ACCEL_MIN_M = 60, ACCEL_MAX_M = 250, TAPER_M = 40, DECEL_M = 100;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const gap = (a, b) => Math.abs((((a - b) % 360) + 540) % 360 - 180);
/** Acceleration (merge) / deceleration length chosen for a merge / split point, metres. */
export const accelOf = (j) => clamp(Math.round(Number(j && j.accel_m) || ACCEL_M), ACCEL_MIN_M, ACCEL_MAX_M);

/** Which road is the ramp and which are the host's incoming / outgoing roads: { ramp, hostIn, hostOut, travel } of a scenario, or null (then the point stays a plain junction). */
export function rampRoles(sc, kind) {
  const arms = (sc.approaches || []).filter((a) => a.role !== "service");
  const merge = kind === "merge";
  const ramp = arms.find((a) => (merge ? a.lanes > 0 && a.exit_lanes === 0 : a.lanes === 0 && a.exit_lanes > 0));
  if (!ramp) return null;
  const travel = merge ? (ramp.bearing_deg + 180) % 360 : ramp.bearing_deg;
  const rest = arms.filter((a) => a !== ramp);
  const best = (list, want) => list.reduce((b, a) => (!b || gap(a.bearing_deg, want) < gap(b.bearing_deg, want) ? a : b), null);
  const hostOut = best(rest.filter((a) => a.exit_lanes > 0), travel);
  const hostIn = best(rest.filter((a) => a.lanes > 0 && a !== hostOut), (travel + 180) % 360) || best(rest.filter((a) => a.lanes > 0), (travel + 180) % 360);
  if (!hostOut || !hostIn || hostIn === hostOut) return null;
  return { ramp, hostIn, hostOut, travel };
}

/** The scenario of a merge / split point as the sim and the drawing see it (a copy), or the scenario itself when it is not a usable ramp point. */
export function rampScenario(sc, kind, accel = ACCEL_M) {
  if (!sc || sc.ramp_point || (kind !== "merge" && kind !== "split")) return sc;
  const R = rampRoles(sc, kind);
  if (!R) return sc;
  const out = JSON.parse(JSON.stringify(sc));
  const get = (id) => out.approaches.find((a) => a.id === id);
  const ramp = get(R.ramp.id), hin = get(R.hostIn.id), hout = get(R.hostOut.id);
  const merge = kind === "merge";
  const rp = { kind, ramp: ramp.id, hostIn: hin.id, hostOut: hout.id, n: merge ? ramp.lanes : ramp.exit_lanes, accel_m: 0, extra: false };
  const n = rp.n;
  if (merge) {
    const kIn = hin.lanes, kOut = hout.exit_lanes;
    const near = Math.min(8, Math.max(kOut, kIn + n)), far = Math.max(kOut, kIn);
    hout.exit_lanes = near;
    const room = (hout.length_m || 120) - TAPER_M - 6;
    const run = Math.min(accel, room);
    if (near > far && run >= 15) {
      hout.lane_changes = (hout.lane_changes || []).filter((c) => !(c.direction === "out" && c.s_m <= run + TAPER_M + 1)).concat([{ direction: "out", s_m: Math.round(run + TAPER_M), lanes: far, taper_m: TAPER_M }]);
      rp.accel_m = Math.round(run);
    } else if (near <= far) rp.extra = true;   // the host has room: the ramp's lane simply continues as its own lane
    else rp.accel_m = 0;
  } else {
    const kIn = hin.lanes;
    const near = Math.min(8, kIn + n);
    hin.lanes = near;
    const room = (hin.length_m || 120) - 6;
    const run = Math.min(DECEL_M, room);
    if (near > kIn && run >= 20) {
      hin.lane_changes = (hin.lane_changes || []).filter((c) => !(c.direction === "in" && c.s_m <= run + 1)).concat([{ direction: "in", s_m: Math.round(run), lanes: kIn, taper_m: Math.min(TAPER_M, Math.round(run * 0.6)) }]);
      rp.accel_m = Math.round(run);
    }
  }
  for (const a of out.approaches) a.zebra = false;
  out.control = { ...(out.control || {}), type: "uncontrolled", phases: [] };
  out.ramp_point = rp;
  return out;
}

/** A copy of `network` in which every merge / split point is a ramp point (see above); the same object when there is none. */
export function rampNetwork(network) {
  if (!network || !(network.junctions || []).some(isRampJ)) return network;
  let changed = false;
  const junctions = network.junctions.map((j) => {
    if (!isRampJ(j)) return j;
    const sc = rampScenario(j.scenario, j.kind, accelOf(j));
    if (sc === j.scenario) return j;
    changed = true;
    return { ...j, scenario: sc };
  });
  return changed ? { ...network, junctions } : network;
}
