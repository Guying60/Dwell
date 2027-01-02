const MEDIA_ID = /^[a-zA-Z0-9_-]+\.(?:png|jpg|gif|webp)$(?![\s\S])/;
const safeImage = image => image && typeof image.id === 'string' &&
  MEDIA_ID.test(image.id) && image.id.length <= 128 && image.url === `/api/media/${image.id}`;

export function hasHistoryImage(raw) {
  if (typeof raw !== 'string') return 0;
  try {
    const images = JSON.parse(raw);
    return Array.isArray(images) && images.some(safeImage) ? 1 : 0;
  } catch { return 0; }
}

function imageDescriptors(images) {
  return (Array.isArray(images) ? images : []).filter(safeImage).map(image => ({
    id: image.id, url: image.url,
    filename: typeof image.filename === 'string' ? image.filename.slice(0, 128) : image.id,
    ...(typeof image.mime === 'string' && /^image\/(png|jpeg|gif|webp)$/.test(image.mime) ? { mime: image.mime } : {}),
    ...(Number.isSafeInteger(image.size) && image.size >= 0 ? { size: image.size } : {}),
  }));
}

const lowerASCII = value => value.replace(/[A-Z]/g, c => c.toLowerCase());
const textValue = entry => typeof entry.text === 'string' && entry.text !== '[图片]' ? entry.text : '';
const SNIPPET_SIZE = 320;
function snippet(text, q) {
  if (text.length <= SNIPPET_SIZE) return text;
  const match = q ? lowerASCII(text).indexOf(lowerASCII(q)) : -1;
  let start = Math.max(0, Math.min(text.length - SNIPPET_SIZE, match - Math.floor((SNIPPET_SIZE - q.length) / 2)));
  let end = Math.min(text.length, start + SNIPPET_SIZE);
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end++;
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

export function searchHistoryRows(db, scope, { q = '', mode = 'all', sender = 'all', from = null, to = null, before = null, limit = 40 } = {}) {
  const role = "json_extract(entry, '$.role')";
  const rawText = "json_extract(entry, '$.text')";
  const body = `CASE WHEN json_type(entry, '$.text') = 'text' AND ${rawText} != '[图片]' THEN ${rawText} ELSE '' END`;
  const time = "json_extract(entry, '$.timestamp')";
  const filters = ['owner = ?', 'group_id = ?', `${role} != 'system'`];
  const values = [scope.ownerQq, scope.groupId];
  const add = (filter, value) => { filters.push(filter); values.push(value); };
  if (sender !== 'all') add(`${role} = ?`, sender);
  if (before !== null) add('seq < ?', before);
  if (from !== null || to !== null) filters.push("json_type(entry, '$.timestamp') = 'integer'");
  if (from !== null) add(`${time} >= ?`, from);
  if (to !== null) add(`${time} < ?`, to);
  if (mode === 'text') filters.push(`length(trim(${body})) > 0`);
  if (mode === 'image') filters.push("history_has_image(json_extract(entry, '$.images')) = 1");
  if (q) add(`instr(lower(${body}), lower(?)) > 0`, q);
  const rows = db.prepare(`SELECT seq, entry FROM history WHERE ${filters.join(' AND ')} ORDER BY seq DESC LIMIT ?`).all(...values, limit + 1);
  const items = rows.slice(0, limit).map(row => {
    const entry = JSON.parse(row.entry);
    return {
      historySeq: row.seq,
      role: entry.role,
      senderName: typeof entry.senderName === 'string' ? entry.senderName.slice(0, 128) : '',
      timestamp: Number.isSafeInteger(entry.timestamp) ? entry.timestamp : null,
      text: snippet(textValue(entry), q),
      images: imageDescriptors(entry.images),
    };
  });
  return { items, hasMore: rows.length > limit, before: items.at(-1)?.historySeq ?? null };
}
