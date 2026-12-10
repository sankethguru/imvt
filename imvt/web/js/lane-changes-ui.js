// The "Lane changes" section of the road panel (v0.11): per direction a list of changes
//   "Incoming · 2 lanes at the junction -> 1 lane beyond 80 m · taper Auto (50 m)"  with a lanes stepper, a distance, the taper and a delete button,
// and the "+ Incoming change" / "+ Outgoing change" buttons. Pure DOM + scenario-edit.js calls; the map editor owns the handles on the map.
import * as E from "./scenario-edit.js";
import { autoTaperM, busLaneLimit } from "./lane-changes.js";
import { makeProfile } from "./lane-changes.js";

const DIRS = [["in", "Incoming", "Entry lanes: traffic heading for the junction"], ["out", "Outgoing", "Exit lanes: traffic leaving the junction"]];
export const laneWord = (n) => `${n} lane${n === 1 ? "" : "s"}`;
const fmtM = (v) => `${+(+v).toFixed(1)}`;

/**
 * createLaneChangeUi({ h, icon, ICONS, getScenario, getSelected, commit, commitMerge, afterEdit })
 *   h, icon, ICONS  the editor's DOM helpers (map-editor.js)
 *   commit(next, rejectMsg?) / commitMerge(next, key, rejectMsg?)  the editor's undoable commits
 *   afterEdit()     called after an edit so the editor can redraw
 * -> { el, sync(arm) }   `el` goes into the road card, `sync(arm)` refreshes it for the selected road.
 */
