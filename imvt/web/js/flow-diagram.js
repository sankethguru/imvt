// Engineering-style traffic flow diagram (SVG), in the manner of an Indian traffic-study sheet.
// layoutFlowDiagram() is pure (no DOM) and testable in Node; renderFlowDiagram() draws it with createElementNS.
import { losColor } from "./logic.js";
import { destinations } from "./destinations.js";

const DEFAULT_PCU = { two_wheeler: 0.5, auto: 1.2, car: 1.0, bus: 2.2, truck: 2.2, bicycle: 0.4 };
const DEFAULT_MIX = { two_wheeler: 0.55, car: 0.25, auto: 0.10, bus: 0.04, truck: 0.03, bicycle: 0.03 };

const W = 900, H = 900, CX = 450, CY = 400;
const R_ARM = 340;        // drawn arm length (px from centre)
const R_START = 160;      // ribbons start / box inner edge
const R_END = 146;        // ribbons end (arrow head follows)
const ARROW_L = 16;
const BOX_W = 44, BOX_H = 34;
const MAX_W = 28, MIN_W = 1.5;
const GREY = "#4a4f55";
const INK = "#111";
const RED = "#d12b2f";
const MAX_TARGET_GAP_DEG = 60; // parity with imvt/engine/geometry.py
const TURN_RANK = { left: 0, through: 1, right: 2, u_turn: 3 };
const TURN_OFFSET = { left: 90, through: 180, right: 270 };

const r1 = (n) => Math.round(n * 10) / 10;
const fmt = (n) => String(Math.round(n));

/** Mean PCU per vehicle: sum(mix x factor), same logic as Scenario.mean_pcu_per_vehicle. */
export function meanPcu(scenario) {
  const mix = scenario.vehicle_mix && Object.keys(scenario.vehicle_mix).length ? scenario.vehicle_mix : DEFAULT_MIX;
  const f = scenario.pcu_factors || {};
  let s = 0;
  for (const [k, v] of Object.entries(mix)) s += (Number(v) || 0) * (f[k] ?? DEFAULT_PCU[k] ?? 1);
  return s;
}

function angDiff(a, b) {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
}

function findDest(scenario, from, turn) {
  const cands = scenario.approaches.filter((a) => a.exit_lanes !== 0 && (turn === "u_turn" ? a.id === from.id : a.id !== from.id));
  if (turn === "u_turn") return cands[0]?.id ?? null;
  const target = (from.bearing_deg + TURN_OFFSET[turn]) % 360;
  let best = null, bd = Infinity;
  for (const a of cands) {
    const d = angDiff(a.bearing_deg, target);
    if (d < bd) { bd = d; best = a; }
  }
  return best && bd <= MAX_TARGET_GAP_DEG ? best.id : null;
}

function armVectors(a) {
  const b = (a.bearing_deg * Math.PI) / 180;
  // screen coords (y down): outward u, driver's-left-when-arriving l (left-hand traffic)
  return { ux: Math.sin(b), uy: -Math.cos(b), lx: Math.cos(b), ly: Math.sin(b) };
}

/** Centre offsets (from road axis) for ribbons stacked from the kerb inwards; compresses (overlaps) if they do not fit. */
function slotOffsets(widths, hw) {
  const n = widths.length;
  if (!n) return [];
  const edge = hw - 3;
  const o = [];
  let cur = edge;
  for (const w of widths) { o.push(cur - w / 2); cur -= w + 1.5; }
  const wl = widths[n - 1];
  if (n > 1 && o[n - 1] - wl / 2 < 2) {
    const first = o[0];
    const last = Math.min(first, Math.max(wl / 2 + 2, 4));
    for (let i = 0; i < n; i++) o[i] = first + ((last - first) * i) / (n - 1);
  }
  return o;
}

function bez(p0, p1, p2, p3, t) {
  const m = 1 - t;
  const x = m * m * m * p0[0] + 3 * m * m * t * p1[0] + 3 * m * t * t * p2[0] + t * t * t * p3[0];
  const y = m * m * m * p0[1] + 3 * m * m * t * p1[1] + 3 * m * t * t * p2[1] + t * t * t * p3[1];
  const dx = 3 * m * m * (p1[0] - p0[0]) + 6 * m * t * (p2[0] - p1[0]) + 3 * t * t * (p3[0] - p2[0]);
  const dy = 3 * m * m * (p1[1] - p0[1]) + 6 * m * t * (p2[1] - p1[1]) + 3 * t * t * (p3[1] - p2[1]);
  return { x, y, deg: (Math.atan2(dy, dx) * 180) / Math.PI };
}

