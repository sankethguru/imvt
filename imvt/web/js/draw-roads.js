// Shared canvas road drawing for IMVT (sim-view.js and sim-layer.js). Pure drawing: no DOM except an optional scratch canvas.
//
// Everything is drawn in METRES (x east, y north, origin = junction centre). A transform `tf` maps metres to canvas pixels:
//     px = tf.ox + x * tf.scale        py = tf.oy - y * tf.scale        (tf.scale = device px per metre)
// `tf.dpr` (default 1) is only used for pixel-sized effects (glows, minimum sizes).
//
//   const tf = makeTransform({ width, height, dpr, scale, cx: 0, cy: 0 });   // centre world point (cx,cy) on canvas centre
//   drawRoads(ctx, geometry, tf, { mode: "map", asphaltOpacity: 0.8 });       // static road surface + markings
//   drawDeck(ctx, geometry, tf, opts)                                         // flyover decks (draw above ground vehicles)
//   drawSignals(ctx, geometry, signalState, tf, opts)                         // live stop-line colours + signal heads
//   drawVehicles(ctx, vehicles, tf, opts)
//
// Palettes: mode "dark" | "light" (opaque ground, for the stand-alone sim view) and "map" (no ground, dark asphalt that
// reads over OSM / satellite / user images). Medians come from geometry.arms[].median (polygon) as built by geom.js.
import { VEHICLE_TYPES } from "./sim.js";
import { armLine, armPoint, entryOffset, exitOffset, laneSeparators, inTunnel, pointAt, pathLength, pathSlice } from "./geom.js";
import { underpassShapes } from "./underpass.js";
import { oneWayChevrons, CHEVRON_SHAPES } from "./oneway.js";
import { deckSpines } from "./deck.js";
import { placementShape, speedBreakerStripes } from "./objects.js";
import { kerbLine, separatorRuns } from "./lane-changes.js";   // v0.11 lane changes: roads drawn with their varying width

export const ARM_LEN = 120;
export const SIGNAL_COLOURS = { green: "#22d36b", amber: "#ffb020", red: "#ff4040" };
const CAR_COLOURS = ["#3b82f6", "#f1f5f9", "#9aa7b8", "#1d4ed8"];

/* ------------------------------------ palettes + transform ------------------------------------ */
export function roadPalette(mode = "dark") {
  if (mode === "light") {
    return {
      dark: false, ground: "#e9edf3", asphalt: "#b4bcc8", kerb: "#6c7684", lane: "rgba(255,255,255,.95)", edge: "rgba(255,255,255,.6)",
      median: "#d49a00", stop: "#ffffff", zebra: "rgba(255,255,255,.55)", island: "#b6d3b0", islandEdge: "#6f8f68",
      text: "#1c2430", muted: "#4d5868", hudBg: "rgba(255,255,255,.93)", vehStroke: "rgba(15,23,42,.6)", shadow: "rgba(15,23,42,.25)",
      cut: "#7f8996", wall: "#2a313b", wallEdge: "rgba(255,255,255,.55)", portal: "#1a1f27", hidden: "rgba(30,41,59,.6)", asphaltSvc: "#c4cbd6", deck: "#d8dde5", deckEdge: "#7c8696", head: "#1f2937", headOff: "#3b4350", helmet: "#111827",
    };
  }
  if (mode === "map") {
    return {
      dark: true, ground: null, asphalt: "#30353c", kerb: "#d9dee5", lane: "rgba(240,243,247,.85)", edge: "rgba(240,243,247,.55)",
      median: "#f2c230", stop: "rgba(250,251,252,.97)", zebra: "rgba(240,243,247,.4)", island: "#4f7a56", islandEdge: "#d9dee5",
      text: "#f1f4f8", muted: "#c3ccd8", hudBg: "rgba(15,20,27,.9)", vehStroke: "rgba(0,0,0,.6)", shadow: "rgba(0,0,0,.4)",
      cut: "#1a1e23", wall: "#050607", wallEdge: "rgba(240,243,247,.5)", portal: "#030304", hidden: "rgba(240,243,247,.5)", asphaltSvc: "#454c56", deck: "#aab3bf", deckEdge: "#3f4650", head: "#0a0d12", headOff: "#222831", helmet: "#e5e7eb",
    };
  }
  return {
    dark: true, ground: "#141a22", asphalt: "#2a2e35", kerb: "#555c66", lane: "rgba(226,230,236,.8)", edge: "rgba(226,230,236,.35)",
    median: "#e6b422", stop: "rgba(245,247,250,.95)", zebra: "rgba(235,238,244,.28)", island: "#26402f", islandEdge: "#4c6b56",
    text: "#f1f4f8", muted: "#c3ccd8", hudBg: "rgba(15,20,27,.9)", vehStroke: "rgba(0,0,0,.55)", shadow: "rgba(0,0,0,.35)",
    cut: "#12151a", wall: "#040506", wallEdge: "rgba(226,230,236,.45)", portal: "#020203", hidden: "rgba(226,230,236,.45)", asphaltSvc: "#3b414a", deck: "#8e96a3", deckEdge: "#4d5560", head: "#0a0d12", headOff: "#222831", helmet: "#e5e7eb",
  };
}

/** Transform with world point (cx, cy) at the canvas centre. width/height are canvas pixels (device pixels). */
export function makeTransform({ width, height, dpr = 1, scale, cx = 0, cy = 0 }) {
  return { scale, dpr, ox: width / 2 - cx * scale, oy: height / 2 + cy * scale, width, height };
}
export function applyTransform(ctx, tf) { ctx.setTransform(tf.scale, 0, 0, -tf.scale, tf.ox, tf.oy); }
export const toPx = (tf, x, y) => [tf.ox + x * tf.scale, tf.oy - y * tf.scale];

/**
 * Where an arm's label chip (id + queue) goes, in metres: up the arm beside the kerb. Roads running side by side (a main road and its
 * service roads) get staggered distances, and a service road's chip sits on its outer side, so chips never pile up or sit on the deck.
 * `base` = metres beyond the stop line, `lat` = extra lateral clearance from the kerb.
 */
export function chipSpot(geometry, a, base = 42, lat = 3) {
  const gid = a.role === "service" ? a.serviceOf : a.id;
  const grp = geometry.arms.filter((x) => x.id === gid || (x.role === "service" && x.serviceOf === gid));
  let dist = (a.stopDist || 12) + base, side = 1, o = lat + a.kerbOffset;
  if (grp.length > 1) {
    const main = grp.find((x) => x.id === gid) || a;
    const latOf = (x) => (x.off[0] - main.off[0]) * main.p[0] + (x.off[1] - main.off[1]) * main.p[1];
    const order = [...grp].sort((x, y) => latOf(x) - latOf(y));
    const rank = order.indexOf(a);
    dist += rank * 16 - 16;
    if (a.role === "service") side = latOf(a) >= 0 ? 1 : -1; else o = 0;
  }
  dist = Math.min(armFar(a) - 6, dist);
  return armPoint(a, dist, side * o);
}

/** Far end of an arm along its axis (metres from the junction centre). */
export const armFar = (a) => (a.stopDist || 12) + (a.length || ARM_LEN);

