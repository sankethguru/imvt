// v0.12 road panel rows: "Entry flare  [-] +1 lane [+]  over [30] m", the same for "Exit flare", and "Corner  Auto | Sharp | Normal | Smooth | Custom".
// Pure DOM + flares.js calls; the editor owns commit/undo and redraws after an edit (like lane-changes-ui.js).
import * as F from "./flares.js";

const lanesText = (n) => (n > 0 ? `+${n} lane${n === 1 ? "" : "s"}` : "None");
const SIDES = [["entry", "Entry flare", "Extra lanes at the junction on the incoming side that taper away over this distance"], ["exit", "Exit flare", "Extra lanes at the junction on the outgoing side that taper away over this distance"]];
const CORNER_LABELS = { auto: "Auto", sharp: "Sharp", normal: "Normal", smooth: "Smooth", custom: "Custom" };

/**
 * createFlareUi({ h, icon, ICONS, getScenario, getSelected, commit, commitMerge }) -> { el, sync(arm) }
 *   `el` goes into the road card (between the bus lane and the Lane changes sections); `sync(arm)` refreshes it for the selected road.
 */
export function createFlareUi({ h, icon, ICONS, getScenario, getSelected, commit, commitMerge }) {
  const root = h("div", { class: "fl-card", "data-section": "flares" });
  const rows = {};
  let customCorner = false;   // the Custom segment was picked (even while the radius equals a preset)
  let lastId = null;
  const edit = (side, patch, mergeKey) => {
    const sc = getScenario(), id = getSelected();
    const next = F.setFlare(sc, id, side, patch);
    if (next === sc) return sync(armNow());
    if (mergeKey) commitMerge(next, `fl:${id}:${side}:${mergeKey}`); else commit(next);
  };
  const armNow = () => getScenario().approaches.find((a) => a.id === getSelected());

  for (const [side, label, tip] of SIDES) {
    const r = { side };
    r.val = h("output", { class: "ime-val fl-extra", "data-field": `${side}_flare_extra`, text: "None" });
    r.minus = h("button", { type: "button", class: "ime-step fl-minus", "aria-label": `${label}: one lane fewer`, onclick: () => edit(side, { extra: (F.flareOf(armNow(), side)?.extra || 0) - 1 }, "extra") }, icon(["M6 12h12"], 18));
    r.plus = h("button", { type: "button", class: "ime-step fl-plus", "aria-label": `${label}: one lane more`, onclick: () => edit(side, { extra: (F.flareOf(armNow(), side)?.extra || 0) + 1 }, "extra") }, icon(ICONS.add, 18));
    r.len = h("input", { type: "number", min: F.FLARE.lenMin, max: F.FLARE.lenMax, step: 1, class: "ime-num fl-len", "data-field": `${side}_flare_len`, "aria-label": `${label}: length in metres`,
      onchange: () => { const v = Number(r.len.value); if (r.len.value === "" || !Number.isFinite(v)) return sync(armNow()); edit(side, { length: v }); } });
    r.reason = h("div", { class: "fl-reason", hidden: true });
    r.el = h("div", { class: "ime-row fl-row", "data-side": side, title: tip },
      h("span", { class: "ime-lbl", text: label }),
      h("div", { class: "fl-ctl" },
        h("div", { class: "ime-stepper" }, r.minus, r.val, r.plus),
        h("label", { class: "fl-over" }, h("span", { text: "over" }), r.len, h("span", { class: "ime-unit", text: "m" }))));
    rows[side] = r;
    root.append(r.el, r.reason);
  }

  const cornerBtns = Object.keys(CORNER_LABELS).map((k) => h("button", { type: "button", class: "ime-seg fl-corner-btn", "data-val": k, "aria-pressed": "false", text: CORNER_LABELS[k],
    onclick: () => pickCorner(k) }));
  const cornerIn = h("input", { type: "number", min: F.CORNER_LIMITS[0], max: F.CORNER_LIMITS[1], step: 0.5, class: "ime-num fl-corner-num", "data-field": "corner_radius_m", "aria-label": "Corner radius in metres",
    onchange: () => { const v = Number(cornerIn.value); if (cornerIn.value === "" || !Number.isFinite(v)) return sync(armNow()); customCorner = true; commit(F.setCornerRadius(getScenario(), getSelected(), v)); } });
  const cornerCustom = h("div", { class: "ime-custom fl-corner-custom" }, cornerIn, h("span", { text: "m radius (3–50)" }));
  const cornerRow = h("div", { class: "ime-row col fl-corner", "data-row": "corner" },
    h("span", { class: "ime-lbl", text: "Corner" }),
    h("div", { class: "ime-segs", role: "group", "aria-label": "Corner" }, cornerBtns), cornerCustom,
    h("div", { class: "fl-hint", text: "Kerb corner radius where this road meets the junction. Each corner uses the average of its two roads." }));
  root.append(cornerRow);

  function pickCorner(k) {
    const sc = getScenario(), id = getSelected();
    if (k === "custom") {
      customCorner = true;
      const a = armNow();
      if (a.corner_radius_m == null) { commit(F.setCornerRadius(sc, id, F.CORNER_CUSTOM_DEFAULT)); return; }
      sync(a); cornerIn.focus(); cornerIn.select();
      return;
    }
    customCorner = false;
    commit(F.setCornerRadius(sc, id, F.CORNER_PRESETS.find(([n]) => n === k)[1]));
    sync(armNow());
  }

  function sync(arm) {
    if (!arm) return root;
    if (arm.id !== lastId) { lastId = arm.id; customCorner = false; }
    for (const [side] of SIDES) {
      const r = rows[side], f = F.flareOf(arm, side), block = F.flareBlock(arm, side);
      const extra = f ? f.extra : 0, max = F.flareMaxExtra(arm, side);
      r.val.textContent = lanesText(extra);
      r.minus.disabled = !!block || extra <= 0;
      r.plus.disabled = !!block || extra >= max;
      r.len.disabled = !!block || extra <= 0;
      if (document.activeElement !== r.len) r.len.value = String(f ? f.length : F.FLARE.lenDefault);
      r.len.max = String(Math.min(F.FLARE.lenMax, Math.max(F.FLARE.lenMin, Math.floor((Number(arm.length_m) || 120) - 1))));
      r.reason.hidden = !block; r.reason.textContent = block || "";
    }
    const preset = F.cornerPresetOf(arm);
    const showCustom = customCorner || preset === "custom";
    for (const b of cornerBtns) b.setAttribute("aria-pressed", String(b.dataset.val === "custom" ? showCustom : !showCustom && b.dataset.val === preset));
    cornerCustom.hidden = !showCustom;
    if (document.activeElement !== cornerIn) cornerIn.value = arm.corner_radius_m != null ? String(arm.corner_radius_m) : String(F.CORNER_CUSTOM_DEFAULT);
    return root;
  }
  return { el: root, sync, rows };
}
