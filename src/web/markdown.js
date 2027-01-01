/* Render chat markdown without trusting message HTML or link schemes. */
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = s => String(s).replace(/[&<>"']/g, c => ESC[c]);

function inline(src) {
  let out = '', end = 0;
  const tokens = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s<>\)]+)\)|(https?:\/\/[^\s<]+[^\s<.,;:!?)\]）。，！？])|(^|[\s(（])@([\p{L}\p{N}_-]+)/gu;
  for (const m of src.matchAll(tokens)) {
    out += esc(src.slice(end, m.index));
    if (m[1]) out += `<code>${esc(m[1])}</code>`;
    else if (m[2]) out += `<strong>${inline(m[2])}</strong>`;
    else if (m[4] || m[5]) {
      const url = esc(m[4] || m[5]);
      out += `<a href="${url}" target="_blank" rel="noopener noreferrer">${esc(m[3] || m[5])}</a>`;
    } else out += `${esc(m[6])}<span class="mention">@${esc(m[7])}</span>`;
    end = m.index + m[0].length;
  }
  return out + esc(src.slice(end));
}

function blocks(src) {
  // Older bridge versions split a list marker from its text with blank lines.
  src = src.replace(/(^|\n)([ \t]*(?:[-+*]|\d+\.))[ \t]*\n[ \t]*\n[ \t]*(?=\S)/g, '$1$2 ');
  const lines = src.split('\n');
  const listItem = line => line?.match(/^([ \t]*)([-+*]|\d+\.)[ \t]+(.+)$/);
  const kind = m => /^\d/.test(m[2]) ? 'ol' : 'ul';
  let i = 0;
  function list(first) {
    const tag = kind(first), depth = first[1].length;
    let out = `<${tag}${tag === 'ol' && parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : ''}>`;
    while (i < lines.length) {
      const item = listItem(lines[i]);
      if (!item || item[1].length !== depth || kind(item) !== tag) break;
      out += `<li>${inline(item[3])}`;
      i++;
      while (i < lines.length) {
        const child = listItem(lines[i]);
        if (child && child[1].length > depth) out += list(child);
        else break;
      }
      out += '</li>';
      // A loose list still has one list, not several widely spaced bullets.
      let next = i;
      while (lines[next] === '') next++;
      const candidate = listItem(lines[next]);
      if (candidate && candidate[1].length === depth && kind(candidate) === tag) i = next;
    }
    return `${out}</${tag}>`;
  }
  let out = '';
  while (i < lines.length) {
    const item = listItem(lines[i]);
    if (item) out += list(item);
    else {
      const heading = lines[i].match(/^(#{1,6})[ \t]+(.+)$/);
      out += heading ? `<div class="md-heading">${inline(heading[2])}</div>` : inline(lines[i]);
      i++;
      if (i < lines.length && !listItem(lines[i]) && !heading) out += '\n';
    }
  }
  return out;
}

export function md(src) {
  const parts = String(src ?? '').replace(/\r\n/g, '\n').split('```');
  const isCodeAt = i => i >= 0 && i < parts.length - 1 && i % 2 === 1;
  return parts.map((part, i) => {
    if (isCodeAt(i)) {
      const nl = part.indexOf('\n');
      const lang = nl > -1 && /^[\w+#.-]*$/.test(part.slice(0, nl).trim()) ? part.slice(0, nl).trim() : null;
      const code = lang !== null ? part.slice(nl + 1) : part;
      return `<pre class="code"${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(code.replace(/\n$/, ''))}</code></pre>`;
    }
    let raw = i % 2 ? '```' + part : part;
    if (isCodeAt(i - 1)) raw = raw.replace(/^\n/, '');
    if (isCodeAt(i + 1)) raw = raw.replace(/\n$/, '');
    return blocks(raw);
  }).join('');
}