function readable(deg) {
  let d = deg;
  while (d > 90) d -= 180;
  while (d <= -90) d += 180;
  return d;
}

function roadNames(scenario) {
  const seen = [];
  for (const a of scenario.approaches) {
    const n = (a.name || "").trim();
    if (n && !seen.includes(n)) seen.push(n);
  }
  return seen;
}

/** Pure layout: plain data for the sheet. */
export function layoutFlowDiagram(scenario, results = null, opts = {}) {
  const apps = scenario.approaches || [];
  const mp = meanPcu(scenario);
  const hw = apps.length >= 5 ? 44 : 54;
  const maxW = apps.length >= 5 ? 24 : MAX_W;
  const byId = new Map(apps.map((a) => [a.id, a]));
  const vec = new Map(apps.map((a) => [a.id, armVectors(a)]));
  const resMov = new Map((results?.movements || []).map((m) => [`${m.from_approach}|${m.turn}`, m]));
  const resApp = new Map((results?.approaches || []).map((a) => [a.approach, a]));
  const pos = (id, r, o, side) => {
    const v = vec.get(id);
    return [CX + v.ux * r + side * v.lx * o, CY + v.uy * r + side * v.ly * o];
  };

  // 1. movements
  const moves = [];
  for (const m of scenario.movements || []) {
    if (m.allowed === false) continue;
    const from = byId.get(m.from_approach);
    if (!from || from.exit_only || from.lanes === 0) continue;
    const rm = resMov.get(`${m.from_approach}|${m.turn}`);
    // one ribbon per destination road share (split carriageways / parallel roads); results' shares win when present
    let dests;
    if (rm?.split && Object.keys(rm.split).length > 1 && Object.keys(rm.split).every((k) => byId.has(k))) {
      dests = Object.entries(rm.split).map(([to, share]) => ({ to, share }));
    } else if (rm?.to_approach && byId.has(rm.to_approach)) dests = [{ to: rm.to_approach, share: 1 }];
    else dests = destinations(scenario, m.from_approach, m.turn);
    if (!dests.length) { const to = findDest(scenario, from, m.turn); if (!to) continue; dests = [{ to, share: 1 }]; }
    const veh0 = Math.max(0, Number(m.volume_vph) || 0);
    for (const { to, share } of dests) {
      const veh = veh0 * share;
      moves.push({ m, from, to, turn: m.turn, veh, pcu: veh * mp, rm, share });
    }
  }
  const maxPcu = Math.max(1, ...moves.map((x) => x.pcu));
  const baseWidth = (pcu) => (pcu <= 0 ? 0 : Math.min(maxW, Math.max(MIN_W, (maxW * pcu) / maxPcu)));
  const isFree = (x) => !!x.from.free_left && x.turn === "left";
  const widthOf = (x) => (isFree(x) ? Math.min(3, baseWidth(x.pcu)) : baseWidth(x.pcu));
  const drawn = moves.filter((x) => x.veh > 0);

  // 2. totals
  const inTot = new Map(apps.map((a) => [a.id, { pcu: 0, veh: 0 }]));
  const outTot = new Map(apps.map((a) => [a.id, { pcu: 0, veh: 0 }]));
  for (const x of moves) {
    inTot.get(x.from.id).pcu += x.pcu; inTot.get(x.from.id).veh += x.veh;
    outTot.get(x.to).pcu += x.pcu; outTot.get(x.to).veh += x.veh;
  }

  // 3. slots
  const inSlot = new Map(), outSlot = new Map();
  for (const a of apps) {
    const mine = drawn.filter((x) => x.from.id === a.id).sort((p, q) => TURN_RANK[p.turn] - TURN_RANK[q.turn]);
    const offs = slotOffsets(mine.map(widthOf), hw);
    mine.forEach((x, i) => inSlot.set(x, offs[i]));
    const into = drawn.filter((x) => x.to === a.id).sort((p, q) => {
      const rp = (((p.from.bearing_deg - a.bearing_deg) % 360) + 360) % 360;
      const rq = (((q.from.bearing_deg - a.bearing_deg) % 360) + 360) % 360;
      return rq - rp; // kerbside first (largest relative bearing)
    });
    const offs2 = slotOffsets(into.map(widthOf), hw);
    into.forEach((x, i) => outSlot.set(x, offs2[i]));
  }

  // 4. ribbons
  const ribbons = [];
  for (const x of drawn) {
    const w = widthOf(x);
    const fromV = vec.get(x.from.id), toV = vec.get(x.to);
    const freeLeft = isFree(x);
    const oi = inSlot.get(x);
    const oo = outSlot.get(x);
    const p0 = pos(x.from.id, R_START, oi, 1);
    const p3 = pos(x.to, R_END, oo, -1);
    const dist = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
    let c = x.turn === "u_turn" ? 70 : Math.max(24, dist * 0.45);
    if (freeLeft) c = dist * 0.58;
    const p1 = [p0[0] - fromV.ux * c, p0[1] - fromV.uy * c];
    const p2 = [p3[0] - toV.ux * c, p3[1] - toV.uy * c];
    const d = `M${r1(p0[0])} ${r1(p0[1])}C${r1(p1[0])} ${r1(p1[1])} ${r1(p2[0])} ${r1(p2[1])} ${r1(p3[0])} ${r1(p3[1])}`;
    const aw = Math.max(w / 2 + 3, 4);
    const tip = [p3[0] + toV.ux * ARROW_L, p3[1] + toV.uy * ARROW_L];
    const nx = -toV.uy, ny = toV.ux;
    const arrow = [
      [p3[0] + nx * aw, p3[1] + ny * aw], tip, [p3[0] - nx * aw, p3[1] - ny * aw],
    ].map((p) => `${r1(p[0])},${r1(p[1])}`).join(" ");
    const text = `${fmt(x.pcu)} (${fmt(x.veh)})`;
    const los = x.rm?.los || null;
    ribbons.push({
      key: `${x.from.id}|${x.turn}`, from: x.from.id, to: x.to, turn: x.turn,
      pcu: x.pcu, veh: x.veh, share: x.share ?? 1, width: r1(w), d, arrow, arrowFill: null,
      los, color: los ? losColor(los) : GREY,
      dashed: !!x.m.grade_separated, freeLeft,
      freeLabel: null,
      label: { x: 0, y: 0, rot: 0, text, w: Math.round(text.length * 5.3 + 8), h: 12, scale: 1 },
      _pts: [p0, p1, p2, p3],
    });
  }
  for (const r of ribbons) r.arrowFill = r.color;
  ribbons.sort((a, b) => b.width - a.width || b.pcu - a.pcu);

  // 5. arms, boxes, labels
  const sortedB = apps.map((a) => a.bearing_deg).sort((p, q) => p - q);
  let minGap = 180;
  for (let i = 0; i < sortedB.length; i++) {
    const g = i === sortedB.length - 1 ? sortedB[0] + 360 - sortedB[i] : sortedB[i + 1] - sortedB[i];
    if (g > 0.5) minGap = Math.min(minGap, g);
  }
  const rj = Math.min(3 * hw, Math.max(hw * 1.3, hw / Math.tan((minGap * Math.PI) / 360) + 8));
  const hullPts = [];
  for (const a of apps) {
    const v = vec.get(a.id);
    for (const sd of [1, -1]) hullPts.push([CX + v.ux * rj - sd * v.uy * hw, CY + v.uy * rj + sd * v.ux * hw]);
  }
  const junction = convexHull(hullPts).map((p) => [r1(p[0]), r1(p[1])]);
  const arms = [], boxes = [];
  for (const a of apps) {
    const v = vec.get(a.id);
    const inbound = !(a.exit_only || a.lanes === 0);
    const hasExit = a.exit_lanes !== 0;
    // road polygon (rectangle from centre to R_ARM)
    const nx = -v.uy, ny = v.ux;
    const pts = [
      [CX + nx * hw + v.ux * rj, CY + ny * hw + v.uy * rj], [CX + nx * hw + v.ux * R_ARM, CY + ny * hw + v.uy * R_ARM],
      [CX - nx * hw + v.ux * R_ARM, CY - ny * hw + v.uy * R_ARM], [CX - nx * hw + v.ux * rj, CY - ny * hw + v.uy * rj],
    ].map((p) => [r1(p[0]), r1(p[1])]);
    const centreLine = [pos(a.id, rj, 0, 1).map(r1), pos(a.id, R_ARM, 0, 1).map(r1)];
    let name = (a.name || a.id || "").trim() || a.id;
    if (name.length > 22) name = name.slice(0, 21) + "…";
    const nameLen = name.length * 7.6;
    const np = pos(a.id, R_ARM - 30 - nameLen / 2, 0, 1);
    const ang = (Math.atan2(v.uy, v.ux) * 180) / Math.PI;
    const tipR = R_ARM - 8;
    const base = pos(a.id, tipR - 14, 0, 1), tip = pos(a.id, tipR, 0, 1);
    const nameLabel = {
      x: r1(np[0]), y: r1(np[1]), rot: r1(readable(ang)), text: name,
      arrow: [[base[0] + nx * 5, base[1] + ny * 5], tip, [base[0] - nx * 5, base[1] - ny * 5]]
        .map((p) => `${r1(p[0])},${r1(p[1])}`).join(" "),
    };
    let box = null, exitBox = null, vc = null;
    if (inbound) {
      const c = pos(a.id, R_START + BOX_H / 2 + 1, hw / 2, 1);
      const t = inTot.get(a.id);
      box = { kind: "in", arm: a.id, x: r1(c[0] - BOX_W / 2), y: r1(c[1] - BOX_H / 2), w: BOX_W, h: BOX_H,
        cx: r1(c[0]), cy: r1(c[1]), pcu: t.pcu, veh: t.veh, line1: fmt(t.pcu), line2: `(${fmt(t.veh)})` };
      boxes.push(box);
      const ar = resApp.get(a.id);
      if (ar) {
        const lc = pos(a.id, 200, hw + 12, 1);
        const sx = v.lx > 0.3 ? 1 : v.lx < -0.3 ? -1 : 0;
        const sy = v.ly > 0.3 ? 1 : v.ly < -0.3 ? -1 : 0;
        // block 66x30, anchor so it sits outside the road
        const bw = 66, bh = 30;
        const cx = lc[0] + sx * bw / 2 * (sy === 0 ? 1 : 0.6), cy = lc[1] + sy * bh / 2;
        const vcv = Number(ar.v_c);
        vc = {
          arm: a.id, x: r1(cx), y: r1(cy), anchor: "middle", w: bw, h: bh,
          line1: `V/C = ${Number.isFinite(vcv) ? vcv.toFixed(2) : "n/a"}`, line2: `LOS = ${ar.los || "-"}`,
          vc: vcv, los: ar.los, color: losTextColour(ar.los),
        };
      }
    }
    if (hasExit) {
      const c = pos(a.id, R_END + ARROW_L + 6 + BOX_H / 2, hw / 2, -1);
      const t = outTot.get(a.id);
      exitBox = { kind: "out", arm: a.id, x: r1(c[0] - BOX_W / 2), y: r1(c[1] - BOX_H / 2), w: BOX_W, h: BOX_H,
        cx: r1(c[0]), cy: r1(c[1]), pcu: t.pcu, veh: t.veh, line1: fmt(t.pcu), line2: `(${fmt(t.veh)})` };
      boxes.push(exitBox);
    }
    arms.push({ id: a.id, name, bearing: a.bearing_deg, inbound, hasExit, road: pts, centreLine, nameLabel, box, exitBox, vc });
  }

  // 6. ribbon labels: near the approach, with a collision pass
  placeLabels(ribbons, boxes);
  for (const r of ribbons) {
    delete r._pts;
  }

  // 7. sheet furniture
  const names = roadNames(scenario);
  const title = opts.title ?? (names.length ? names.join(" x ") : (scenario.junction_name || "Junction"));
  const subtitle = opts.subtitle ?? `${(scenario.name || "").toUpperCase()}${scenario.name ? " - " : ""}TRAFFIC FLOW DIAGRAM`;
  const note = results?.engine === "analytic" ? "Analytic engine — planning-level estimate" : "";
  return {
    width: W, height: H, cx: CX, cy: CY, hw, rj, junction, arms, ribbons, boxes,
    title: { text: title, subtitle, note, x: W / 2, y: 838, size: Math.round(Math.min(24, 560 / (title.length * 0.58)) * 10) / 10 },
    legend: { x: 40, y: 780, line1: "857", line2: "(1351)", t1: "NO OF PCUs", t2: "NO OF VEHICLES" },
    losLegend: results ? [
      { label: "LOS A–B", color: losColor("A") }, { label: "LOS C–D", color: losColor("C") }, { label: "LOS E–F", color: losColor("F") },
    ] : null,
    north: { x: 850, y: 90 },
    hasResults: !!results,
  };
}

