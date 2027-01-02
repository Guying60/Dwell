// Work at the caret, not at the beginning of the composer or the end of its text.
export function mentionAt(value, start, end = start) {
  if (start !== end) return null;
  const before = value.slice(0, start);
  const match = /[@＠]([^\s@＠]*)$/.exec(before);
  if (!match) return null;
  const marker = match.index;
  // A complete dotted mail domain is not a mention, even with the caret in it.
  // Bare "word@" is ambiguous; allow the menu, but never replace until selected.
  const domain = /^[A-Za-z0-9.-]+/.exec(value.slice(marker + 1))?.[0].replace(/\.+$/, '');
  if (/[A-Za-z0-9._%+-]+$/.test(value.slice(0, marker)) &&
      /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(domain || '')) return null;
  return { start: marker, end: start, query: match[1] };
}

export function replaceMention(value, fragment, name, agent) {
  let end = fragment.end;
  // If editing inside a known name, consume only its exact remaining characters.
  // At a newly typed bare @ preserve all existing right-side text.
  const query = fragment.query.toLowerCase();
  if (query) {
    for (const alias of [name, agent]) {
      if (!alias?.toLowerCase().startsWith(query)) continue;
      const rest = alias.slice(fragment.query.length);
      if (rest && value.slice(end, end + rest.length).toLowerCase() === rest.toLowerCase()) {
        end += rest.length;
        break;
      }
    }
  }
  const after = value.slice(end);
  const mention = `@${name}${/^\s/.test(after) ? '' : ' '}`;
  const left = value.slice(0, fragment.start) + mention;
  return { text: left + after, caret: left.length + (/^\s/.test(after) ? 1 : 0) };
}
