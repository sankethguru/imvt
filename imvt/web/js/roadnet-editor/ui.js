// v0.14 draw roads: DOM pieces of the editor (tool rail, contextual bar, legend, junction panel, start card). No map logic here.
export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "text") el.textContent = v;
    else if (k === "className") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid);
  return el;
}

const ICONS = {
  select: "M5 3l12 8-5 1.5L9.5 18z", draw: "M3 17l4-1 9-9-3-3-9 9zM12 4l3 3",
  pan: "M10 3v14M3 10h14M10 3l-2 2M10 3l2 2M10 17l-2-2M10 17l2-2M3 10l2-2M3 10l2 2M17 10l-2-2M17 10l-2 2",
  undo: "M7 5L3 9l4 4M3 9h8a5 5 0 010 10", redo: "M13 5l4 4-4 4M17 9H9a5 5 0 000 10",
};
const icon = (k) => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"); s.setAttribute("viewBox", "0 0 20 20"); s.setAttribute("width", "20"); s.setAttribute("height", "20"); s.setAttribute("aria-hidden", "true"); const p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", ICONS[k]); p.setAttribute("fill", "none"); p.setAttribute("stroke", "currentColor"); p.setAttribute("stroke-width", "1.6"); p.setAttribute("stroke-linecap", "round"); p.setAttribute("stroke-linejoin", "round"); s.append(p); return s; };

const LEVELS = [["ground", "Ground"], ["flyover", "Flyover"], ["underpass", "Underpass"]];
const CONTROLS = [["signal", "Signal"], ["roundabout", "Roundabout"], ["give_way", "Give way"], ["uncontrolled", "Uncontrolled"]];
export const CONTROL_LABEL = Object.fromEntries(CONTROLS);

