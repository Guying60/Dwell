/**
 * MAIN-world keepalive shim injected at document_start (zero innerHTML/eval, CSP safe).
 *
 * Chromium/Edge pauses window.requestAnimationFrame (0 FPS) and sets document.hidden=true
 * in background tabs, causing modern React/Framer-Motion chat apps (Meta Muse) to stop
 * committing received streaming tokens to the DOM until the user clicks the tab.
 *
 * While an active hub turn is in flight, this shim:
 *   1. Reports document.hidden=false / document.visibilityState='visible' to the page.
 *   2. Flushes queued requestAnimationFrame callbacks whenever the extension's Service Worker
 *      drives `__qq_hub_flush_raf__` (every 350ms, bypassing background timer clamping).
 *   3. On a stalled native send only, notifies page focus listeners without activating the tab.
 * Foreground and idle pages use the real visibility and focus state.
 */
(() => {
  // MAIN survives runtime.reload(). Protocol 2 means frame, visibility and
  // pending-wake support. It does not change with the extension build.
  const installed = globalThis.__QQ_HUB_PAGE_KEEPALIVE_LOADED__;
  if (installed === 2 || installed === '1.0.2') return true;
  const legacy = installed === true;
  if (installed !== undefined && !legacy) return false;
  if (legacy && (window.requestAnimationFrame?.name !== 'qqHubRaf' ||
      window.cancelAnimationFrame?.name !== 'qqHubCaf' ||
      !Object.getOwnPropertyDescriptor(document, 'hidden')?.get ||
      !Object.getOwnPropertyDescriptor(document, 'visibilityState')?.get)) return false;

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
  let restoreFocus = null;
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

  function installFrameHooks() {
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
  }

  // 1.0.1 owns the live rAF queue and already listens for start/end. Keep
  // that queue and add only the missing focus and window notifications.
  if (!legacy) installFrameHooks();

  // Like a native visibilitychange, reach listeners on both document and window.
  function notifyVisibility(documentAlreadyNotified = false) {
    if (documentAlreadyNotified) window.dispatchEvent(new Event('visibilitychange'));
    else document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  }

  window.addEventListener('__qq_hub_pending_wake__', event => {
    // An image wake can request a diagnostic ACK. It is not a send receipt or
    // authorization; it only reports whether this installed MAIN handler ran.
    let imageWakeTicket;
    try {
      const ticket = event.detail?.imageWakeTicket;
      if (Number.isSafeInteger(ticket) && ticket > 0) imageWakeTicket = ticket;
    } catch {}
    const realHidden = isReallyHidden();
    const wasActive = turnActive;
    let applied = false;
    try {
      if (!wasActive || !realHidden) return;
      if (!restoreFocus) {
        const previous = Object.getOwnPropertyDescriptor(document, 'hasFocus');
        const nativeHasFocus = document.hasFocus.bind(document);
        const hasFocus = () => (turnActive && isReallyHidden() && !document.hidden) || nativeHasFocus();
        try {
          Object.defineProperty(document, 'hasFocus', { configurable: true, value: hasFocus });
          restoreFocus = () => {
            if (document.hasFocus !== hasFocus) return;
            if (previous) Object.defineProperty(document, 'hasFocus', previous);
            else delete document.hasFocus;
          };
        } catch {}
      }
      notifyVisibility();
      window.dispatchEvent(new FocusEvent('focus'));
      window.dispatchEvent(new Event('__qq_hub_flush_raf__'));
      applied = true;
    } finally {
      if (imageWakeTicket !== undefined) {
        try {
          window.dispatchEvent(new CustomEvent('__qq_hub_pending_wake_ack__', {detail:{
            imageWakeTicket, handled:true, applied, realHidden, turnActive:wasActive,
            pageVisible:document.visibilityState === 'visible', pageFocused:document.hasFocus() === true,
          }}));
        } catch {}
      }
    }
  });
  // Older already-injected protocol-2 pages remain usable, but cannot report
  // this new diagnostic ACK until the original page is refreshed.
  globalThis.__QQ_HUB_PAGE_WAKE_ACK__ = 1;

  window.addEventListener('__qq_hub_turn_start__', () => {
    const wasActive = turnActive;
    turnActive = true;
    if (isReallyHidden()) {
      if (!wasActive) notifyVisibility(legacy);
      if (!legacy) flushPendingRaf();
    }
  });

  window.addEventListener('__qq_hub_turn_end__', () => {
    const wasActive = turnActive;
    turnActive = false;
    if (restoreFocus) {
      restoreFocus();
      restoreFocus = null;
      if (isReallyHidden()) window.dispatchEvent(new FocusEvent('blur'));
    }
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (wasActive && isReallyHidden()) notifyVisibility(legacy);
  });

  document.addEventListener('visibilitychange', () => {
    if (!isReallyHidden()) {
      restoreFocus?.();
      restoreFocus = null;
      if (!legacy) flushPendingRaf();
    }
  });
  globalThis.__QQ_HUB_PAGE_KEEPALIVE_LOADED__ = 2;
  return true;
})();
