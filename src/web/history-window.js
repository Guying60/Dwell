// Stable server sequences (not timestamps or text) identify history rows, including system logs.
export const HISTORY_WINDOW_LIMIT = 600;
export const HISTORY_PAGE_SIZE = 80;

export function mergeHistory(older, newer) {
  const bySeq = new Map();
  for (const entry of [...older, ...newer]) if (Number.isSafeInteger(entry.historySeq)) bySeq.set(entry.historySeq, entry);
  return [...bySeq.values()].sort((a,b) => a.historySeq - b.historySeq);
}

export function prependHistory(current, older, limit = HISTORY_WINDOW_LIMIT) {
  // Prefer the current view for overlaps: live delivery updates may have arrived while fetching.
  const merged = mergeHistory(older, current);
  return { entries: merged.slice(0, limit), detached: merged.length > limit };
}

export function appendHistory(current, newer, limit = HISTORY_WINDOW_LIMIT) {
  // A forward page extends the same contiguous window. Keep current snapshots
  // for overlaps (delivery/media updates may be newer), trim only oldest rows.
  const merged = mergeHistory(newer, current);
  return { entries: merged.slice(-limit), trimmed: merged.length > limit };
}

export function mergeReconnect(current, latest, { reading, detached, limit = HISTORY_WINDOW_LIMIT } = {}) {
  if (!current.length || !reading) return { entries: latest.slice(-limit), detached: false };
  const visibleSeqs = new Set(current.map(e => e.historySeq));
  const overlap = latest.some(e => visibleSeqs.has(e.historySeq));
  if (!overlap || detached) {
    // No appending a distant recent snapshot across an unloaded gap.
    return { entries: mergeHistory(current, latest.filter(e => visibleSeqs.has(e.historySeq))), detached: true };
  }
  const result = mergeHistory(current, latest);
  return { entries: result.slice(0,limit), detached: result.length > limit };
}
