// IMVT UI. All user/OSM-derived strings are inserted with textContent (never innerHTML).
import * as api from "./api.js";
import {
  TURNS, TURN_LABELS, VEHICLE_CLASSES, VEHICLE_LABELS,
  cloneScenario, compassLabel, buildMovementTable, upsertMovement, pruneAndFixPhases,
  unservedMovements, validateScenario, mixStatus, normalizeMix,
  losClass, formatDelta, losDelta, destinationPoint, parseLatLon, normalizeImport,
  joinMovementResults, moveKey, findMovement,
} from "./logic.js";

const STORE_KEY = "imvt.state.v1";
const ARM_LENGTH_M = 80;

const state = {
  scenarios: { baseline: null, proposed: null },
  active: "baseline",
  pin: null,
  engine: "analytic",
  comparison: null,
};

const $ = (id) => document.getElementById(id);

/** Tiny element builder. attrs: className, text, on<Event>, other -> attributes. */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "className") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "value" || k === "checked" || k === "disabled") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

/* ---------- status ---------- */
function setStatus(msg, kind = "") {
  const el = $("status");
  if (!msg) { el.hidden = true; el.textContent = ""; return; }
  el.hidden = false;
  el.className = "status " + kind;
  el.textContent = msg;
}

/* ---------- persistence ---------- */
function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      scenarios: state.scenarios, active: state.active, pin: state.pin, engine: state.engine,
    }));
  } catch { /* storage unavailable or full: ignore */ }
}
function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const d = JSON.parse(raw);
    if (d.scenarios?.baseline?.approaches) {
      state.scenarios.baseline = d.scenarios.baseline;
      state.scenarios.proposed = d.scenarios.proposed?.approaches ? d.scenarios.proposed : cloneScenario(d.scenarios.baseline);
    }
    if (d.active === "proposed") state.active = "proposed";
    if (d.pin && Number.isFinite(d.pin.lat) && Number.isFinite(d.pin.lon)) state.pin = d.pin;
    if (d.engine === "sumo") state.engine = "sumo";
  } catch { /* corrupted: ignore */ }
}

const cur = () => state.scenarios[state.active];
function touch() { state.comparison = null; save(); updateButtons(); }

/* ---------- map ---------- */
let map = null, pinMarker = null, armLayer = null;

function initMap() {
  if (typeof L === "undefined") {
    $("map").textContent = "Map library failed to load (offline?). You can still use lat,lon, templates and the editors.";
    return;
  }
  map = L.map("map").setView(state.pin ? [state.pin.lat, state.pin.lon] : [12.9716, 77.5946], state.pin ? 18 : 12);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: "&copy; <a href=\"https://www.openstreetmap.org/copyright\">OpenStreetMap</a> contributors",
  }).addTo(map);
  armLayer = L.layerGroup().addTo(map);
  map.on("click", (e) => setPin(e.latlng.lat, e.latlng.lng, false));
  if (state.pin) setPin(state.pin.lat, state.pin.lon, false);
}

function setPin(lat, lon, recentre) {
  lat = Number(lat.toFixed(6)); lon = Number(lon.toFixed(6));
  state.pin = { lat, lon };
  if (map) {
    if (!pinMarker) {
      pinMarker = L.marker([lat, lon], { draggable: true, keyboard: true, title: "Junction pin (drag to move)" }).addTo(map);
      pinMarker.on("dragend", () => { const p = pinMarker.getLatLng(); setPin(p.lat, p.lng, false); });
    } else pinMarker.setLatLng([lat, lon]);
    if (recentre) map.setView([lat, lon], Math.max(map.getZoom(), 18));
  }
  $("pin-info").textContent = `Pin: ${lat.toFixed(6)}, ${lon.toFixed(6)}`;
  $("find-btn").disabled = false;
  drawArms();
  save();
}

