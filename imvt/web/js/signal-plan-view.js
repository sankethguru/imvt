// Signal plan editor view (v0.10): stepper + junction preview with signal heads on the left, the phase grid on the right.
// DOM only; the rules live in signal-plan.js. The view edits `scenario.control` in place and calls `onChange()`; the app commits it.
import { renderJunction } from "./junction-view.js";
import { armPoint } from "./geom.js";
import {
  phaseConflicts, describeConflict, planRoads, servedBy, setGreen, addPhase, copyPhase, deletePhase, movePhase, clampGreen, planSnapshot, planRestore,
  PRESETS, applyPreset, cycleBar, phaseLabel, moveLabel, roadLabel, TURN_ARROW, TURN_TITLE, TURN_WORD, keyOf,
} from "./signal-plan.js";
import { unservedMovements } from "./logic.js";

const SVGNS = "http://www.w3.org/2000/svg";
const LAMP = { green: "#1F9D5C", red: "#E5484D", dim: "#46535a" };

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "className") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
function s(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) el.setAttribute(k, String(v));
  for (const kid of kids.flat()) if (kid) el.append(kid);
  return el;
}
const r2 = (n) => Math.round(n * 100) / 100;

const LAMP_PATH = {
  through: "M0 1 V-0.9 M-0.8 -0.1 L0 -1 L0.8 -0.1",
  left: "M0.7 1 V0.1 Q0.7 -0.55 0 -0.55 H-0.95 M-0.45 -1.05 L-1 -0.55 L-0.45 -0.05",
  right: "M-0.7 1 V0.1 Q-0.7 -0.55 0 -0.55 H0.95 M0.45 -1.05 L1 -0.55 L0.45 -0.05",
};