/** Tool rail + contextual bar + legend. `api` = { setTool, undo, redo, patch(field, value), finish, del, setGuide({on, opacity}) }. */
export function buildChrome(api) {
  const tools = {};
  const rail = h("div", { className: "rn-rail", role: "toolbar", "aria-label": "Draw roads tools" });
  for (const [k, label] of [["select", "Select"], ["draw", "Draw road"], ["pan", "Pan"]]) {
    tools[k] = h("button", { type: "button", className: "rn-tool", "data-tool": k, "aria-label": label, title: label, onclick: () => api.setTool(k) }, icon(k), h("span", { text: label }));
    rail.append(tools[k]);
  }
  const undo = h("button", { type: "button", className: "rn-tool", id: "rn-undo", "aria-label": "Undo", title: "Undo (Ctrl+Z)", onclick: api.undo }, icon("undo"), h("span", { text: "Undo" }));
  const redo = h("button", { type: "button", className: "rn-tool", id: "rn-redo", "aria-label": "Redo", title: "Redo (Ctrl+Y)", onclick: api.redo }, icon("redo"), h("span", { text: "Redo" }));
  rail.append(h("hr"), undo, redo);

  const seg = (name, label, opts, map = (v) => v) => {
    const wrap = h("div", { className: "rn-seg", role: "group", "aria-label": label });
    const btns = {};
    for (const [v, t] of opts) { btns[v] = h("button", { type: "button", "data-v": v, text: t, onclick: () => api.patch(name, map(v)) }); wrap.append(btns[v]); }
    return { wrap, btns };
  };
  const title = h("strong", { className: "rn-title", text: "New road" });
  const level = seg("level", "Starts at", LEVELS);
  const levelTo = seg("level_to", "Ends at", LEVELS);
  const dir = seg("oneway", "Direction", [["two", "Two-way"], ["one", "One-way"]], (v) => v === "one");
  const stepper = (field, label, lblText) => {
    const val = h("span", { className: "rn-lanes-val", text: "3" }), lbl = h("span", { className: "rn-lbl", text: lblText });
    const box = h("div", { className: "rn-step", role: "group", "aria-label": label },
      h("button", { type: "button", id: `rn-${field}-dec`, "aria-label": `Fewer ${label.toLowerCase()}`, text: "−", onclick: () => api.patch(field, -1) }), val,
      h("button", { type: "button", id: `rn-${field}-inc`, "aria-label": `More ${label.toLowerCase()}`, text: "+", onclick: () => api.patch(field, +1) }));
    return { val, lbl, field: h("div", { className: "rn-field" }, lbl, box) };
  };
  const lf = stepper("lanes_fwd", "Lanes forward", "Lanes →"), lb = stepper("lanes_back", "Lanes back", "Lanes ←");
  const reverse = h("button", { type: "button", className: "rn-rev", id: "rn-reverse", "aria-pressed": "false", title: "Reverse the direction of this road", text: "⇄ Reverse", onclick: () => api.patch("reverse", true) });
  const speed = h("select", { id: "rn-speed", "aria-label": "Speed", onchange: (e) => api.patch("speed_kmh", Number(e.target.value)) }, [30, 40, 50, 60, 80].map((v) => h("option", { value: v, text: `${v} km/h` })));
  const snap = h("input", { type: "checkbox", id: "rn-snap", checked: true, onchange: (e) => api.patch("snap", e.target.checked) });
  const finish = h("button", { type: "button", className: "primary rn-finish", id: "rn-finish", text: "Finish road", hidden: true, onclick: api.finish });
  const del = h("button", { type: "button", className: "rn-del", id: "rn-del", text: "Delete road", hidden: true, onclick: api.del });
  const split = h("button", { type: "button", className: "rn-split", id: "rn-split", "aria-pressed": "false", title: "Cut the selected road in two at a point you click, so each side can have its own lanes", text: "Split here", hidden: true, onclick: api.split });
  const bar = h("div", { className: "rn-bar", role: "group", "aria-label": "Road settings" },
    title,
    h("div", { className: "rn-field" }, h("span", { className: "rn-lbl", text: "Starts at" }), level.wrap),
    h("div", { className: "rn-field" }, h("span", { className: "rn-lbl", text: "Ends at" }), levelTo.wrap),
    h("div", { className: "rn-field" }, dir.wrap, reverse),
    lf.field, lb.field,
    h("label", { className: "rn-field rn-desk" }, h("span", { className: "rn-lbl", text: "Speed" }), speed),
    h("label", { className: "rn-field rn-chk rn-desk" }, snap, h("span", { text: "Snap to tracing guide" })),
    finish, split, del);

  const guideOn = h("input", { type: "checkbox", id: "rn-guide-on", checked: true, onchange: () => api.setGuide() });
  const guideVal = h("b", { id: "rn-guide-val", text: "40%" });
  const guideRange = h("input", { type: "range", id: "rn-guide-range", min: "10", max: "100", step: "5", value: "40", "aria-label": "Tracing guide opacity", oninput: () => api.setGuide() });
  const sw = (cls, t) => h("span", { className: "rn-sw-item" }, h("i", { className: `rn-sw ${cls}` }), t);
  const legBody = h("div", { className: "rn-leg-body", id: "rn-leg-body", hidden: true },
    h("div", { className: "rn-leg-h", text: "ROAD LEVELS" }),
    sw("g", "Ground"), sw("f", "Flyover"), sw("u", "Underpass"), sw("r", "Ramp (climbs between levels)"),
    h("label", { className: "rn-guide" }, guideOn, h("span", { text: "Tracing guide (map)" })),
    h("label", { className: "rn-guide" }, h("span", { text: "Opacity" }), guideRange, guideVal));
  const legBtn = h("button", { type: "button", className: "rn-leg-btn", id: "rn-leg-btn", "aria-expanded": "false", "aria-controls": "rn-leg-body", text: "Levels", onclick: () => {
    const on = legBody.hidden; legBody.hidden = !on; legBtn.setAttribute("aria-expanded", on ? "true" : "false");
  } });
  const legend = h("div", { className: "rn-legend" }, legBtn, legBody);

  return { rail, bar, legend, tools, parts: { title, level, levelTo, dir, reverse, lanesFwdVal: lf.val, lanesFwdLbl: lf.lbl, lanesBackVal: lb.val, backField: lb.field, speed, snap, finish, split, del, undo, redo, guideOn, guideRange, guideVal } };
}