/* ------------------------------------ helpers ------------------------------------ */
export function rrect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r); ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h); ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r); ctx.arcTo(x, y, x + r, y, r); ctx.closePath();
}
function lineXY(c, a, b) { c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); }
function strokePath(c, pts) { c.beginPath(); pts.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]))); c.stroke(); }
function tracePoly(c, pts) { c.beginPath(); pts.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]))); c.closePath(); }
function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function mixHex(h, to, k) {
  const a = hexToRgb(h), b = hexToRgb(to);
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * k)},${Math.round(a[1] + (b[1] - a[1]) * k)},${Math.round(a[2] + (b[2] - a[2]) * k)})`;
}

/** A lane of a flyover road that no at-grade movement uses: traffic in it goes over, so it has no stop line. */
function overFlyLane(geometry, a, i) {
  const mine = geometry.movements.filter((m) => m.from === a.id && m.allowed);
  return mine.some((m) => m.gradeSeparated) && !mine.some((m) => !m.gradeSeparated && m.lanes.includes(i));
}
/* ------------------------------------ asphalt (opaque shapes; may be composited with opacity) ------------------------------------ */
export function drawAsphalt(c, geometry, cl) {
  const rb = geometry.roundabout;
  const ordered = [...geometry.arms.filter((x) => x.role === "service"), ...geometry.arms.filter((x) => x.role !== "service")];
  for (const a of ordered) {
    c.fillStyle = a.role === "service" ? (cl.asphaltSvc || cl.asphalt) : cl.asphalt;
    const far = armFar(a), k = a.kerbPlus, km = a.kerbMinus;
    if (rb && a.fillets && (a.fillets.plus || a.fillets.minus)) { // v0.12: curved kerbs into the ring (the extra asphalt of each kerb curve)
      for (const f of [a.fillets.plus, a.fillets.minus]) if (f) tracePoly(c, f.fill), c.fill();
    } else if (rb) { // slightly flared entry/exit towards the ring
      const s0 = a.stopDist || 12, s1 = Math.max(2, rb.rOuter - 2), fl = 2.2;
      c.beginPath();
      c.moveTo(a.u[0] * s1 + a.p[0] * (k + fl), a.u[1] * s1 + a.p[1] * (k + fl));
      c.lineTo(a.u[0] * s0 + a.p[0] * k, a.u[1] * s0 + a.p[1] * k);
      c.lineTo(a.u[0] * s0 - a.p[0] * km, a.u[1] * s0 - a.p[1] * km);
      c.lineTo(a.u[0] * s1 - a.p[0] * (km + fl), a.u[1] * s1 - a.p[1] * (km + fl));
      c.closePath(); c.fill();
    }
    const lc = a.profile && a.profile.any;   // v0.11 lane changes: both kerbs follow the varying width
    const right = lc ? kerbLine(a, 1, 0, far) : armLine(a, 0, far, k), left = lc ? kerbLine(a, -1, 0, far) : armLine(a, 0, far, -km);
    tracePoly(c, [...right, ...left.reverse()]); c.fill();
  }
  c.fillStyle = cl.asphalt;
  tracePoly(c, geometry.junction.polygon); c.fill();
}

/* ------------------------------------ medians ------------------------------------ */
export function drawMedians(c, geometry, cl) {
  for (const a of geometry.arms) {
    if (!a.median || a.median.length < 3) continue;
    c.fillStyle = cl.island; c.strokeStyle = cl.kerb; c.lineWidth = 0.4; c.lineJoin = "round";
    tracePoly(c, a.median); c.fill(); c.stroke();
    // thin highlight line down the middle so a divider reads as raised planting
    c.strokeStyle = cl.islandEdge; c.globalAlpha = 0.35; c.lineWidth = 0.15; c.setLineDash([2, 3]);
    strokePath(c, armLine(a, (a.stopDist || 12) + a.medianW / 2, armFar(a), 0));
    c.setLineDash([]); c.globalAlpha = 1;
  }
}

/** The raised strip between a main road and a service road running beside it (from the stop lines outward). */
export function drawSeparators(c, geometry, cl) {
  for (const sv of geometry.arms) {
    if (sv.role !== "service") continue;
    const main = geometry.arms.find((x) => x.id === sv.serviceOf);
    if (!main) continue;
    const lat = (sv.off[0] - main.off[0]) * main.p[0] + (sv.off[1] - main.off[1]) * main.p[1];
    const sg = lat >= 0 ? 1 : -1;
    const s0 = Math.max(main.stopDist, sv.stopDist) || 12, far = Math.min(armFar(main), armFar(sv));
    const a = armLine(main, s0, far, sg * main.kerbOffset), b = armLine(sv, s0, far, -sg * sv.kerbOffset);
    c.fillStyle = cl.island; c.strokeStyle = cl.kerb; c.lineWidth = 0.4; c.lineJoin = "round";
    tracePoly(c, [...a, ...b.slice().reverse()]); c.fill(); c.stroke();
  }
}

/* ------------------------------------ v0.12 roundabout mouths, kerb curves and splitter islands ------------------------------------ */
const cwAngle = (p) => Math.atan2(p[0], p[1]);   // clockwise from north
/** Angular spans [start, extent] (clockwise radians) of the ring's outer circle taken by road mouths (between the two kerb curves of a road). */
export function mouthSpans(geometry) {
  const out = [];
  for (const a of geometry.arms) {
    const f = a.fillets;
    if (!f || !f.plus || !f.minus) continue;
    const a0 = cwAngle(f.minus.T2);
    let ext = cwAngle(f.plus.T2) - a0;
    while (ext < 0) ext += Math.PI * 2;
    if (ext > Math.PI) continue;
    out.push([a0, ext]);
  }
  return out;
}
/** Stroke the circle of radius r except inside the given spans (clockwise-from-north [start, extent] pairs): arcs between neighbouring mouths. */
function ringArcs(c, r, spans) {
  const TAU = Math.PI * 2;
  c.beginPath();
  if (!spans.length) c.arc(0, 0, r, 0, TAU);
  else {
    const sp = spans.map(([a0, ext]) => [((a0 % TAU) + TAU) % TAU, ext]).sort((x, y) => x[0] - y[0]);
    for (let i = 0; i < sp.length; i++) {
      const from = sp[i][0] + sp[i][1], next = sp[(i + 1) % sp.length];
      const to = next[0] + (i + 1 === sp.length ? TAU : 0);
      if (to - from < 1e-3) continue;
      c.moveTo(r * Math.sin(from), r * Math.cos(from));
      c.arc(0, 0, r, Math.PI / 2 - from, Math.PI / 2 - to, true);
    }
  }
  c.stroke();
}
/** Teardrop splitter island between the entry and exit lanes of a roundabout road: wide at the ring, a point out beyond the stop line. */
export function splitterIsland(a, rb) {
  const hw0 = Math.max(1.3, (a.mh || 0.75) + 0.6), r0 = rb.rOuter + 0.8;
  const f = a.fillets && (a.fillets.plus || a.fillets.minus);
  const tip = (a.stopDist || 12) + 5 + 0.25 * (f ? f.R : 8);
  const S0 = Math.sqrt(Math.max(1, r0 * r0 - hw0 * hw0));
  const side = (sg) => { const out = []; for (let i = 0; i <= 14; i++) { const t = i / 14; out.push([a.u[0] * (S0 + (tip - S0) * t) + a.p[0] * sg * hw0 * Math.pow(1 - t, 0.75), a.u[1] * (S0 + (tip - S0) * t) + a.p[1] * sg * hw0 * Math.pow(1 - t, 0.75)]); } return out; };
  const base = [[a.u[0] * r0, a.u[1] * r0]];
  return [...side(1), ...side(-1).reverse().slice(1), ...base];
}

/* ------------------------------------ markings, islands, kerbs ------------------------------------ */
export function drawMarkings(c, geometry, cl) {
  const rb = geometry.roundabout;
  if (rb) {
    c.strokeStyle = cl.lane; c.lineWidth = 0.18; c.setLineDash([2, 3]);
    const nl = rb.lanes || Math.max(1, Math.round((rb.rOuter - rb.rInner) / 3.5));   // v0.13: lane boundaries between the ring lanes' circles (radii r_k = rOuter - (k + 0.5) laneW)
    for (let i = 1; i < nl; i++) { c.beginPath(); c.arc(0, 0, rb.rInner + ((rb.rOuter - rb.rInner) * i) / nl, 0, Math.PI * 2); c.stroke(); }
    c.setLineDash([]);
    c.fillStyle = cl.island; c.strokeStyle = cl.islandEdge; c.lineWidth = 0.5;
    c.beginPath(); c.arc(0, 0, rb.rInner, 0, Math.PI * 2); c.fill(); c.stroke();
    c.strokeStyle = cl.edge; c.lineWidth = 0.14;
    const mouths = mouthSpans(geometry);   // v0.12: the ring's outer kerb and edge line stop where a road opens into it
    ringArcs(c, rb.rOuter - 0.35, mouths);
    c.beginPath(); c.arc(0, 0, rb.rInner + 0.35, 0, Math.PI * 2); c.stroke();
    c.strokeStyle = cl.kerb; c.lineWidth = 0.4;
    ringArcs(c, rb.rOuter, mouths);
  }
  drawSeparators(c, geometry, cl);
  // kerbs along arms
  c.strokeStyle = cl.kerb; c.lineWidth = 0.45; c.lineCap = "butt";
  for (const a of geometry.arms) {
    const far = armFar(a), s0 = a.stopDist || 12;
    for (const [sg, k] of [[1, a.kerbPlus], [-1, a.kerbMinus]]) {
      const f = rb && a.fillets ? (sg > 0 ? a.fillets.plus : a.fillets.minus) : null;   // v0.12: the straight kerb starts where its curve into the ring ends
      const from = f ? Math.min(s0, f.Sc) : s0;
      strokePath(c, a.profile && a.profile.any ? kerbLine(a, sg, from, far) : armLine(a, from, far, sg * k));
      if (f) strokePath(c, f.arc);
    }
  }
  // corner kerb arcs: short polygon pieces (mouth segments are long, corner samples are short)
  if (!rb) {
    const poly = geometry.junction.polygon;
    c.strokeStyle = cl.kerb; c.lineWidth = 0.5;
    c.beginPath();
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], n = poly[(i + 1) % poly.length];
      if (Math.hypot(n[0] - p[0], n[1] - p[1]) > 4) continue;
      c.moveTo(p[0], p[1]); c.lineTo(n[0], n[1]);
    }
    c.stroke();
  }
  drawMedians(c, geometry, cl);
  // lane markings, centre line, stop lines, zebra
  for (const a of geometry.arms) {
    const s0 = a.stopDist || 12, far = armFar(a);
    if (!a.median && a.oneWay === "both") { // painted double centre line (a one-way carriageway has none)
      c.strokeStyle = cl.median; c.lineWidth = 0.14; c.setLineDash([]);
      for (const sg of [1, -1]) strokePath(c, armLine(a, s0, far, 0.3 * sg));
    }
    c.strokeStyle = cl.lane; c.lineWidth = 0.13; c.setLineDash([3, 4.5]);
    if (a.profile && a.profile.any) {   // v0.11 lane changes: separators end where their lane ends (the kerb sweeps over them)
      for (const r of separatorRuns(a, "entry", s0, far)) strokePath(c, r.pts);
      for (const r of separatorRuns(a, "exit", s0, far)) strokePath(c, r.pts);
    } else {
      for (const o of laneSeparators(a, "entry")) strokePath(c, armLine(a, s0, far, o).reverse());
      for (const o of laneSeparators(a, "exit")) strokePath(c, armLine(a, s0, far, o));
    }
    c.setLineDash([]);
    c.strokeStyle = cl.edge; c.lineWidth = 0.12;
    for (const [sg, k] of [[1, a.kerbPlus], [-1, a.kerbMinus]]) {
      strokePath(c, a.profile && a.profile.any ? kerbLine(a, sg, s0, far, 0.3) : armLine(a, s0, far, (k - 0.3) * sg));
    }
    drawChevrons(c, a, cl);
    if (!rb) drawBusLane(c, a, cl);
    if (!rb) drawLaneMarks(c, a, cl);
    if (rb) {
      const isl = splitterIsland(a, rb);
      c.fillStyle = cl.island; c.strokeStyle = cl.islandEdge; c.lineWidth = 0.2;
      tracePoly(c, isl); c.fill(); c.stroke();
      c.strokeStyle = cl.stop; c.lineWidth = 0.35; c.setLineDash([0.7, 0.5]);
      for (const e of a.entry) lineXY(c, e.stopLine[0], e.stopLine[1]);
      c.setLineDash([]);
      c.fillStyle = cl.stop;
      for (const e of a.entry) {
        const mx = (e.stopLine[0][0] + e.stopLine[1][0]) / 2 + a.u[0] * 1.0, my = (e.stopLine[0][1] + e.stopLine[1][1]) / 2 + a.u[1] * 1.0;
        for (const dx of [-1.0, 0, 1.0]) {
          const bx = mx + a.p[0] * dx, by = my + a.p[1] * dx;
          c.beginPath();
          c.moveTo(bx - a.p[0] * 0.4, by - a.p[1] * 0.4); c.lineTo(bx + a.p[0] * 0.4, by + a.p[1] * 0.4);
          c.lineTo(bx + a.u[0] * 0.8, by + a.u[1] * 0.8); c.closePath(); c.fill();
        }
      }
    } else {
      c.strokeStyle = cl.stop; c.lineWidth = 0.4; c.setLineDash([]);
      if (!geometry.rampPoint) for (const e of a.entry) if (!overFlyLane(geometry, a, e.index)) lineXY(c, e.stopLine[0], e.stopLine[1]);
      c.fillStyle = cl.zebra;
      for (let x = -a.kerbMinus + 0.5; a.zebra !== false && !geometry.rampPoint && x < a.kerbPlus - 0.4; x += 1.1) {
        if (a.median && Math.abs(x + 0.3) < (a.medianW || 0) / 2 + 0.2) continue;
        const cx = a.off[0] + a.p[0] * (x + 0.3) + a.u[0] * (s0 - 3), cy = a.off[1] + a.p[1] * (x + 0.3) + a.u[1] * (s0 - 3);
        c.save(); c.translate(cx, cy); c.rotate(Math.atan2(a.u[1], a.u[0]));
        c.fillRect(-1.5, -0.3, 3, 0.6); c.restore();
      }
    }
  }
}

/* ------------------------------------ bus lane (v0.10) ------------------------------------ */
export const BUS_RED = "#B23A33";
export const BUS_HANDLE_BLUE = "#2f6fed";
/** Arc-length span (m along the kerbside entry lane's centre-line, which runs from the far end to the stop line) of an arm's bus lane:
 *  { total, s0, s1, setback } = whole lane length, where the red paint starts (upstream) and ends, and where the open setback begins. Null without a bus lane. */
export function busLaneSpan(a) {
  const bl = a && a.busLane, e = a && a.entry && a.entry[0];
  if (!bl || !e || !e.centre || e.centre.length < 2) return null;
  const total = pathLength(e.centre);
  const near = Math.max(0, Math.min(bl.end, total)), far = bl.start == null ? total : Math.max(near, Math.min(bl.start, total));
  return { total, s0: total - far, s1: total - near, setback: total - near, near, far };
}

/** The kerbside entry lane between `start` and `end` painted red with repeated "BUS ONLY", a solid white line on its inner edge (dashed through the setback). */
export function drawBusLane(c, a, cl) {
  const sp = busLaneSpan(a);
  if (!sp || sp.s1 - sp.s0 < 1) return;
  const e = a.entry[0], w = e.width, red = BUS_RED;
  const pts = pathSlice(e.centre, sp.s0, sp.s1);
  if (pts.length < 2) return;
  c.save();
  c.lineJoin = "round"; c.lineCap = "butt"; c.setLineDash([]);
  const left = sideOf(pts, w / 2 - 0.1), right = sideOf(pts, -(w / 2 - 0.1));
  c.globalAlpha = cl.dark ? 0.86 : 0.9;
  c.fillStyle = red; tracePoly(c, [...left, ...right.reverse()]); c.fill();
  c.globalAlpha = 1;
  // inner edge: solid white along the stretch, dashed through the setback (where everyone may cross to turn left)
  const inner = sideOf(pts, -(w / 2 - 0.05));
  c.strokeStyle = "#ffffff"; c.lineWidth = 0.22;
  strokePath(c, inner);
  const gap = pathSlice(e.centre, sp.s1, sp.total);
  if (gap.length > 1) { c.setLineDash([0.9, 0.9]); strokePath(c, sideOf(gap, -(w / 2 - 0.05))); c.setLineDash([]); }
  // repeated "BUS ONLY", reading along the lane
  const size = Math.min(1.7, w * 0.5), step = 32;
  const len = sp.s1 - sp.s0;
  if (len > 8) {
    const n = Math.max(1, Math.floor((len - 6) / step) + 1);
    for (let i = 0; i < n; i++) {
      const t = sp.s1 - 8 - i * step;   // from the setback end upstream
      if (t < sp.s0 + 4) break;
      const q = pointAt(e.centre, t);
      const up = Math.cos(q.angle) < -1e-6;   // keep the words upright on screen (on a west-bound lane they read against the traffic)
      roadText(c, "BUS ONLY", q.x, q.y, up ? q.angle + Math.PI : q.angle, size, "#ffffff");
    }
  }
  c.restore();
}

/** Painted left-turn arrow in a lane: stem along the travel direction, bending to the driver's left. (x, y) = the tail, `ang` = travel heading (math radians). */
export function leftArrow(c, x, y, ang, colour, k = 1) {
  const fx = Math.cos(ang), fy = Math.sin(ang), lx = -fy, ly = fx;
  const P = (f, l) => [x + (fx * f + lx * l) * k, y + (fy * f + ly * l) * k];
  c.save();
  c.strokeStyle = colour; c.fillStyle = colour; c.lineWidth = 0.26 * k; c.lineCap = "butt"; c.lineJoin = "miter";
  const a = P(0, 0), b = P(1.5, 0), q = P(2.3, 0), e = P(2.3, 0.8);
  c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.quadraticCurveTo(q[0], q[1], e[0], e[1]); c.stroke();
  const h0 = P(1.8, 0.8), h1 = P(2.8, 0.8), h2 = P(2.3, 1.55);
  c.beginPath(); c.moveTo(h0[0], h0[1]); c.lineTo(h1[0], h1[1]); c.lineTo(h2[0], h2[1]); c.closePath(); c.fill();
  c.restore();
}

/** Lane paint of an arm: the "free left" arrow on the kerbside lane, and for a left-only kerbside lane a left arrow with "LEFT ONLY" text. */
export function drawLaneMarks(c, a, cl) {
  if (!a || (!a.freeLeft && !a.leftOnly)) return;
  const e = a.entry && a.entry[a.freeLeft && a.freeLeft.lane != null ? a.freeLeft.lane : 0];
  if (!e || !e.centre || e.centre.length < 2) return;
  const len = pathLength(e.centre);
  const at = (t) => pointAt(e.centre, Math.max(0, len - t));   // t metres from the stop line, upstream
  const colour = cl.stop;
  const word = (txt, t, size) => {
    const q = at(t), r = q.angle - Math.PI / 2;     // letters stand up towards the driver's heading
    roadText(c, txt, q.x, q.y, r, size, colour);
  };
  if (a.leftOnly) {
    const q = at(5.0);
    leftArrow(c, q.x, q.y, q.angle, colour, 1.0);
    if (len > 14) { word("LEFT", 12.0, 0.95); word("ONLY", 10.6, 0.95); }
  }
  if (a.freeLeft && !a.leftOnly) {
    const q = at(5.4);
    leftArrow(c, q.x, q.y, q.angle, colour, 1.0);
    if (len > 14) word("FREE", 11.0, 0.9);
  }
  if (a.freeLeft && a.leftOnly) {
    if (len > 14) word("FREE", 14.0, 0.8);
  }
}

/** White direction chevrons down a one-way road (every ~25 m, one per lane). */
export function drawChevrons(c, a, cl) {
  const list = oneWayChevrons(a);
  if (!list.length) return;
  c.save();
  c.strokeStyle = cl.lane; c.lineWidth = 0.4; c.lineJoin = "miter"; c.lineCap = "butt"; c.setLineDash([]);
  const k = 1.4;
  for (const q of list) {
    const ca = Math.cos(q.angle), sa = Math.sin(q.angle);
    for (const shape of CHEVRON_SHAPES) {
      c.beginPath();
      shape.forEach(([x, y], i) => { const X = q.x + (x * ca - y * sa) * k, Y = q.y + (x * sa + y * ca) * k; i ? c.lineTo(X, Y) : c.moveTo(X, Y); });
      c.stroke();
    }
  }
  c.restore();
}

/* ------------------------------------ underpass: cuttings, portals, tunnel ------------------------------------ */
const underMoves = (geometry) => geometry.movements.filter((m) => m.gradeSep === "underpass" && m.allowed && m.tunnel && m.path && m.path.length > 1);
export const hasUnderpass = (geometry) => underMoves(geometry).length > 0;

/** Offset a polyline sideways by `h` (+ = left of travel), with an optional per-vertex half width function. */
function sideOf(pts, h) {
  const n = pts.length;
  return pts.map((p, i) => {
    const q = pts[Math.min(n - 1, i + 1)], r = pts[Math.max(0, i - 1)];
    const tx = q[0] - r[0], ty = q[1] - r[1], l = Math.hypot(tx, ty) || 1;
    const hh = typeof h === "function" ? h(i / Math.max(1, n - 1)) : h;
    return [p[0] - (ty / l) * hh, p[1] + (tx / l) * hh];
  });
}

/**
 * Underpass drawing (above the asphalt and its markings, below vehicles): on each side of the junction the through lanes sink into a cutting
 * (darker asphalt, retaining-wall edges with hatch ticks, deepening towards the portal), ending at a portal bar on the junction box edge; under the
 * junction the tunnel is only a dashed outline (it is below the at-grade surface).
 */
export function drawUnderpass(c, geometry, cl) {
  const list = underMoves(geometry);
  if (!list.length) return false;
  c.save();
  c.lineJoin = "round"; c.lineCap = "butt";
  for (const m of list) {
    const parts = underpassShapes(m);
    if (!parts) continue;
    // tunnel under the junction: dashed outline of the hidden carriageway
    const T = parts.tunnel;
    if (T.pts.length > 1) {
      const L = sideOf(T.pts, T.half), R = sideOf(T.pts, -T.half);
      c.fillStyle = cl.hidden; c.globalAlpha = 0.16; tracePoly(c, [...L, ...R.slice().reverse()]); c.fill(); c.globalAlpha = 1;
      c.strokeStyle = cl.hidden; c.lineWidth = 0.2; c.setLineDash([1.4, 1.1]);
      strokePath(c, L); strokePath(c, R);
      c.setLineDash([]);
    }
    for (const cut of parts.cuttings) {
      const pts = cut.pts;
      if (pts.length < 3) continue;
      // direction of the pts: the "in" cutting runs from ramp start to the portal, the "out" cutting from the portal outwards; depth grows towards the portal
      const depthAt = (i) => { const t = i / (pts.length - 1); return cut.side === "in" ? t : 1 - t; };
      const half = cut.half;
      // floor: slices of darker asphalt
      for (let i = 0; i + 1 < pts.length; i++) {
        const d = depthAt(i + 0.5);
        const seg = pts.slice(i, i + 2);
        const w0 = half + 0.15 + 0.35 * d;
        const Ls = sideOf(seg, w0), Rs = sideOf(seg, -w0);
        c.fillStyle = cl.cut; c.globalAlpha = 0.1 + 0.8 * d;
        tracePoly(c, [...Ls, ...Rs.slice().reverse()]); c.fill();
      }
      c.globalAlpha = 1;
      // lane dashes on the cutting floor
      const nl = Math.max(1, Math.round((half * 2) / 3.5));
      c.strokeStyle = cl.lane; c.lineWidth = 0.12; c.setLineDash([2.5, 4]); c.globalAlpha = 0.6;
      for (let k = 1; k < nl; k++) strokePath(c, sideOf(pts, -half + (k * 2 * half) / nl));
      c.setLineDash([]); c.globalAlpha = 1;
      // retaining walls: thick dark lines that thicken with depth, plus hatch ticks on the outside
      for (const sg of [1, -1]) {
        for (let i = 0; i + 1 < pts.length; i++) {
          const d = depthAt(i + 0.5);
          const off = (half + 0.3 + 0.35 * d) * sg;
          const a = sideOf(pts.slice(i, i + 2), off);
          c.strokeStyle = cl.wallEdge; c.lineWidth = 0.14; c.globalAlpha = 0.25 + 0.75 * d;
          const e = sideOf(pts.slice(i, i + 2), off + sg * (0.4 + 0.5 * d)); strokePath(c, e);
          c.strokeStyle = cl.wall; c.lineWidth = 0.15 + 0.7 * d; c.globalAlpha = 0.35 + 0.65 * d; strokePath(c, a);
        }
        c.globalAlpha = 1;
        c.strokeStyle = cl.wall; c.lineWidth = 0.16;
        for (let i = 2; i < pts.length - 1; i += 3) {
          const d = depthAt(i);
          const a = sideOf(pts.slice(i - 1, i + 2), (half + 0.45 + 0.35 * d) * sg)[1], b = sideOf(pts.slice(i - 1, i + 2), (half + 0.45 + 0.35 * d + 0.5 + 0.9 * d) * sg)[1];
          lineXY(c, a, b);
        }
      }
      // portal: a thick bar across the carriageway at the junction box edge
      const [p0, p1] = cut.portal;
      const dx = p1[0] - p0[0], dy = p1[1] - p0[1], l = Math.hypot(dx, dy) || 1, ex = (dx / l) * 0.6, ey = (dy / l) * 0.6;
      c.strokeStyle = cl.portal; c.lineWidth = 1.0; c.lineCap = "square";
      lineXY(c, [p0[0] - ex, p0[1] - ey], [p1[0] + ex, p1[1] + ey]);
      c.strokeStyle = cl.wallEdge; c.lineWidth = 0.14; c.lineCap = "butt";
      const nxp = -dy / l * 0.75 * (cut.side === "in" ? -1 : 1), nyp = dx / l * 0.75 * (cut.side === "in" ? -1 : 1);
      lineXY(c, [p0[0] + nxp, p0[1] + nyp], [p1[0] + nxp, p1[1] + nyp]);
    }
  }
  c.restore();
  return true;
}

function defaultScratch(w, h) {
  if (typeof document === "undefined") return null;
  const cv = document.createElement("canvas");
  cv.width = w; cv.height = h;
  return cv;
}

/**
 * Draw the static road surface and markings. opts: { mode: "dark"|"light"|"map", palette, asphaltOpacity (0..1, default 1),
 * ground (default true when the palette has a ground colour), createCanvas(w,h) for the translucent-asphalt scratch layer,
 * laneMarkingAlpha (0..1, default 1: opacity of the lane dashes; the sim fades them when lane discipline < 0.5) }.
 * Translucent asphalt is drawn on a scratch canvas then composited once, so overlapping arms do not darken twice.
 */
export function drawRoads(ctx, geometry, tf, opts = {}) {
  const cl = opts.palette || roadPalette(opts.mode || "dark");
  const op = opts.asphaltOpacity == null ? 1 : Math.max(0, Math.min(1, opts.asphaltOpacity));
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (cl.ground && opts.ground !== false) { ctx.fillStyle = cl.ground; ctx.fillRect(0, 0, tf.width || ctx.canvas.width, tf.height || ctx.canvas.height); }
  let drawn = false;
  if (op < 1) {
    const w = tf.width || (ctx.canvas && ctx.canvas.width), h = tf.height || (ctx.canvas && ctx.canvas.height);
    const scratch = w && h ? (opts.createCanvas || defaultScratch)(w, h) : null;
    const sc = scratch && scratch.getContext && scratch.getContext("2d");
    if (sc) {
      applyTransform(sc, tf);
      drawAsphalt(sc, geometry, cl);
      ctx.globalAlpha = op; ctx.drawImage(scratch, 0, 0); ctx.globalAlpha = 1;
      drawn = true;
    }
  }
  applyTransform(ctx, tf);
  if (!drawn) { ctx.globalAlpha = op; drawAsphalt(ctx, geometry, cl); ctx.globalAlpha = 1; }
  drawMarkings(ctx, geometry, opts.laneMarkingAlpha != null && opts.laneMarkingAlpha < 1 ? { ...cl, lane: fadeColour(cl.lane, opts.laneMarkingAlpha) } : cl);
  drawUnderpass(ctx, geometry, cl);
  activeGeometry = geometry;
  if (opts.fadeEnds !== undefined ? opts.fadeEnds : !cl.ground) fadeArmEnds(ctx, geometry, opts.fadeLength || 36);
  ctx.restore();
}

/** Multiply the alpha of a '#rrggbb' / 'rgba(r,g,b,a)' colour (lane dashes fade when nobody follows lanes: opts.laneMarkingAlpha). */
function fadeColour(col, k) {
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(col);
  if (m) return `rgba(${m[1]},${m[2]},${m[3]},${((m[4] == null ? 1 : +m[4]) * k).toFixed(3)})`;
  const h = /^#([0-9a-f]{6})$/i.exec(col);
  if (h) { const n = parseInt(h[1], 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${k.toFixed(3)})`; }
  return col;
}

