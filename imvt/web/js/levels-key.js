// Levels key + tracing guide of the template editor (v0.17), moved here from Draw roads (roadnet-editor/ui.js): a collapsible "Levels" key and a
// faint-map tracing guide (toggle + opacity) at the bottom-left of the map, above the simulation bar so the two never overlap.
export function createLevelsKey(map, { guide = { on: false, opacity: 0.4 } } = {}) {
  const host = map.getContainer().parentElement || map.getContainer();
  const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) { if (k === "text") e.textContent = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (v === true) e.setAttribute(k, ""); else if (v !== false && v != null) e.setAttribute(k, String(v)); }
    e.append(...kids);
    return e;
  };
  const sw = (cls, t) => el("span", { class: "lv-sw-item" }, el("i", { class: `lv-sw ${cls}` }), t);
  const on = el("input", { type: "checkbox", id: "lv-guide-on", checked: !!guide.on, onchange: () => apply() });
  const range = el("input", { type: "range", id: "lv-guide-range", min: "10", max: "100", step: "5", value: String(Math.round(guide.opacity * 100)), "aria-label": "Tracing guide opacity", oninput: () => apply() });
  const val = el("b", { id: "lv-guide-val", text: `${Math.round(guide.opacity * 100)}%` });
  const body = el("div", { class: "lv-body", id: "lv-body", hidden: true },
    el("div", { class: "lv-h", text: "ROAD LEVELS" }),
    sw("g", "Ground"), sw("f1", "Flyover 1"), sw("f2", "Flyover 2"), sw("u1", "Underpass 1"), sw("u2", "Underpass 2"), sw("r", "Ramp (climbs between levels)"), sw("m", "Merge point (M)"), sw("s", "Split point (S)"),
    el("label", { class: "lv-guide" }, on, el("span", { text: "Tracing guide (faint map)" })),
    el("label", { class: "lv-guide" }, el("span", { text: "Opacity" }), range, val));
  const btn = el("button", { type: "button", class: "lv-btn", id: "lv-btn", "aria-expanded": "false", "aria-controls": "lv-body", text: "Levels", onclick: () => {
    const open = body.hidden; body.hidden = !open; btn.setAttribute("aria-expanded", open ? "true" : "false");
  } });
  const root = el("div", { class: "lv-key", id: "lv-key" }, btn, body);
  host.append(root);
  if (typeof L !== "undefined" && L.DomEvent) { L.DomEvent.disableClickPropagation(root); L.DomEvent.disableScrollPropagation(root); }
  function apply() {
    const op = Number(range.value) / 100;
    val.textContent = `${Math.round(op * 100)}%`; range.disabled = !on.checked;
    const tp = map.getPane("tilePane");
    if (tp) tp.style.opacity = on.checked ? String(op) : "";
  }
  apply();
  return { root, apply, destroy() { const tp = map.getPane("tilePane"); if (tp) tp.style.opacity = ""; root.remove(); } };
}
