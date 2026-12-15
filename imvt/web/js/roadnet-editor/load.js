// Pure helpers for the draw-roads editor (no DOM): when the grey ground fills show, and how a loaded drawing is recompiled.
import { compileDrawing } from "../roadnet/index.js";

/** The grey ground/underpass fills duplicate the simulation's own roads, so they only show while a draw tool is active and the sim is paused. */
export function shouldShowGroundFills({ tool, playing = false } = {}) {
  return (tool === "draw" || tool === "ramp") && !playing;
}

/** A stored Network's junctions in the shape compileDrawing's `previous` expects ({id, level, lat, lon}), so ids stay stable. */
export function previousJunctions(net) {
  return ((net && net.junctions) || []).filter((j) => j && j.scenario && Number.isFinite(j.scenario.lat) && Number.isFinite(j.scenario.lon))
    .map((j) => ({ id: j.id, level: ((j.scenario.approaches || [])[0] || {}).level || "ground", lat: j.scenario.lat, lon: j.scenario.lon }));
}

/** Copy the user's inflows and turn percentages from the stored network onto the fresh one where the keys (`J1:A1`) still exist. */
export function carryOver(net, prev) {
  if (!net || !prev) return net;
  for (const k of Object.keys(net.inflows || {})) if (prev.inflows && prev.inflows[k] != null) net.inflows[k] = prev.inflows[k];
  for (const k of Object.keys(net.turns || {})) if (prev.turns && prev.turns[k]) net.turns[k] = prev.turns[k];
  return net;
}

/** Recompile a loaded drawing, keeping what the user set on the stored network. Returns the compile result (network may be null). */
export function recompileOnLoad(drawing, stored) {
  const res = compileDrawing(drawing, { previous: previousJunctions(stored) });
  if (res.network) carryOver(res.network, stored);
  return res;
}