let activeGeometry = null;   // last geometry drawn by drawRoads: lets drawVehicles find underpass tunnels when its caller does not pass one

/** Fade each arm's far end to transparent so roads blend into the map instead of stopping abruptly (needs a transparent canvas). */
export function fadeArmEnds(c, geometry, fadeLen = 36) {
  c.save();
  c.globalCompositeOperation = "destination-out";
  for (const a of geometry.arms) {
    const far = armFar(a), len = Math.min(fadeLen, (a.length || ARM_LEN) * 0.4), k = a.kerbOffset + 6;
    c.save();
    let ox = a.off[0], oy = a.off[1], ang = Math.atan2(a.u[1], a.u[0]), x0 = far;
    if (a.curved && a._ax) { // curved arm: fade along the end tangent
      const last = a._ax.pts.length - 1;
      ox = a._ax.pts[last][0]; oy = a._ax.pts[last][1]; ang = Math.atan2(a._ax.tan[last][1], a._ax.tan[last][0]); x0 = 0;
    }
    c.translate(ox, oy); c.rotate(ang);
    const g = c.createLinearGradient(x0 - len, 0, x0 + 1, 0);
    g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,1)");
    c.fillStyle = g; c.fillRect(x0 - len, -k, len + 2, 2 * k);
    c.restore();
  }
  c.restore();
}

