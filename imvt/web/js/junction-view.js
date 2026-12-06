// Lane-level junction drawing (SVG). All geometry comes from geom.js; no innerHTML is used.
import { buildGeometry, pointAt, ARM_LENGTH, MEDIAN_HALF, armPoint, armLine, pathLength, entryOffset, laneSeparators } from "./geom.js";
import { underpassShapes } from "./underpass.js";
import { deckSpines } from "./deck.js";
import { oneWayChevrons, CHEVRON_SHAPES } from "./oneway.js";
import { losColor } from "./logic.js";
import { placementShape, speedBreakerStripes } from "./objects.js";

const NS = "http://www.w3.org/2000/svg";
export const VIEW_LEN = 46;          // m of each arm shown beyond the stop line
export const CURVED_VIEW_LEN = 85;   // curved arms are shown further so the bend is visible
let viewExtra = new Map();   // arm id -> metres that its built objects need beyond VIEW_LEN
const vl = (a) => Math.min(a.length, Math.max(a.curved ? Math.min(CURVED_VIEW_LEN, Math.max(VIEW_LEN, a.length)) : VIEW_LEN, viewExtra.get(a.id) || 0));
const SIGNAL = { red: "#e5484d", amber: "#f5a623", green: "#2bb673" };
const TURN_COLOURS = { left: "#7cc6ff", through: "#ffffff", right: "#ffcf70", u_turn: "#e3a6ff" };
let uid = 0;

function el(tag, attrs = {}, ...kids) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "text") e.textContent = v;
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid) e.append(kid);
  return e;
}
const r2 = (n) => Math.round(n * 100) / 100;
/** World (y up) -> screen (y down) point string. */
const P = ([x, y]) => `${r2(x)} ${r2(-y)}`;
const dPath = (pts, close = false) => pts.map((p, i) => (i ? "L" : "M") + P(p)).join(" ") + (close ? " Z" : "");
const onArm = armPoint;   // follows the curved axis of curved arms
const armD = (a, s0, s1, o) => dPath(armLine(a, s0, Math.min(s1, a.stopDist + a.length), o));
const lineD = (a, b) => `M${P(a)} L${P(b)}`;
/** SVG rotation (deg, clockwise on screen) that turns local "up" into the world heading vector (hx, hy). */
const rotFor = (hx, hy) => (Math.atan2(hx, hy) * 180) / Math.PI;
const LOS_RANK = "ABCDEF";

function ribbon(points, halfW) {
  const left = [], right = [];
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const a = points[Math.max(0, i - 1)], b = points[Math.min(n - 1, i + 1)];
    let dx = b[0] - a[0], dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    dx /= l; dy /= l;
    const hw = halfW(i / (n - 1), i);
    left.push([points[i][0] - dy * hw, points[i][1] + dx * hw]);
    right.push([points[i][0] + dy * hw, points[i][1] - dx * hw]);
  }
  return [...left, ...right.reverse()];
}

function arrowGlyph(kind) {
  // local frame: heading = up (negative y), units metres, ~4.4 m long
  const g = el("g", { class: "jv-arrow" });
  const stroke = { fill: "none", stroke: "currentColor", "stroke-width": 0.55, "stroke-linecap": "butt" };
  if (kind === "T") {
    g.append(el("path", { d: "M0 2.2 L0 -0.9", ...stroke }), el("path", { d: "M0 -2.3 L-1 -0.7 L1 -0.7 Z", fill: "currentColor" }));
  } else if (kind === "L") {
    g.append(el("path", { d: "M0 2.2 L0 0.9 Q0 -0.5 -1.3 -0.5", ...stroke }), el("path", { d: "M-2.3 -0.5 L-1 -1.5 L-1 0.5 Z", fill: "currentColor" }));
  } else {
    g.append(el("path", { d: "M0 2.2 L0 0.9 Q0 -0.5 1.3 -0.5", ...stroke }), el("path", { d: "M2.3 -0.5 L1 -1.5 L1 0.5 Z", fill: "currentColor" }));
  }
  return g;
}
const kindOf = (turn) => (turn === "left" ? "L" : turn === "through" ? "T" : "R");

/**
 * Render the junction into `container`.
 * opts: { phaseIndex = null, highlight = null, results = null }
 */