function losTextColour(los) {
  const c = String(los || "").toUpperCase();
  if ("AB".includes(c) && c) return "#1e8e5a";
  if ("CD".includes(c) && c) return "#b36b00";
  if ("EF".includes(c) && c) return RED;
  return GREY;
}

// ---------------------------------------------------------------- rendering
const NS = "http://www.w3.org/2000/svg";
function el(parent, name, attrs = {}, text = null) {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, String(v));
  if (text != null) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}
const FONT = "Helvetica, Arial, sans-serif";

export function renderFlowDiagram(container, scenario, results = null, { title, subtitle } = {}) {
  const L = layoutFlowDiagram(scenario, results, { title, subtitle });
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("xmlns", NS);
  svg.setAttribute("viewBox", `0 0 ${L.width} ${L.height}`);
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Traffic flow diagram: ${L.title.text}`);
  svg.setAttribute("style", "width:100%;height:auto;display:block;background:#fff;max-width:100%");
  el(svg, "rect", { x: 0, y: 0, width: L.width, height: L.height, fill: "#fff" });
  el(svg, "rect", { x: 10, y: 10, width: L.width - 20, height: L.height - 20, fill: "none", stroke: INK, "stroke-width": 1.2 });
  el(svg, "rect", { x: 14, y: 14, width: L.width - 28, height: L.height - 28, fill: "none", stroke: INK, "stroke-width": 0.4 });

  const pts = (p) => p.map((q) => q.join(",")).join(" ");
  const roads = el(svg, "g", { class: "roads" });
  const shapes = [L.junction, ...L.arms.map((a) => a.road)];
  for (const sh of shapes) el(roads, "polygon", { points: pts(sh), fill: "#000", stroke: INK, "stroke-width": 3, "stroke-linejoin": "round" });
  for (const sh of shapes) el(roads, "polygon", { points: pts(sh), fill: "#fff", stroke: "#fff", "stroke-width": 1, "stroke-linejoin": "round" });
  for (const a of L.arms) {
    el(roads, "line", { x1: a.centreLine[0][0], y1: a.centreLine[0][1], x2: a.centreLine[1][0], y2: a.centreLine[1][1],
      stroke: "#9aa0a6", "stroke-width": 0.8, "stroke-dasharray": "8 6" });
  }

  const rg = el(svg, "g", { class: "ribbons" });
  for (const r of L.ribbons) {
    const g = el(rg, "g", { "data-key": r.key, "data-to": r.to });
    el(g, "path", { d: r.d, fill: "none", stroke: "#fff", "stroke-width": r.width + 2, "stroke-linecap": "butt" });
    el(g, "path", { d: r.d, fill: "none", stroke: r.color, "stroke-width": r.width, "stroke-opacity": 0.88,
      "stroke-dasharray": r.dashed ? "9 5" : null, "stroke-linecap": "butt" });
    el(g, "polygon", { points: r.arrow, fill: r.arrowFill, "fill-opacity": 0.88, stroke: "#fff", "stroke-width": 1 });
  }
  const lg = el(svg, "g", { class: "ribbon-labels" });
  for (const r of L.ribbons) {
    const sc = r.label.scale || 1;
    const g = el(lg, "g", { transform: `translate(${r.label.x} ${r.label.y}) rotate(${r.label.rot}) scale(${sc})` });
    el(g, "rect", { x: -r.label.w / 2, y: -r.label.h / 2, width: r.label.w, height: r.label.h, fill: "#fff", stroke: INK, "stroke-width": 0.6 });
    el(g, "text", { x: 0, y: 3.4, "text-anchor": "middle", "font-size": 9.5, "font-family": FONT, fill: INK }, r.label.text);
    if (r.freeLabel) {
      const t = el(lg, "text", { x: r.freeLabel.x, y: r.freeLabel.y, "text-anchor": "middle", "font-size": 9, "font-style": "italic", "font-family": FONT, fill: INK }, r.freeLabel.text);
      t.setAttribute("paint-order", "stroke"); t.setAttribute("stroke", "#fff"); t.setAttribute("stroke-width", "3");
    }
  }

  const bg = el(svg, "g", { class: "boxes" });
  for (const b of L.boxes) {
    const isIn = b.kind === "in";
    el(bg, "rect", { x: b.x, y: b.y, width: b.w, height: b.h, fill: "#fff", stroke: INK, "stroke-width": isIn ? 1.4 : 0.8,
      "stroke-dasharray": isIn ? null : "3 2" });
    el(bg, "text", { x: b.cx, y: b.cy - 2, "text-anchor": "middle", "font-size": 13, "font-weight": isIn ? 700 : 400, "font-family": FONT, fill: INK }, b.line1);
    el(bg, "text", { x: b.cx, y: b.cy + 12, "text-anchor": "middle", "font-size": 10.5, "font-family": FONT, fill: INK }, b.line2);
  }

  const vg = el(svg, "g", { class: "vc-labels" });
  for (const a of L.arms) {
    if (!a.vc) continue;
    el(vg, "text", { x: a.vc.x, y: a.vc.y - 2, "text-anchor": a.vc.anchor, "font-size": 12.5, "font-weight": 700, "font-family": FONT, fill: a.vc.color }, a.vc.line1);
    el(vg, "text", { x: a.vc.x, y: a.vc.y + 12, "text-anchor": a.vc.anchor, "font-size": 12.5, "font-weight": 700, "font-family": FONT, fill: a.vc.color }, a.vc.line2);
  }

  const ng = el(svg, "g", { class: "arm-names" });
  for (const a of L.arms) {
    const n = a.nameLabel;
    const t = el(ng, "text", { x: n.x, y: n.y, transform: `rotate(${n.rot} ${n.x} ${n.y})`, "text-anchor": "middle",
      "dominant-baseline": "central", "font-size": 13, "font-weight": 700, "font-family": FONT, fill: INK }, n.text);
    t.setAttribute("paint-order", "stroke");
    t.setAttribute("stroke", "#fff");
    t.setAttribute("stroke-width", "4");
    el(ng, "polygon", { points: n.arrow, fill: INK });
  }

  // title block
  const tg = el(svg, "g", { class: "title" });
  el(tg, "text", { x: L.title.x, y: L.title.y, "text-anchor": "middle", "font-size": L.title.size, "font-weight": 700, "font-family": FONT, fill: RED }, L.title.text);
  el(tg, "text", { x: L.title.x, y: L.title.y + 24, "text-anchor": "middle", "font-size": 14, "font-weight": 700, "font-family": FONT, fill: RED }, L.title.subtitle);
  if (L.title.note) el(tg, "text", { x: L.title.x, y: L.title.y + 42, "text-anchor": "middle", "font-size": 10.5, "font-family": FONT, fill: "#666" }, L.title.note);

  // legend
  const lgd = L.legend;
  const lgg = el(svg, "g", { class: "legend" });
  el(lgg, "rect", { x: lgd.x, y: lgd.y, width: BOX_W, height: BOX_H, fill: "#fff", stroke: INK, "stroke-width": 1.4 });
  el(lgg, "text", { x: lgd.x + BOX_W / 2, y: lgd.y + 15, "text-anchor": "middle", "font-size": 13, "font-weight": 700, "font-family": FONT, fill: INK }, lgd.line1);
  el(lgg, "text", { x: lgd.x + BOX_W / 2, y: lgd.y + 29, "text-anchor": "middle", "font-size": 10.5, "font-family": FONT, fill: INK }, lgd.line2);
  el(lgg, "text", { x: lgd.x + BOX_W + 10, y: lgd.y + 14, "font-size": 11, "font-family": FONT, fill: INK }, `${lgd.line1} ${lgd.t1}`);
  el(lgg, "text", { x: lgd.x + BOX_W + 10, y: lgd.y + 29, "font-size": 11, "font-family": FONT, fill: INK }, `${lgd.line2} ${lgd.t2}`);
  if (L.losLegend) {
    L.losLegend.forEach((s, i) => {
      const y = lgd.y + i * 14 - 4;
      el(lgg, "rect", { x: 700, y, width: 26, height: 7, fill: s.color });
      el(lgg, "text", { x: 734, y: y + 7, "font-size": 10.5, "font-family": FONT, fill: INK }, s.label);
    });
    el(lgg, "text", { x: 700, y: lgd.y + 3 * 14 - 4 + 7, "font-size": 9.5, "font-family": FONT, fill: "#666" }, "Ribbon width ∝ PCU");
  } else {
    el(lgg, "text", { x: 700, y: lgd.y + 8, "font-size": 9.5, "font-family": FONT, fill: "#666" }, "Ribbon width ∝ PCU");
  }

  // north arrow
  const ng2 = el(svg, "g", { class: "north", transform: `translate(${L.north.x} ${L.north.y})` });
  el(ng2, "circle", { r: 20, fill: "none", stroke: INK, "stroke-width": 0.8 });
  el(ng2, "polygon", { points: "0,-18 7,8 0,3 -7,8", fill: INK });
  el(ng2, "text", { x: 0, y: -26, "text-anchor": "middle", "font-size": 12, "font-weight": 700, "font-family": FONT, fill: INK }, "N");

  container.replaceChildren(svg);

  const toSVGString = () => {
    const clone = svg.cloneNode(true);
    clone.setAttribute("width", String(L.width));
    clone.setAttribute("height", String(L.height));
    clone.setAttribute("style", "background:#fff");
    return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}`;
  };
  const toPNGBlob = (scale = 2) => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([toSVGString()], { type: "image/svg+xml;charset=utf-8" }));
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = Math.round(L.width * scale); c.height = Math.round(L.height * scale);
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG export failed"))), "image/png");
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("SVG image load failed")); };
    img.src = url;
  });
  return { svg, toSVGString, toPNGBlob, layout: L };
}