/** Junction panel. cb = { choose(key, control), select(key), traffic(id), next() }. */
export function renderPanel(root, result, selKey, cb) {
  const js = (result && result.junctions) || [];
  const real = js.filter((j) => j.kind === "junction");
  const todo = real.filter((j) => j.needsSetup);
  root.replaceChildren(
    h("div", { className: "rn-phr" }, h("h2", { className: "rn-ph", text: `Junctions IMVT found (${js.length})` }), h("button", { type: "button", className: "rn-pclose", id: "rn-pclose", "aria-label": "Collapse junctions panel", title: "Collapse", text: "×", onclick: cb.keep })),
    h("p", { className: "rn-pl", text: "Wherever two roads meet at the same level, IMVT adds a junction and asks how it’s controlled." }),
    ...(js.length ? js.map((j) => {
      const auto = j.kind !== "junction";
      const names = (j.roads || []).map((r) => (typeof r === "string" ? r : r.id || r.road || "")).filter(Boolean);
      const sub = auto ? `${j.kind === "merge" ? "Ramp merge" : "Ramp diverge"} · automatic` : `${names.length || ""} roads meet at ${j.level} level`.replace(/^ /, "");
      return h("div", { className: `rn-j${j.key === selKey ? " sel" : ""}${j.needsSetup && !auto ? " todo" : ""}`, "data-key": j.key, "data-kind": j.kind, onclick: () => cb.select(j.key) },
        h("div", { className: "rn-jh" }, h("span", { className: `rn-jb ${auto ? "auto" : ""}`, text: j.id }), h("span", { className: "rn-jt", text: `${j.id} · ${sub}` })),
        auto ? h("p", { className: "rn-jn", text: j.kind === "merge" ? "The ramp gives way to the main road. No signal needed." : "Traffic leaves onto the ramp (20% by default). No signal needed." })
          : h("div", {},
            j.controlAuto ? h("p", { className: "rn-jn rn-auto", text: "Signal · automatic timing. Pick a control below to confirm or change it." }) : j.needsSetup ? h("p", { className: "rn-jn warn", text: "Not set up yet" }) : null,
            h("div", { className: "rn-jc", role: "group", "aria-label": `How is ${j.id} controlled?` },
              CONTROLS.map(([v, t]) => h("button", { type: "button", "data-control": v, className: j.control === v && !j.needsSetup ? "on" : "", "aria-pressed": j.control === v && !j.needsSetup ? "true" : "false", text: t, onclick: (e) => { e.stopPropagation(); cb.choose(j.key, v); } }))),
            !j.needsSetup ? h("button", { type: "button", className: "rn-jlink", text: "Turn percentages…", onclick: (e) => { e.stopPropagation(); cb.traffic(j.id); } }) : null,
            j.key === selKey && cb.arm ? h("div", { className: "rn-arms", role: "group", "aria-label": `Roads at ${j.id}` },
              h("span", { className: "rn-arms-l", text: "Road settings:" }),
              Object.keys(j.armRoads || {}).map((id) => h("button", { type: "button", className: `rn-arm${cb.armSel === id ? " on" : ""}`, "data-arm": id, "aria-pressed": cb.armSel === id ? "true" : "false", title: `Open the road panel for ${id}: free left, bus lane, flare, zebra, divider, lanes, flyover`, text: id, onclick: (e) => { e.stopPropagation(); cb.arm(id); } }))) : null));
    }) : [h("p", { className: "rn-jn", text: "None yet. Draw two roads that cross to see one." })]),
    h("p", { className: "rn-pl", text: "Roads on different levels pass over or under each other without a junction." }),
    h("div", { className: "rn-pf" },
      h("button", { type: "button", id: "rn-keep", text: "Keep drawing", onclick: cb.keep }),
      todo.length ? h("button", { type: "button", className: "primary", id: "rn-next", text: `Next: set up ${todo[0].id}`, onclick: () => cb.select(todo[0].key) }) : null));
}

/** The Start screen card. */
export function buildStart(onPick, onClose) {
  const opt = (id, t, d, badge, mode) => h("button", { type: "button", className: "rn-opt", id, onclick: () => onPick(mode) },
    h("span", {}, h("strong", { text: t }), badge ? h("em", { className: "rn-rec", text: badge }) : null, h("span", { className: "rn-od", text: d })), h("span", { "aria-hidden": "true", text: "›" }));
  const step = (n, t, d) => h("li", {}, h("b", { text: n }), h("span", {}, h("strong", { text: t }), h("span", { text: d })));
  return h("div", { className: "rn-start", role: "dialog", "aria-label": "Start by drawing a road" },
    h("div", { className: "rn-card" },
      h("button", { type: "button", className: "rn-x", "aria-label": "Close", text: "×", onclick: onClose }),
      h("h2", { text: "Start by drawing a road" }),
      h("p", { text: "Draw your roads as lines. IMVT finds the junctions where roads meet and asks how each one is controlled." }),
      opt("rn-start-blank", "Draw on a blank map", "Start with an empty canvas and draw every road yourself.", "", "blank"),
      opt("rn-start-trace", "Trace over the map", "Show a faint map as a tracing guide and draw over it.", "Recommended", "trace"),
      opt("rn-start-import", "Import roads near a point (beta)", "Pull in nearby roads automatically, then tidy them up.", "", "import"),
      h("ol", { className: "rn-steps" }, step("1", "Draw roads", "Pick a level, then click to add points."), step("2", "IMVT finds junctions", "Where roads meet at the same level."), step("3", "Set up each junction", "Signal, roundabout, give way or none."))));
}
