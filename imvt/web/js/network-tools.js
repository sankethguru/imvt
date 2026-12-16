// Network overlay and tools on the map (v0.8): junction rings and chips, link markers (with green-wave chevrons), the "Add junction"
// tool (click the map) and the "Connect" tool (drag from one junction's road end to another's, or tap one then the other).
// Pure Leaflet; all the decisions (what a link does to the arms, refusals) live in network-edit.js and the host callbacks.
import { armEnd, linkLength, routeLinks, centreOffset, linkOfArm } from "./network-edit.js";
import { bearingOfXY, toLatLon } from "./geo.js";
import * as PR from "./pen-road.js";

const RING_M = 34;
const SNAP_PX = 40;

/**
 * createNetworkTools(L, map, host) -> { setNetwork(net, activeId), setMode(mode), getMode(), destroy() }
 * host: { getNetwork(), getActive(), onSelect(id), onPlace(latlng, { blank, find }), onConnect(a, b), onDraw(points, { endM, centreM }), onMode(mode), toast(msg) }
 * mode: null | "add" | "connect" | "pen" (v0.15.2: Draw road, see pen-road.js)
 */
export function createNetworkTools(L, map, host) {
  const container = map.getContainer();
  const paneName = "imvt-net";
  const pane = map.getPane(paneName) || map.createPane(paneName);
  pane.style.zIndex = 640; pane.style.pointerEvents = "none";
  const group = L.layerGroup().addTo(map);
  const handles = L.layerGroup().addTo(map);
  let net = null, active = null, mode = null, firstTap = null, ghost = null, popup = null, drag = null;
  let endMarkers = [];   // { marker, key, jid, arm, linked }
  let pen = null;        // the road being drawn: { start: target, pts: [{lat, lon}] }
  let penT = [], penMarks = new Map(), penHot = null, penLine = null, penCursor = null;
  const penLayer = L.layerGroup().addTo(map);
  let dblZoomWas = false;

  const ll = (o) => [o.lat, o.lon];
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function draw() {
    group.clearLayers();
    clearHandles();
    if (!net) return;
    const multi = net.junctions.length > 1;
    const onRoute = new Set(routeLinks(net));
    if (multi) {
      for (const j of net.junctions) {
        const sc = j.scenario;
        if (!Number.isFinite(sc.lat)) continue;
        const isActive = j.id === active;
        if (!isActive) group.addLayer(L.circle([sc.lat, sc.lon], {
          radius: RING_M, pane: paneName, interactive: false, className: `net-ring${isActive ? " active" : ""}`,
          color: isActive ? "#2f81f7" : "#8fa2ab", weight: isActive ? 3 : 1.5, dashArray: isActive ? null : "5 6", opacity: isActive ? 0.95 : 0.8,
          fillColor: "#2f81f7", fillOpacity: isActive ? 0.07 : 0.02,
        }));
        const chip = L.marker([sc.lat, sc.lon], {
          keyboard: true, title: `Edit ${j.id}${sc.junction_name ? ` (${sc.junction_name})` : ""}`, pane: paneName, zIndexOffset: isActive ? 500 : 0,
          icon: L.divIcon({ className: "net-chip-wrap", iconSize: [0, 0],
            html: `<button type="button" class="net-chip${isActive ? " active" : ""}" data-jid="${esc(j.id)}" aria-label="Select junction ${esc(j.id)}">${esc(j.id)}</button>` }),
        });
        chip.on("click", (e) => { L.DomEvent.stopPropagation(e); if (!mode || mode === "connect") host.onSelect(j.id); });
        group.addLayer(chip);
        const el = () => chip.getElement() && chip.getElement().firstElementChild;
        chip.on("add", () => { const b = el(); if (b) b.style.pointerEvents = "auto"; });
      }
    }
    for (const l of net.links || []) {
      const ja = net.junctions.find((j) => j.id === l.a.junction), jb = net.junctions.find((j) => j.id === l.b.junction);
      if (!ja || !jb) continue;
      const ea = armEnd(ja.scenario, l.a.arm), eb = armEnd(jb.scenario, l.b.arm);
      if (!ea || !eb) continue;
      const mid = [(ea.lat + eb.lat) / 2, (ea.lon + eb.lon) / 2];
      const o = centreOffset(net, l.a.junction, l.b.junction) || [0, 1];
      const brg = bearingOfXY(o[0], o[1]);
      const gw = onRoute.has(l.id);
      const len = Math.round(linkLength(net, l));
      group.addLayer(L.marker(mid, {
        interactive: false, keyboard: false, pane: paneName,
        icon: L.divIcon({ className: "net-link-wrap", iconSize: [0, 0],
          html: `<span class="net-link${gw ? " gw" : ""}" data-link="${esc(l.id)}" title="Link ${esc(l.id)}: ${len} m">`
            + (gw ? `<i class="gw-chev" style="--brg:${(brg - 90).toFixed(0)}deg" aria-hidden="true"><b></b><b></b><b></b></i>` : "")
            + `<span class="net-link-label">${esc(l.id)} · ${len} m</span></span>` }),
      }));
    }
    if (mode === "connect") drawHandles();
    else if (mode === "pen") drawPenHandles();
  }

  function clearHandles() { handles.clearLayers(); endMarkers = []; }

  /** Arm-end handles (Connect tool): every road end of every junction. */
  function drawHandles() {
    for (const j of net.junctions) {
      const sc = j.scenario;
      for (const a of sc.approaches) {
        if (a.role === "service") continue;
        const end = armEnd(sc, a.id);
        if (!end) continue;
        const linked = !!linkOfArm(net, j.id, a.id);
        const key = `${j.id}:${a.id}`;
        const m = L.marker([end.lat, end.lon], {
          draggable: !linked, keyboard: !linked, autoPan: false, zIndexOffset: 800, pane: paneName,
          title: linked ? `${key} is already linked` : `Drag ${key} onto another junction's road end`,
          icon: L.divIcon({ className: "ime-end-wrap", iconSize: [32, 32], iconAnchor: [16, 16],
            html: `<div class="net-end${linked ? " linked" : ""}" data-end="${esc(key)}"><span>${esc(a.id)}</span></div>` }),
        });
        const rec = { marker: m, key, jid: j.id, arm: a.id, linked, home: [end.lat, end.lon] };
        endMarkers.push(rec);
        wireEnd(rec);
        handles.addLayer(m);
        m.on("add", () => { const e = m.getElement(); if (e) e.style.pointerEvents = "auto"; });
      }
    }
  }

  const nearest = (latlng, except) => {
    const p = map.latLngToContainerPoint(latlng);
    let best = null, bd = SNAP_PX;
    for (const r of endMarkers) {
      if (r === except) continue;
      const d = p.distanceTo(map.latLngToContainerPoint(r.marker.getLatLng()));
      if (d < bd) { bd = d; best = r; }
    }
    return best;
  };
  const mark = (rec, on) => { const e = rec && rec.marker.getElement(); if (e && e.firstElementChild) e.firstElementChild.classList.toggle("snap", on); };

  function wireEnd(rec) {
    const { marker } = rec;
    marker.on("click", (e) => {
      L.DomEvent.stopPropagation(e);
      if (drag) return;
      tap(rec);
    });
    marker.on("dragstart", () => {
      drag = { rec, line: L.polyline([rec.home, rec.home], { pane: paneName, interactive: false, color: "#2f81f7", weight: 4, dashArray: "8 8" }).addTo(handles), target: null };
      firstTap = null; markFirst();
    });
    marker.on("drag", () => {
      if (!drag) return;
      const t = nearest(marker.getLatLng(), rec);
      if (drag.target !== t) { mark(drag.target, false); mark(t, true); drag.target = t; }
      drag.line.setLatLngs([rec.home, t ? t.marker.getLatLng() : marker.getLatLng()]);
    });
    marker.on("dragend", () => {
      const d = drag; drag = null;
      if (!d) return;
      mark(d.target, false);
      handles.removeLayer(d.line);
      marker.setLatLng(rec.home);
      if (d.target) host.onConnect({ junction: rec.jid, arm: rec.arm }, { junction: d.target.jid, arm: d.target.arm });
      else host.toast("Drop it on another junction's road end to link them.");
    });
  }

  /** Tap-tap alternative (phones): tap one road end, then another junction's. */
  function tap(rec) {
    if (rec.linked && !firstTap) { host.toast(`${rec.key} is already linked.`); return; }
    if (!firstTap) { firstTap = rec; markFirst(); host.toast(`${rec.key} selected. Now tap a road end of another junction.`); return; }
    const a = firstTap; firstTap = null; markFirst();
    if (a === rec) return;
    host.onConnect({ junction: a.jid, arm: a.arm }, { junction: rec.jid, arm: rec.arm });
  }
  function markFirst() { for (const r of endMarkers) { const e = r.marker.getElement(); if (e && e.firstElementChild) e.firstElementChild.classList.toggle("first", r === firstTap); } }

  /* ---------- Add junction: click the map ---------- */
  function onClickCapture(e) {
    if (mode !== "add") return;
    if (e.target.closest(".leaflet-control, .toasts, .ime-toolbar, .ime-card, .leaflet-popup")) return;
    e.stopImmediatePropagation(); e.preventDefault();
    const at = map.mouseEventToLatLng(e);
    openPlaceMenu(at);
  }
  container.addEventListener("click", onClickCapture, true);

  function openPlaceMenu(at) {
    closePopup();
    const box = document.createElement("div");
    box.className = "net-place";
    const mk = (label, cls, fn) => { const b = document.createElement("button"); b.type = "button"; b.textContent = label; if (cls) b.className = cls; b.addEventListener("click", () => { closePopup(); fn(); }); return b; };
    const title = document.createElement("strong"); title.textContent = "Add a junction here";
    box.append(title,
      mk("Find junction here", "primary", () => host.onPlace(at, { find: true })),
      mk("Blank 4-arm junction", "", () => host.onPlace(at, { blank: 4 })),
      mk("Blank 3-arm junction", "", () => host.onPlace(at, { blank: 3 })),
      mk("Cancel", "ghost", () => {}));
    popup = L.popup({ closeButton: false, className: "net-place-pop", offset: [0, -4], autoPan: true, autoPanPaddingTopLeft: [100, 80] }).setLatLng(at).setContent(box).openOn(map);
  }
  function closePopup() { if (popup) { map.closePopup(popup); popup = null; } }

  function onMove(e) {
    if (mode !== "add") return;
    if (!ghost) ghost = L.circle(e.latlng, { radius: RING_M, pane: paneName, interactive: false, color: "#2f81f7", weight: 2, dashArray: "6 6", fillOpacity: 0.05 });
    ghost.setLatLng(e.latlng);
    if (!map.hasLayer(ghost)) ghost.addTo(map);
  }
  map.on("mousemove", onMove);


  /* ---------- Draw road (v0.15.2): pen tool ---------- */
  const mPerPx = () => { const c = map.getSize(); return map.distance(map.containerPointToLatLng([c.x / 2, c.y / 2]), map.containerPointToLatLng([c.x / 2 + 1, c.y / 2])); };
  const snapOpts = () => { const r = Math.max(4, 20 * mPerPx()); return { endM: r, centreM: r }; };

  /** Snap indicators: a ring on every free road end, a dot on every junction centre (linked ends are greyed). */
  function drawPenHandles() {
    penMarks = new Map();
    penT = net ? PR.penTargets(net) : [];
    for (const t of penT) {
      const key = t.kind === "end" ? `${t.junction}:${t.arm}` : t.junction;
      const cls = t.kind === "end" ? `net-pen-end${t.linked ? " linked" : ""}` : "net-pen-centre";
      const m = L.marker([t.lat, t.lon], {
        interactive: false, keyboard: false, pane: paneName, zIndexOffset: 700,
        icon: L.divIcon({ className: "net-pen-wrap", iconSize: [0, 0], html: `<i class="${cls}" data-pen="${esc(t.kind)}:${esc(key)}"></i>` }),
      });
      handles.addLayer(m);
      penMarks.set(`${t.kind}:${key}`, m);
    }
  }
  const penEl = (t) => { const m = t && penMarks.get(`${t.kind}:${t.kind === "end" ? `${t.junction}:${t.arm}` : t.junction}`); return m && m.getElement() && m.getElement().firstElementChild; };
  function penHighlight(t) {
    if (penHot === t || (penHot && t && penHot.kind === t.kind && penHot.junction === t.junction && penHot.arm === t.arm)) return;
    const a = penEl(penHot); if (a) a.classList.remove("snap");
    penHot = t;
    const b = penEl(t); if (b) b.classList.add("snap");
  }
  const penStartKey = () => (pen && pen.start.kind === "end" ? `${pen.start.junction}:${pen.start.arm}` : null);
  /** The snap target a pointer at `at` would pick: the start (road end or centre) before drawing, a free road end of another road after. */
  function penCandidate(at) {
    const o = snapOpts();
    if (!pen) return PR.findSnap(penT, at.lat, at.lng, o);
    return PR.findSnap(penT, at.lat, at.lng, { ...o, kinds: ["end"], skipLinked: true, except: penStartKey() ? [penStartKey()] : [] });
  }
  function penPreview(cursor) {
    if (!pen) { if (penLine) { penLayer.removeLayer(penLine); penLine = null; } return; }
    const pts = pen.pts.map((p) => [p.lat, p.lon]);
    if (cursor) pts.push(cursor);
    if (!penLine) { penLine = L.polyline(pts, { pane: paneName, interactive: false, color: "#2f81f7", weight: 5, opacity: 0.95, dashArray: "9 7", className: "net-pen-line" }); penLayer.addLayer(penLine); }
    else penLine.setLatLngs(pts);
  }
  function penReset() { pen = null; penPreview(null); penLayer.clearLayers(); penLine = null; penHighlight(null); }

  function penFinish() {
    if (!pen) return;
    const pts = PR.dedupeLatLons(pen.pts);
    if (pts.length < 2) { host.toast("Click at least one more point, then double-click to finish."); return; }
    const o = snapOpts();
    penReset();
    host.onDraw(pts, o);
  }
  function penCancel() { if (!pen) return false; penReset(); host.toast("Road cancelled."); return true; }

  function onPenClick(e) {
    if (mode !== "pen") return;
    if (e.target.closest(".leaflet-control, .toasts, .ime-toolbar, .ime-card, .leaflet-popup")) return;
    e.stopImmediatePropagation(); e.preventDefault();
    if (e.detail > 1 && pen) return;   // the second click of a double-click: the dblclick that follows finishes
    const at = map.mouseEventToLatLng(e);
    if (!net) return;
    const hit = penCandidate(at);
    if (!pen) {
      if (!hit) { host.toast(PR.START_MSG); return; }
      if (hit.kind === "end" && hit.linked) { host.toast(`${hit.junction}:${hit.arm} is already linked: start from a free road end.`); return; }
      pen = { start: hit, pts: [{ lat: hit.lat, lon: hit.lon }] };
      host.toast(hit.kind === "end" ? `Extending ${hit.junction}:${hit.arm}. Click to add points; double-click or Enter to finish, Esc to cancel.` : `New road from ${hit.junction}. Click to add points; double-click or Enter to finish, Esc to cancel.`);
      penPreview([at.lat, at.lng]);
      return;
    }
    const p = hit ? { lat: hit.lat, lon: hit.lon } : { lat: at.lat, lon: at.lng };
    const last = pen.pts[pen.pts.length - 1];
    if (map.distance([last.lat, last.lon], [p.lat, p.lon]) < PR.MIN_NEW_POINT_GAP_M) return;
    pen.pts.push(p);
    penPreview([at.lat, at.lng]);
    if (hit) penFinish();   // landing on another road end finishes (and links) the road
  }
  function onPenDbl(e) {
    if (mode !== "pen") return;
    if (e.target.closest(".leaflet-control, .toasts, .ime-toolbar, .ime-card, .leaflet-popup")) return;
    e.stopImmediatePropagation(); e.preventDefault();
    penFinish();
  }
  function onPenMove(e) {
    if (mode !== "pen") return;
    const hit = penCandidate(e.latlng);
    penHighlight(hit);
    if (pen) penPreview(hit ? [hit.lat, hit.lon] : [e.latlng.lat, e.latlng.lng]);
  }
  container.addEventListener("click", onPenClick, true);
  container.addEventListener("dblclick", onPenDbl, true);
  map.on("mousemove", onPenMove);

  function setMode(m) {
    if (m === mode) return;
    mode = m || null;
    firstTap = null; closePopup();
    container.classList.toggle("net-tool-add", mode === "add");
    container.classList.toggle("net-tool-connect", mode === "connect");
    container.classList.toggle("net-tool-pen", mode === "pen");
    penReset();
    if (mode === "pen") { dblZoomWas = map.doubleClickZoom.enabled(); map.doubleClickZoom.disable(); }
    else if (dblZoomWas) { map.doubleClickZoom.enable(); dblZoomWas = false; }
    if (mode !== "add" && ghost) { map.removeLayer(ghost); ghost = null; }
    draw();
    if (host.onMode) host.onMode(mode);
  }

  function onKey(e) {
    if (e.key === "Escape" && mode) { if (mode === "pen" && pen) penCancel(); else setMode(null); return; }
    const t = e.target;
    if (e.key === "Enter" && mode === "pen" && pen && !(t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT"))) { e.preventDefault(); penFinish(); }
  }
  document.addEventListener("keydown", onKey);
  map.on("zoomend moveend", () => { /* handles are anchored to lat/lon: nothing to do */ });

  return {
    setNetwork(n, activeId) { net = n; active = activeId; draw(); },
    setMode, getMode: () => mode,
    redraw: draw,
    closePlaceMenu: closePopup,
    /** Pen tool: true while a road is being drawn. */
    isDrawing: () => !!pen,
    destroy() {
      container.removeEventListener("click", onClickCapture, true);
      document.removeEventListener("keydown", onKey);
      map.off("mousemove", onMove);
      map.off("mousemove", onPenMove);
      container.removeEventListener("click", onPenClick, true);
      container.removeEventListener("dblclick", onPenDbl, true);
      if (dblZoomWas) map.doubleClickZoom.enable();
      map.removeLayer(penLayer);
      closePopup();
      for (const g of [group, handles]) map.removeLayer(g);
      if (ghost) map.removeLayer(ghost);
      container.classList.remove("net-tool-add", "net-tool-connect", "net-tool-pen");
    },
  };
}

export { toLatLon };
