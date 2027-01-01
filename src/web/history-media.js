// Late media belongs to the original history row, not to the live message stream.
const MEDIA_ID = /^[a-zA-Z0-9_-]+\.(?:png|jpg|gif|webp)$/;

function sameScope(a, b) {
  return Boolean(a && b && a.ownerQq === b.ownerQq && a.groupId === b.groupId);
}

function validImages(images) {
  return Array.isArray(images) && images.length > 0 && images.length <= 4 && images.every(image =>
    image && typeof image.id === 'string' && MEDIA_ID.test(image.id) && image.url === `/api/media/${image.id}`);
}

// The backend emits a full image list; treat it as additive to protect newer
// images from stale page/reconnect snapshots and duplicate update events.
function mergeImages(entry, images) {
  const previous = Array.isArray(entry.images) ? entry.images : [];
  const ids = new Set(previous.map(image => image.id));
  const added = [];
  for (const image of images) {
    if (ids.has(image.id)) continue;
    ids.add(image.id);
    added.push(image);
  }
  if (added.length) entry.images = [...previous, ...added];
  return added.length > 0;
}

export class HistoryMediaUpdates {
  constructor(limit = 600) { this.limit = limit; this.pending = new Map(); }

  clear() { this.pending.clear(); }

  accept(update, scope, version, lists) {
    if (!Number.isSafeInteger(update?.historySeq) || update.historySeq < 1 ||
        !sameScope(update.historyScope, scope) || update.historyVersion !== version ||
        !Number.isSafeInteger(version) || !validImages(update.images)) return false;
    const previous = this.pending.get(update.historySeq);
    const patch = previous && sameScope(previous.historyScope, scope) && previous.historyVersion === version
      ? previous : { historySeq: update.historySeq, historyScope: { ...scope }, historyVersion: version, images: [] };
    mergeImages(patch, update.images);
    this.pending.delete(update.historySeq);
    this.pending.set(update.historySeq, patch);
    while (this.pending.size > this.limit) this.pending.delete(this.pending.keys().next().value);
    for (const list of lists) this.apply(list, scope, version);
    return true;
  }

  apply(entries, scope, version) {
    for (const entry of entries) {
      const patch = this.pending.get(entry.historySeq);
      if (patch && patch.historyVersion === version && sameScope(patch.historyScope, scope) && sameScope(entry.historyScope, scope)) {
        mergeImages(entry, patch.images);
      }
    }
    return entries;
  }
}
