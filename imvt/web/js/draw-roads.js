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
import { armLine, armPoint, entryOffset, exitOffset, laneSeparators, inTunnel } from "./geom.js";
import { underpassShapes } from "./underpass.js";
import { oneWayChevrons, CHEVRON_SHAPES } from "./oneway.js";
import { deckSpines } from "./deck.js";

export const ARM_LEN = 120;
export const SIGNAL_COLOURS = { green: "#22d36b", amber: "#ffb020", red: "#ff4040" };
const CAR_COLOURS = ["#3b82f6", "#f1f5f9", "#9aa7b8", "#1d4ed8"];

/* ------------------------------------ palettes + transform ------------------------------------ */
export function roadPalette(mode = "dark") {
  if (mode === "light") {
    return {
      dark: false, ground: "#e9edf3", asphalt: "#b4bcc8", kerb: "#6c7684", lane: "rgba(255,255,255,.95)", edge: "rgba(255,255,255,.6)",
      median: "#d49a00", stop: "#ffffff", zebra: "rgba(255,255,255,.55)", island: "#b6d3b0", islandEdge: "#6f8f68",
      text: "#1c2430", muted: "#667085", hudBg: "rgba(255,255,255,.82)", vehStroke: "rgba(15,23,42,.6)", shadow: "rgba(15,23,42,.25)",
      cut: "#7f8996", wall: "#2a313b", wallEdge: "rgba(255,255,255,.55)", portal: "#1a1f27", hidden: "rgba(30,41,59,.6)", asphaltSvc: "#c4cbd6", deck: "#d8dde5", deckEdge: "#7c8696", head: "#1f2937", headOff: "#3b4350", helmet: "#111827",
    };
  }
  if (mode === "map") {
    return {
      dark: true, ground: null, asphalt: "#30353c", kerb: "#d9dee5", lane: "rgba(240,243,247,.85)", edge: "rgba(240,243,247,.55)",
      median: "#f2c230", stop: "rgba(250,251,252,.97)", zebra: "rgba(240,243,247,.4)", island: "#4f7a56", islandEdge: "#d9dee5",
      text: "#e6eaf0", muted: "#8b96a5", hudBg: "rgba(15,20,27,.72)", vehStroke: "rgba(0,0,0,.6)", shadow: "rgba(0,0,0,.4)",
      cut: "#1a1e23", wall: "#050607", wallEdge: "rgba(240,243,247,.5)", portal: "#030304", hidden: "rgba(240,243,247,.5)", asphaltSvc: "#454c56", deck: "#aab3bf", deckEdge: "#3f4650", head: "#0a0d12", headOff: "#222831", helmet: "#e5e7eb",
    };
  }
  return {
    dark: true, ground: "#141a22", asphalt: "#2a2e35", kerb: "#555c66", lane: "rgba(226,230,236,.8)", edge: "rgba(226,230,236,.35)",
    median: "#e6b422", stop: "rgba(245,247,250,.95)", zebra: "rgba(235,238,244,.28)", island: "#26402f", islandEdge: "#4c6b56",
    text: "#e6eaf0", muted: "#8b96a5", hudBg: "rgba(15,20,27,.72)", vehStroke: "rgba(0,0,0,.55)", shadow: "rgba(0,0,0,.35)",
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

/** Slip-lane centre line trimmed to the stretch between leaving the entry lane and merging into the exit lane. */
function slipSegment(geometry, mv) {
  const seg = [];
  let acc = 0;
  for (let i = 0; i < mv.path.length; i++) {
    if (i) acc += Math.hypot(mv.path[i][0] - mv.path[i - 1][0], mv.path[i][1] - mv.path[i - 1][1]);
    seg.push({ p: mv.path[i], s: acc });
  }
  const dLine = (pt, L) => {
    const ax = L[0][0], ay = L[0][1], dx = L[1][0] - ax, dy = L[1][1] - ay, l = Math.hypot(dx, dy) || 1;
    return Math.abs((pt[0] - ax) * dy - (pt[1] - ay) * dx) / l;
  };
  const fromArm = geometry.arms.find((x) => x.id === mv.from), toArm = geometry.arms.find((x) => x.id === mv.to);
  let ia = 0, ib = seg.length - 1;
  if (fromArm && fromArm.entry[0]) { while (ia < seg.length - 1 && dLine(seg[ia].p, fromArm.entry[0].centre) < 0.4) ia++; ia = Math.max(0, ia - 6); }
  if (toArm && toArm.exit.length) {
    const endP = seg[seg.length - 1].p;
    let bestL = toArm.exit[0].centre, bd = Infinity;
    for (const e of toArm.exit) { const d = dLine(endP, e.centre); if (d < bd) { bd = d; bestL = e.centre; } }
    while (ib > 0 && dLine(seg[ib].p, bestL) > 0.4) ib--;
    ib = Math.min(seg.length - 1, ib + 4);
  }
  seg.splice(ib + 1); seg.splice(0, ia);
  return { seg, dLine, fromArm };
}
/** A lane of a flyover road that no at-grade movement uses: traffic in it goes over, so it has no stop line. */
function overFlyLane(geometry, a, i) {
  const mine = geometry.movements.filter((m) => m.from === a.id && m.allowed);
  return mine.some((m) => m.gradeSeparated) && !mine.some((m) => !m.gradeSeparated && m.lanes.includes(i));
}
const slipMoves = (geometry) => geometry.movements.filter((mv) => mv.freeLeft && mv.allowed && mv.path && mv.path.length > 2);

/* ------------------------------------ asphalt (opaque shapes; may be composited with opacity) ------------------------------------ */
export function drawAsphalt(c, geometry, cl) {
  const rb = geometry.roundabout;
  const ordered = [...geometry.arms.filter((x) => x.role === "service"), ...geometry.arms.filter((x) => x.role !== "service")];
  for (const a of ordered) {
    c.fillStyle = a.role === "service" ? (cl.asphaltSvc || cl.asphalt) : cl.asphalt;
    const far = armFar(a), k = a.kerbPlus, km = a.kerbMinus;
    if (rb) { // slightly flared entry/exit towards the ring
      const s0 = a.stopDist || 12, s1 = Math.max(2, rb.rOuter - 2), fl = 2.2;
      c.beginPath();
      c.moveTo(a.u[0] * s1 + a.p[0] * (k + fl), a.u[1] * s1 + a.p[1] * (k + fl));
      c.lineTo(a.u[0] * s0 + a.p[0] * k, a.u[1] * s0 + a.p[1] * k);
      c.lineTo(a.u[0] * s0 - a.p[0] * km, a.u[1] * s0 - a.p[1] * km);
      c.lineTo(a.u[0] * s1 - a.p[0] * (km + fl), a.u[1] * s1 - a.p[1] * (km + fl));
      c.closePath(); c.fill();
    }
    const right = armLine(a, 0, far, k), left = armLine(a, 0, far, -km);
    tracePoly(c, [...right, ...left.reverse()]); c.fill();
  }
  c.fillStyle = cl.asphalt;
  tracePoly(c, geometry.junction.polygon); c.fill();
  // slip-lane carriageways (outlined so the kerb shows through when asphalt is translucent)
  for (const mv of slipMoves(geometry)) {
    const { seg } = slipSegment(geometry, mv);
    if (seg.length < 3) continue;
    const trace = () => { c.beginPath(); seg.forEach((q, i) => (i ? c.lineTo(q.p[0], q.p[1]) : c.moveTo(q.p[0], q.p[1]))); };
    c.lineJoin = "round"; c.lineCap = "butt";
    c.strokeStyle = cl.asphalt; c.lineWidth = 4.0; trace(); c.stroke();
  }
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

/* ------------------------------------ markings, islands, kerbs ------------------------------------ */
export function drawMarkings(c, geometry, cl) {
  const rb = geometry.roundabout;
  if (rb) {
    c.strokeStyle = cl.lane; c.lineWidth = 0.18; c.setLineDash([2, 3]);
    const nl = Math.max(1, Math.round((rb.rOuter - rb.rInner) / 3.5));
    for (let i = 1; i < nl; i++) { c.beginPath(); c.arc(0, 0, rb.rInner + ((rb.rOuter - rb.rInner) * i) / nl, 0, Math.PI * 2); c.stroke(); }
    c.setLineDash([]);
    c.fillStyle = cl.island; c.strokeStyle = cl.islandEdge; c.lineWidth = 0.5;
    c.beginPath(); c.arc(0, 0, rb.rInner, 0, Math.PI * 2); c.fill(); c.stroke();
    c.strokeStyle = cl.edge; c.lineWidth = 0.14;
    c.beginPath(); c.arc(0, 0, rb.rOuter - 0.35, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.arc(0, 0, rb.rInner + 0.35, 0, Math.PI * 2); c.stroke();
    c.strokeStyle = cl.kerb; c.lineWidth = 0.4;
    c.beginPath(); c.arc(0, 0, rb.rOuter, 0, Math.PI * 2); c.stroke();
  }
  // free-left slip lanes: kerb outline, triangular island, give-way marking
  for (const mv of slipMoves(geometry)) {
    const { seg, dLine, fromArm } = slipSegment(geometry, mv);
    if (seg.length < 3) continue;
    const trace = () => { c.beginPath(); seg.forEach((q, i) => (i ? c.lineTo(q.p[0], q.p[1]) : c.moveTo(q.p[0], q.p[1]))); };
    c.lineJoin = "round"; c.lineCap = "butt";
    c.strokeStyle = cl.kerb; c.globalAlpha = 0.85; c.lineWidth = 0.4;
    for (const sg of [-1, 1]) {
      c.beginPath();
      seg.forEach((q, i) => {
        const a = seg[Math.max(0, i - 1)].p, b = seg[Math.min(seg.length - 1, i + 1)].p;
        const tx = b[0] - a[0], ty = b[1] - a[1], l = Math.hypot(tx, ty) || 1;
        const x = q.p[0] + (ty / l) * 2.1 * sg, y = q.p[1] - (tx / l) * 2.1 * sg;
        i ? c.lineTo(x, y) : c.moveTo(x, y);
      });
      c.stroke();
    }
    c.globalAlpha = 1;
    const right = (i) => {
      const a = seg[Math.max(0, i - 1)].p, b = seg[Math.min(seg.length - 1, i + 1)].p;
      const tx = b[0] - a[0], ty = b[1] - a[1], l = Math.hypot(tx, ty) || 1;
      return [ty / l, -tx / l];
    };
    let i0 = 0;
    if (fromArm && fromArm.entry[0]) while (i0 < seg.length - 1 && dLine(seg[i0].p, fromArm.entry[0].centre) < 4.4) i0++;
    let i1 = i0;
    while (i1 < seg.length - 1 && seg[i1].s < mv.stopS - 2) i1++;
    if (i1 - i0 < 4) { i0 = 0; i1 = seg.length - 1; }
    const inner = [], outer = [];
    for (let i = i0; i <= i1; i += 2) {
      const n = right(i), t = (i - i0) / Math.max(1, i1 - i0);
      const wdt = 4.5 * Math.pow(Math.sin(Math.PI * t), 0.8);
      inner.push([seg[i].p[0] + n[0] * 2.45, seg[i].p[1] + n[1] * 2.45]);
      outer.push([seg[i].p[0] + n[0] * (2.45 + wdt), seg[i].p[1] + n[1] * (2.45 + wdt)]);
    }
    const isl = [...inner, ...outer.reverse()];
    c.fillStyle = cl.island; c.strokeStyle = cl.kerb; c.lineWidth = 0.4;
    tracePoly(c, isl); c.fill(); c.stroke();
    const hs = seg.reduce((b, q) => (Math.abs(q.s - mv.stopS) < Math.abs(b.s - mv.stopS) ? q : b), seg[0]);
    const n = right(seg.indexOf(hs));
    const A = [hs.p[0] + n[0] * 2.0, hs.p[1] + n[1] * 2.0], B = [hs.p[0] - n[0] * 2.0, hs.p[1] - n[1] * 2.0];
    c.strokeStyle = cl.stop; c.lineWidth = 0.35; c.setLineDash([0.7, 0.5]); lineXY(c, A, B); c.setLineDash([]);
    c.fillStyle = cl.stop;
    const tx = -n[1], ty = n[0];
    for (const d of [-1.2, 0, 1.2]) {
      const bx = hs.p[0] + n[0] * d - tx * 1.0, by = hs.p[1] + n[1] * d - ty * 1.0;
      c.beginPath(); c.moveTo(bx - n[0] * 0.45, by - n[1] * 0.45); c.lineTo(bx + n[0] * 0.45, by + n[1] * 0.45); c.lineTo(bx - tx * 0.9, by - ty * 0.9); c.closePath(); c.fill();
    }
  }
  drawSeparators(c, geometry, cl);
  // kerbs along arms
  c.strokeStyle = cl.kerb; c.lineWidth = 0.45; c.lineCap = "butt";
  for (const a of geometry.arms) {
    const far = armFar(a), s0 = a.stopDist || 12;
    for (const [sg, k] of [[1, a.kerbPlus], [-1, a.kerbMinus]]) strokePath(c, armLine(a, s0, far, sg * k));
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
    for (const o of laneSeparators(a, "entry")) strokePath(c, armLine(a, s0, far, o).reverse());
    for (const o of laneSeparators(a, "exit")) strokePath(c, armLine(a, s0, far, o));
    c.setLineDash([]);
    c.strokeStyle = cl.edge; c.lineWidth = 0.12;
    for (const [sg, k] of [[1, a.kerbPlus], [-1, a.kerbMinus]]) {
      strokePath(c, armLine(a, s0, far, (k - 0.3) * sg));
    }
    drawChevrons(c, a, cl);
    if (rb) {
      const r0 = rb.rOuter + 0.8, r1 = s0 + 9;
      c.fillStyle = cl.island; c.strokeStyle = cl.islandEdge; c.lineWidth = 0.2;
      c.beginPath();
      c.moveTo(a.u[0] * r0 + a.p[0] * 1.3, a.u[1] * r0 + a.p[1] * 1.3);
      c.lineTo(a.u[0] * r1, a.u[1] * r1);
      c.lineTo(a.u[0] * r0 - a.p[0] * 1.3, a.u[1] * r0 - a.p[1] * 1.3);
      c.closePath(); c.fill(); c.stroke();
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
      for (const e of a.entry) if (!overFlyLane(geometry, a, e.index)) lineXY(c, e.stopLine[0], e.stopLine[1]);
      c.fillStyle = cl.zebra;
      for (let x = -a.kerbMinus + 0.5; x < a.kerbPlus - 0.4; x += 1.1) {
        if (a.median && Math.abs(x + 0.3) < (a.medianW || 0) / 2 + 0.2) continue;
        const cx = a.off[0] + a.p[0] * (x + 0.3) + a.u[0] * (s0 - 3), cy = a.off[1] + a.p[1] * (x + 0.3) + a.u[1] * (s0 - 3);
        c.save(); c.translate(cx, cy); c.rotate(Math.atan2(a.u[1], a.u[0]));
        c.fillRect(-1.5, -0.3, 3, 0.6); c.restore();
      }
    }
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
    } else if (v.type === "auto") {
      c.fillRect(len * 0.18, -wid / 2 + 0.2, len * 0.2, wid - 0.4);
      c.fillStyle = "rgba(15,23,42,.35)"; c.fillRect(-len / 2 + 0.15, -wid / 2 + 0.15, len * 0.5, wid - 0.3);
    } else {
      c.fillRect(len * 0.12, -wid / 2 + 0.18, len * 0.2, wid - 0.36);
      c.fillRect(-len * 0.4, -wid / 2 + 0.22, len * 0.1, wid - 0.44);
    }
  }
  if (v.acc < -1.2 || (v.stopped && v.region === 0)) { // brake lights
    c.fillStyle = "rgba(255,60,60,.9)";
    c.fillRect(-len / 2 - 0.02, -wid * 0.42, 0.14, wid * 0.22); c.fillRect(-len / 2 - 0.02, wid * 0.2, 0.14, wid * 0.22);
  }
  c.restore();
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
  const want = opts.gradeSeparated;
  const geo = opts.geometry || activeGeometry;
  const idx = geo && hasUnderpass(geo) ? movesByKey(geo) : null;
  const under = (v) => { if (!idx || !v.gradeSeparated) return null; const m = idx.get(v.movement); return m && m.gradeSep === "underpass" ? m : null; };
  ctx.save(); applyTransform(ctx, tf);
  const ok = (v) => want === undefined || (under(v) ? want === false : !!v.gradeSeparated === want);
  const small = (v) => v.type === "two_wheeler" || v.type === "bicycle";
  const pass = (list) => {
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