function convexHull(points) {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 1e-9) lo.pop(); lo.push(q); }
  for (const q of [...p].reverse()) { while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 1e-9) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

function labelBox(l) {
  const a = (l.rot * Math.PI) / 180;
  const w = l.w * l.scale, h = l.h * l.scale;
  const hx = Math.abs(Math.cos(a)) * w / 2 + Math.abs(Math.sin(a)) * h / 2;
  const hy = Math.abs(Math.sin(a)) * w / 2 + Math.abs(Math.cos(a)) * h / 2;
  return { x0: l.x - hx - 1, x1: l.x + hx + 1, y0: l.y - hy - 1, y1: l.y + hy + 1 };
}
const overlap = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

/** Place each ribbon's value label just after the approach box, nudging along the ribbon until clear. */
function placeLabels(ribbons, boxes) {
  const obstacles = boxes.map((b) => ({ x0: b.x, x1: b.x + b.w, y0: b.y, y1: b.y + b.h }));
  const placed = [];
  const order = [...ribbons].sort((a, b) => b.width - a.width);
  const dists = [38, 62, 86, 110, 134, 158, 182, 206, 230];
  for (const r of order) {
    const [p0, p1, p2, p3] = r._pts;
    // approximate arclength table
    const N = 60, tab = [0];
    let prev = p0;
    for (let i = 1; i <= N; i++) {
      const q = bez(p0, p1, p2, p3, i / N);
      tab.push(tab[i - 1] + Math.hypot(q.x - prev[0], q.y - prev[1]));
      prev = [q.x, q.y];
    }
    const total = tab[N];
    const at = (d) => {
      const dd = Math.min(d, total * 0.8);
      let i = 1;
      while (i < N && tab[i] < dd) i++;
      const f = (dd - tab[i - 1]) / Math.max(1e-6, tab[i] - tab[i - 1]);
      const q = bez(p0, p1, p2, p3, (i - 1 + f) / N);
      return q;
    };
    let best = null, bestHits = Infinity;
    for (const scale of [1, 0.85]) {
      for (const d of dists) {
        const q = at(d);
        const l = { ...r.label, x: r1(q.x), y: r1(q.y), rot: r1(readable(q.deg)), scale };
        const bb = labelBox(l);
        let hits = 0;
        for (const o of obstacles) if (overlap(bb, o)) hits += 2;
        for (const o of placed) if (overlap(bb, o)) hits += 1;
        if (hits < bestHits) { bestHits = hits; best = { l, bb }; }
        if (hits === 0) break;
      }
      if (bestHits === 0) break;
    }
    r.label = best.l;
    placed.push(best.bb);
    if (r.freeLeft) {
      const q = at(total * 0.5);
      const dx = q.x - CX, dy = q.y - CY, n = Math.hypot(dx, dy) || 1;
      r.freeLabel = { x: r1(q.x + (dx / n) * 16), y: r1(q.y + (dy / n) * 16), text: "free left" };
    }
  }
}