function drawArms() {
  if (!map || !armLayer) return;
  armLayer.clearLayers();
  const s = cur();
  if (!s || !state.pin) return;
  const { lat, lon } = state.pin;
  for (const a of s.approaches) {
    const end = destinationPoint(lat, lon, a.bearing_deg, ARM_LENGTH_M);
    const colour = a.exit_only ? "#8A99A0" : "#F5A623";
    L.polyline([[lat, lon], end], { color: colour, weight: 5, opacity: 0.9 }).addTo(armLayer);
    L.circleMarker(end, { radius: 3, color: colour, fillOpacity: 1 })
      .bindTooltip(a.id, { permanent: true, direction: "center", className: "arm-label" }).addTo(armLayer);
  }
}

/* ---------- scenario loading ---------- */
function installScenario(sc, { pinFromScenario = true } = {}) {
  sc.movements = sc.movements || [];
  state.scenarios.baseline = sc;
  const p = cloneScenario(sc);
  p.name = "Proposed";
  state.scenarios.proposed = p;
  state.active = "baseline";
  if (pinFromScenario && sc.lat != null && sc.lon != null) setPin(sc.lat, sc.lon, true);
  touch();
  renderAll();
}

async function guarded(label, fn) {
  setStatus(label, "busy");
  try { await fn(); } catch (e) { setStatus(e.message || String(e), "error"); return false; }
  return true;
}

async function onLocate(ev) {
  ev.preventDefault();
  const text = $("locate-input").value.trim();
  if (!text) { setStatus("Enter a map link or coordinates first.", "error"); return; }
  const local = parseLatLon(text);
  if (local) { setPin(local.lat, local.lon, true); setStatus("Pin placed.", "ok"); return; }
  $("locate-btn").disabled = true;
  const ok = await guarded("Locating...", async () => {
    const p = await api.locate(text);
    setPin(p.lat, p.lon, true);
    setStatus("Pin placed. Click \"Find junction\" to load the road layout.", "ok");
  });
  $("locate-btn").disabled = false;
  return ok;
}

async function onFind() {
  if (!state.pin) return;
  $("find-btn").disabled = true;
  await guarded("Fetching junction from OpenStreetMap...", async () => {
    const sc = await api.junction(state.pin.lat, state.pin.lon);
    installScenario(sc, { pinFromScenario: false });
    setStatus(`Loaded ${sc.junction_name || "junction"} with ${sc.approaches.length} approaches. Enter real traffic counts next.`, "ok");
  });
  $("find-btn").disabled = false;
}

async function onBlank(arms) {
  await guarded("Loading template...", async () => {
    const sc = await api.template(arms);
    if (state.pin) { sc.lat = state.pin.lat; sc.lon = state.pin.lon; }
    installScenario(sc, { pinFromScenario: false });
    setStatus(`Blank ${arms}-arm template loaded.`, "ok");
  });
}

/* ---------- editors ---------- */
function numField(label, value, onInput, { min, max, step = "any", id } = {}) {
  const inp = h("input", { type: "number", value: value ?? "", min, max, step, id, "aria-label": label });
  inp.addEventListener("input", () => {
    if (inp.value === "") return;
    const v = Number(inp.value);
    if (Number.isFinite(v)) onInput(v);
  });
  return inp;
}
function field(label, input) {
  return h("label", { className: "field" }, h("span", { className: "lbl", text: label }), input);
}
function textInput(label, value, onInput, cls) {
  const i = h("input", { type: "text", value: value ?? "", "aria-label": label, className: cls });
  i.addEventListener("input", () => onInput(i.value));
  return i;
}
function checkbox(label, checked, onChange) {
  const c = h("input", { type: "checkbox", checked: !!checked, "aria-label": label });
  c.addEventListener("change", () => onChange(c.checked));
  return c;
}

function renderEditor() {
  const root = $("editor");
  root.replaceChildren();
  root.setAttribute("aria-labelledby", "tab-" + state.active);
  const s = cur();
  if (!s) {
    root.append(h("p", { className: "hint", text: "Find a junction on the map or start from a blank template to begin." }));
    return;
  }
  root.append(
    h("div", { className: "field-grid" },
      field("Scenario name", textInput("Scenario name", s.name, (v) => { s.name = v; save(); })),
      field("Junction name", textInput("Junction name", s.junction_name, (v) => { s.junction_name = v; save(); })),
      field("Analysis period (h)", numField("Analysis period in hours", s.analysis_period_h ?? 0.25, (v) => { s.analysis_period_h = v; touch(); }, { min: 0.05, max: 2, step: 0.05 })),
    ),
    approachSection(s), movementSection(s), controlSection(s), mixSection(s),
  );
}

