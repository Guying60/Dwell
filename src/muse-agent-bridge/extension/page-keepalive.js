/**
 * MAIN-world keepalive shim injected at document_start (zero innerHTML/eval, CSP safe).
 *
 * Chromium/Edge pauses window.requestAnimationFrame (0 FPS) and sets document.hidden=true
 * in background tabs, causing modern React/Framer-Motion chat apps (Meta Muse) to stop
 * committing received streaming tokens to the DOM until the user clicks the tab.
 *
 * While an active hub turn is in flight (`__qq_hub_turn_state__`), this shim:
 *   1. Reports document.hidden=false / document.visibilityState='visible' to the page.
 *   2. Flushes queued requestAnimationFrame callbacks whenever the extension's Service Worker
 *      drives `__qq_hub_flush_raf__` (every 350ms, bypassing background timer clamping).
 * When the tab is foregrounded or idle, native requestAnimationFrame & visibility apply untouched.
 */
(() => {
  // Existing tabs may already have the document_start shim; don't wrap rAF twice.
  if (globalThis.__QQ_HUB_PAGE_KEEPALIVE_LOADED__) return true;
  globalThis.__QQ_HUB_PAGE_KEEPALIVE_LOADED__ = true;

  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCaf = window.cancelAnimationFrame.bind(window);
  const hiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
  const visDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');

  const isReallyHidden = () => {
    try {
      return hiddenDesc?.get ? Boolean(hiddenDesc.get.call(document)) : false;
    } catch {
      return false;
    }
  };

  let turnActive = false;
  let nextId = 1;
  const pending = new Map(); // id -> { cb, nativeId }
  let fallbackTimer = null;

  function flushPendingRaf() {
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (pending.size === 0) return;
    const batch = Array.from(pending.entries());
    pending.clear();
    const ts = performance.now();
    for (const [, item] of batch) {
      if (item.nativeId != null) {
        try { nativeCaf(item.nativeId); } catch {}
      }
      try { item.cb(ts); } catch {}
    }
  }

  window.requestAnimationFrame = function qqHubRaf(cb) {
    if (typeof cb !== 'function') return nativeRaf(cb);
    const id = nextId++;
    const item = { cb, nativeId: null };
    pending.set(id, item);

    if (!isReallyHidden() || !turnActive) {
      item.nativeId = nativeRaf((ts) => {
        if (!pending.delete(id)) return;
        cb(ts);
      });
    } else if (turnActive && !fallbackTimer) {
      fallbackTimer = setTimeout(flushPendingRaf, 250);
    }
    return id;
  };

  window.cancelAnimationFrame = function qqHubCaf(id) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    if (item.nativeId != null) {
      try { nativeCaf(item.nativeId); } catch {}
    }
  };

  try {
    if (hiddenDesc?.configurable && hiddenDesc.get) {
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get() {
          return turnActive ? false : hiddenDesc.get.call(document);
        },
      });
    }
    if (visDesc?.configurable && visDesc.get) {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get() {
          return turnActive ? 'visible' : visDesc.get.call(document);
        },
      });
    }
  } catch {}

  window.addEventListener('__qq_hub_flush_raf__', () => {
    if (isReallyHidden()) flushPendingRaf();
  });

  window.addEventListener('__qq_hub_turn_start__', () => {
    const wasActive = turnActive;
    turnActive = true;
    if (isReallyHidden()) {
      if (!wasActive) {
        try { document.dispatchEvent(new Event('visibilitychange')); } catch {}
      }
      flushPendingRaf();
    }
  });

  window.addEventListener('__qq_hub_turn_end__', () => {
    const wasActive = turnActive;
    turnActive = false;
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (wasActive && isReallyHidden()) {
      try { document.dispatchEvent(new Event('visibilitychange')); } catch {}
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!isReallyHidden()) flushPendingRaf();
  });
  return true;
})();
