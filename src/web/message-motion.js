// Connection status is not evidence that a model is still composing a chat reply.
export function replyingAgents(agents, { connected, ready }) {
  if (!connected || !ready) return [];
  return Object.entries(agents || {}).filter(([, a]) => typeof a.replying === 'boolean' ? a.replying : a.busy && !a.reloading_extension);
}

// Only small, genuinely live batches at the current conversation tail animate.
export function animateLiveBatch({ following, visible, count, reducedMotion }) {
  return following && visible && !reducedMotion && count > 0 && count <= 4;
}

// Reveal a short line like ink, a moderate response top-to-bottom, and a long
// response with a simple fade. Do not split or rewrite rendered Markdown/text.
export function contentRevealClass(text) {
  const value = String(text || '');
  if (value.length > 1000 || (value.match(/\n/g) || []).length > 18) return 'reveal-soft';
  if (value.length > 0 && value.length <= 48 && !/\n|```|^#{1,6}\s|^[-*+]\s|^\d+\.\s/.test(value)) return 'reveal-inline';
  return value.length ? 'reveal-flow' : 'reveal-soft';
}