export function createLaneChangeUi({ h, icon, ICONS, getScenario, getSelected, commit, commitMerge }) {
  const root = h("div", { class: "lc-card", "data-section": "lane-changes" },
    h("div", { class: "lc-head" }, h("span", { class: "lc-title", text: "Lane changes" })),
    h("div", { class: "lc-sub", text: "Where the number of lanes changes along the road. The lanes at the junction stay as set above." }));
  const groups = {};
  for (const [dir, label, tip] of DIRS) {
    const list = h("div", { class: "lc-list", "data-dir": dir });
    const add = h("button", { type: "button", class: "ime-seg lc-add", "data-action": `add-${dir}`, title: tip,
      onclick: () => { const id = getSelected(); const ok = commit(E.addLaneChange(getScenario(), id, dir), "That direction already has the most changes it can have."); if (ok) { /* the editor re-syncs the card */ } }, text: `+ ${label} change` });
    const reason = h("div", { class: "lc-reason", hidden: true });
    groups[dir] = { list, add, reason, rows: [], key: "" };
    root.append(h("div", { class: "lc-group", "data-dir": dir }, list, reason, add));
  }
  const note = h("div", { class: "lc-note", hidden: true });
  root.append(note);

  function buildRow(dir, label) {
    const r = {};
    r.sum = h("div", { class: "lc-sum" });
    r.lanesVal = h("output", { class: "ime-val lc-lanes-val", text: "–" });
    r.lanesMinus = h("button", { type: "button", class: "ime-step", "aria-label": `${label} change: fewer lanes beyond`, onclick: () => edit(r, { lanes: cur(r).lanes - 1 }, "lc-lanes") }, icon(["M6 12h12"], 18));
    r.lanesPlus = h("button", { type: "button", class: "ime-step", "aria-label": `${label} change: more lanes beyond`, onclick: () => edit(r, { lanes: cur(r).lanes + 1 }, "lc-lanes") }, icon(ICONS.add, 18));
    r.dist = h("input", { type: "number", min: 5, max: 2000, step: 1, class: "ime-num lc-num", "data-field": "lc_s", "aria-label": `${label} change: distance from the junction in metres`,
      onchange: () => { const v = Number(r.dist.value); if (r.dist.value === "" || !Number.isFinite(v)) return refresh(); edit(r, { s_m: v }); } });
    r.auto = h("button", { type: "button", class: "ime-seg lc-auto", "data-val": "auto", "aria-pressed": "true", onclick: () => edit(r, { taper_m: null }) });
    r.custom = h("button", { type: "button", class: "ime-seg lc-custom", "data-val": "custom", "aria-pressed": "false", text: "Custom",
      onclick: () => { const arm = E.laneChangesOf(armNow(), dir)[r.idxInDir]; edit(r, { taper_m: arm && arm.taper_m != null ? arm.taper_m : autoOf() }); } });
    r.taper = h("input", { type: "number", min: 5, max: 300, step: 1, class: "ime-num lc-num lc-taper-num", "data-field": "lc_taper", "aria-label": `${label} change: taper length in metres`,
      onchange: () => { const v = Number(r.taper.value); if (r.taper.value === "" || !Number.isFinite(v)) return refresh(); edit(r, { taper_m: v }); } });
    r.del = h("button", { type: "button", class: "ime-step lc-del", "aria-label": `Delete this ${label.toLowerCase()} lane change`, title: "Delete this lane change", onclick: () => commit(E.removeLaneChange(getScenario(), getSelected(), r.index)) }, icon(ICONS.trash, 18));
    r.dir = dir; r.label = label;
    r.el = h("div", { class: "lc-row", "data-dir": dir },
      r.sum,
      h("div", { class: "lc-ctl" },
        h("div", { class: "lc-fld" }, h("span", { class: "lc-lbl", text: "Lanes beyond" }), h("div", { class: "ime-stepper" }, r.lanesMinus, r.lanesVal, r.lanesPlus)),
        h("label", { class: "lc-fld" }, h("span", { class: "lc-lbl", text: "Distance" }), h("span", { class: "lc-in" }, r.dist, h("em", { text: "m" }))),
        h("div", { class: "lc-fld lc-fld-taper" }, h("span", { class: "lc-lbl", text: "Taper" }),
          h("div", { class: "lc-taper" }, r.auto, r.custom, h("span", { class: "lc-in lc-taper-in" }, r.taper, h("em", { text: "m" })))),
        r.del));
    return r;
  }
  const armNow = () => getScenario().approaches.find((a) => a.id === getSelected());
  const autoOf = () => { const a = armNow(); return autoTaperM((a && a.speed_kmh) || E.DEFAULT_SPEED_KMH); };
  const cur = (r) => E.laneChangesOf(armNow(), r.dir)[r.idxInDir];
  /** Edit through the road's full sorted list (the index in `r.index` is where the change sits in `lane_changes`). */
  function edit(r, patch, mergeKey) {
    const sc = getScenario(), id = getSelected();
    const next = E.updateLaneChange(sc, id, r.index, patch);
    if (next === sc) return refresh();
    const key = mergeKey ? `lc:${id}:${r.dir}:${r.idxInDir}:${mergeKey}` : null;
    if (key) commitMerge(next, key); else commit(next);
  }
  let lastArm = null;
  const refresh = () => { if (lastArm) sync(lastArm); };

  function sync(arm) {
    lastArm = arm;
    const all = Array.isArray(arm.lane_changes) ? arm.lane_changes : [];
    const auto = autoTaperM(arm.speed_kmh ?? E.DEFAULT_SPEED_KMH);
    let any = false;
    for (const [dir, label] of DIRS) {
      const g = groups[dir];
      const block = E.laneChangeBlock(arm, dir);
      const mine = E.laneChangesOf(arm, dir);
      g.add.disabled = !!block || mine.length >= 8;
      g.reason.hidden = !block; g.reason.textContent = block ? `${label}: ${block.charAt(0).toLowerCase()}${block.slice(1)}` : "";
      g.add.title = block || (mine.length >= 8 ? "At most 8 changes per direction" : g.add.title);
      while (g.rows.length > mine.length) g.rows.pop().el.remove();
      while (g.rows.length < mine.length) { const r = buildRow(dir, label); g.rows.push(r); g.list.append(r.el); }
      let prev = E.laneCountAt(arm, dir);
      mine.forEach((c, i) => {
        any = true;
        const r = g.rows[i];
        r.index = all.findIndex((x) => x.direction === dir && x.s_m === c.s_m); r.idxInDir = i;
        const taperTxt = c.taper_m == null ? `Auto (${auto} m)` : `${fmtM(c.taper_m)} m`;
        r.sum.textContent = `${label} · ${laneWord(prev)}${i === 0 ? " at the junction" : ""} → ${laneWord(c.lanes)} beyond ${fmtM(c.s_m)} m · taper ${taperTxt}`;
        r.lanesVal.textContent = String(c.lanes);
        r.lanesMinus.disabled = c.lanes <= 1; r.lanesPlus.disabled = c.lanes >= 8;
        r.dist.max = String(E.laneChangeMax(arm));
        if (document.activeElement !== r.dist) r.dist.value = String(+(+c.s_m).toFixed(1));
        const isAuto = c.taper_m == null;
        r.auto.textContent = `Auto · ${auto} m`;
        r.auto.setAttribute("aria-pressed", String(isAuto)); r.custom.setAttribute("aria-pressed", String(!isAuto));
        r.taper.hidden = isAuto; r.taper.parentElement.hidden = isAuto;
        if (!isAuto && document.activeElement !== r.taper) r.taper.value = String(+(+c.taper_m).toFixed(1));
        prev = c.lanes;
      });
    }
    // bus lane: it only runs where the kerbside lane exists and the road has at least two lanes
    const inCh = E.laneChangesOf(arm, "in");
    let msg = "";
    if (arm.bus_lane && inCh.length && !arm.exit_only) {
      const p = makeProfile(arm.lanes, inCh, arm.speed_kmh ?? E.DEFAULT_SPEED_KMH);
      const lim = busLaneLimit(p);
      if (Number.isFinite(lim)) msg = `The bus lane is clipped to the first ${Math.round(lim)} m from the junction: beyond that the road has fewer than 2 lanes, or its kerbside lane is a different one.`;
    }
    note.hidden = !msg; note.textContent = msg;
    root.classList.toggle("on", any);
    return root;
  }
  return { el: root, sync, groups };
}
