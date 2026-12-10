/* Markdown, safely: agents' replies, the Secretary's and Study's messages, Markdown artifacts.
   Everything goes in through h() as text; links only http(s). md(h, text) returns nodes. */

export function inline(h, s) {
  const out = [];
  // Bare web addresses and `https://…` in code are links too (only http/https; trailing punctuation stays text).
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\((https?:\/\/[^)\s]+)\))|(https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]])|(\*[^*\n]+\*|_[^_\n]+_)/g;
  const link = (href, kid) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, kid);
  let i = 0, m;
  while ((m = re.exec(s))) {
    if (m.index > i) out.push(s.slice(i, m.index));
    if (m[1]) { const c = m[1].slice(1, -1); out.push(/^https?:\/\/\S+$/.test(c) ? link(c, h('code', null, c)) : h('code', null, c)); }
    else if (m[5]) out.push(link(m[5], m[5]));
    else if (m[2]) out.push(h('b', null, m[2].slice(2, -2)));
    else if (m[3]) out.push(h('a', { href: m[4], target: '_blank', rel: 'noopener noreferrer' }, m[3].slice(1, m[3].indexOf(']('))));
    else out.push(h('i', null, m[6].slice(1, -1)));
    i = m.index + m[0].length;
  }
  if (i < s.length) out.push(s.slice(i));
  return out;
}
export function md(h, text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0;
  const isTable = (a, b) => /^\s*\|.*\|\s*$/.test(a || '') && /^\s*\|[\s:|-]+\|\s*$/.test(b || '');
  const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const body = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++]);
      i++; out.push(h('pre', { class: 'bld-pre' }, h('code', null, body.join('\n')))); continue;
    }
    const hd = /^(#{1,4})\s+(.*)$/.exec(l);
    if (hd) { out.push(h('h' + Math.min(6, hd[1].length + 2), { class: 'bld-h' }, inline(h, hd[2]))); i++; continue; }
    if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(l)) { out.push(h('hr')); i++; continue; }
    if (isTable(l, lines[i + 1])) {
      const head = cells(l); i += 2; const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push(h('div', { class: 'bld-tblw' }, h('table', { class: 'bld-tbl' }, h('thead', null, h('tr', null, head.map(c => h('th', null, inline(h, c))))),
        h('tbody', null, rows.map(r => h('tr', null, r.map(c => h('td', null, inline(h, c))))))))); continue;
    }
    if (/^\s*>/.test(l)) {
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(h('blockquote', null, md(h, body.join('\n')))); continue;
    }
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(l);
    if (li) {
      const ordered = /\d/.test(li[2]); const items = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (!m) { if (/^\s{2,}\S/.test(lines[i]) && items.length) { items[items.length - 1].push(' ' + lines[i].trim()); i++; continue; } break; }
        const box = /^\[( |x|X)\]\s+(.*)$/.exec(m[3]);
        items.push(box ? [h('span', { class: ['bld-cbx', box[1] !== ' ' && 'on'] }), box[2]] : [m[3]]); i++;
      }
      out.push(h(ordered ? 'ol' : 'ul', null, items.map(parts => h('li', null, parts.map(p => typeof p === 'string' ? inline(h, p) : p))))); continue;
    }
    if (!l.trim()) { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|\s*>|\s*([-*+]|\d+[.)])\s)/.test(lines[i]) && !isTable(lines[i], lines[i + 1])) para.push(lines[i++]);
    out.push(h('p', null, para.map((p, k) => [k ? h('br') : null, inline(h, p)])));
  }
  return out;
}