/* ------------------------------------ flyover decks ------------------------------------ */
const isDeck = (m) => m.gradeSeparated && m.gradeSep !== "underpass" && m.allowed && m.path && m.path.length > 1;
export function hasDecks(geometry) { return geometry.movements.some(isDeck); }

export function drawDeck(ctx, geometry, tf, opts = {}) {
  const decks = deckSpines(geometry);
  if (!decks.length) return false;
  const cl = opts.palette || roadPalette(opts.mode || "dark");
  const c = ctx;
  c.save(); applyTransform(c, tf);
  const RAMP = 26;
  for (const d of decks) {
    const pts = d.spine, cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    if (pts.length < 3) continue;
    const total = cum[cum.length - 1];
    // half width: a narrow ramp mouth (inside the median zone) widening to the full deck, so the deck reads as rising out of the road
    const half = (i) => { const t = Math.min(cum[i], total - cum[i]); return d.half * (0.4 + 0.6 * Math.min(1, t / Math.min(RAMP, total / 2))); };
    const side = (sg, grow) => pts.map((p, i) => {
      const q = pts[Math.min(pts.length - 1, i + 1)], r = pts[Math.max(0, i - 1)];
      const tx = q[0] - r[0], ty = q[1] - r[1], l = Math.hypot(tx, ty) || 1;
      const h = half(i) + grow;
      return [p[0] - (ty / l) * h * sg, p[1] + (tx / l) * h * sg];
    });
    const ribbon = (grow, dx = 0, dy = 0) => [...side(1, grow), ...side(-1, grow).reverse()].map((p) => [p[0] + dx, p[1] + dy]);
    c.lineJoin = "round";
    c.fillStyle = "rgba(0,0,0,.34)"; tracePoly(c, ribbon(0.5, 1.6, -1.6)); c.fill();
    c.globalAlpha = 0.92; c.fillStyle = cl.deck; tracePoly(c, ribbon(0)); c.fill(); c.globalAlpha = 1;
    c.strokeStyle = cl.deckEdge; c.lineWidth = 0.4;
    for (const sg of [1, -1]) strokePath(c, side(sg, 0));
    c.strokeStyle = "rgba(255,255,255,.55)"; c.lineWidth = 0.12; c.setLineDash([3, 4]); strokePath(c, pts); c.setLineDash([]);
    if (d.lanes > 1) { // lane dashes of each direction
      c.strokeStyle = "rgba(255,255,255,.4)"; c.lineWidth = 0.1; c.setLineDash([2, 4]);
      for (let k = 1; k < d.lanes; k++) for (const sg of [1, -1]) {
        const o = k * d.laneWidth * sg;
        strokePath(c, pts.map((p, i) => {
          const q = pts[Math.min(pts.length - 1, i + 1)], r = pts[Math.max(0, i - 1)];
          const tx = q[0] - r[0], ty = q[1] - r[1], l = Math.hypot(tx, ty) || 1;
          return [p[0] - (ty / l) * o, p[1] + (tx / l) * o];
        }));
      }
      c.setLineDash([]);
    }
  }
  c.restore();
  return true;
}