/** SVG drawing of the built objects (bus stops, barricades, ...), the same look as draw-roads.js drawObjects. World y is up, SVG y is down. */
function objectsGroup(geometry, scenario) {
  const g = el("g", { class: "jv-objects" });
  const stripe = (pts, w, a, b, dash) => {
    g.append(el("path", { d: dPath(pts), fill: "none", stroke: a, "stroke-width": w, "stroke-linejoin": "round" }),
      el("path", { d: dPath(pts), fill: "none", stroke: b, "stroke-width": w, "stroke-dasharray": `${dash} ${dash}` }));
  };
  const dots = (pts, step, r, fill, stroke) => {
    let carry = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1], l = Math.hypot(bx - ax, by - ay);
      for (let d = carry; d <= l; d += step) g.append(el("circle", { cx: r2(ax + ((bx - ax) * d) / (l || 1)), cy: r2(-(ay + ((by - ay) * d) / (l || 1))), r: r, fill, stroke, "stroke-width": 0.08 }));
      carry = ((carry - l) % step + step) % step;
    }
  };
  const cone = (x, y, r) => g.append(el("circle", { cx: r2(x), cy: r2(-y), r, fill: "#ff7a1a", stroke: "#fff", "stroke-width": r * 0.45 }));
  const list = scenario.objects || [];
  const shapes = list.map((o) => placementShape(geometry, o)).filter(Boolean);
  for (const sh of shapes) {
    if (sh.type === "bus_stop") {
      if (sh.bay) g.append(el("path", { d: dPath(sh.bayPolygon, true), class: "jv-bay", stroke: "var(--jv-kerb)", "stroke-width": 0.3 }));
      g.append(el("path", { d: dPath(sh.box, true), fill: "#f5c400", "fill-opacity": 0.16, stroke: "#f5c400", "stroke-width": 0.22, "stroke-dasharray": "0.9 0.5" }));
      const mid = sh.boxMid;
      const ang = 0;
      g.append(el("text", { transform: `translate(${r2(mid[0])} ${r2(-mid[1])}) rotate(${r2(-ang)})`, "text-anchor": "middle", "dominant-baseline": "central", "font-size": 1.35, "font-weight": 800, fill: "#f5c400", text: "BUS" }));
    }
  }
  for (const sh of shapes) {
    const o = sh.type;
    if (o === "speed_breaker") {
      g.append(el("path", { d: dPath(sh.polygon, true), fill: "#111418", stroke: "rgba(0,0,0,.55)", "stroke-width": 0.12 }));
      for (const P of speedBreakerStripes(geometry, sh)) g.append(el("path", { d: dPath(P, true), fill: "#f5c400", "clip-path": "none" }));
      g.append(el("path", { d: dPath(sh.polygon, true), fill: "none", stroke: "rgba(0,0,0,.55)", "stroke-width": 0.14 }));
    } else if (o === "median_barrier") {
      g.append(el("path", { d: dPath(sh.path), fill: "none", stroke: "#6f7885", "stroke-width": 0.62, "stroke-linecap": "round" }), el("path", { d: dPath(sh.path), fill: "none", stroke: "#aeb6c1", "stroke-width": 0.3, "stroke-linecap": "round" }));
      dots(sh.path, 2.5, 0.26, "#e8edf3", "#4a525d");
    } else if (o === "kerb_railing") {
      g.append(el("path", { d: dPath(sh.path), fill: "none", stroke: "#c9d1da", "stroke-width": 0.2, "stroke-linecap": "round" }));
      dots(sh.path, 2, 0.17, "#f2f5f8", "#394049");
    } else if (o === "barricade") {
      const poly = sh.polygon, half = poly.length / 2;
      g.append(el("path", { d: dPath(poly, true), fill: "#ff7a1a", "fill-opacity": 0.2, stroke: "none" }));
      const A = poly.slice(0, half), B = poly.slice(half).reverse();
      for (const edge of [A, B]) stripe(edge, 0.5, "#ff7a1a", "#ffffff", 1);
      stripe([A[0], B[0]], 0.62, "#ff7a1a", "#ffffff", 1); stripe([A[A.length - 1], B[B.length - 1]], 0.62, "#ff7a1a", "#ffffff", 1);
      for (const [p0, p1] of sh.taper || []) {
        const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]); if (len < 0.5) continue;
        const n = Math.max(2, Math.round(len / 4));
        for (let i = 0; i <= n; i++) cone(p0[0] + ((p1[0] - p0[0]) * i) / n, p0[1] + ((p1[1] - p0[1]) * i) / n, 0.36);
      }
    }
  }
  for (const sh of shapes) {
    if (sh.type !== "bus_stop") continue;
    const s = sh.shelter, deg = -(s.angle * 180) / Math.PI;
    g.append(el("g", { transform: `translate(${r2(s.x)} ${r2(-s.y)}) rotate(${r2(deg)}) scale(1 ${s.outward > 0 ? 1 : -1})` },
      el("rect", { x: -2.2, y: -0.75, width: 4.4, height: 1.5, rx: 0.2, fill: "#1f6f8b", stroke: "rgba(0,0,0,.35)", "stroke-width": 0.1 }),
      el("rect", { x: -1.95, y: -0.5, width: 3.9, height: 0.7, rx: 0.12, fill: "#4db3d3" }),
      ...[0, 1, 2].map((i) => el("circle", { cx: (i - 1) * 0.95, cy: -1.15, r: 0.3, fill: ["#e05a47", "#2f6fed", "#3a9a5b", "#f2c230"][(sh.id.length + i) % 4], stroke: "#2a2118", "stroke-width": 0.08 }))));
    const sg = sh.forward > 0 ? 1 : -1, hd = sh.centre.angle;
    const px = s.x + Math.cos(hd) * 3.6 * sg, py = s.y + Math.sin(hd) * 3.6 * sg;
    g.append(el("circle", { cx: r2(px), cy: r2(-py), r: 0.6, fill: "#1d5fd0", stroke: "#fff", "stroke-width": 0.1 }), el("rect", { x: r2(px - 0.3), y: r2(-py - 0.16), width: 0.6, height: 0.32, rx: 0.08, fill: "#fff" }));
  }
  return g;
}