function approachSection(s) {
  const body = h("tbody");
  s.approaches.forEach((a) => {
    body.append(h("tr", {},
      h("th", { scope: "row", text: a.id }),
      h("td", { text: `${compassLabel(a.bearing_deg)} (${Math.round(a.bearing_deg)}°)` }),
      h("td", {}, textInput(`Name of approach ${a.id}`, a.name, (v) => { a.name = v; save(); })),
      h("td", {}, numField(`Entry lanes, approach ${a.id}`, a.lanes, (v) => { a.lanes = Math.round(v); touch(); }, { min: 0, max: 8, step: 1 })),
      h("td", {}, numField(`Exit lanes, approach ${a.id}`, a.exit_lanes, (v) => { a.exit_lanes = Math.round(v); touch(); }, { min: 0, max: 8, step: 1 })),
      h("td", {}, numField(`Lane width in metres, approach ${a.id}`, a.lane_width_m, (v) => { a.lane_width_m = v; touch(); }, { min: 2.5, max: 5, step: 0.1 })),
      h("td", {}, checkbox(`Free left (slip lane), approach ${a.id}`, a.free_left, (v) => { a.free_left = v; touch(); renderEditor(); })),
      h("td", {}, checkbox(`Exit only, approach ${a.id}`, a.exit_only, (v) => { a.exit_only = v; if (v) a.lanes = 0; touch(); renderEditor(); drawArms(); })),
    ));
  });
  return h("section", {},
    h("h3", { text: "Approaches" }),
    h("div", { className: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ...["ID", "Dir.", "Name", "Entry lanes", "Exit lanes", "Width (m)", "Free left", "Exit only"].map((t) => h("th", { scope: "col", text: t })))),
      body)));
}

function movementSection(s) {
  const body = h("tbody");
  for (const r of buildMovementTable(s)) {
    const label = `${r.from_approach} ${TURN_LABELS[r.turn]}`;
    const tr = h("tr", { className: r.allowed ? "" : "disabled-row" });
    const vol = numField(`Volume veh/h, ${label}`, r.allowed ? r.volume_vph : 0, (v) => { upsertMovement(s, r.from_approach, r.turn, { volume_vph: Math.max(0, v) }); touch(); }, { min: 0, step: 10 });
    if (!r.allowed) vol.disabled = true;
    tr.append(
      h("th", { scope: "row", text: r.from_approach }),
      h("td", { text: TURN_LABELS[r.turn] }),
      h("td", {}, vol),
      h("td", {}, checkbox(`Allowed, ${label}`, r.allowed, (v) => { upsertMovement(s, r.from_approach, r.turn, v ? { allowed: true } : { allowed: false, volume_vph: 0 }); pruneAndFixPhases(s); touch(); renderEditor(); })),
      h("td", {}, checkbox(`Flyover or underpass, ${label}`, r.grade_separated, (v) => { upsertMovement(s, r.from_approach, r.turn, { grade_separated: v }); touch(); renderEditor(); })),
    );
    body.append(tr);
  }
  return h("section", {},
    h("h3", { text: "Movements (veh/h)" }),
    h("p", { className: "hint", text: "Un-tick Allowed to ban a turn. Flyover movements bypass the junction." }),
    h("div", { className: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ...["From", "Turn", "Volume (veh/h)", "Allowed", "Flyover"].map((t) => h("th", { scope: "col", text: t })))),
      body)));
}