/* ------------------------------------ signals ------------------------------------ */
/** Per arm, per entry lane: "green"|"amber"|"red"|"none" (best signal state over the movements using that lane). */
export function laneStates(geometry, signalState) {
  const rank = { none: 0, red: 1, amber: 2, green: 3 };
  return geometry.arms.map((a) => {
    const st = a.entry.map(() => "none");
    for (const mv of geometry.movements) {
      if (mv.from !== a.id || !mv.allowed || mv.freeLeft || mv.gradeSeparated) continue;
      const s = signalState(mv.key);
      if (!s || s === "none") continue;
      for (const L of mv.lanes) if (rank[s] > rank[st[L]]) st[L] = s;
    }
    return st;
  });
}

/** Live stop-line colours and a signal head per arm. `signalState(movementKey)` is sim.signalState. No-op for non-signal control. */
export function drawSignals(ctx, geometry, signalState, tf, opts = {}) {
  const cl = opts.palette || roadPalette(opts.mode || "dark");
  const dpr = tf.dpr || 1;
  const c = ctx;
  const ls = laneStates(geometry, signalState);
  if (!ls.some((row) => row.some((s) => s !== "none"))) return;
  c.save(); applyTransform(c, tf);
  geometry.arms.forEach((a, ai) => {
    a.entry.forEach((e, i) => {
      const s = ls[ai][i];
      if (s === "none") return;
      c.save();
      c.strokeStyle = SIGNAL_COLOURS[s]; c.lineWidth = 0.7; c.lineCap = "butt";
      c.shadowColor = SIGNAL_COLOURS[s]; c.shadowBlur = 8 * dpr;
      lineXY(c, e.stopLine[0], e.stopLine[1]);
      c.restore();
    });
    if (ls[ai].every((q) => q === "none")) return;
    const best = ls[ai].reduce((m, s) => (m === "green" || s === "green" ? "green" : m === "amber" || s === "amber" ? "amber" : s === "red" || m === "red" ? "red" : "none"), "none");
    const s0 = (a.stopDist || 12) + 3, k = a.kerbOffset + 1.3;
    const hp = armPoint(a, s0, k);
    c.save(); c.translate(hp[0], hp[1]); c.rotate(Math.atan2(a.u[1], a.u[0]));
    c.fillStyle = cl.head;
    rrect(c, -1.9, -0.65, 3.8, 1.3, 0.5); c.fill();
    ["red", "amber", "green"].forEach((nm, i) => {
      const x = -1.2 + i * 1.2, lit = best === nm;
      c.beginPath(); c.arc(x, 0, 0.42, 0, Math.PI * 2);
      c.fillStyle = lit ? SIGNAL_COLOURS[nm] : cl.headOff;
      if (lit) { c.shadowColor = SIGNAL_COLOURS[nm]; c.shadowBlur = 10 * dpr; }
      c.fill(); c.shadowBlur = 0;
    });
    c.restore();
  });
  c.restore();
}

/* ------------------------------------ vehicles ------------------------------------ */
let HAZARD_ON = true;   // blink phase of the hazard lights (set by drawVehicles from opts.time or the wall clock)
/** Draw one vehicle. The context must already be in the metres transform. `px` = metres per CSS pixel (for minimum sizes). */
export function drawVehicle(c, v, cl, px = 0.1) {
  const T = VEHICLE_TYPES[v.type];
  const small = v.type === "two_wheeler" || v.type === "bicycle";
  const len = Math.max(v.length, 2.2 * px * 1.2) * (small ? 1.15 : 1), wid = Math.max(v.width * (small ? 1.3 : 1), 3.4 * px);
  c.save();
  c.translate(v.x, v.y); c.rotate(v.angle);
  c.fillStyle = cl.shadow;
  rrect(c, -len / 2 + 0.12, -wid / 2 - 0.12, len, wid, wid * 0.35); c.fill();
  let body = v.type === "car" ? CAR_COLOURS[(v.variant || 0) % 4] : T.color;
  if (v.jam) body = mixHex(body.startsWith("#") ? body : "#3b82f6", "#ef4444", 0.65);
  c.fillStyle = body;
  c.strokeStyle = cl.vehStroke; c.lineWidth = Math.max(0.06, 0.8 * px);
  if (small) {
    rrect(c, -len / 2, -wid * 0.24, len, wid * 0.48, wid * 0.24); c.fill(); c.stroke();
    c.fillStyle = v.jam ? "#7f1d1d" : (v.type === "bicycle" ? "#0f766e" : "#3a2412");
    c.beginPath(); c.arc(-len * 0.05, 0, wid * 0.5, 0, Math.PI * 2); c.fill();
    c.fillStyle = cl.helmet;
    c.beginPath(); c.arc(len * 0.02, 0, wid * 0.24, 0, Math.PI * 2); c.fill();
  } else {
    rrect(c, -len / 2, -wid / 2, len, wid, Math.min(wid * 0.3, 0.6)); c.fill(); c.stroke();
    c.fillStyle = "rgba(15,23,42,.7)";
    if (v.type === "bus") {
      c.fillRect(-len / 2 + len * 0.08, -wid / 2 + 0.2, len * 0.78, wid - 0.4);
      c.fillStyle = body; c.fillRect(-len / 2 + len * 0.08, -0.05, len * 0.78, 0.1);
    } else if (v.type === "truck") {
      c.fillRect(len * 0.28, -wid / 2 + 0.25, len * 0.14, wid - 0.5);
      c.fillStyle = "rgba(0,0,0,.18)"; c.fillRect(-len / 2 + 0.2, -wid / 2 + 0.2, len * 0.62, wid - 0.4);
    } else if (v.type === "taxi") {
      c.fillRect(len * 0.12, -wid / 2 + 0.18, len * 0.2, wid - 0.36);
      c.fillRect(-len * 0.4, -wid / 2 + 0.22, len * 0.1, wid - 0.44);
      c.fillStyle = "#111418"; c.fillRect(-len / 2 + 0.12, -wid * 0.09, len - 0.24, wid * 0.18);           // black stripe along the body
      c.fillStyle = "#fff4b8"; rrect(c, -len * 0.08, -wid * 0.2, len * 0.16, wid * 0.4, 0.12); c.fill();        // roof sign
      c.fillStyle = "#111418"; c.fillRect(-len * 0.04, -wid * 0.05, len * 0.08, wid * 0.1);
    } else if (v.type === "auto") {
      c.fillRect(len * 0.18, -wid / 2 + 0.2, len * 0.2, wid - 0.4);
      c.fillStyle = "rgba(15,23,42,.35)"; c.fillRect(-len / 2 + 0.15, -wid / 2 + 0.15, len * 0.5, wid - 0.3);
    } else {
      c.fillRect(len * 0.12, -wid / 2 + 0.18, len * 0.2, wid - 0.36);
      c.fillRect(-len * 0.4, -wid / 2 + 0.22, len * 0.1, wid - 0.44);
    }
  }
  if (v.hazard && HAZARD_ON) { // hazard lights while stopped at a bus stop: amber at all four corners
    c.fillStyle = "#ffb000"; c.shadowColor = "#ffb000"; c.shadowBlur = 6;
    const r = Math.max(0.17, 1.6 * px);
    for (const [x, y] of [[len / 2 - 0.12, -wid / 2 + 0.12], [len / 2 - 0.12, wid / 2 - 0.12], [-len / 2 + 0.12, -wid / 2 + 0.12], [-len / 2 + 0.12, wid / 2 - 0.12]]) { c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill(); }
    c.shadowBlur = 0;
  } else if (v.acc < -1.2 || (v.stopped && v.region === 0)) { // brake lights
    c.fillStyle = "rgba(255,60,60,.9)";
    c.fillRect(-len / 2 - 0.02, -wid * 0.42, 0.14, wid * 0.22); c.fillRect(-len / 2 - 0.02, wid * 0.2, 0.14, wid * 0.22);
  }
  c.restore();
}

