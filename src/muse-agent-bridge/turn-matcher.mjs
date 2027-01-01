/**
 * Pure, DOM-independent helpers for anchoring a Muse chat turn to the newly sent
 * user message and collecting ONLY assistant replies that appear strictly after it.
 *
 * Eliminates the cold-start / late-hydration race where naive `assistant.count() > before`
 * mistakes newly rendered historical assistant messages for a brand-new reply.
 */

const PURE_PASS_BUBBLE_RE =
  /^[\s"'`\[\]【】()（）.。!！,，~～-]*(PASS|SKIP|NO[_\s-]?REPLY|SILENCE|暂不回复|不回复|跳过|略过)[\s"'`\[\]【】()（）.。!！,，~～-]*$/i;

export function normalizePromptText(text) {
  return String(text || '')
    .replace(/^(?:你|用户消息|助手消息|You|User message|Assistant message)\s*[:：]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildPromptFingerprints(prompt) {
  const norm = normalizePromptText(prompt);
  if (!norm) return { norm: '', head: '', tail: '' };
  const head = norm.slice(0, Math.min(48, norm.length));
  const tail = norm.length > 48 ? norm.slice(-Math.min(48, norm.length)) : head;
  return { norm, head, tail };
}

export function matchesPromptText(candidateText, prompt) {
  const fp = typeof prompt === 'string' ? buildPromptFingerprints(prompt) : prompt;
  if (!fp || !fp.norm) return false;
  const cand = normalizePromptText(candidateText);
  if (!cand) return false;
  if (cand === fp.norm) return true;
  if (cand.includes(fp.norm) || fp.norm.includes(cand)) {
    const shorter = Math.min(cand.length, fp.norm.length);
    const longer = Math.max(cand.length, fp.norm.length);
    if (shorter >= 12 || shorter / Math.max(1, longer) >= 0.5) return true;
  }
  if (fp.head.length >= 16 && cand.includes(fp.head)) return true;
  if (fp.tail.length >= 16 && cand.includes(fp.tail)) return true;
  return false;
}

/**
 * Takes a pre-send snapshot of all message items currently in the DOM.
 * @param {Array<{id?: string, role: string, text?: string}>} messages
 */
export function createTurnSnapshot(messages = []) {
  const knownMessageIds = new Set();
  const knownUserIds = new Set();
  const knownAssistantIds = new Set();
  let userCount = 0;
  let assistantCount = 0;
  let lastUserId = '';
  let lastAssistantId = '';

  for (const m of messages) {
    const id = String(m?.id || '').trim();
    const role = String(m?.role || '').toLowerCase();
    if (id) knownMessageIds.add(id);
    if (role === 'user') {
      userCount += 1;
      if (id) {
        knownUserIds.add(id);
        lastUserId = id;
      }
    } else if (role === 'assistant') {
      assistantCount += 1;
      if (id) {
        knownAssistantIds.add(id);
        lastAssistantId = id;
      }
    }
  }

  return {
    knownMessageIds,
    knownUserIds,
    knownAssistantIds,
    userCount,
    assistantCount,
    lastUserId,
    lastAssistantId,
    anchorUserId: '',
    anchorFallbackIndex: -1,
  };
}

/**
 * Locates the newly sent user message (anchoring by `data-message-id` once discovered)
 * and returns ONLY the assistant messages strictly after it (and before any subsequent user turn).
 *
 * @param {Array<{id?: string, role: string, text?: string, hasMedia?: boolean}>} messages
 * @param {ReturnType<typeof createTurnSnapshot>} snapshot
 * @param {{ prompt?: string, hasFiles?: boolean }} opts
 */
export function resolveAnchoredTurn(messages, snapshot, { prompt = '', hasFiles = false } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const fp = buildPromptFingerprints(prompt);
  let anchorIndex = -1;

  // 1. If we already locked onto the user message's unique data-message-id, re-find its current index
  //    (survives historical pagination prepending older messages above it).
  if (snapshot.anchorUserId) {
    anchorIndex = list.findIndex(
      (m) => String(m?.role || '').toLowerCase() === 'user' && String(m?.id || '').trim() === snapshot.anchorUserId,
    );
  }

  // 2. Otherwise search from the bottom up for our newly sent user message.
  if (anchorIndex === -1) {
    // 2a. Prefer a brand-new user message (not in knownUserIds) matching our prompt text.
    if (fp.norm) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const m = list[i];
        if (String(m?.role || '').toLowerCase() !== 'user') continue;
        const id = String(m?.id || '').trim();
        if (id && snapshot.knownUserIds.has(id)) continue;
        if (matchesPromptText(m?.text || '', fp)) {
          anchorIndex = i;
          if (id) snapshot.anchorUserId = id;
          break;
        }
      }
    }

    // 2b. For image/file-only turns (empty prompt), or when the UI altered prompt whitespace/formatting,
    //     accept a brand-new user message (strictly new ID or count > snapshot.userCount) when prompt is empty
    //     or when we already had a non-empty baseline.
    if (anchorIndex === -1 && (!fp.norm || (hasFiles && snapshot.userCount > 0))) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const m = list[i];
        if (String(m?.role || '').toLowerCase() !== 'user') continue;
        const id = String(m?.id || '').trim();
        if (id && snapshot.knownUserIds.has(id)) continue;
        if (id || i >= snapshot.userCount) {
          anchorIndex = i;
          if (id) snapshot.anchorUserId = id;
          break;
        }
      }
    }

    // 2c. Fallback for DOMs without data-message-id: match prompt on a user bubble beyond pre-send user count.
    if (anchorIndex === -1 && fp.norm) {
      let seenUsers = 0;
      for (let i = 0; i < list.length; i += 1) {
        const m = list[i];
        if (String(m?.role || '').toLowerCase() !== 'user') continue;
        seenUsers += 1;
        const id = String(m?.id || '').trim();
        if (id && snapshot.knownUserIds.has(id)) continue;
        if (seenUsers > snapshot.userCount && matchesPromptText(m?.text || '', fp)) {
          anchorIndex = i;
          if (id) snapshot.anchorUserId = id;
        }
      }
    }
  }

  if (anchorIndex === -1) {
    return {
      anchored: false,
      anchorIndex: -1,
      anchorUserId: snapshot.anchorUserId || '',
      assistantMessages: [],
      combinedText: '',
      hasMedia: false,
    };
  }

  // 3. Collect ONLY assistant messages strictly AFTER anchorIndex, stopping if another user message starts later.
  const assistantMessages = [];
  for (let i = anchorIndex + 1; i < list.length; i += 1) {
    const m = list[i];
    const role = String(m?.role || '').toLowerCase();
    if (role === 'user') break;
    if (role !== 'assistant') continue;
    const id = String(m?.id || '').trim();
    if (id && snapshot.knownAssistantIds.has(id)) continue;
    assistantMessages.push(m);
  }

  const texts = assistantMessages
    .map((m) => String(m?.text || '').trim())
    .filter(Boolean);
  const nonPassTexts = texts.filter((t) => !PURE_PASS_BUBBLE_RE.test(t));
  const finalTexts = nonPassTexts.length > 0 ? nonPassTexts : texts;
  const hasMedia = assistantMessages.some((m) => Boolean(m?.hasMedia));

  return {
    anchored: true,
    anchorIndex,
    anchorUserId: snapshot.anchorUserId || String(list[anchorIndex]?.id || '').trim(),
    assistantMessages,
    combinedText: finalTexts.join('\n\n').trim(),
    hasMedia,
  };
}
