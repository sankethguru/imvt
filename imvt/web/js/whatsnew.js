/* "What's new" drawer: lists the releases from /static/CHANGELOG.md, newest first. Opened from the version chip
 * (header) or the more menu on phones. Tracks the last version the user saw in localStorage. */
import { parseChangelog, itemsHtml, GROUP_TITLES, CHANGELOG_URL, releaseUrl } from "./changelog.js";

export const SEEN_KEY = "imvt.whatsnew.seen";

const TOAST_KEY = "imvt.whatsnew.toasted";
function readKey(k) { try { return localStorage.getItem(k); } catch { return null; } }
function writeKey(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } }
const readSeen = () => readKey(SEEN_KEY);
const writeSeen = (v) => writeKey(SEEN_KEY, v);

const FOCUSABLE = 'a[href], button:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** initWhatsNew({ version, toast }) wires the chip, menu item and drawer. `toast` is the app's toast function. */
export function initWhatsNew({ version, toast }) {
  const chip = document.getElementById("whatsnew-chip");
  const menuBtn = document.getElementById("whatsnew-menu-btn");
  const dlg = document.getElementById("whatsnew-dlg");
  if (!chip || !dlg || !version) return;

  const label = `What's new in IMVT v${version}`;
  chip.textContent = `v${version}`;
  chip.hidden = false;
  chip.setAttribute("aria-label", label);
  chip.title = "What's new";
  if (menuBtn) { menuBtn.hidden = false; menuBtn.textContent = `What's new · v${version}`; menuBtn.setAttribute("aria-label", label); }

  const markSeen = () => { writeSeen(version); chip.classList.remove("has-new"); menuBtn && menuBtn.classList.remove("has-new"); chip.setAttribute("aria-label", label); };

  let loaded = null;
  const load = () => loaded || (loaded = fetch("/static/CHANGELOG.md", { cache: "no-cache" })
    .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.text(); })
    .then(parseChangelog));

  const body = document.getElementById("whatsnew-body");
  const render = (releases) => {
    body.textContent = "";
    if (!releases.length) { body.innerHTML = '<p class="wn-empty">No release notes yet.</p>'; return; }
    for (const rel of releases) {
      const current = rel.version === version;
      const det = document.createElement("details");
      det.className = "wn-release" + (current ? " current" : "");
      det.open = current;
      const sum = document.createElement("summary");
      const v = document.createElement("span"); v.className = "wn-ver"; v.textContent = `v${rel.version}`;
      sum.append(v);
      if (current) { const b = document.createElement("span"); b.className = "wn-badge"; b.textContent = "This release"; sum.append(b); }
      if (rel.date) { const d = document.createElement("time"); d.className = "wn-date"; d.dateTime = rel.date; d.textContent = rel.date; sum.append(d); }
      det.append(sum);
      const inner = document.createElement("div"); inner.className = "wn-groups";
      for (const [key, title] of GROUP_TITLES) {
        const items = rel.sections[key];
        if (!items.length) continue;
        const sec = document.createElement("section"); sec.className = `wn-group ${key}`;
        sec.innerHTML = `<h3>${title}</h3>${itemsHtml(items)}`;
        inner.append(sec);
      }
      det.append(inner);
      body.append(det);
    }
  };

  const foot = document.getElementById("whatsnew-links");
  foot.innerHTML = `<a href="${CHANGELOG_URL}" target="_blank" rel="noopener noreferrer">Full changelog on GitHub</a>` +
    `<a href="${releaseUrl(version)}" target="_blank" rel="noopener noreferrer">Release page for v${version}</a>`;

  let opener = null;
  const open = (from) => {
    if (dlg.open) return;
    opener = from || document.activeElement;
    body.innerHTML = '<p class="wn-empty" role="status">Loading&hellip;</p>';
    load().then(render).catch(() => {
      loaded = null;
      body.innerHTML = '<p class="wn-empty" role="alert">Could not load the release notes. Use the link below.</p>';
    });
    dlg.showModal();
    markSeen();
    document.getElementById("whatsnew-close").focus();
  };
  const close = () => dlg.close();
  dlg.addEventListener("close", () => { if (opener && opener.focus && document.contains(opener)) opener.focus(); });
  document.getElementById("whatsnew-close").addEventListener("click", close);
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });   // click on the backdrop
  dlg.addEventListener("keydown", (e) => {                                      // keep Tab inside the drawer
    if (e.key !== "Tab") return;
    const els = [...dlg.querySelectorAll(FOCUSABLE)].filter((n) => n.offsetParent !== null || n === document.activeElement);
    if (!els.length) return;
    const first = els[0], last = els[els.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  chip.addEventListener("click", () => open(chip));
  if (menuBtn) menuBtn.addEventListener("click", () => open(document.getElementById("more-btn")));

  // new-version indicator: a dot until the panel is opened; a toast once per new version.
  // A first-ever visit has nothing to compare with, so it is recorded silently.
  const seen = readSeen();
  if (!seen) markSeen();
  else if (seen !== version) {
    chip.classList.add("has-new"); menuBtn && menuBtn.classList.add("has-new");
    chip.setAttribute("aria-label", `${label} (new)`);
    if (toast && readKey(TOAST_KEY) !== version) {
      writeKey(TOAST_KEY, version);
      toast(`Updated to v${version} \u2014 see what's new`, { kind: "info", key: "whatsnew", actions: [{ label: "What's new", onClick: () => open(chip) }] });
    }
  }
  return { open, close };
}