/** Level of detail: above LOD_COUNT vehicles (or when the caller says `lod: true`, e.g. frames are slow) vehicles are drawn as one plain rectangle each. */
export const LOD_COUNT = 800;
export const vehicleLod = (n, opts = {}) => (opts.lod != null ? !!opts.lod : n > LOD_COUNT);
/** Diagnostics for tests: how many drawVehicles calls used plain blocks, and how often the mode changed from one call to the next. */
export const lodTrace = { calls: 0, blocks: 0, switches: 0, last: null, reset() { this.calls = this.blocks = this.switches = 0; this.last = null; } };

/**
 * Level-of-detail governor (v0.13.2). One per canvas, so Option A and B (or two networks) never share state.
 * The old rule switched on the instantaneous count (> 800) and on a frame-time average that only looked at the vehicle drawing itself:
 * plain blocks are cheap, so the average fell under the "back to detail" mark, detail came back, got slow, and the vehicles flickered
 * between detailed art and coloured blocks several times a second. Now:
 *   - hysteresis on the count: blocks above `count` (800), detail again only at or below `backFactor` x count (560);
 *   - the cost of detail is learned per vehicle (milliseconds per vehicle, smoothed over many frames, measured only in detailed mode), and detail
 *     only returns when the vehicles now on screen would draw in under `fastMs`; going to blocks needs the smoothed detailed frame above `slowMs`;
 *   - each mode is held for at least `minDwellMs` (2 s).
 * `frame(n)` returns the mode for this frame; `record(ms)` reports what the vehicle drawing took. `now` is injectable for tests.
 */
export function createLodGovernor({ count = LOD_COUNT, backFactor = 0.7, slowMs = 20, fastMs = 12, minDwellMs = 2000, minSamples = 8, now = () => performance.now() } = {}) {
  let lod = false, since = now() - minDwellMs, avgMs = 0, perVeh = 0, samples = 0, lastN = 0, switches = 0;
  const flip = (to) => {
    if (to && samples && lastN > 0) perVeh = Math.max(perVeh, avgMs / lastN);   // what detail cost just now is what detail will cost again
    lod = to; since = now(); samples = 0; avgMs = 0; switches++; };
  return {
    get lod() { return lod; },
    get switches() { return switches; },
    get msPerVehicle() { return perVeh; },
    frame(n) {
      lastN = n;
      if (now() - since < minDwellMs) return lod;
      if (!lod) {
        if (n > count || (samples >= minSamples && avgMs > slowMs)) flip(true);
      } else if (n <= count * backFactor && perVeh * n < fastMs) flip(false);
      return lod;
    },
    record(ms) {
      if (lod || !(ms >= 0)) return;
      avgMs = samples ? avgMs * 0.9 + ms * 0.1 : ms; samples++;
      if (lastN > 0) { const p = ms / lastN; perVeh = perVeh ? perVeh * 0.95 + p * 0.05 : p; }
    },
    reset() { lod = false; since = now() - minDwellMs; avgMs = perVeh = 0; samples = 0; },
  };
}
const LOD_TYPES = Object.keys(VEHICLE_TYPES);
/** Simplified vehicles: a single filled rectangle, no shadow, windscreen or lights; one path per class (cars first, two-wheelers on top). Context in the metres transform. */
function drawSimple(c, list, cl, px) {
  const minL = 2.2 * px * 1.2, minW = 3.4 * px;
  const order = ["truck", "bus", "car", "taxi", "auto", "bicycle", "two_wheeler"].filter((t) => LOD_TYPES.includes(t));
  for (let pass = 0; pass < 2; pass++) {           // pass 0: normal colours, pass 1: jammed vehicles in red
    for (const t of order) {
      const small = t === "two_wheeler" || t === "bicycle";
      let any = false;
      c.beginPath();
      for (let i = 0; i < list.length; i++) {
        const v = list[i];
        if (v.type !== t || (pass === 1) !== !!v.jam) continue;
        const len = Math.max(v.length, minL) * (small ? 1.15 : 1), wid = Math.max(v.width * (small ? 1.3 : 1), minW) * (small ? 0.62 : 1);
        const co = Math.cos(v.angle), si = Math.sin(v.angle), hl = len / 2, hw = wid / 2;
        c.moveTo(v.x + co * hl - si * hw, v.y + si * hl + co * hw);
        c.lineTo(v.x + co * hl + si * hw, v.y + si * hl - co * hw);
        c.lineTo(v.x - co * hl + si * hw, v.y - si * hl - co * hw);
        c.lineTo(v.x - co * hl - si * hw, v.y - si * hl + co * hw);
        c.closePath(); any = true;
      }
      if (any) { c.fillStyle = pass === 1 ? "#ef4444" : t === "car" ? CAR_COLOURS[0] : VEHICLE_TYPES[t].color; c.fill(); }
    }
  }
}

/** Opacity of a vehicle inside an underpass tunnel (it is under the at-grade layer). */
export const TUNNEL_ALPHA = 0.45;

const moveIndex = new WeakMap();
function movesByKey(geometry) {
  let m = moveIndex.get(geometry);
  if (!m) { m = new Map(geometry.movements.map((x) => [x.key, x])); moveIndex.set(geometry, m); }
  return m;
}

/**
 * Draw vehicles (two-wheelers last so they show over cars). opts: { gradeSeparated: true|false|undefined (filter), palette|mode, geometry }.
 * Applies the transform itself. Vehicles on an underpass movement belong to the at-grade pass (`gradeSeparated: false`, i.e. they are drawn before,
 * so under, any flyover deck and the at-grade traffic) and are drawn at ~45% opacity while inside the tunnel. `geometry` (geom.js) tells which
 * movements are underpasses; when omitted the geometry last drawn by drawRoads is used.
 */
export function drawVehicles(ctx, vehicles, tf, opts = {}) {
  const cl = opts.palette || roadPalette(opts.mode || "dark");
  const px = (tf.dpr || 1) / tf.scale;
  HAZARD_ON = Math.floor((opts.time != null ? opts.time : Date.now() / 1000) / 0.45) % 2 === 0;
  const want = opts.gradeSeparated;
  const geo = opts.geometry || activeGeometry;
  const idx = geo && hasUnderpass(geo) ? movesByKey(geo) : null;
  const under = (v) => { if (!idx || !v.gradeSeparated) return null; const m = idx.get(v.movement); return m && m.gradeSep === "underpass" ? m : null; };
  ctx.save(); applyTransform(ctx, tf);
  const ok = (v) => want === undefined || (under(v) ? want === false : !!v.gradeSeparated === want);
  const small = (v) => v.type === "two_wheeler" || v.type === "bicycle";
  const lod = vehicleLod(vehicles.length, opts);
  lodTrace.calls++; if (lod) lodTrace.blocks++;
  if (lodTrace.last !== null && lodTrace.last !== lod) lodTrace.switches++;
  lodTrace.last = lod;
  const pass = (list) => {
    if (lod && !idx) { drawSimple(ctx, list, cl, px); return; }
    for (const v of list) if (!small(v)) drawOne(v);
    for (const v of list) if (small(v)) drawOne(v);
  };
  const drawOne = (v) => {
    const m = under(v);
    if (m && inTunnel(m, v.s)) { ctx.globalAlpha = TUNNEL_ALPHA; drawVehicle(ctx, v, cl, px); ctx.globalAlpha = 1; }
    else drawVehicle(ctx, v, cl, px);
  };
  const sel = vehicles.filter(ok);
  if (idx) { pass(sel.filter((v) => under(v))); pass(sel.filter((v) => !under(v))); } else pass(sel);
  ctx.restore();
}