export function createSignalPlan({ host, getScenario, getJunctionId, getDesignLabel = () => "", onChange, confirmFn = null, makeSignal = null }) {
  const st = { sel: 0, undo: [], scenario: null, openMenu: null, sig: "", visible: false, preview: null };

  const sc = () => getScenario();
  const control = () => sc()?.control;

  /* ---- editing ---- */
  function edit(fn, { select = null } = {}) {
    const c = control();
    if (!c) return;
    const snap = planSnapshot(c);
    const res = fn(c);
    if (res === false) return;
    st.undo.push(snap);
    if (st.undo.length > 60) st.undo.shift();
    if (select != null) st.sel = select;
    st.openMenu = null;
    onChange();
    render(true);
  }
  function undo() {
    const c = control();
    if (!c || !st.undo.length) return;
    planRestore(c, st.undo.pop());
    st.openMenu = null;
    onChange();
    render(true);
  }
  const toggle = (from, turn, pi) => edit((c) => { const p = c.phases[pi]; setGreen(p, from, turn, !servedBy(p, from, turn)); }, { select: pi });

  /* ---- rendering ---- */
  function signature() {
    const s0 = sc();
    if (!s0) return "none";
    return JSON.stringify([getJunctionId(), getDesignLabel(), s0.control, st.sel, st.undo.length, st.openMenu,
      s0.approaches.map((a) => [a.id, a.name, a.bearing_deg, a.lanes, a.exit_lanes, a.free_left, a.exit_only, a.flyover, a.grade_sep, a.role]),
      (s0.movements || []).map((m) => [m.from_approach, m.turn, m.allowed, m.grade_separated, m.volume_vph > 0])]);
  }

  function render(force = false) {
    if (!host.isConnected) return;
    const s0 = sc();
    if (s0 !== st.scenario) { st.scenario = s0; st.undo = []; st.sel = 0; st.openMenu = null; force = true; }
    const sig = signature();
    if (!force && sig === st.sig) return;
    st.sig = sig;
    const focusKey = document.activeElement && host.contains(document.activeElement) ? document.activeElement.getAttribute("data-fk") : null;
    host.replaceChildren(...build(s0));
    if (focusKey) {
      const el = host.querySelector(`[data-fk="${CSS.escape(focusKey)}"]`);
      if (el) el.focus({ preventScroll: true });
    }
  }

  function build(s0) {
    if (!s0) return [h("div", { className: "sp-card sp-note" }, h("p", { text: "Open a junction first: the signal plan belongs to the active junction." }))];
    const c = s0.control;
    if (c.type !== "signal") {
      const kind = c.type === "roundabout" ? "a roundabout" : "an uncontrolled junction";
      return [h("div", { className: "sp-card sp-note" },
        h("h3", { text: `Signal plan · ${getJunctionId()}` }),
        h("p", { text: `This junction is ${kind}, so it has no signals to plan.` }),
        makeSignal ? h("button", { type: "button", className: "primary", "data-fk": "make-signal", text: "Switch this junction to traffic signals", onclick: () => makeSignal() }) : null)];
    }
    if (!c.phases.length) c.phases = [];
    st.sel = Math.max(0, Math.min(st.sel, c.phases.length - 1));
    const roads = planRoads(s0);
    const conflicts = phaseConflicts(s0);
    const unserved = unservedMovements(s0);
    return [buildLeft(s0, c, conflicts), buildRight(s0, c, roads, conflicts, unserved)];
  }

  /* ---- left card: stepper + preview ---- */
  function buildLeft(s0, c) {
    const n = c.phases.length, p = c.phases[st.sel];
    const go = (d) => { if (!n) return; st.sel = (st.sel + d + n) % n; render(true); };
    const stepper = h("div", { className: "sp-stepper", role: "group", "aria-label": "Signal phase" },
      h("button", { type: "button", className: "sp-step", "aria-label": "Previous phase", "data-fk": "prev", disabled: n < 2, text: "◀︎", onclick: () => go(-1) }),
      h("div", { className: "sp-step-label", "aria-live": "polite" },
        h("strong", { text: n ? `Phase ${st.sel + 1} of ${n}` : "No phases" }),
        h("span", { text: p ? `${p.name ? p.name + " · " : ""}${p.green_s} s green` : "Add a phase to start" })),
      h("button", { type: "button", className: "sp-step", "aria-label": "Next phase", "data-fk": "next", disabled: n < 2, text: "▶︎", onclick: () => go(1) }));
    const box = h("div", { className: "sp-preview", id: "sp-preview" });
    queueMicrotask(() => drawPreview(box, s0));
    return h("div", { className: "sp-card sp-left" },
      stepper, box,
      h("p", { className: "sp-hint", text: "Click a signal lamp, or a cell in the grid, to turn a movement green or red in this phase." }),
      h("ul", { className: "sp-legend", "aria-label": "Legend" },
        h("li", {}, h("i", { className: "g" }), "Green in this phase"),
        h("li", {}, h("i", { className: "r" }), "Red"),
        h("li", {}, h("i", { className: "a" }), `Amber automatic ${c.amber_s} s`)));
  }

  function drawPreview(box, s0) {
    if (!box.isConnected) return;
    const c = s0.control;
    try {
      const view = renderJunction(box, s0, { phaseIndex: c.phases.length ? st.sel : null });
      st.preview = view;
      decorateHeads(view, s0, c);
    } catch (e) {
      box.textContent = `Junction preview unavailable: ${e.message}`;
    }
  }

  function decorateHeads(view, s0, c) {
    const svg = view.svg, g = view.geometry();
    if (!g || !c.phases.length) return;
    const phase = c.phases[st.sel];
    const vb = svg.getAttribute("viewBox").split(" ").map(Number);
    const k = Math.max(1, Math.min(2.2, vb[2] / 70));
    const m = 6 * k;
    svg.setAttribute("viewBox", `${r2(vb[0] - m)} ${r2(vb[1] - m)} ${r2(vb[2] + 2 * m)} ${r2(vb[3] + 2 * m)}`);
    const layer = s("g", { class: "sp-heads" });
    const rows = new Map(planRoads(s0).map((r) => [r.id, r]));
    for (const a of g.arms) {
      const road = rows.get(a.id);
      if (!road) continue;
      const c0 = armPoint(a, a.stopDist + 7 * k, a.kerbPlus + 2.2 * k + 3 * k);
      const rot = (Math.atan2(-a.u[0], -a.u[1]) * 180) / Math.PI;
      const W = 11.2 * k, H = 4.6 * k;
      const grp = s("g", { class: "sp-head", transform: `translate(${r2(c0[0])} ${r2(-c0[1])}) rotate(${r2(rot)})` });
      grp.append(s("rect", { x: r2(-W / 2), y: r2(-H / 2), width: r2(W), height: r2(H), rx: r2(1.2 * k), fill: "#1b2428", stroke: "#0b1013", "stroke-width": 0.3 }));
      ["left", "through", "right"].forEach((turn, i) => {
        const row = road.rows.find((x) => x.turn === turn);
        const cx = (i - 1) * 3.5 * k;
        const on = row ? (row.free ? "green" : servedBy(phase, a.id, turn) ? "green" : "red") : "dim";
        const lamp = s("g", { class: `sp-lamp ${on}`, transform: `translate(${r2(cx)} 0) scale(${r2(k)})` });
        lamp.append(s("circle", { r: 1.55, fill: LAMP[on] }), s("path", { d: LAMP_PATH[turn], fill: "none", stroke: on === "dim" ? "#7d8b92" : "#fff", "stroke-width": 0.32, "stroke-linecap": "round", "stroke-linejoin": "round" }));
        if (row && !row.free) {
          const label = `${moveLabel(s0, { from_approach: a.id, turn })}, phase ${st.sel + 1}: ${on}. Press to toggle`;
          lamp.setAttribute("role", "button"); lamp.setAttribute("tabindex", "0"); lamp.setAttribute("aria-label", label);
          lamp.setAttribute("data-fk", `lamp:${a.id}:${turn}`);
          lamp.append(s("circle", { r: 2.4, fill: "transparent" }));
          lamp.addEventListener("click", () => toggle(a.id, turn, st.sel));
          lamp.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(a.id, turn, st.sel); } });
        } else if (row && row.free) lamp.append(s("title", {}, document.createTextNode(`${roadLabel(s0, a.id)} free left: no signal`)));
        grp.append(lamp);
      });
      layer.append(grp);
      if (road.rows.some((x) => x.free)) {
        const t = armPoint(a, a.stopDist + 7 * k + H / 2 + 2.2 * k, a.kerbPlus + 2.2 * k + 3 * k);
        layer.append(s("text", { x: r2(t[0]), y: r2(-t[1]), "text-anchor": "middle", "dominant-baseline": "middle", "font-size": r2(2.3 * k), "font-weight": 800, fill: "#1F9D5C", stroke: "#fff", "stroke-width": r2(0.5 * k), "paint-order": "stroke" }, document.createTextNode("FREE")));
      }
    }
    svg.append(layer);
  }

  /* ---- right card ---- */
  function buildRight(s0, c, roads, conflicts, unserved) {
    const jid = getJunctionId(), design = getDesignLabel();
    const undoBtn = h("button", { type: "button", className: "sp-undo", "data-fk": "undo", disabled: !st.undo.length, text: "↶ Undo", onclick: undo });
    const preset = h("select", { id: "sp-preset", "data-fk": "preset", "aria-label": "Start from a preset" },
      h("option", { value: "", text: "Choose…" }), ...PRESETS.map((p) => h("option", { value: p.id, text: p.label })));
    preset.addEventListener("change", async () => {
      const id = preset.value; preset.value = "";
      if (!id) return;
      const label = PRESETS.find((p) => p.id === id).label;
      const ok = confirmFn ? await confirmFn({ title: `Start from "${label}"?`, text: "This replaces all phases with a fresh plan. You can undo it.", ok: "Replace phases" }) : true;
      if (ok) edit((cc) => applyPreset(s0, id) && undefined);
    });
    const num = (label, key, v, min, max, step) => {
      const inp = h("input", { type: "number", min, max, step, value: v, "data-fk": key, "aria-label": label });
      inp.addEventListener("change", () => {
        const x = Math.max(min, Math.min(max, Number(inp.value)));
        if (!Number.isFinite(x)) return;
        edit((cc) => { if (key === "amber") cc.amber_s = x; else cc.all_red_s = x; });
      });
      return inp;
    };
    const auto = h("input", { type: "checkbox", checked: !!c.auto_timing, "data-fk": "auto", id: "sp-auto" });
    auto.addEventListener("change", () => edit((cc) => { cc.auto_timing = auto.checked; }));
    const controls = h("div", { className: "sp-controls" },
      h("label", { className: "sp-field" }, h("span", { text: "Start from" }), preset),
      h("label", { className: "sp-field" }, h("span", { text: "Amber s" }), num("Amber seconds", "amber", c.amber_s, 0, 6, 0.5)),
      h("label", { className: "sp-field" }, h("span", { text: "All-red s" }), num("All-red seconds", "allred", c.all_red_s, 0, 10, 0.5)),
      h("label", { className: "sp-check" }, auto, h("span", { text: "Auto timing" }), h("small", { text: "(Webster)" })));

    return h("div", { className: "sp-card sp-right" },
      h("div", { className: "sp-head-row" }, h("h3", { text: `Signal plan · ${jid}${design ? ` · ${design}` : ""}` }), undoBtn),
      controls,
      cycleEl(c),
      c.auto_timing ? h("p", { className: "sp-note-line", text: "Auto timing is on: Webster recomputes the greens when you run the numbers; the values below are the starting point." }) : null,
      gridEl(s0, c, roads, conflicts),
      warningsEl(s0, conflicts, unserved));
  }

  function cycleEl(c) {
    const bar = cycleBar(c);
    const track = h("div", { className: "sp-cycle", role: "group", "aria-label": `Cycle ${Math.round(bar.cycle_s)} seconds` });
    for (const seg of bar.segments) {
      const part = (cls, v) => h("span", { className: `sp-seg-${cls}`, style: `flex:${v} 0 0` });
      const b = h("button", { type: "button", className: `sp-seg${seg.index === st.sel ? " on" : ""}`, style: `flex:${seg.share} 1 0`, "data-fk": `seg:${seg.index}`,
        "aria-label": `Select phase ${seg.index + 1}: ${seg.green_s} s green, ${seg.amber_s} s amber, ${seg.all_red_s} s all-red`, "aria-pressed": seg.index === st.sel ? "true" : "false",
        title: `${phaseLabel(c.phases[seg.index], seg.index)}: ${seg.green_s} s green + ${seg.amber_s} s amber + ${seg.all_red_s} s all-red`,
        onclick: () => { st.sel = seg.index; render(true); } },
        h("span", { className: "sp-seg-bars" }, part("g", seg.green_s), part("a", seg.amber_s), part("r", seg.all_red_s)),
        h("span", { className: "sp-seg-label", text: seg.label }));
      track.append(b);
    }
    return h("div", { className: "sp-cycle-row" }, track, h("span", { className: "sp-cycle-total", text: `Cycle ${Math.round(bar.cycle_s)} s` }));
  }

  function gridEl(s0, c, roads, conflicts) {
    const n = c.phases.length;
    const hot = new Set();   // "phase|key" cells that are part of a conflict
    for (const x of conflicts) { hot.add(`${x.phase}|${keyOf(x.a.from_approach, x.a.turn)}`); hot.add(`${x.phase}|${keyOf(x.b.from_approach, x.b.turn)}`); }
    const head = h("tr", {}, h("th", { scope: "col", className: "sp-corner", text: "Movement" }));
    c.phases.forEach((p, i) => head.append(phaseHead(c, p, i)));
    head.append(h("th", { scope: "col", className: "sp-add-col" },
      h("button", { type: "button", className: "sp-add", "data-fk": "add-phase", text: "+ Add phase", onclick: () => edit((cc) => { addPhase(cc); }, { select: n }) })));
    const table = h("table", { className: "sp-grid" }, h("thead", {}, head));
    for (const road of roads) {
      const body = h("tbody", {});
      body.append(h("tr", { className: "sp-road" }, h("th", { scope: "rowgroup", colSpan: n + 2 },
        h("span", { className: "sp-road-name", text: road.label }), h("span", { className: "sp-road-sub", text: road.subtitle }))));
      for (const row of road.rows) {
        const tr = h("tr", {}, h("th", { scope: "row", className: "sp-turn" }, h("span", { className: "sp-arrow", "aria-hidden": "true", text: TURN_ARROW[row.turn] }), TURN_TITLE[row.turn]));
        c.phases.forEach((p, i) => {
          const td = h("td", { className: i === st.sel ? "sel" : "" });
          if (row.free) td.append(h("span", { className: "sp-cell free", text: "Free left", title: "A free left has no signal" }));
          else {
            const on = servedBy(p, row.from, row.turn);
            const conflict = hot.has(`${i}|${row.key}`);
            td.append(h("button", { type: "button", className: `sp-cell ${on ? "green" : "red"}${conflict ? " conflict" : ""}`, "aria-pressed": on ? "true" : "false", "data-fk": `cell:${row.key}:${i}`,
              "aria-label": `${roadLabel(s0, row.from)} ${TURN_WORD[row.turn]}, phase ${i + 1}: ${on ? "green" : "red"}${conflict ? ", conflicts with another green" : ""}`,
              onclick: () => toggle(row.from, row.turn, i) },
              h("span", { "aria-hidden": "true", text: `${TURN_ARROW[row.turn]} ${on ? "Green" : "Red"}` })));
          }
          tr.append(td);
        });
        tr.append(h("td", { className: "sp-add-col" }));
        body.append(tr);
      }
      table.append(body);
    }
    if (!roads.length) table.append(h("tbody", {}, h("tr", {}, h("td", { colSpan: n + 2, className: "sp-empty", text: "No signalised movements: every movement is banned, grade-separated or exit-only." }))));
    return h("div", { className: "sp-grid-wrap", role: "region", "aria-label": "Signal plan grid", tabindex: "0" }, table);
  }

  function phaseHead(c, p, i) {
    const n = c.phases.length;
    const th = h("th", { scope: "col", className: `sp-ph${i === st.sel ? " sel" : ""}` });
    const pick = h("button", { type: "button", className: "sp-ph-pick", "data-fk": `pick:${i}`, "aria-pressed": i === st.sel ? "true" : "false", "aria-label": `Show phase ${i + 1} in the preview`, text: `Phase ${i + 1}`,
      onclick: () => { st.sel = i; render(true); } });
    const open = st.openMenu === i;
    const menuBtn = h("button", { type: "button", className: "sp-ph-menu", "data-fk": `menu:${i}`, "aria-haspopup": "menu", "aria-expanded": open ? "true" : "false", "aria-label": `Phase ${i + 1} menu`, text: "⋯",
      onclick: (e) => { e.stopPropagation(); st.openMenu = open ? null : i; render(true); } });
    const item = (label, key, fn, disabled = false) => h("button", { type: "button", role: "menuitem", "data-fk": `mi:${i}:${key}`, disabled, text: label, onclick: fn });
    const menu = open ? h("div", { className: "sp-pop", role: "menu", "aria-label": `Phase ${i + 1} actions`, onkeydown: (e) => { if (e.key === "Escape") { st.openMenu = null; render(true); } } },
      item("Copy", "copy", () => edit((cc) => { copyPhase(cc, i); }, { select: i + 1 })),
      item("Move left", "left", () => edit((cc) => { movePhase(cc, i, -1); }, { select: Math.max(0, i - 1) }), i === 0),
      item("Move right", "right", () => edit((cc) => { movePhase(cc, i, 1); }, { select: Math.min(n - 1, i + 1) }), i === n - 1),
      item("Delete", "delete", () => edit((cc) => deletePhase(cc, i), { select: Math.max(0, Math.min(st.sel, n - 2)) }), n < 2)) : null;
    const name = h("input", { type: "text", className: "sp-ph-name", value: p.name || "", placeholder: `Phase ${i + 1}`, "data-fk": `name:${i}`, "aria-label": `Phase ${i + 1} name`, maxlength: 40 });
    name.addEventListener("change", () => edit((cc) => { cc.phases[i].name = name.value.trim(); }, { select: i }));
    const green = h("input", { type: "number", min: 5, max: 180, step: 1, value: p.green_s, "data-fk": `green:${i}`, "aria-label": `Phase ${i + 1} green seconds` });
    green.addEventListener("change", () => edit((cc) => { cc.phases[i].green_s = clampGreen(green.value); }, { select: i }));
    th.append(h("div", { className: "sp-ph-top" }, pick, menuBtn), ...(menu ? [menu] : []), name, h("label", { className: "sp-green" }, h("span", { text: "Green" }), green, h("span", { text: "s" })));
    return th;
  }

  function warningsEl(s0, conflicts, unserved) {
    const box = h("div", { className: "sp-warn", role: "status", "aria-live": "polite", hidden: !conflicts.length && !unserved.length });
    if (!conflicts.length && !unserved.length) return box;
    box.append(h("strong", { text: "Check this plan" }));
    const ul = h("ul", {});
    for (const x of conflicts) ul.append(h("li", { text: describeConflict(s0, x).replace(/^Conflicting greens in /, "") }));
    for (const u of unserved) ul.append(h("li", { text: `${moveLabel(s0, u)} is red in every phase. Make it green somewhere, or ban the turn.` }));
    box.append(ul, h("p", { className: "sp-warn-foot", text: "These are warnings only: the plan still runs. Cells outlined in orange are the conflicting greens." }));
    return box;
  }

  document.addEventListener("pointerdown", (e) => {
    if (st.openMenu != null && !e.target.closest(".sp-pop, .sp-ph-menu")) { st.openMenu = null; if (host.isConnected) render(true); }
  });

  return {
    refresh: () => render(false),
    render: () => render(true),
    undo,
    select: (i) => { st.sel = i; render(true); },
    get selected() { return st.sel; },
    get undoDepth() { return st.undo.length; },
  };
}