function controlSection(s) {
  const c = s.control;
  const sec = h("section", {}, h("h3", { text: "Junction control" }));
  const typeSel = h("select", { "aria-label": "Control type" },
    ...[["signal", "Traffic signal"], ["roundabout", "Roundabout"], ["uncontrolled", "Uncontrolled (crude)"]].map(([v, t]) => h("option", { value: v, text: t, ...(c.type === v ? { selected: true } : {}) })));
  typeSel.addEventListener("change", () => { c.type = typeSel.value; touch(); renderEditor(); });
  sec.append(h("div", { className: "field-grid" }, field("Control type", typeSel)));

  if (c.type === "signal") {
    sec.append(h("div", { className: "field-grid" },
      field("Amber (s)", numField("Amber seconds", c.amber_s, (v) => { c.amber_s = v; touch(); }, { min: 0, max: 6, step: 0.5 })),
      field("All-red (s)", numField("All red seconds", c.all_red_s, (v) => { c.all_red_s = v; touch(); }, { min: 0, max: 10, step: 0.5 })),
      h("label", { className: "field check" }, checkbox("Auto timing (Webster)", c.auto_timing, (v) => { c.auto_timing = v; touch(); }), "Auto timing (Webster)"),
    ));
    if (c.auto_timing) sec.append(h("p", { className: "hint", text: "Greens are recomputed by Webster's method; the values below are used as a starting point." }));
    const phases = h("div", {});
    const allowed = s.movements.filter((m) => m.allowed && !m.grade_separated);
    c.phases.forEach((p, i) => {
      const moves = h("div", { className: "phase-moves" });
      for (const m of allowed) {
        const on = p.movements.some((r) => r.from_approach === m.from_approach && r.turn === m.turn);
        const lbl = `${m.from_approach} ${TURN_LABELS[m.turn]}`;
        const cb = checkbox(`Phase ${i + 1} serves ${lbl}`, on, (v) => {
          p.movements = p.movements.filter((r) => !(r.from_approach === m.from_approach && r.turn === m.turn));
          if (v) p.movements.push({ from_approach: m.from_approach, turn: m.turn });
          touch(); renderProblems();
        });
        moves.append(h("label", {}, cb, lbl));
      }
      phases.append(h("div", { className: "phase" },
        h("div", { className: "phase-head" },
          h("strong", { text: `Phase ${i + 1}` }),
          textInput(`Phase ${i + 1} name`, p.name, (v) => { p.name = v; save(); }),
          field("Green (s)", numField(`Phase ${i + 1} green seconds`, p.green_s, (v) => { p.green_s = v; touch(); }, { min: 5, max: 180, step: 1 })),
          h("button", { type: "button", className: "small danger", "aria-label": `Remove phase ${i + 1}`, onclick: () => { c.phases.splice(i, 1); touch(); renderEditor(); }, text: "Remove" })),
        moves));
    });
    sec.append(phases,
      h("button", { type: "button", onclick: () => { c.phases.push({ name: `Phase ${c.phases.length + 1}`, green_s: 30, movements: [] }); touch(); renderEditor(); }, text: "+ Add phase" }),
      h("div", { id: "phase-problems", "aria-live": "polite" }));
  } else if (c.type === "roundabout") {
    sec.append(h("div", { className: "field-grid" },
      field("Inscribed diameter (m)", numField("Inscribed diameter metres", c.inscribed_diameter_m, (v) => { c.inscribed_diameter_m = v; touch(); }, { min: 10, max: 200, step: 1 })),
      field("Circulating lanes", numField("Circulating lanes", c.circulating_lanes, (v) => { c.circulating_lanes = Math.round(v); touch(); }, { min: 1, max: 4, step: 1 }))));
  } else {
    sec.append(h("p", { className: "hint", text: "Uncontrolled junctions are modelled very crudely. Treat results with extra caution." }));
  }
  queueMicrotask(renderProblems);
  return sec;
}

function renderProblems() {
  const box = $("phase-problems");
  if (!box) return;
  box.replaceChildren();
  for (const u of unservedMovements(cur())) {
    box.append(h("div", { className: "problem", text: `Movement ${u.from_approach} ${TURN_LABELS[u.turn].toLowerCase()} is not served by any phase. Add it to a phase or ban it.` }));
  }
}