/** Red glow under stopped vehicles (queue heat map). */
export function drawHeat(ctx, vehicles, tf) {
  ctx.save(); applyTransform(ctx, tf);
  for (const v of vehicles) {
    if (!v.stopped || v.region !== 0) continue;
    const a = Math.min(0.35, 0.06 + v.stoppedT / 240);
    const g = ctx.createRadialGradient(v.x, v.y, 0, v.x, v.y, 5);
    g.addColorStop(0, `rgba(255,60,40,${a})`); g.addColorStop(1, "rgba(255,60,40,0)");
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(v.x, v.y, 5, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}


/* ------------------------------------ built objects (Build palette) ------------------------------------ */
export const OBJECT_COLOURS = {
  shelter: "#1f6f8b", shelterHi: "#4db3d3", busBox: "#f5c400", cone: "#ff7a1a", stripe: "#ff7a1a", stripeAlt: "#ffffff",
  rail: "#c9d1da", railShadow: "rgba(0,0,0,.45)", balustrade: "#aeb6c1", hump: "#f5c400", humpAlt: "#111418",
  ok: "#22c55e", bad: "#ef4444", select: "#2f81f7",
};
const PEOPLE = ["#e8b4a0", "#2f6fed", "#e05a47", "#3a9a5b", "#f2c230", "#c084fc"];
const hashId = (id) => { let h = 7; for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; };

function strokeStriped(c, pts, width, a, b, dash) {
  if (pts.length < 2) return;
  c.lineCap = "butt"; c.lineJoin = "round";
  c.setLineDash([]); c.strokeStyle = a; c.lineWidth = width; strokePath(c, pts);
  c.setLineDash([dash, dash]); c.strokeStyle = b; c.lineWidth = width; strokePath(c, pts);
  c.setLineDash([]);
}
function dotsAlong(pts, step, offset = 0) {
  const out = [];
  let carry = offset;
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
    const l = Math.hypot(bx - ax, by - ay);
    for (let d = carry; d <= l + 1e-9; d += step) out.push([ax + ((bx - ax) * d) / (l || 1), ay + ((by - ay) * d) / (l || 1), Math.atan2(by - ay, bx - ax)]);
    carry = ((carry - l) % step + step) % step;
    if (carry === 0 && out.length) carry = 0;
  }
  return out;
}
function cone(c, x, y, r) {
  c.fillStyle = "rgba(0,0,0,.35)"; c.beginPath(); c.arc(x + r * 0.2, y - r * 0.2, r, 0, Math.PI * 2); c.fill();
  c.fillStyle = OBJECT_COLOURS.cone; c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill();
  c.fillStyle = "#fff"; c.beginPath(); c.arc(x, y, r * 0.55, 0, Math.PI * 2); c.fill();
  c.fillStyle = OBJECT_COLOURS.cone; c.beginPath(); c.arc(x, y, r * 0.25, 0, Math.PI * 2); c.fill();
}
/** Text painted on the road, reading along `angle` (math radians). The context is in the y-up metres transform. */
function roadText(c, text, x, y, angle, size, colour) {
  c.save(); c.translate(x, y); c.rotate(angle); c.scale(1, -1);
  c.font = `800 ${size}px system-ui, "Segoe UI", sans-serif`; c.textAlign = "center"; c.textBaseline = "middle"; c.fillStyle = colour;
  c.fillText(text, 0, size * 0.04);
  c.restore();
}

function drawShelter(c, sh, px) {
  const s = sh.shelter;
  const k = Math.min(4, Math.max(1, (9 * px) / 1.5));
  c.save();
  c.translate(s.x, s.y); c.rotate(s.angle);
  if (s.outward > 0) c.scale(1, -1);   // local +y points away from the carriageway
  c.translate(0, (k - 1) * 0.75); c.scale(k, k);
  c.fillStyle = "rgba(0,0,0,.35)"; rrect(c, -2.2 + 0.2, -0.75 - 0.2, 4.4, 1.5, 0.2); c.fill();
  c.fillStyle = OBJECT_COLOURS.shelter; rrect(c, -2.2, -0.75, 4.4, 1.5, 0.2); c.fill();
  c.fillStyle = OBJECT_COLOURS.shelterHi; rrect(c, -1.95, -0.52, 3.9, 0.7, 0.12); c.fill();
  c.strokeStyle = "rgba(255,255,255,.75)"; c.lineWidth = Math.max(0.06, 1 * px / k);
  c.beginPath(); c.moveTo(-2.0, 0.62); c.lineTo(2.0, 0.62); c.stroke();
  c.restore();
  // sign pole with a round bus sign at the front of the stopping box (where the driver pulls up)
  const sg = sh.forward > 0 ? 1 : -1;
  const head = sh.centre.angle;
  const pole = [s.x + Math.cos(head) * 3.6 * sg, s.y + Math.sin(head) * 3.6 * sg];
  const r = Math.max(0.55, 4.5 * px);
  c.fillStyle = "rgba(0,0,0,.35)"; c.beginPath(); c.arc(pole[0] + r * 0.2, pole[1] - r * 0.2, r, 0, Math.PI * 2); c.fill();
  c.fillStyle = "#1d5fd0"; c.beginPath(); c.arc(pole[0], pole[1], r, 0, Math.PI * 2); c.fill();
  c.strokeStyle = "#fff"; c.lineWidth = Math.max(0.05, r * 0.12); c.stroke();
  c.fillStyle = "#fff"; rrect(c, pole[0] - r * 0.5, pole[1] - r * 0.28, r, r * 0.56, r * 0.14); c.fill();
  c.fillStyle = "#1d5fd0"; c.fillRect(pole[0] - r * 0.38, pole[1] - r * 0.12, r * 0.76, r * 0.12);
}

function drawBusStopGround(c, sh, px, cl) {
  if (sh.bay) {
    c.fillStyle = cl.asphalt; tracePoly(c, sh.bayPolygon); c.fill();
    c.lineJoin = "round"; c.strokeStyle = cl.kerb; c.lineWidth = Math.max(0.2, 1.6 * px); strokePath(c, sh.bayEdge);
  }
  // yellow stopping box on the lane (or in the bay)
  c.fillStyle = "rgba(245,196,0,.16)"; tracePoly(c, sh.box); c.fill();
  c.strokeStyle = OBJECT_COLOURS.busBox; c.lineWidth = Math.max(0.16, 1.4 * px); c.setLineDash([0.9, 0.5]); c.lineJoin = "miter";
  tracePoly(c, sh.box); c.stroke(); c.setLineDash([]);
  const size = 1.35;
  if (size / px >= 7) {
    const ang = 0;   // upright on the screen (north-up map), easier to read than road-legend orientation
    const mid = sh.boxMid;
    roadText(c, "BUS", mid[0], mid[1], ang, size, OBJECT_COLOURS.busBox);
  }
}

function drawBarricade(c, sh, px) {
  // closed-lane wash with diagonal hatching
  c.save();
  tracePoly(c, sh.polygon); c.fillStyle = "rgba(255,122,26,.16)"; c.fill(); c.clip();
  const xs = sh.polygon.map((p) => p[0]), ys = sh.polygon.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys), span = y1 - y0 + x1 - x0;
  c.strokeStyle = "rgba(255,122,26,.42)"; c.lineWidth = Math.max(0.2, 1.2 * px);
  const step = Math.max(2.4, 14 * px);
  for (let d = 0; d <= span; d += step) { c.beginPath(); c.moveTo(x0, y0 + d); c.lineTo(x0 + d, y0); c.stroke(); }
  c.restore();
  // striped barrier boards along both long edges and across both ends
  const poly = sh.polygon, half = poly.length / 2;
  const edgeA = poly.slice(0, half), edgeB = poly.slice(half).reverse();
  const bw = Math.max(0.42, 3 * px), dash = Math.max(0.9, 6 * px * 0.4 + 0.5);
  strokeStriped(c, edgeA, bw, OBJECT_COLOURS.stripe, OBJECT_COLOURS.stripeAlt, dash);
  strokeStriped(c, edgeB, bw, OBJECT_COLOURS.stripe, OBJECT_COLOURS.stripeAlt, dash);
  strokeStriped(c, [edgeA[0], edgeB[0]], bw * 1.25, OBJECT_COLOURS.stripe, OBJECT_COLOURS.stripeAlt, dash);
  strokeStriped(c, [edgeA[edgeA.length - 1], edgeB[edgeB.length - 1]], bw * 1.25, OBJECT_COLOURS.stripe, OBJECT_COLOURS.stripeAlt, dash);
  // taper of cones on the approach side
  const r = Math.max(0.34, 4.2 * px);
  for (const line of sh.taper || []) {
    const [p0, p1] = line, len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    if (len < 0.5) continue;
    const n = Math.max(2, Math.round(len / Math.max(4, 18 * px)));
    for (let i = 0; i <= n; i++) cone(c, p0[0] + ((p1[0] - p0[0]) * i) / n, p0[1] + ((p1[1] - p0[1]) * i) / n, r);
  }
  for (const q of [edgeA[0], edgeB[0], edgeA[edgeA.length - 1], edgeB[edgeB.length - 1]]) cone(c, q[0], q[1], r * 1.15);
}

function drawMedianBarrier(c, sh, px) {
  const pts = sh.path;
  c.lineCap = "round"; c.lineJoin = "round";
  c.strokeStyle = "rgba(0,0,0,.45)"; c.lineWidth = Math.max(0.75, 5.4 * px); strokePath(c, pts.map((p) => [p[0] + 0.12, p[1] - 0.12]));
  c.strokeStyle = "#6f7885"; c.lineWidth = Math.max(0.6, 4.6 * px); strokePath(c, pts);
  c.strokeStyle = OBJECT_COLOURS.balustrade; c.lineWidth = Math.max(0.3, 2.4 * px); strokePath(c, pts);
  const pr = Math.max(0.3, 2.8 * px);
  for (const [x, y] of dotsAlong(pts, Math.max(2.5, 14 * px))) { c.fillStyle = "#e8edf3"; c.strokeStyle = "#4a525d"; c.lineWidth = Math.max(0.05, px * 0.8); c.beginPath(); c.arc(x, y, pr, 0, Math.PI * 2); c.fill(); c.stroke(); }
}

