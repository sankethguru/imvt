// Road levels on the template editor's map (v0.17): flyover decks, underpass tints and ramp gradients over the simulation's road drawing, as Leaflet
// polylines on their own pane (above the ground vehicles' canvas, below the flyover vehicles' canvas "imvt-sim-fly"). The look follows Draw roads
// (roadnet-editor/index.js): a flyover is a shadowed, lighter deck; a ramp fades between the colours of its two levels.
import { roadBodies, frameOf } from "./pen-junction.js";
import { toLatLon } from "./geo.js";
import { armLevels, topLevel, junctionLevel, LEVEL_COL, levelColour } from "./road-levels.js";
import { buildGeometry } from "./geom.js";
import { gradeSepSpines } from "./deck.js";

export const DECK_PANE = "imvt-deck";
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Sub-polyline between fractions a and b (0..1) of the arc length. */
export function sliceLine(pts, a, b) {
  const total = pts.slice(1).reduce((s, p, i) => s + dist(p, pts[i]), 0);
  const [s0, s1] = [a * total, b * total], out = [];
  let acc = 0;
  const at = (i, t) => [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t];
  for (let i = 0; i + 1 < pts.length; i++) {
    const l = dist(pts[i], pts[i + 1]), lo = acc, hi = acc + l;
    if (hi >= s0 && lo <= s1 && l > 0) {
      const t0 = clamp((s0 - lo) / l, 0, 1), t1 = clamp((s1 - lo) / l, 0, 1);
      if (!out.length) out.push(at(i, t0));
      out.push(at(i, t1));
    }
    acc = hi;
  }
  return out;
}

export function createLevelLayer(L, map) {
  if (!map.getPane(DECK_PANE)) { const p = map.createPane(DECK_PANE); p.style.zIndex = 432; p.style.pointerEvents = "none"; }
  const group = L.layerGroup().addTo(map);
  let net = null;
  const mpp = () => { const c = map.getSize(); return Math.max(0.01, map.distance(map.containerPointToLatLng([c.x / 2, c.y / 2]), map.containerPointToLatLng([c.x / 2 + 1, c.y / 2]))); };

  /** v0.17.2: the through lanes of a road set to Flyover / Underpass at its junction: a raised deck from that road across the junction box to the road the through traffic leaves by. */
  function drawGradeSep(k) {
    for (const j of net.junctions) {
      const sc = j.scenario;
      if (!sc || j.kind === "road" || !Number.isFinite(sc.lat) || !Number.isFinite(sc.lon) || !(sc.approaches || []).some((a) => a.grade_sep && a.grade_sep !== "none")) continue;
      let g; try { g = buildGeometry(sc); } catch { continue; }
      const o = { lat: sc.lat, lon: sc.lon };
      const ll = (pts) => pts.map((p) => { const q = toLatLon(o, p[0], p[1]); return [q.lat, q.lon]; });
      const line = (pts, opt) => L.polyline(ll(pts), { pane: DECK_PANE, interactive: false, lineCap: "butt", lineJoin: "round", ...opt }).addTo(group);
      for (const d of gradeSepSpines(g, "flyover")) {
        const width = clamp((2 * d.half) / k, 5, 90), cls = `imvt-lv imvt-lv-flyover imvt-gs imvt-gs-${d.from}-${d.to}`;
        line(d.spine, { color: "#000", opacity: 0.28, weight: width + 10, className: `${cls} imvt-lv-shadow` });
        line(d.spine, { color: "#43535b", opacity: 1, weight: width + 4, className: `${cls} imvt-lv-edge` });
        line(d.spine, { color: "#b9c5cb", opacity: 0.96, weight: width, className: `${cls} imvt-lv-deck` });
        line(d.spine, { color: "#fff", opacity: 0.85, weight: 1.5, dashArray: "8 8", className: `${cls} imvt-lv-mark` });
      }
      for (const d of gradeSepSpines(g, "underpass")) {
        const width = clamp((2 * d.half) / k, 5, 90), cls = `imvt-lv imvt-lv-underpass imvt-gs imvt-gs-${d.from}-${d.to}`;
        line(d.spine, { color: "#cfd8dc", opacity: 0.9, weight: width + 3, dashArray: "6 5", className: `${cls} imvt-lv-edge` });
        line(d.spine, { color: LEVEL_COL.underpass, opacity: 0.5, weight: width, className: `${cls} imvt-lv-deck` });
      }
    }
  }

  function draw() {
    group.clearLayers();
    if (!net || !net.junctions.length) return;
    const o = frameOf(net), k = mpp();
    drawGradeSep(k);
    const whole = new Set(net.junctions.filter((j) => junctionLevel(j.scenario) !== "ground").map((j) => j.id));
    for (const b of roadBodies(net, o)) {
      if (b.def.role === "service" || topLevel(b.def) === "ground") continue;
      const lv = armLevels(b.def), ramp = lv.from !== lv.to;
      if (!ramp && whole.has(b.junction)) continue;   // v0.18: a junction / road that sits on one level is drawn as a real road by the simulation layer (lanes, dividers, arrows)
      const width = clamp(((b.def.lanes + b.def.exit_lanes) * (b.def.lane_width_m || 3.5) + (b.def.median_m || 0)) / k, 5, 90);
      const ll = (pts) => pts.map((p) => { const q = toLatLon(o, p[0], p[1]); return [q.lat, q.lon]; });
      const line = (pts, opt) => L.polyline(ll(pts), { pane: DECK_PANE, interactive: false, lineCap: "butt", lineJoin: "round", ...opt }).addTo(group);
      const cls = `imvt-lv imvt-lv-${ramp ? "ramp" : lv.from}`;
      const over = topLevel(b.def) === "flyover" || topLevel(b.def) === "flyover2";
      if (over) line(b.line, { color: "#000", opacity: 0.28, weight: width + 10, className: `${cls} imvt-lv-shadow` });
      if (!ramp && (lv.from === "flyover" || lv.from === "flyover2")) {
        line(b.line, { color: "#43535b", opacity: 1, weight: width + 4, className: `${cls} imvt-lv-edge` });
        line(b.line, { color: "#b9c5cb", opacity: 0.96, weight: width, className: `${cls} imvt-lv-deck` });
        line(b.line, { color: "#fff", opacity: 0.85, weight: 1.5, dashArray: "8 8", className: `${cls} imvt-lv-mark` });
      } else if (!ramp) {
        line(b.line, { color: "#cfd8dc", opacity: 0.9, weight: width + 3, dashArray: "6 5", className: `${cls} imvt-lv-edge` });
        line(b.line, { color: LEVEL_COL.underpass, opacity: 0.5, weight: width, className: `${cls} imvt-lv-deck` });
      } else {
        line(b.line, { color: "#43535b", opacity: 0.4, weight: width + 4, className: `${cls} imvt-lv-edge` });   // v0.18: see-through, so the road's own lanes and markings show
        const n = 10;
        for (let i = 0; i < n; i++) line(sliceLine(b.line, i / n, (i + 1) / n), { color: levelColour(lv.from, lv.to, (i + 0.5) / n), opacity: 0.6, weight: width, className: `${cls} imvt-lv-grad` });
      }
    }
  }
  map.on("zoomend viewreset", draw);
  return {
    setNetwork(n) { net = n; draw(); },
    redraw: draw,
    destroy() { map.off("zoomend viewreset", draw); map.removeLayer(group); },
  };
}
