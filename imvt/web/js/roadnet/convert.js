// Draw roads -> junction editor (v0.17.1). Old files keep a top-level `drawing` (RoadDrawing); it is compiled ONCE here into a Network of ordinary template
// junctions (compileDrawing), and every road that never meets another road at its level (a lone road, a flyover passing over everything) becomes a "road"
// pseudo-junction (pen-junction.js addRoadJunction). After this the drawing is dropped: the junction editor owns the network. Pure; no DOM.
import { compileDrawing } from "./compile.js";
import { buildGraph } from "./nodes.js";
import { normaliseRoadLevels } from "./levels.js";
import { recentreDrawing } from "./origin.js";
import { smoothPolyline } from "./smooth.js";
import { addRoadJunction } from "../pen-junction.js";
import * as NE from "../network-edit.js";

export const CONVERTED_TOAST = "Converted your drawn roads to the junction editor";
export const DEFAULT_VPH_PER_LANE = 600;

/** Does `d` look like a Draw roads drawing (what old files and saved sessions carry as `drawing`)? */
export const isDrawing = (d) => !!d && typeof d === "object" && Array.isArray(d.roads) && !!d.origin && Number.isFinite(d.origin.lat) && Number.isFinite(d.origin.lon);

/**
 * Roads of the drawing that no junction touches: chains of pieces between two free ends (no node with 3+ road ends on them).
 * -> [{ roads: [ids], pts (start -> end, metres), startLevel, endLevel, road (first road), fwd, back, startKey, endKey }]
 */
export function loneRoads(d) {
  const g = buildGraph(d);
  const comp = new Map();   // node id -> component id (through pieces)
  const parent = g.nodes.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (const p of g.pieces) parent[find(p.a)] = find(p.b);
  g.nodes.forEach((n, i) => comp.set(i, find(i)));
  const bad = new Set(g.nodes.filter((n) => n.ends.length >= 3).map((n) => comp.get(n.id)));
  const done = new Set(), out = [];
  for (const n of g.nodes) {
    const c = comp.get(n.id);
    if (bad.has(c) || done.has(c) || n.ends.length !== 1) continue;
    done.add(c);
    // walk piece by piece from this free end
    let node = n, end = n.ends[0], pts = null;
    const roads = [], seen = new Set();
    let first = null, last = null;
    for (;;) {
      const p = end.piece;
      if (seen.has(p.idx)) break;
      seen.add(p.idx);
      const seg = end.side === "a" ? p.pts : [...p.pts].reverse();
      pts = pts ? pts.concat(seg.slice(1)) : seg.slice();
      if (!roads.includes(p.road.id)) roads.push(p.road.id);
      if (!first) first = { piece: p, side: end.side };
      last = { piece: p, side: end.side };
      const farNode = g.nodes[end.side === "a" ? p.b : p.a];
      if (farNode.ends.length !== 1) {
        const farSide = end.side === "a" ? "b" : "a";
        node = farNode;
        end = node.ends.find((x) => !(x.piece === p && x.side === farSide));
        if (!end) break;
      } else { node = farNode; end = null; break; }
    }
    if (!end && node && node.ends.length === 1 && pts && pts.length >= 2) {
      const fr = first.piece.road, lr = last.piece.road;
      const entered = first.side === "a";   // walked along the road's own direction at the start
      const endKeyOf = (f, atStart) => { const r = f.piece.road; const along = f.side === "a"; return `${r.id}:${atStart ? (along ? "start" : "end") : (along ? "end" : "start")}`; };
      out.push({
        roads, pts, road: fr, startLevel: n.level, endLevel: node.level,
        fwd: entered ? fr.lanes_fwd : fr.lanes_back, back: entered ? fr.lanes_back : fr.lanes_fwd,
        startKey: endKeyOf(first, true), endKey: `${lr.id}:${last.side === "a" ? "end" : "start"}`,
      });
    }
  }
  return out;
}

/**
 * Compile a drawing into a junction-editor Network.
 * opts: { template (a blank scenario, needed for lone roads), previous (a stored Network: its inflows / turn % carry over where keys match) }.
 * -> { network: Network|null, junctions: n, roads: n, warnings: [string] }
 */
export function convertDrawing(drawing, { template = null, previous = null } = {}) {
  const warnings = [];
  const d = recentreDrawing(drawing);
  const prevJ = ((previous && previous.junctions) || []).filter((j) => j && j.scenario && Number.isFinite(j.scenario.lat) && Number.isFinite(j.scenario.lon) && !NE.isRoadJ(j))
    .map((j) => ({ id: j.id, level: ((j.scenario.approaches || [])[0] || {}).level || "ground", lat: j.scenario.lat, lon: j.scenario.lon }));
  const res = compileDrawing(d, { previous: prevJ });
  let net = res.network;
  if (net) {
    for (const k of Object.keys(net.inflows || {})) if (previous && previous.inflows && previous.inflows[k] != null) net.inflows[k] = previous.inflows[k];
    for (const k of Object.keys(net.turns || {})) if (previous && previous.turns && previous.turns[k]) net.turns[k] = previous.turns[k];
  }
  const lone = loneRoads(normaliseRoadLevels(d));
  let roads = 0;
  for (const r of lone) {
    if (!template) { warnings.push("A road without a junction could not be converted (no template)."); break; }
    const pts = smoothPolyline(r.pts);
    const base = net || { name: "Drawn roads", junctions: [], links: [], inflows: {}, turns: {}, green_wave: NE.defaultGreenWave() };
    const res2 = addRoadJunction(base, pts, {
      template, o: d.origin, level: r.startLevel, level_to: r.endLevel === r.startLevel ? null : r.endLevel,
      lanes_fwd: r.fwd, lanes_back: r.back, speed_kmh: r.road.speed_kmh, lane_width_m: r.road.lane_width_m, median_m: r.road.median_m, name: r.road.name || "",
    });
    if (res2.error) { warnings.push(`${r.roads.join(", ")}: ${res2.error}`); continue; }
    net = res2.network; roads++;
    const [armS, armE] = res2.arms;
    const keyS = `${res2.id}:${armS}`, keyE = `${res2.id}:${armE}`;
    // traffic enters at the start end (the far end of the arm toward the start) and, on a two-way road, at the other end too
    if (r.fwd > 0) net.inflows[keyS] = d.inflows?.[r.startKey] ?? DEFAULT_VPH_PER_LANE * r.fwd; else delete net.inflows[keyS];
    if (r.back > 0) net.inflows[keyE] = d.inflows?.[r.endKey] ?? DEFAULT_VPH_PER_LANE * r.back; else delete net.inflows[keyE];
    for (const j of net.junctions.filter((x) => x.id === res2.id)) for (const m of j.scenario.movements) { const v = net.inflows[`${j.id}:${m.from_approach}`]; if (v != null) m.volume_vph = v; }   // the movement numbers agree with the entry volumes
  }
  if (net) NE.repairNetwork(net);
  // "draw two roads that meet" only matters when nothing at all could be built
  return { network: net, junctions: net ? net.junctions.length - roads : 0, roads, warnings: [...warnings, ...(res.network || roads ? (res.network ? res.warnings || [] : []) : res.warnings || [])] };
}
