// Connection status is not evidence that a model is still composing a chat reply.
export function replyingAgents(agents, { connected, ready }) {
  if (!connected || !ready) return [];
  return Object.entries(agents || {}).filter(([, a]) => typeof a.replying === 'boolean' ? a.replying : a.busy && !a.reloading_extension);
}

// Only small, genuinely live batches at the current conversation tail animate.
export function animateLiveBatch({ following, visible, count, reducedMotion }) {
  return following && visible && !reducedMotion && count > 0 && count <= 4;
}