function mixSection(s) {
  const sec = h("section", {}, h("h3", { text: "Vehicle mix" }));
  const sum = h("span", { className: "mix-sum", role: "status" });
  const refresh = () => {
    const st = mixStatus(s.vehicle_mix);
    sum.textContent = `Total: ${st.percent.toFixed(1)}%${st.ok ? "" : " (must be 100%)"}`;
    sum.className = "mix-sum " + (st.ok ? "ok" : "bad");
  };
  s.vehicle_mix = s.vehicle_mix || {};
  const grid = h("div", { className: "field-grid" });
  for (const cls of VEHICLE_CLASSES) {
    const pct = Math.round((s.vehicle_mix[cls] ?? 0) * 1000) / 10;
    grid.append(field(`${VEHICLE_LABELS[cls]} (%)`, numField(`${VEHICLE_LABELS[cls]} share percent`, pct, (v) => {
      s.vehicle_mix[cls] = Math.max(0, v) / 100; refresh(); touch();
    }, { min: 0, max: 100, step: 0.5 })));
  }
  sec.append(grid, h("div", { className: "row" }, sum,
    h("button", { type: "button", className: "small", text: "Normalise to 100%", onclick: () => { s.vehicle_mix = normalizeMix(s.vehicle_mix); touch(); renderEditor(); } })));
  refresh();
  return sec;
}