/** v0.12 lane divider: painted = solid white line, bollards = a row of orange-white posts, concrete = a narrow grey raised strip with light kerb edges. */
function drawLaneDivider(c, sh, px) {
  const runs = sh.runPaths && sh.runPaths.length ? sh.runPaths : [];
  c.lineCap = "butt"; c.lineJoin = "round"; c.setLineDash([]);
  for (const pts of runs) {
    if (pts.length < 2) continue;
    if (sh.style === "bollards") {
      const pr = Math.max(0.22, 2.4 * px);
      for (const [x, y] of dotsAlong(pts, Math.max(2.4, 12 * px), 0.6)) {
        c.fillStyle = "rgba(0,0,0,.4)"; c.beginPath(); c.arc(x + pr * 0.25, y - pr * 0.25, pr, 0, Math.PI * 2); c.fill();
        c.fillStyle = "#ff7a1a"; c.strokeStyle = "#ffffff"; c.lineWidth = Math.max(0.06, pr * 0.42);
        c.beginPath(); c.arc(x, y, pr, 0, Math.PI * 2); c.fill(); c.stroke();
        c.fillStyle = "#ffffff"; c.beginPath(); c.arc(x, y, pr * 0.34, 0, Math.PI * 2); c.fill();
      }
    } else if (sh.style === "concrete") {
      c.strokeStyle = "rgba(0,0,0,.45)"; c.lineWidth = Math.max(0.7, 7 * px); strokePath(c, pts.map((p) => [p[0] + 0.1, p[1] - 0.1]));
      c.strokeStyle = "#dfe4ea"; c.lineWidth = Math.max(0.62, 6 * px); strokePath(c, pts);
      c.strokeStyle = "#8b939f"; c.lineWidth = Math.max(0.4, 3.8 * px); strokePath(c, pts);
    } else {
      c.strokeStyle = "rgba(0,0,0,.28)"; c.lineWidth = Math.max(0.3, 2.9 * px); strokePath(c, pts);
      c.strokeStyle = "#ffffff"; c.lineWidth = Math.max(0.2, 2 * px); strokePath(c, pts);
    }
  }
}

function drawKerbRailing(c, sh, px) {
  const pts = sh.path;
  c.lineCap = "round"; c.lineJoin = "round";
  c.strokeStyle = OBJECT_COLOURS.railShadow; c.lineWidth = Math.max(0.16, 1.6 * px); strokePath(c, pts.map((p) => [p[0] + 0.1, p[1] - 0.1]));
  c.strokeStyle = OBJECT_COLOURS.rail; c.lineWidth = Math.max(0.1, 1.1 * px); strokePath(c, pts);
  const pr = Math.max(0.17, 1.6 * px);
  for (const [x, y] of dotsAlong(pts, Math.max(2, 10 * px))) { c.fillStyle = "#f2f5f8"; c.strokeStyle = "#394049"; c.lineWidth = Math.max(0.04, px * 0.7); c.beginPath(); c.arc(x, y, pr, 0, Math.PI * 2); c.fill(); c.stroke(); }
}

function drawSpeedBreaker(c, sh, px, geometry) {
  c.save();
  tracePoly(c, sh.polygon); c.clip();
  c.fillStyle = OBJECT_COLOURS.humpAlt; tracePoly(c, sh.polygon); c.fill();
  c.fillStyle = OBJECT_COLOURS.hump;
  for (const P of speedBreakerStripes(geometry, sh)) { tracePoly(c, P); c.fill(); }
  c.restore();
  c.strokeStyle = "rgba(0,0,0,.55)"; c.lineWidth = Math.max(0.08, px); tracePoly(c, sh.polygon); c.stroke();
}

/** Outline (selection / hover / ghost tint) of an object's footprint. */
function outline(c, sh, colour, px, fillAlpha, dashed, strokeAlpha = 1) {
  const polys = [sh.polygon];
  if (sh.bayPolygon) polys.push(sh.bayPolygon);
  const pad = Math.max(0.4, 3 * px);
  for (const poly of polys) {
    c.save();
    if (sh.width < 1.2 && !sh.bayPolygon) { c.lineCap = "round"; c.lineJoin = "round"; c.strokeStyle = colour; c.globalAlpha = 0.28; c.lineWidth = sh.width + pad * 2.2; strokePath(c, sh.path); c.globalAlpha = 1; }
    c.fillStyle = colour; c.globalAlpha = fillAlpha; tracePoly(c, poly); c.fill(); c.globalAlpha = 1;
    c.strokeStyle = colour; c.globalAlpha = strokeAlpha; c.lineWidth = Math.max(0.2, 2.2 * px); c.lineJoin = "round";
    if (dashed) c.setLineDash([Math.max(0.8, 6 * px), Math.max(0.5, 4 * px)]);
    tracePoly(c, poly); c.stroke();
    c.restore();
  }
}

/**
 * Draw built objects (bus stops, bays, barricades, median barriers, kerb railings, speed breakers) in the metres space of `geometry`.
 *   drawObjects(ctx, geometry, scenario, { tf, mode | palette, layer, time, selectedId, hoverId, ghost })
 *   tf         transform (makeTransform); when omitted the context must already be in the metres transform
 *   layer      "all" (default) | "static" (everything except the animated waiting people) | "live" (only the waiting people, draw every frame)
 *   time       seconds, varies the count of waiting people
 *   selectedId / hoverId  highlight an object by id
 *   ghost      { ok: boolean }: draw scenario.objects as a translucent placement ghost tinted green (ok) or red
 *   outlineOnly  draw only the highlight / ghost tint outlines (no object bodies); alpha (0..1) scales those outlines
 * Roads must already be drawn. Objects on missing roads are skipped.
 */
export function drawObjects(ctx, geometry, scenario, opts = {}) {
  const list = scenario && Array.isArray(scenario.objects) ? scenario.objects : [];
  if (!list.length || !geometry) return;
  const cl = opts.palette || roadPalette(opts.mode || "map");
  const tf = opts.tf;
  const px = tf ? (tf.dpr || 1) / tf.scale : (opts.px || 0.1);
  const layer = opts.layer || "all";
  const shapes = [];
  for (const o of list) { const sh = placementShape(geometry, o); if (sh) shapes.push([o, sh, geometry.arms.find((a) => a.id === o.road)]); }
  if (!shapes.length) return;
  ctx.save();
  if (tf) applyTransform(ctx, tf);
  const time = opts.time || 0;
  if (layer === "live") {
    for (const [, sh] of shapes) if (sh.type === "bus_stop") drawShelterPeople(ctx, sh, px, time);
    ctx.restore();
    return;
  }
  const ghost = opts.ghost || null;
  const k = opts.alpha == null ? 1 : opts.alpha;
  if (!opts.outlineOnly) {
    if (ghost) ctx.globalAlpha = 0.82;
    const byType = (t) => shapes.filter(([, sh]) => sh.type === t);
    for (const [, sh] of byType("bus_stop")) drawBusStopGround(ctx, sh, px, cl);
    for (const [, sh] of byType("speed_breaker")) drawSpeedBreaker(ctx, sh, px, geometry);
    for (const [, sh] of byType("median_barrier")) drawMedianBarrier(ctx, sh, px);
    for (const [, sh] of byType("lane_divider")) drawLaneDivider(ctx, sh, px);
    for (const [, sh] of byType("kerb_railing")) drawKerbRailing(ctx, sh, px);
    for (const [, sh] of byType("barricade")) drawBarricade(ctx, sh, px);
    for (const [, sh] of byType("bus_stop")) drawShelter(ctx, sh, px);
    ctx.globalAlpha = 1;
    if (layer === "all") for (const [, sh] of byType("bus_stop")) drawShelterPeople(ctx, sh, px, time);
  }
  for (const [o, sh] of shapes) {
    if (ghost) outline(ctx, sh, ghost.ok ? OBJECT_COLOURS.ok : OBJECT_COLOURS.bad, px, (ghost.ok ? 0.28 : 0.38) * k, true, k);
    else if (opts.selectedId === o.id) outline(ctx, sh, OBJECT_COLOURS.select, px, 0.2 * k, false, k);
    else if (opts.hoverId === o.id) outline(ctx, sh, OBJECT_COLOURS.select, px, 0.1 * k, true, k);
  }
  ctx.restore();
}

function drawShelterPeople(c, sh, px, time) {
  // people only (the shelter itself is drawn in the static layer)
  const s = sh.shelter, k = Math.min(4, Math.max(1, (9 * px) / 1.5));
  const seed = hashId(sh.id), n = Math.round(1 + 2.4 * (1 + Math.sin(time / 7 + (seed % 13))) + 0.9 * Math.sin(time / 2.3 + (seed % 7)));
  c.save(); c.translate(s.x, s.y); c.rotate(s.angle); if (s.outward > 0) c.scale(1, -1); c.translate(0, (k - 1) * 0.75);
  const pr = Math.max(0.27, (2.1 * px) / k);
  for (let i = 0; i < Math.max(0, Math.min(6, n)); i++) {
    const x = (-1.7 + ((i * 7 + (seed % 5)) % 6) * 0.68) * k, y = (-0.95 + 0.28 * (((seed >> 3) + i) % 2)) * k;
    c.fillStyle = "rgba(0,0,0,.35)"; c.beginPath(); c.arc(x + pr * 0.25 * k, y - pr * 0.25 * k, pr * k, 0, Math.PI * 2); c.fill();
    c.fillStyle = PEOPLE[(seed + i) % PEOPLE.length]; c.beginPath(); c.arc(x, y, pr * k, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#2a2118"; c.beginPath(); c.arc(x, y, pr * k * 0.5, 0, Math.PI * 2); c.fill();
  }
  c.restore();
}
