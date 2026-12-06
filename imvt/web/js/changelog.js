/* Pure helpers for the "What's new" panel: parse the Keep a Changelog file and render a small markdown subset.
 * No DOM access here, so the node tests can import it. */

const GROUPS = { added: "added", changed: "changed", fixed: "fixed" };

/** parseChangelog(md) -> [{ version, date, sections: { added: [], changed: [], fixed: [] } }], newest first as written.
 * "Unreleased" is skipped. Each item is the bullet text (continuation lines joined) with `children` for nested bullets:
 * { text, children: [{ text, children }] }. Other "###" groups (Removed, Security, ...) are ignored. */
export function parseChangelog(md) {
  const releases = [];
  let rel = null, group = null, stack = [];
  for (const raw of String(md || "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    let m = /^##\s+\[([^\]]+)\](?:\s*-\s*(\S+))?/.exec(line);
    if (m) {
      group = null; stack = [];
      if (/^unreleased$/i.test(m[1].trim())) { rel = null; continue; }
      rel = { version: m[1].trim(), date: m[2] || "", sections: { added: [], changed: [], fixed: [] } };
      releases.push(rel);
      continue;
    }
    if (!rel) continue;
    m = /^###\s+(.+)$/.exec(line);
    if (m) { group = GROUPS[m[1].trim().toLowerCase()] || null; stack = []; continue; }
    if (!group) continue;
    m = /^(\s*)[-*]\s+(.*)$/.exec(line);
    if (m) {
      const depth = Math.floor(m[1].replace(/\t/g, "  ").length / 2);
      const item = { text: m[2].trim(), children: [] };
      while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
      if (stack.length) stack[stack.length - 1].item.children.push(item);
      else rel.sections[group].push(item);
      stack.push({ depth, item });
    } else if (line.trim() && stack.length && /^\s+\S/.test(line)) {
      const top = stack[stack.length - 1].item;
      top.text += " " + line.trim();
    } else if (!line.trim()) {
      /* blank line: keep the current list */
    }
  }
  return releases;
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Inline markdown subset -> safe HTML: **bold**, *italic*, `code`, [text](http(s) url). Everything else is escaped. */
export function inlineMd(text) {
  const codes = [];
  let s = String(text).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?![*\w])/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[+i])}</code>`);
}

/** Items -> nested <ul> HTML. */
export function itemsHtml(items) {
  if (!items.length) return "";
  return `<ul>${items.map((it) => `<li>${inlineMd(it.text)}${itemsHtml(it.children)}</li>`).join("")}</ul>`;
}

export const GROUP_TITLES = [["added", "New features"], ["changed", "Changes"], ["fixed", "Bug fixes"]];
export const CHANGELOG_URL = "https://github.com/sankethguru/imvt/blob/main/CHANGELOG.md";
export const releaseUrl = (version) => `https://github.com/sankethguru/imvt/releases/tag/v${version}`;