/* ---------- compare + results ---------- */
async function onCompare() {
  const { baseline, proposed } = state.scenarios;
  if (!baseline || !proposed) return;
  const problems = [...validateScenario(baseline).map((p) => `Baseline: ${p}`), ...validateScenario(proposed).map((p) => `Proposed: ${p}`)];
  if (problems.length) { setStatus(problems.join(" "), "error"); return; }
  $("compare-btn").disabled = true;
  const ok = await guarded("Evaluating both scenarios...", async () => {
    const clean = (sc) => { const c = cloneScenario(sc); for (const m of c.movements) if (!m.allowed) m.volume_vph = 0; return c; };
    const cmp = await api.compare(clean(baseline), clean(proposed), state.engine);
    state.comparison = cmp;
    renderResults();
    setStatus("Comparison complete.", "ok");
    $("results").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  updateButtons();
  return ok;
}

function metricCard(title, baseTxt, propTxt, delta, up) {
  return h("div", { className: "card" },
    h("h4", { text: title }),
    h("div", { className: "pair" },
      h("span", { className: "val", "aria-label": "baseline", text: baseTxt }),
      h("span", { className: "arrow", "aria-hidden": "true", text: "→" }),
      h("span", { className: "val prop", "aria-label": "proposed", text: propTxt })),
    h("div", { className: `delta ${delta.direction} ${up}`, text: delta.text }));
}
const dirOf = (d) => (d > 0 ? "up" : d < 0 ? "down" : "same");
const f1 = (n) => (Number.isFinite(n) ? n.toFixed(1) : "n/a");

function renderResults() {
  const box = $("results");
  const cmp = state.comparison;
  box.replaceChildren();
  if (!cmp) { box.hidden = true; return; }
  box.hidden = false;
  const b = cmp.baseline, p = cmp.proposed;
  const dDelay = p.avg_delay_s - b.avg_delay_s;
  const dVC = p.worst_v_c - b.worst_v_c;
  const dTot = p.total_delay_veh_h - b.total_delay_veh_h;
  const dThr = p.throughput_vph - b.throughput_vph;

  box.append(h("h2", { text: "Results: baseline vs proposed" }),
    h("p", { className: "summary-sentence", text: cmp.summary }),
    h("div", { className: "cards" },
      metricCard("Average delay", `${f1(b.avg_delay_s)} s`, `${f1(p.avg_delay_s)} s`, formatDelta(dDelay, { unit: "s", pct: cmp.delta_avg_delay_pct }), dirOf(dDelay)),
      metricCard("Level of service", b.los, p.los, losDelta(b.los, p.los), dirOf(p.los.charCodeAt(0) - b.los.charCodeAt(0))),
      metricCard("Worst v/c", b.worst_v_c.toFixed(2), p.worst_v_c.toFixed(2), formatDelta(dVC, { digits: 2 }), dirOf(dVC)),
      metricCard("Total delay", `${f1(b.total_delay_veh_h)} veh-h`, `${f1(p.total_delay_veh_h)} veh-h`, formatDelta(dTot, { unit: "veh-h" }), dirOf(dTot)),
      metricCard("Throughput", `${Math.round(b.throughput_vph)} veh/h`, `${Math.round(p.throughput_vph)} veh/h`, formatDelta(dThr, { digits: 0, unit: "veh/h", higherIsBetter: true }), dirOf(dThr)),
    ));

  box.append(h("h3", { text: "Average delay per approach (s)" }), delayChart(b, p));
  box.append(h("h3", { text: "Per-movement results" }), movementTable(b, p));

  const warns = [...(b.warnings || []).map((w) => `Baseline: ${w}`), ...(p.warnings || []).map((w) => `Proposed: ${w}`)];
  if (warns.length) {
    box.append(h("h3", { text: "Warnings" }), h("ul", { className: "warnings" }, warns.map((w) => h("li", { text: w }))));
  }
  box.append(h("p", { className: "hint", text: `Engine: ${b.engine}. Planning-level estimate; verify with real counts and a site visit.` }));
}

function delayChart(b, p) {
  const ids = [];
  for (const a of [...b.approaches, ...p.approaches]) if (!ids.includes(a.approach)) ids.push(a.approach);
  const get = (res, id) => res.approaches.find((a) => a.approach === id);
  const max = Math.max(1, ...ids.flatMap((id) => [get(b, id)?.delay_s ?? 0, get(p, id)?.delay_s ?? 0]));
  const chart = h("div", { className: "chart", role: "img", "aria-label": "Bar chart of average delay per approach, baseline and proposed" });
  chart.append(h("div", { className: "legend" },
    h("span", {}, h("i", { style: "background:#7d95a0" }), "Baseline"),
    h("span", {}, h("i", { style: "background:var(--green)" }), "Proposed (colour = LOS)")));
  for (const id of ids) {
    const line = (res, cls, label) => {
      const a = get(res, id);
      const val = a ? a.delay_s : 0;
      const bar = h("div", { className: `bar ${cls} ${a ? losClass(a.los) : "none"}`, style: `width:${Math.max(0.5, (val / max) * 100)}%` });
      return h("div", { className: "bar-line" }, h("div", { className: "bar-track", title: label }, bar),
        h("span", { className: "bar-val", text: a ? `${val.toFixed(1)} s (${a.los})` : "n/a" }));
    };
    chart.append(h("div", { className: "chart-row" }, h("span", { className: "name", text: id }),
      h("div", {}, line(b, "base", "Baseline"), line(p, "prop", "Proposed"))));
  }
  return chart;
}

function losCell(m) {
  return m ? h("td", { className: `los-cell ${losClass(m.los)}`, text: m.los }) : h("td", { className: "los-cell", text: "-" });
}
function movementTable(b, p) {
  const body = h("tbody");
  for (const r of joinMovementResults(b, p)) {
    const bm = r.base, pm = r.prop;
    body.append(h("tr", {},
      h("th", { scope: "row", text: r.from_approach }),
      h("td", { text: TURN_LABELS[r.turn] + ((bm || pm)?.to_approach ? ` → ${(pm || bm).to_approach}` : "") }),
      h("td", { className: "num", text: bm ? Math.round(bm.volume_vph) : "-" }),
      h("td", { className: "num", text: bm ? f1(bm.delay_s) : "-" }),
      h("td", { className: "num", text: bm ? bm.v_c.toFixed(2) : "-" }),
      losCell(bm),
      h("td", { className: "num", text: pm ? Math.round(pm.volume_vph) : "-" }),
      h("td", { className: "num", text: pm ? f1(pm.delay_s) : "-" }),
      h("td", { className: "num", text: pm ? pm.v_c.toFixed(2) : "-" }),
      losCell(pm)));
  }
  const heads = ["From", "Movement", "Vol", "Delay (s)", "v/c", "LOS", "Vol", "Delay (s)", "v/c", "LOS"];
  return h("div", { className: "table-wrap" }, h("table", {},
    h("caption", { className: "sr-only", text: "Per-movement results; first group baseline, second group proposed" }),
    h("thead", {},
      h("tr", {}, h("th", { colspan: 2 }), h("th", { colspan: 4, text: "Baseline" }), h("th", { colspan: 4, text: "Proposed" })),
      h("tr", {}, ...heads.map((t) => h("th", { scope: "col", text: t })))),
    body));
}

/* ---------- import / export ---------- */
function onExport() {
  if (!state.scenarios.baseline) { setStatus("Nothing to export yet.", "error"); return; }
  const blob = new Blob([JSON.stringify({ baseline: state.scenarios.baseline, proposed: state.scenarios.proposed }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: "imvt-scenarios.json" });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus("Exported imvt-scenarios.json", "ok");
}
async function onImportFile(ev) {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  try {
    const obj = normalizeImport(JSON.parse(await file.text()));
    state.scenarios = obj;
    state.active = "baseline";
    const s = obj.baseline;
    if (s.lat != null && s.lon != null) setPin(s.lat, s.lon, true);
    touch(); renderAll();
    setStatus("Imported scenarios.", "ok");
  } catch (e) {
    setStatus(`Import failed: ${e.message}`, "error");
  }
}

/* ---------- tabs, buttons, render ---------- */
function setTab(name) {
  state.active = name;
  for (const t of document.querySelectorAll("[role=tab]")) {
    const on = t.dataset.tab === name;
    t.setAttribute("aria-selected", on ? "true" : "false");
    t.tabIndex = on ? 0 : -1;
  }
  save(); renderEditor(); drawArms();
}
function updateButtons() {
  const has = !!state.scenarios.baseline;
  $("compare-btn").disabled = !has;
  $("copy-btn").disabled = !has;
  $("export-btn").disabled = !has;
}
function renderAll() {
  setTab(state.active);
  renderResults();
  updateButtons();
}

function wire() {
  $("locate-form").addEventListener("submit", onLocate);
  $("find-btn").addEventListener("click", onFind);
  $("blank3-btn").addEventListener("click", () => onBlank(3));
  $("blank4-btn").addEventListener("click", () => onBlank(4));
  $("compare-btn").addEventListener("click", onCompare);
  $("export-btn").addEventListener("click", onExport);
  $("import-btn").addEventListener("click", () => $("import-file").click());
  $("import-file").addEventListener("change", onImportFile);
  $("copy-btn").addEventListener("click", () => {
    if (!state.scenarios.baseline) return;
    const p = cloneScenario(state.scenarios.baseline);
    p.name = "Proposed";
    state.scenarios.proposed = p;
    touch(); setTab("proposed");
    setStatus("Proposed is now a copy of Baseline. Edit it to test your design.", "ok");
  });
  $("reset-btn").addEventListener("click", () => {
    try { localStorage.removeItem(STORE_KEY); } catch { /* ignore */ }
    state.scenarios = { baseline: null, proposed: null };
    state.comparison = null; state.active = "baseline";
    renderAll(); drawArms();
    setStatus("Saved data cleared.", "ok");
  });
  $("engine").addEventListener("change", (e) => { state.engine = e.target.value; state.comparison = null; renderResults(); save(); });
  const tabs = [...document.querySelectorAll("[role=tab]")];
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => setTab(t.dataset.tab));
    t.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const n = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
        setTab(n.dataset.tab); n.focus();
      }
    });
  });
}

async function init() {
  load();
  wire();
  initMap();
  if (state.pin) { $("pin-info").textContent = `Pin: ${state.pin.lat.toFixed(6)}, ${state.pin.lon.toFixed(6)}`; $("find-btn").disabled = false; }
  renderAll();
  try {
    const hz = await api.health();
    if (hz.version) $("version").textContent = `v${hz.version}`;
    const opt = $("engine").querySelector("option[value=sumo]");
    if (hz.sumo) { opt.disabled = false; opt.textContent = "SUMO microsimulation"; }
    else if (state.engine === "sumo") state.engine = "analytic";
  } catch { /* server health unavailable: keep analytic only */ }
  $("engine").value = state.engine;
}

init();