export function renderJunction(container, scenario, opts = {}) {
  const id = `jv${++uid}`;
  const svg = el("svg", { class: "jv", role: "img", preserveAspectRatio: "xMidYMid meet", xmlns: NS });
  svg.style.display = "block";
  svg.style.width = "100%";
  svg.style.height = "auto";
  let state = { phaseIndex: null, highlight: null, results: null, ...opts };
  let geom = null;

  function draw() {
    svg.replaceChildren();
    geom = buildGeometry(scenario);
    const { arms, movements } = geom;
    viewExtra = new Map();
    for (const o of scenario.objects || []) {   // roads with built objects are shown far enough to see them
      const sh = placementShape(geom, o);
      if (sh) viewExtra.set(o.road, Math.max(viewExtra.get(o.road) || 0, sh.s1 + (sh.taper ? 32 : 8)));
    }
    const control = scenario.control || { type: "signal", phases: [] };
    const isSignal = control.type === "signal";
    const rb = geom.roundabout;
    const phase = isSignal && state.phaseIndex != null ? (control.phases || [])[state.phaseIndex] : null;
    const served = new Set(phase ? phase.movements.map((r) => `${r.from_approach}:${r.turn}`) : []);
    const highlight = new Set([].concat(state.highlight || []));
    const results = state.results;
    const losByMove = new Map();
    if (results) for (const m of results.movements || []) losByMove.set(`${m.from_approach}:${m.turn}`, m.los);
    const losByArm = new Map();
    if (results) for (const a of results.approaches || []) losByArm.set(a.approach, a.los);

    // view box: arms truncated to VIEW_LEN beyond the stop line
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const grow = (pt) => { minX = Math.min(minX, pt[0]); maxX = Math.max(maxX, pt[0]); minY = Math.min(minY, pt[1]); maxY = Math.max(maxY, pt[1]); };
    for (const a of arms) {
      grow(onArm(a, a.stopDist + vl(a), a.kerbPlus + 2));
      grow(onArm(a, a.stopDist + vl(a), -a.kerbMinus - 2));
      if (a.curved) for (const [sg, k] of [[1, a.kerbPlus], [-1, a.kerbMinus]]) for (const q of armLine(a, a.stopDist, a.stopDist + vl(a), sg * (k + 2))) grow(q);
    }
    for (const p of geom.junction.polygon) grow(p);
    if (!arms.length) { minX = minY = -30; maxX = maxY = 30; }
    const pad = 5;
    const header = (isSignal && (control.phases || []).length) ? 8 : 0;
    minX -= pad; minY -= pad; maxX += pad; maxY += pad + header;
    if (maxX - minX < 70) { const c = (minX + maxX) / 2; minX = c - 35; maxX = c + 35; }
    if (maxY - minY < 70) { const c = (minY + maxY) / 2; minY = c - 35; maxY = c + 35; }
    const vbW = maxX - minX, vbH = maxY - minY;
    svg.setAttribute("viewBox", `${r2(minX)} ${r2(-maxY)} ${r2(vbW)} ${r2(vbH)}`);
    const names = arms.map((a) => a.id).join(", ");
    svg.setAttribute("aria-label", `Junction layout with arms ${names}${phase ? `, showing ${phase.name || "phase " + (state.phaseIndex + 1)}` : ""}`);
    svg.append(el("title", { text: `Junction layout: arms ${names}` }));
    svg.append(el("defs", {},
      el("filter", { id: `${id}-blur`, x: "-20%", y: "-20%", width: "140%", height: "140%" }, el("feGaussianBlur", { stdDeviation: 1.4 }))));

    const sizeFs = Math.max(3.4, Math.min(5.2, vbW / 28));
    const root = el("g");
    svg.append(root);
    root.append(el("rect", { x: minX - 5, y: -maxY - 5, width: vbW + 10, height: vbH + 10, class: "jv-ground" }));

    const gKerb = el("g", { class: "jv-kerb" }), gAsph = el("g", { class: "jv-asphalt" });
    const armPoly = (a) => {
      const end = Math.min(a.stopDist + vl(a) + 8, a.stopDist + a.length);
      return [...armLine(a, 0, end, -a.kerbMinus), ...armLine(a, 0, end, a.kerbPlus).reverse()];
    };
    const shapes = [];
    for (const a of arms) shapes.push(dPath(armPoly(a), true));
    if (rb) shapes.push(`M${r2(rb.rOuter)} 0 A${rb.rOuter} ${rb.rOuter} 0 1 0 ${r2(-rb.rOuter)} 0 A${rb.rOuter} ${rb.rOuter} 0 1 0 ${r2(rb.rOuter)} 0 Z`);
    else shapes.push(dPath(geom.junction.polygon, true));
    // free-left slip lanes are asphalt too
    const slips = arms.filter((a) => a.freeLeft).map((a) => a.freeLeft.path);
    for (const sh of shapes) {
      gKerb.append(el("path", { d: sh, "stroke-width": 1.8, "stroke-linejoin": "round" }));
      gAsph.append(el("path", { d: sh }));
    }
    // service roads: a lighter surface, and the box drawn over their inner ends
    for (const a of arms) {
      if (a.role !== "service") continue;
      gAsph.append(el("path", { d: dPath(armPoly(a), true), style: "fill:#fff;fill-opacity:.13;stroke:none" }));
    }
    if (!rb) gAsph.append(el("path", { d: dPath(geom.junction.polygon, true), style: "stroke:none" }));
    for (const path of slips) {
      const d = dPath(path.filter((_, i) => i % 2 === 0 || i === path.length - 1));
      gKerb.append(el("path", { d, fill: "none", "stroke-width": 3.5 + 1.8, "stroke-linejoin": "round", "stroke-linecap": "butt", class: "jv-stroke-kerb" }));
      gAsph.append(el("path", { d, fill: "none", "stroke-width": 3.5, "stroke-linejoin": "round", "stroke-linecap": "butt", class: "jv-stroke-asph" }));
    }
    root.append(gKerb, gAsph);

    // islands: free-left triangles and roundabout centre
    const gIsl = el("g", { class: "jv-island" });
    for (const a of arms) {
      if (!a.freeLeft) continue;
      const corner = geom.junction.corners.find((c) => c.from === a.id);
      if (!corner) continue;
      const B = pointAt(a.freeLeft.path, 0);
      const pts = [];
      const kerbI = a.kerbPlus, D = a.stopDist;
      pts.push(onArm(a, D + 40, kerbI), onArm(a, corner.T1[0] * a.u[0] + corner.T1[1] * a.u[1], kerbI));
      const steps = 14;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps, u = 1 - t;
        pts.push([u * u * corner.T1[0] + 2 * u * t * corner.Q[0] + t * t * corner.T2[0], u * u * corner.T1[1] + 2 * u * t * corner.Q[1] + t * t * corner.T2[1]]);
      }
      const aj = arms.find((x) => x.id === corner.to);
      if (aj) pts.push(onArm(aj, aj.stopDist + 40, -aj.kerbMinus));
      // outer edge: inner side of the slip lane
      const slip = a.freeLeft.path;
      const inner = [];
      for (let i = 0; i < slip.length; i += 2) {
        const p = pointAt(slip, i);
        const dp = Math.hypot(p.x, p.y);
        if (dp > 70) continue;
        const nx = Math.sin(p.angle), ny = -Math.cos(p.angle); // right of travel
        inner.push([p.x + nx * 1.75, p.y + ny * 1.75]);
      }
      void B;
      const isl = [...pts, ...inner.reverse()];
      gIsl.append(el("path", { d: dPath(isl, true), class: "jv-island-shape" }));
    }
    if (rb) {
      for (const a of arms) {
        const s0 = rb.rOuter + 0.8, s1 = a.stopDist + 18;
        const L = [], R = [];
        for (let i = 0; i <= 16; i++) {
          const t = i / 16, ss = s0 + (s1 - s0) * t;
          const hw = 0.35 + 1.15 * Math.pow(1 - t, 0.8) * Math.min(1, (1 - t) * 6 + 0.35) * (t < 0.04 ? 0.8 + t * 5 : 1);
          L.push(onArm(a, ss, -hw)); R.push(onArm(a, ss, hw));
        }
        gIsl.append(el("path", { d: dPath([...L, ...R.reverse()], true), class: "jv-island-shape", "stroke-width": 0.35 }));
      }
      gIsl.append(el("circle", { cx: 0, cy: 0, r: rb.rInner, class: "jv-island-shape", "stroke-width": 0.9 }));
      gIsl.append(el("circle", { cx: 0, cy: 0, r: Math.max(1, rb.rInner - 1.6), class: "jv-island-core" }));
    }
    for (const a of arms) {
      if (!a.median) continue;
      // clip the island to the drawn length of the arm
      const far = a.stopDist + vl(a) + 8;
      let pts;
      if (a.curved) {
        const hw = Math.min(a.medianW / 2, a.mh), D = a.stopDist, e = Math.min(far, D + a.length);
        const left = armLine(a, D + hw, e, -hw), right = armLine(a, D + hw, e, hw);
        pts = [left[left.length - 1], ...right.slice().reverse()];
        for (let i = 1; i < 10; i++) { const t = (i / 10) * Math.PI; pts.push(onArm(a, D + hw - hw * Math.sin(t), hw * Math.cos(t))); }
        pts.push(...left.slice(0, -1));
      } else pts = a.median.map((pt) => {
        const s = pt[0] * a.u[0] + pt[1] * a.u[1];
        return s > far ? [pt[0] - a.u[0] * (s - far), pt[1] - a.u[1] * (s - far)] : pt;
      });
      gIsl.append(el("path", { d: dPath(pts, true), class: "jv-island-shape", "stroke-width": 0.5 }));
    }
    // raised separators between a main road and its service roads
    for (const sv of arms) {
      if (sv.role !== "service") continue;
      const main = arms.find((x) => x.id === sv.serviceOf);
      if (!main) continue;
      const lat = (sv.off[0] - main.off[0]) * main.p[0] + (sv.off[1] - main.off[1]) * main.p[1];
      const sg = lat >= 0 ? 1 : -1;
      const s0 = Math.max(main.stopDist, sv.stopDist), s1 = Math.min(s0 + vl(main) + 8, main.stopDist + main.length);
      const A = armLine(main, s0, s1, sg * (sg > 0 ? main.kerbPlus : main.kerbMinus)), B = armLine(sv, s0, Math.min(s1, sv.stopDist + sv.length), -sg * (sg > 0 ? sv.kerbMinus : sv.kerbPlus));
      gIsl.append(el("path", { d: dPath([...A, ...B.slice().reverse()], true), class: "jv-island-shape", "stroke-width": 0.5 }));
    }
    root.append(gIsl);

    // LOS tint of entry lane groups
    if (results) {
      const gT = el("g", { class: "jv-los" });
      for (const a of arms) {
        const worst = new Map();
        for (const m of movements) {
          if (m.from !== a.id || !m.allowed || m.gradeSeparated || m.freeLeft) continue;
          const los = losByMove.get(m.key);
          if (!los) continue;
          for (const ln of m.lanes) {
            const prev = worst.get(ln);
            if (!prev || LOS_RANK.indexOf(los) > LOS_RANK.indexOf(prev)) worst.set(ln, los);
          }
        }
        for (const [ln, los] of worst) {
          const lane = a.entry[ln];
          if (!lane) continue;
          const oc = entryOffset(a, ln), hw = a.laneWidth / 2;
          const quad = [...armLine(a, a.stopDist, a.stopDist + 28, oc - hw), ...armLine(a, a.stopDist, a.stopDist + 28, oc + hw).reverse()];
          gT.append(el("path", { d: dPath(quad, true), fill: losColor(los), "fill-opacity": 0.42 }));
        }
        const al = losByArm.get(a.id);
        if (al && a.nEntry > 0) {
          const c = onArm(a, a.stopDist + 25, a.kerbPlus + 3.6);
          gT.append(el("circle", { cx: r2(c[0]), cy: r2(-c[1]), r: 2.6, fill: losColor(al), stroke: "#fff", "stroke-width": 0.35 }),
            el("text", { x: r2(c[0]), y: r2(-c[1] + 1.35), "text-anchor": "middle", "font-size": 3.6, "font-weight": 700, fill: "#fff", class: "jv-los-letter", text: al }));
        }
      }
      root.append(gT);
    }

    // road markings
    const gM = el("g", { class: "jv-marks", fill: "none" });
    for (const a of arms) {
      const D = a.stopDist, end = D + vl(a) + 8;
      const m = a.mh != null ? a.mh : MEDIAN_HALF, w = a.laneWidth;
      // centre double line
      if (a.oneWay !== "both") {
        // a one-way carriageway has no centre line or median
      } else if (a.median) {
        // kerbed median: white edge lines sit beside the island instead of a double centre line
        for (const sgn of [-1, 1]) gM.append(el("path", { d: armD(a, D + 0.2, end, sgn * m), class: "jv-white", "stroke-width": 0.2, opacity: 0.8 }));
      } else {
        for (const sgn of [-1, 1]) gM.append(el("path", { d: armD(a, D + 0.2, end, sgn * m), class: "jv-yellow", "stroke-width": 0.22 }));
      }
      void w;
      // lane separators
      for (const o of laneSeparators(a, "entry")) gM.append(el("path", { d: armD(a, D + 5, end, o), class: "jv-white", "stroke-width": 0.2, "stroke-dasharray": "3 6" }));
      for (const o of laneSeparators(a, "exit")) gM.append(el("path", { d: armD(a, D + 5, end, o), class: "jv-white", "stroke-width": 0.2, "stroke-dasharray": "3 6" }));
      // edge lines
      if (a.nEntry || a.oneWay === "both") gM.append(el("path", { d: armD(a, D + 0.2, end, a.kerbPlus - (a.oneWay === "both" ? 0 : 0.3)), class: "jv-white", "stroke-width": 0.25 }));
      if (a.nExit || a.oneWay === "both") gM.append(el("path", { d: armD(a, D + 0.2, end, -(a.kerbMinus - (a.oneWay === "both" ? 0 : 0.3))), class: "jv-white", "stroke-width": 0.25 }));
      // direction chevrons on one-way roads
      for (const q of oneWayChevrons(a, { farS: end })) {
        const g = el("g", { transform: `translate(${r2(q.x)} ${r2(-q.y)}) rotate(${r2(-(q.angle * 180) / Math.PI)}) scale(1.5)`, class: "jv-chevron" });
        for (const sh of CHEVRON_SHAPES) g.append(el("path", { d: dPath(sh.map(([x, y]) => [x, -y])), class: "jv-white", "stroke-width": 0.28, "stroke-linejoin": "miter", fill: "none", opacity: 0.95 }));
        gM.append(g);
      }
      // zebra
      gM.append(el("path", { d: lineD(onArm(a, D + 2.7, -a.kerbMinus + 0.4), onArm(a, D + 2.7, a.kerbPlus - 0.4)), class: "jv-white", "stroke-width": 3, "stroke-dasharray": "0.65 0.65", opacity: 0.92 }));
    }
    root.append(gM);
    root.append(objectsGroup(geom, scenario));

    // underpass: cuttings on each side, portals at the junction box, the tunnel as a dashed outline under the junction
    const unders = movements.filter((m) => m.allowed && m.gradeSep === "underpass" && m.tunnel);
    if (unders.length) {
      const gU = el("g", { class: "jv-underpass", fill: "none", "stroke-linejoin": "round" });
      const side = (pts, h) => pts.map((p, i) => {
        const q = pts[Math.min(pts.length - 1, i + 1)], r = pts[Math.max(0, i - 1)];
        const tx = q[0] - r[0], ty = q[1] - r[1], l = Math.hypot(tx, ty) || 1;
        return [p[0] - (ty / l) * h, p[1] + (tx / l) * h];
      });
      for (const m of unders) {
        const parts = underpassShapes(m);
        if (!parts) continue;
        const T = parts.tunnel;
        if (T.pts.length > 1) {
          const L = side(T.pts, T.half), R = side(T.pts, -T.half);
          gU.append(el("path", { d: dPath([...L, ...R.slice().reverse()], true), fill: "#000", "fill-opacity": 0.2, stroke: "none" }));
          gU.append(el("path", { d: dPath(L), stroke: "#e8eef0", "stroke-opacity": 0.7, "stroke-width": 0.25, "stroke-dasharray": "1.4 1.1" }));
          gU.append(el("path", { d: dPath(R), stroke: "#e8eef0", "stroke-opacity": 0.7, "stroke-width": 0.25, "stroke-dasharray": "1.4 1.1" }));
        }
        for (const cut of parts.cuttings) {
          const pts = cut.pts.filter((_, i) => i % 2 === 0 || i === cut.pts.length - 1);
          if (pts.length < 3) continue;
          const depth = (i) => { const t = i / (pts.length - 1); return cut.side === "in" ? t : 1 - t; };
          for (let i = 0; i + 1 < pts.length; i++) {
            const d = depth(i + 0.5), seg = pts.slice(i, i + 2), w0 = cut.half + 0.15 + 0.35 * d;
            gU.append(el("path", { d: dPath([...side(seg, w0), ...side(seg, -w0).reverse()], true), fill: "#12161a", "fill-opacity": r2(0.1 + 0.78 * d), stroke: "none" }));
          }
          for (const sg of [1, -1]) {
            for (let i = 0; i + 1 < pts.length; i++) {
              const d = depth(i + 0.5), seg = pts.slice(i, i + 2), off = (cut.half + 0.3 + 0.35 * d) * sg;
              gU.append(el("path", { d: dPath(side(seg, off + sg * (0.4 + 0.5 * d))), stroke: "#e8eef0", "stroke-opacity": r2(0.25 + 0.5 * d), "stroke-width": 0.14 }));
              gU.append(el("path", { d: dPath(side(seg, off)), stroke: "#030405", "stroke-opacity": r2(0.35 + 0.65 * d), "stroke-width": r2(0.15 + 0.7 * d) }));
            }
            for (let i = 2; i < pts.length - 1; i += 2) {
              const d = depth(i), seg = pts.slice(i - 1, i + 2);
              const a1 = side(seg, (cut.half + 0.45 + 0.35 * d) * sg)[1], b1 = side(seg, (cut.half + 0.95 + 1.25 * d) * sg)[1];
              gU.append(el("path", { d: `M${P(a1)} L${P(b1)}`, stroke: "#030405", "stroke-width": 0.16, "stroke-opacity": 0.9 }));
            }
          }
          const [p0, p1] = cut.portal;
          const dx = p1[0] - p0[0], dy = p1[1] - p0[1], l = Math.hypot(dx, dy) || 1;
          gU.append(el("path", { d: lineD([p0[0] - (dx / l) * 0.6, p0[1] - (dy / l) * 0.6], [p1[0] + (dx / l) * 0.6, p1[1] + (dy / l) * 0.6]), stroke: "#020203", "stroke-width": 1.1, "stroke-linecap": "square" }));
        }
        const mid = pointAt(m.path, m.tunnel[0] - m.ramp[0] * 0.3); // nearer the portal, clear of the arm badge
        let deg = -(mid.angle * 180) / Math.PI;
        if (deg > 90) deg -= 180; else if (deg < -90) deg += 180;
        gU.append(el("g", { transform: `translate(${r2(mid.x)} ${r2(-mid.y)}) rotate(${r2(deg)})` },
          el("rect", { x: -7.6, y: -1.9, width: 15.2, height: 3.8, rx: 1.9, class: "jv-deck-pill", fill: "#0d1013", stroke: "none" }),
          el("text", { x: 0, y: 1.0, "text-anchor": "middle", "font-size": 2.7, "font-weight": 700, class: "jv-deck-label", fill: "#fff", text: "UNDERPASS" })));
        if (highlight.has(m.key)) gU.append(el("path", { d: dPath(T.pts), stroke: "#ffd400", "stroke-width": 0.9, fill: "none" }));
      }
      root.append(gU);
    }

    // roundabout circulatory markings
    if (rb) {
      const gR = el("g", { class: "jv-marks", fill: "none" });
      const lanes = scenario.control.circulating_lanes || 1;
      for (let k = 1; k < lanes; k++) {
        const r = rb.rInner + ((rb.rOuter - rb.rInner) * k) / lanes;
        gR.append(el("circle", { cx: 0, cy: 0, r: r2(r), class: "jv-white", "stroke-width": 0.2, "stroke-dasharray": "3 4" }));
      }
      const rc = (rb.rInner + rb.rOuter) / 2;
      for (let k = 0; k < 8; k++) {
        const phi = (k * Math.PI) / 4 + Math.PI / 8;
        const x = rc * Math.sin(phi), y = rc * Math.cos(phi);
        // clockwise heading (cos phi, -sin phi) in world
        const g = el("g", { transform: `translate(${r2(x)} ${r2(-y)}) rotate(${r2(rotFor(Math.cos(phi), -Math.sin(phi)))}) scale(0.7)`, class: "jv-white-fill", color: "var(--jv-mark)" }, arrowGlyph("T"));
        gR.append(g);
      }
      root.append(gR);
    }

    // stop lines (or give-way lines), coloured per lane when a phase is selected
    const laneState = new Map();
    const atGrade = new Map();
    for (const a of arms) {
      const used = a.entry.map((_, i) => movements.some((m) => m.from === a.id && m.allowed && !m.gradeSeparated && m.lanes.includes(i)));
      const st = a.entry.map((_, i) => (phase && used[i] ? "red" : "none"));
      atGrade.set(a.id, used);
      if (phase) {
        for (const m of movements) {
          if (m.from !== a.id || !m.allowed || m.gradeSeparated) continue;
          if (m.freeLeft) continue;
          if (served.has(m.key)) for (const ln of m.lanes) if (ln < st.length) st[ln] = "green";
        }
      }
      laneState.set(a.id, st);
    }
    const gS = el("g", { class: "jv-stoplines", fill: "none" });
    for (const a of arms) {
      const st = laneState.get(a.id);
      for (const lane of a.entry) {
        if (!atGrade.get(a.id)[lane.index] && movements.some((m) => m.from === a.id && m.gradeSeparated)) continue;   // flyover lanes never stop
        const [p0, p1] = lane.stopLine;
        const col = st[lane.index];
        gS.append(el("path", { d: lineD(p0, p1), class: "jv-white", "stroke-width": rb ? 0.4 : 0.7, "stroke-dasharray": rb ? "1.2 0.9" : null }));
        if (col === "red" || col === "green") gS.append(el("path", { d: lineD(p0, p1), stroke: SIGNAL[col], "stroke-width": 0.95, "stroke-opacity": 1, "stroke-linecap": "butt" }));
      }
    }
    root.append(gS);

    // lane arrows
    const gA = el("g", { class: "jv-arrows" });
    for (const a of arms) {
      const kinds = a.entry.map(() => new Set());
      for (const m of movements) {
        if (m.from !== a.id || !m.allowed || m.gradeSeparated || m.freeLeft) continue;
        for (const ln of m.lanes) if (kinds[ln]) kinds[ln].add(kindOf(m.turn));
      }
      const hx = -a.u[0], hy = -a.u[1];
      a.entry.forEach((lane, i) => {
        const c = onArm(a, a.stopDist + 9.5, entryOffset(a, i));
        for (const k of kinds[i]) {
          gA.append(el("g", { transform: `translate(${r2(c[0])} ${r2(-c[1])}) rotate(${r2(rotFor(hx, hy))}) scale(1.25)`, color: "var(--jv-mark)" }, arrowGlyph(k)));
        }
      });
    }
    root.append(gA);

    // movement paths
    const gP = el("g", { class: "jv-paths", fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round" });
    const arrowHead = (path, s, colour, size) => {
      const p = pointAt(path, s);
      const hx = Math.cos(p.angle), hy = Math.sin(p.angle);
      const tip = [p.x + hx * size, p.y + hy * size];
      const l = [p.x - hx * 0.3 - hy * size * 0.55, p.y - hy * 0.3 + hx * size * 0.55];
      const r = [p.x - hx * 0.3 + hy * size * 0.55, p.y - hy * 0.3 - hx * size * 0.55];
      return el("path", { d: dPath([tip, l, r], true), fill: colour, stroke: "none" });
    };
    const segment = (m, s0, s1) => {
      const pts = [];
      for (let s = Math.max(0, s0); s < Math.min(m.length, s1); s += 1) { const q = pointAt(m.path, s); pts.push([q.x, q.y]); }
      const q = pointAt(m.path, Math.min(m.length, s1)); pts.push([q.x, q.y]);
      return pts;
    };
    const live = movements.filter((m) => m.allowed && !m.gradeSeparated);
    const drawPath = (m, bright) => {
      const s0 = m.freeLeft ? m.stopS - 36 : m.stopS - 9;
      const s1 = m.freeLeft ? m.exitS + 26 : m.exitS + 9;
      const pts = segment(m, s0, s1);
      const d = dPath(pts);
      const isServed = served.has(m.key) || m.freeLeft;
      const hl = highlight.has(m.key);
      let colour, width, opacity;
      if (hl) { colour = "#ffd400"; width = 0.95; opacity = 1; }
      else if (phase) { colour = isServed ? SIGNAL.green : "#ffffff"; width = isServed ? 0.8 : 0.3; opacity = isServed ? 1 : 0.28; }
      else { colour = TURN_COLOURS[m.turn] || "#fff"; width = 0.5; opacity = 0.82; }
      void bright;
      gP.append(el("path", { d, stroke: "#000", "stroke-opacity": hl || isServed || !phase ? 0.35 : 0.1, "stroke-width": width + 0.6 }));
      gP.append(el("path", { d, stroke: colour, "stroke-opacity": opacity, "stroke-width": width }));
      if (opacity > 0.5) gP.append(arrowHead(m.path, Math.min(m.length, s1), colour, 1.9));
    };
    for (const m of live) drawPath(m);
    root.append(gP);

    // flyover decks (above everything at grade): centred on the road's centre line / median, carrying the inner lanes of both directions
    const decks = deckSpines(geom);
    if (decks.length) {
      const gF = el("g", { class: "jv-flyover" });
      for (const d of decks) {
        const pts = d.spine.filter((_, i) => i % 2 === 0 || i === d.spine.length - 1);
        const n = pts.length;
        const ramp = Math.min(0.5, 22 / Math.max(1, pathLength(pts)));
        const hw = (t) => d.half * (0.4 + 0.6 * Math.min(1, t / ramp, (1 - t) / ramp));
        const poly = ribbon(pts, hw);
        const shadow = poly.map(([x, y]) => [x + 2.2, y - 2.4]);
        gF.append(el("path", { d: dPath(shadow, true), class: "jv-shadow", filter: `url(#${id}-blur)` }));
        gF.append(el("path", { d: dPath(poly, true), class: "jv-deck", "fill-opacity": 0.92 }));
        gF.append(el("path", { d: dPath(pts), class: "jv-deck-centre", fill: "none", "stroke-width": 0.22, "stroke-dasharray": "2.5 3" }));
        const mid = pointAt(pts, Math.max(0, pathLength(pts) / 2 - 24));
        let deg = -(mid.angle * 180) / Math.PI;
        if (deg > 90) deg -= 180; else if (deg < -90) deg += 180;
        gF.append(el("g", { transform: `translate(${r2(mid.x)} ${r2(-mid.y)}) rotate(${r2(deg)})` },
          el("rect", { x: -7.2, y: -1.9, width: 14.4, height: 3.8, rx: 1.9, class: "jv-deck-pill" }),
          el("text", { x: 0, y: 1.0, "text-anchor": "middle", "font-size": 2.7, "font-weight": 700, class: "jv-deck-label", text: "FLYOVER" })));
        for (const e of [pts[0], pts[n - 1]]) gF.append(el("circle", { cx: r2(e[0]), cy: r2(-e[1]), r: 1.1, class: "jv-deck-cap" }));
        if (d.mvKeys.some((k) => highlight.has(k))) gF.append(el("path", { d: dPath(pts), stroke: "#ffd400", "stroke-width": 0.9, fill: "none" }));
      }
      root.append(gF);
    }

    // signal heads and labels
    const gL = el("g", { class: "jv-labels" });
    for (const a of arms) {
      if (isSignal && a.nEntry > 0 && atGrade.get(a.id).some(Boolean)) {
        const st = laneState.get(a.id);
        let state1 = "none";
        if (phase) state1 = st.includes("green") ? "green" : "red";
        const s = Math.max(a.stopDist + 6, a.kerbClear + 1.5);
        const off = a.kerbPlus + 2.6 + (a.freeLeft ? 2 : 0);
        const c = onArm(a, s, off);
        const g = el("g", { transform: `translate(${r2(c[0])} ${r2(-c[1])}) rotate(${r2(rotFor(-a.u[0], -a.u[1]))})` });
        g.append(el("rect", { x: -1.5, y: -4.2, width: 3, height: 8.4, rx: 1.1, class: "jv-head" }));
        [["red", -2.7], ["amber", 0], ["green", 2.7]].forEach(([colName, y]) => {
          const lit = state1 === colName;
          g.append(el("circle", { cx: 0, cy: y, r: 1.0, fill: SIGNAL[colName], "fill-opacity": lit ? 1 : 0.2 }));
        });
        gL.append(g);
      }
      // arm label chip
      const c = onArm(a, a.stopDist + vl(a) - 5, 0);
      const crowded = a.role === "service" || arms.some((x) => x.serviceOf === a.id);
      const name = crowded ? "" : (a.name || "").length > 24 ? a.name.slice(0, 23) + "…" : a.name || "";
      const wChip = Math.max(sizeFs * 2.4, name.length * sizeFs * 0.56 + 3);
      const hChip = name ? sizeFs * 2.5 : sizeFs * 1.7;
      gL.append(el("rect", { x: r2(c[0] - wChip / 2), y: r2(-c[1] - hChip / 2), width: r2(wChip), height: r2(hChip), rx: 1.2, class: "jv-chip" }));
      gL.append(el("text", { x: r2(c[0]), y: r2(-c[1] - (name ? hChip * 0.04 : -sizeFs * 0.36)), "text-anchor": "middle", "font-size": r2(sizeFs), "font-weight": 800, class: "jv-text", text: a.id }));
      if (name) gL.append(el("text", { x: r2(c[0]), y: r2(-c[1] + hChip * 0.33), "text-anchor": "middle", "font-size": r2(sizeFs * 0.62), class: "jv-text-muted", text: name }));
    }
    root.append(gL);

    // north arrow + scale bar + phase caption
    const gC = el("g", { class: "jv-chrome" });
    const nx = minX + 8, ny = -maxY + 10;
    gC.append(el("circle", { cx: nx, cy: ny, r: 5.2, class: "jv-chip" }),
      el("path", { d: `M${nx} ${ny - 4} L${nx + 2} ${ny + 2.4} L${nx} ${ny + 1.1} L${nx - 2} ${ny + 2.4} Z`, class: "jv-north" }),
      el("text", { x: nx, y: ny - 5.9, "text-anchor": "middle", "font-size": 3.2, "font-weight": 800, class: "jv-text", text: "N" }));
    const bx = minX + 5, by = -minY - 5;
    gC.append(el("rect", { x: bx - 1.6, y: by - 6.3, width: 24.5, height: 8.6, rx: 1.2, class: "jv-chip", opacity: 0.85 }),
      el("path", { d: `M${bx} ${by} L${bx} ${by - 1.6} L${bx + 20} ${by - 1.6} L${bx + 20} ${by}`, class: "jv-scale", fill: "none", "stroke-width": 0.5 }),
      el("path", { d: `M${bx + 10} ${by - 1.6} L${bx + 10} ${by}`, class: "jv-scale", "stroke-width": 0.4 }),
      el("text", { x: bx + 10, y: by - 2.7, "text-anchor": "middle", "font-size": 2.9, class: "jv-text-muted", text: "20 m" }));
    if (phase) {
      const label = `Phase ${state.phaseIndex + 1}/${control.phases.length}${phase.name ? ": " + phase.name : ""}`;
      const lw = Math.min(vbW - 24, label.length * 2.3 + 6);
      gC.append(el("rect", { x: r2((minX + maxX) / 2 - lw / 2), y: -maxY + 2.2, width: r2(lw), height: 6.4, rx: 3.2, class: "jv-chip" }),
        el("text", { x: r2((minX + maxX) / 2), y: -maxY + 6.6, "text-anchor": "middle", "font-size": 3.6, "font-weight": 700, class: "jv-text", text: label }));
    }
    if (results) {
      const txt = "Lane tint = level of service";
      const tw = txt.length * 1.75 + 4;
      gC.append(el("rect", { x: r2(maxX - tw - 2), y: r2(-minY - 8.6), width: r2(tw), height: 6.4, rx: 3.2, class: "jv-chip", opacity: 0.92 }),
        el("text", { x: r2(maxX - tw / 2 - 2), y: r2(-minY - 4.2), "text-anchor": "middle", "font-size": 3.1, class: "jv-text-muted", text: txt }));
    }
    root.append(gC);
  }

  draw();
  container.replaceChildren(svg);
  return {
    svg,
    geometry: () => geom,
    update(next = {}) { state = { ...state, ...next }; draw(); },
  };
}

export { ARM_LENGTH };
