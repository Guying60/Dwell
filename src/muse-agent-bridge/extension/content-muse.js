/* eslint-disable no-console */
/**
 * Self-owned content script for Meta Muse (https://muse.ai) running directly in the
 * user's main Chrome/Edge browser.
 *
 * Key guarantees:
 *   - Strictly Trusted-Types / CSP compliant: zero innerHTML / outerHTML / eval.
 *   - Anchored turn capture: waits for history hydration (`data-initial-history-motion="complete"`),
 *     snapshots pre-send `data-message-id`s, anchors on the newly sent `user` message, and ONLY
 *     collects `assistant` replies positioned strictly after it — preventing stale historical
 *     replies from ever being returned on cold start or pagination.
 *   - Non-blocking live approval detection & remote click execution for `[data-hatch-composer-approval-stack]`.
 */
(() => {
  if (globalThis.__QQ_HUB_MUSE_AGENT_CONTENT_LOADED__) return;
  globalThis.__QQ_HUB_MUSE_AGENT_CONTENT_LOADED__ = true;
  const reloadInstance = globalThis.crypto?.randomUUID?.() || String(Date.now()) + Math.random();
  const CONTENT_VERSION = '1.0.14';

  const SELECTORS = {
    composerRoot: '[data-hatch-composer-root]',
    hydratedEditor: '[data-lexical-editor="true"], [data-hatch-composer-root] [contenteditable="true"], [data-hatch-composer-root] textarea',
    fallbackEditor: '[data-hatch-composer-prehydration-input], textarea',
    stopButton: '[data-testid="hatch-composer-stop-button"]',
    actionSlot: '[data-hatch-composer-action-slot]',
    fileInput: '[data-hatch-composer-root] input[type="file"]',
    message: '[data-message-item]',
    threadRow: '[data-testid="hatch-thread-row"]',
    errorNotice: '[data-testid="assistant-response-error-notice"]',
    approvalStack: '[data-hatch-composer-approval-stack]',
  };

  const BLOCKED_RE = /(?:captcha|recaptcha|verify you are human|unusual traffic|人机验证|异常流量)/i;
  const APPROVE_ALWAYS_RE = /(?:always\s*allow|allow\s*always|remember|trust\s*always|始终允许|总是允许|永久允许|以后都允许)/i;
  const APPROVE_RE = /^(?:allow|approve|confirm|continue|accept|grant|permit|proceed|run|yes|ok|authorize|允许|同意|确认|授权|继续|执行|批准|接受|好的|通过)(?:\b|\s|[（(]|$)/i;
  const DENY_RE = /^(?:deny|reject|cancel|decline|block|stop|no|dismiss|refuse|don't\s*allow|拒绝|取消|不允许|不同意|拦截|终止|放弃)(?:\b|\s|[（(]|$)/i;
  const IGNORE_SEND_BTN_RE = /(?:attach|upload|add file|microphone|voice|dictat|call|stop|停止|语音|麦克风|通话|附件|上传)/i;
  const PURE_PASS_BUBBLE_RE =
    /^[\s"'`\[\]【】()（）.。!！,，~～-]*(PASS|SKIP|NO[_\s-]?REPLY|SILENCE|暂不回复|不回复|跳过|略过)[\s"'`\[\]【】()（）.。!！,，~～-]*$/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let activeAbortController = null;
  let activeTaskId = null;
  const approvalDomRegistry = new Map();
  let lastApprovalSignature = '';
  let cachedAuthProbe = { ts: 0, state: null };
  const turnWakeResolvers = new Set();
  function diagnoseTurn(taskId, stage, fields = {}) {
    try {
      chrome.runtime.sendMessage({ type: 'CONTENT_TURN_DIAGNOSTIC', taskId, stage, fields: {
        hidden: document.hidden, focused: document.hasFocus(), contentVersion: CONTENT_VERSION, ...fields,
      } }).catch(() => {});
    } catch {}
  }

  function wakeTurnWaiter() {
    if (turnWakeResolvers.size === 0) return;
    const list = Array.from(turnWakeResolvers);
    turnWakeResolvers.clear();
    for (const fn of list) {
      try { fn(); } catch {}
    }
  }

  function waitNextTick(ms = 300, signal = null) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        turnWakeResolvers.delete(finish);
        signal?.removeEventListener?.('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      turnWakeResolvers.add(finish);
      signal?.addEventListener?.('abort', finish, { once: true });
    });
  }

  async function sleepUnthrottled(ms, signal = null) {
    const target = Date.now() + ms;
    while (Date.now() < target) {
      if (signal?.aborted) return;
      await waitNextTick(Math.min(target - Date.now(), 350), signal);
    }
  }

  function notifyPageKeepalive(eventName) {
    try {
      window.dispatchEvent(new Event(eventName));
      return true;
    } catch { return false; }
  }

  function acquireActiveTurnLock() {
    let release = () => {};
    try {
      if (typeof navigator !== 'undefined' && navigator.locks?.request) {
        const hold = new Promise((r) => { release = r; });
        navigator.locks.request('qq-hub-muse-active-turn', { mode: 'shared' }, () => hold).catch(() => {});
      }
    } catch {}
    return () => {
      try { release(); } catch {}
    };
  }

  function isVisible(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isEnabledButton(el) {
    if (!el || !isVisible(el)) return false;
    if (el.disabled) return false;
    if (el.getAttribute('aria-disabled') === 'true') return false;
    return true;
  }

  function cleanButtonLabel(el) {
    const aria = (el.getAttribute('aria-label') || '').trim();
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    return text || aria;
  }

  function stableHash(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < str.length; i += 1) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
  }

  function normalizePromptText(text) {
    return String(text || '')
      .replace(/^(?:你|用户消息|助手消息|You|User message|Assistant message)\s*[:：]\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function buildPromptFingerprints(prompt) {
    const norm = normalizePromptText(prompt);
    if (!norm) return { norm: '', head: '', tail: '' };
    const head = norm.slice(0, Math.min(48, norm.length));
    const tail = norm.length > 48 ? norm.slice(-Math.min(48, norm.length)) : head;
    return { norm, head, tail };
  }

  function matchesPromptText(candidateText, fp) {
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

  function findComposerInput({ allowFallback = false } = {}) {
    const hydrated = Array.from(document.querySelectorAll(SELECTORS.hydratedEditor)).filter(isVisible);
    if (hydrated.length > 0) return hydrated[hydrated.length - 1];
    if (allowFallback) {
      const fallback = Array.from(document.querySelectorAll(SELECTORS.fallbackEditor)).filter(isVisible);
      if (fallback.length > 0) return fallback[fallback.length - 1];
    }
    return null;
  }

  function findComposerRoot() {
    return document.querySelector(SELECTORS.composerRoot) || findComposerInput({ allowFallback: true })?.closest('form') || null;
  }

  function detectAuthStateSync() {
    if (/\/(?:login|signin|auth)\b/i.test(location.pathname)) return 'UNAUTHENTICATED';
    const bodyText = (document.body?.innerText || '').slice(0, 3000);
    if (BLOCKED_RE.test(bodyText)) return 'BLOCKED';
    if (findComposerInput({ allowFallback: true })) return 'READY';
    const loginBtn = Array.from(document.querySelectorAll('a, button')).find(
      (el) => isVisible(el) && /^(?:log\s*in|sign\s*in|continue with meta|登录|使用 meta 登录)/i.test(cleanButtonLabel(el)),
    );
    if (loginBtn) return 'UNAUTHENTICATED';
    return cachedAuthProbe.state || 'LOADING';
  }

  async function detectAuthStateAsync({ force = false } = {}) {
    const syncState = detectAuthStateSync();
    if (syncState === 'BLOCKED') return 'BLOCKED';
    const now = Date.now();
    if (!force && cachedAuthProbe.state && now - cachedAuthProbe.ts < 15_000) {
      return syncState === 'READY' ? 'READY' : cachedAuthProbe.state;
    }
    try {
      const res = await fetch('/api/auth/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(5000),
      });
      const json = await res.json().catch(() => null);
      const state = json && json.ok ? 'READY' : res.status === 401 || res.status === 403 || json?.ok === false ? 'UNAUTHENTICATED' : syncState;
      cachedAuthProbe = { ts: now, state };
      return state;
    } catch {
      return syncState;
    }
  }

  function readInputValue(input) {
    if (!input) return '';
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      return String(input.value || '');
    }
    return String(input.innerText || input.textContent || '');
  }

  async function setInputValue(input, text) {
    input.focus();
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(input, text);
      else input.value = text;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }

    // Clear existing content in Lexical / contenteditable
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(input);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand('delete', false);
    } catch {}

    // 1. Prefer synthetic ClipboardEvent('paste'): Lexical's PASTE_COMMAND preserves multiline
    //    text cleanly without ever misinterpreting '\n' as Enter-to-submit.
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const pasteEvt = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      input.dispatchEvent(pasteEvt);
      await sleepUnthrottled(80);
      if (readInputValue(input).trim().length > 0) return;
    } catch {}

    // 2. Fallback: execCommand('insertText') (proven on Lexical editors)
    try {
      input.focus();
      const inserted = document.execCommand('insertText', false, text);
      await sleepUnthrottled(80);
      if (inserted && readInputValue(input).trim().length > 0) return;
    } catch {}

    // 3. Final fallback: beforeinput + direct textContent + input event
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      input.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertFromPaste',
          data: text,
          dataTransfer: dt,
        }),
      );
      await sleepUnthrottled(60);
      if (readInputValue(input).trim().length > 0) return;
    } catch {}

    input.textContent = text;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }

  function reliableClick(el) {
    if (!el) return false;
    el.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerId: 1, isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.click();
      return true;
    } catch {
      try {
        el.click();
        return true;
      } catch {
        return false;
      }
    }
  }

  function findStopButton() {
    const btn = Array.from(document.querySelectorAll(SELECTORS.stopButton)).find(isVisible);
    return btn || null;
  }

  function isMuseGenerating() {
    if (findStopButton()) return true;
    const root = findComposerRoot();
    if (root && root.getAttribute('aria-busy') === 'true') return true;
    return false;
  }

  function findSendButton(composerRoot) {
    const scope = composerRoot || document;
    const directSelectors = [
      `${SELECTORS.actionSlot} button[aria-label*="Send" i]`,
      `${SELECTORS.actionSlot} button[aria-label*="发送"]`,
      'button[aria-label*="Send message" i]',
      'button[aria-label="Send" i]',
      'button[aria-label*="发送"]',
      'button[type="submit"]',
    ];
    for (const sel of directSelectors) {
      const btn = Array.from(scope.querySelectorAll(sel)).find(
        (b) => isEnabledButton(b) && !b.matches(SELECTORS.stopButton),
      );
      if (btn) return btn;
    }

    const slot = scope.querySelector(SELECTORS.actionSlot);
    if (slot) {
      const slotBtns = Array.from(slot.querySelectorAll('button')).filter((b) => {
        if (!isEnabledButton(b) || b.matches(SELECTORS.stopButton) || b.hasAttribute('aria-pressed')) return false;
        const descriptor = [
          cleanButtonLabel(b),
          b.getAttribute('aria-label') || '',
          b.getAttribute('data-pel-click') || '',
          b.getAttribute('title') || '',
        ].join(' ');
        return !IGNORE_SEND_BTN_RE.test(descriptor);
      });
      if (slotBtns.length > 0) return slotBtns[slotBtns.length - 1];
    }
    return null;
  }

  function dispatchEnterKey(input, { ctrlKey = false } = {}) {
    input.focus();
    const opts = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      ctrlKey,
      bubbles: true,
      cancelable: true,
    };
    input.dispatchEvent(new KeyboardEvent('keydown', opts));
    input.dispatchEvent(new KeyboardEvent('keypress', opts));
    input.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  function base64ToFile(item) {
    const bin = atob(String(item.base64 || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], item.filename || 'image.png', { type: item.mimeType || 'image/png' });
  }

  async function attachFilesToComposer(input, composerRoot, files) {
    if (!Array.isArray(files) || files.length === 0) return;
    const dt = new DataTransfer();
    for (const f of files) {
      if (f?.base64) dt.items.add(base64ToFile(f));
    }
    if (dt.files.length === 0) return;

    const fileInput =
      document.querySelector(SELECTORS.fileInput) ||
      composerRoot?.querySelector('input[type="file"]') ||
      document.querySelector('input[type="file"]');

    if (fileInput) {
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await sleepUnthrottled(900);
      return;
    }

    input.focus();
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    await sleepUnthrottled(900);
  }

  /**
   * Extracts clean text from a Muse `[data-message-item]` without mutating the live DOM.
   * Strips buttons, SVGs, toolbars, and hidden `.sr-only` surrogates; falls back to the
   * accessibility surrogate (with role prefix stripped) for offscreen virtualized items.
   */
  function extractMuseMessageText(el) {
    const clone = el.cloneNode(true);
    if (!(clone instanceof HTMLElement)) return '';

    const surrogate = clone.querySelector('[data-message-accessibility-surrogate="true"]');
    const surrogateText = surrogate ? (surrogate.textContent || '').trim() : '';

    const removeSelectors = [
      'button',
      '[role="toolbar"]',
      '[aria-hidden="true"]',
      'svg',
      '[data-message-accessibility-surrogate="true"]',
      '[data-message-search-surrogate="true"]',
      '.sr-only',
    ];
    for (const sel of removeSelectors) {
      clone.querySelectorAll(sel).forEach((n) => n.remove());
    }

    const parts = [];
    const BLOCK_TAGS = new Set([
      'P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER',
      'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'BLOCKQUOTE', 'TR',
    ]);
    const walk = (node, depth = 0) => {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.nodeValue || '');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName;
      if (tag === 'PRE') {
        const code = (node.querySelector('code')?.textContent || node.textContent || '').trimEnd();
        parts.push(`\n\`\`\`\n${code}\n\`\`\`\n`);
        return;
      }
      if (tag === 'CODE') {
        parts.push(`\`${node.textContent || ''}\``);
        return;
      }
      if (tag === 'STRONG' || tag === 'B') {
        parts.push('**');
        for (const ch of node.childNodes) walk(ch, depth);
        parts.push('**');
        return;
      }
      if (tag === 'BR') {
        parts.push('\n');
        return;
      }
      if (tag === 'UL' || tag === 'OL') {
        if (depth === 0) parts.push('\n');
        let number = Number(node.getAttribute('start') || 1);
        for (const li of node.children) {
          if (li.tagName !== 'LI') continue;
          const isSublist = ch => ch.tagName === 'UL' || ch.tagName === 'OL';
          const start = parts.length;
          for (const ch of li.childNodes) if (!isSublist(ch)) walk(ch, depth);
          const body = parts.splice(start).join('').trim();
          const mark = tag === 'OL' ? `${number++}.` : '-';
          if (body) parts.push(`${'  '.repeat(depth)}${mark} ${body}\n`);
          for (const ch of li.children) if (isSublist(ch)) walk(ch, depth + 1);
        }
        if (depth === 0) parts.push('\n');
        return;
      }
      if (/^H[1-6]$/.test(tag)) {
        parts.push(`\n${'#'.repeat(Number(tag[1]))} `);
        for (const ch of node.childNodes) walk(ch, depth);
        parts.push('\n');
        return;
      }
      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock) parts.push('\n');
      for (const ch of node.childNodes) walk(ch, depth);
      if (isBlock) parts.push('\n');
    };
    walk(clone);

    const visibleText = parts
      .join('')
      .replace(/\r\n/g, '\n')
      .split('\`\`\`')
      .map((part, i) => i % 2 ? part : part.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n'))
      .join('\`\`\`')
      .trim();

    if (visibleText) return visibleText;
    if (surrogateText) {
      return surrogateText.replace(/^(?:助手消息|用户消息|Assistant message|User message|You|你)\s*[:：]\s*/i, '').trim();
    }
    return '';
  }

  // Optimistic user bubbles can have a client-side ID before Muse actually sends them.
  function readNativeSendState(el) {
    const pendingLabel = /^(?:仍在发送中|正在发送中?|发送中|等待发送|Still sending|Sending(?: message)?|Waiting to send)[.…。\s]*$/i;
    const attrs = ['data-message-status', 'data-send-status', 'data-delivery-status'];
    const parent = el.parentElement;
    const scopes = parent && parent.querySelectorAll(SELECTORS.message).length === 1 ? [el, parent] : [el];
    let sent = false;
    for (const scope of scopes) {
      const statusNodes = [scope, ...scope.querySelectorAll('[data-message-status],[data-send-status],[data-delivery-status],[role="status"],[aria-live],[aria-label],[title],[data-testid*="send-status"],[data-testid*="message-status"],[data-testid*="delivery-status"]')];
      for (const node of statusNodes) {
        for (const attr of attrs) {
          const value = (node.getAttribute(attr) || '').trim();
          if (/^(?:pending|sending|queued|optimistic|submitting)$/i.test(value)) return 'pending';
          if (node === el && /^(?:sent|delivered|acknowledged|confirmed)$/i.test(value)) sent = true;
        }
        if (['aria-label', 'title'].some(attr => pendingLabel.test((node.getAttribute(attr) || '').trim()))) return 'pending';
        if (node.matches('[role="status"],[aria-live],[data-testid*="send-status"],[data-testid*="message-status"],[data-testid*="delivery-status"]') && pendingLabel.test((node.textContent || '').trim())) return 'pending';
      }
    }
    return sent ? 'sent' : 'unknown';
  }

  function collectMuseMessages() {
    return Array.from(document.querySelectorAll(SELECTORS.message)).map((el, index) => ({
      index,
      id: (el.getAttribute('data-message-id') || '').trim(),
      role: (el.getAttribute('data-message-role') || '').toLowerCase(),
      turnId: (el.getAttribute('data-message-turn-id') || '').trim(),
      el,
      text: extractMuseMessageText(el),
      hasMedia: Boolean(el.querySelector('img[src], video[src]')),
      sendState: (el.getAttribute('data-message-role') || '').toLowerCase() === 'user' ? readNativeSendState(el) : null,
    }));
  }

  function createTurnSnapshot(messages) {
    const knownUserIds = new Set();
    const knownAssistantIds = new Set();
    let userCount = 0;
    for (const m of messages) {
      if (m.role === 'user') {
        userCount += 1;
        if (m.id) knownUserIds.add(m.id);
      } else if (m.role === 'assistant') {
        if (m.id) knownAssistantIds.add(m.id);
      }
    }
    return {
      knownUserIds,
      knownAssistantIds,
      userCount,
      knownUserEls: new Set(messages.filter(m => m.role === "user").map(m => m.el)),
      lastKnownUserId: messages.filter(m => m.role === "user").at(-1)?.id,
      anchorUserId: '',
    };
  }

  function isMeaningfulNativeAssistant(reply, snapshot) {
    const text = normalizePromptText(reply.text);
    return reply.role === 'assistant' && !!reply.id && !snapshot.knownAssistantIds?.has(reply.id) &&
      (reply.hasMedia || (text && !/^(?:正在思考|思考中|生成中|Thinking|Generating|Loading|Processing)[.…。\s]*$/i.test(text)));
  }

  function hasDeliveryAnchor(messages, snapshot, prompt, hasFiles) {
    const users = messages.filter(m => m.role === 'user');
    const expected = normalizePromptText(prompt);
    return users.length > snapshot.userCount && users.some((m, index) =>
      index === users.length - 1 && index >= snapshot.userCount &&
      (!snapshot.userCount || (!!snapshot.lastKnownUserId && users[index - 1]?.id === snapshot.lastKnownUserId)) &&
      !snapshot.knownUserEls.has(m.el) &&
      !!m.id && !snapshot.knownUserIds.has(m.id) &&
      normalizePromptText(m.text) === expected &&
      (!hasFiles || m.hasMedia) && m.sendState !== 'pending' &&
      (m.sendState === 'sent' || messages.slice(messages.indexOf(m) + 1).some(reply => isMeaningfulNativeAssistant(reply, snapshot)))
    );
  }

  function resolveAnchoredTurn(messages, snapshot, { prompt = '', hasFiles = false } = {}) {
    const fp = buildPromptFingerprints(prompt);
    let anchorIndex = -1;

    if (snapshot.anchorUserId) {
      anchorIndex = messages.findIndex((m) => m.role === 'user' && m.id === snapshot.anchorUserId);
    }

    if (anchorIndex === -1) {
      if (fp.norm) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (m.role !== 'user') continue;
          if (m.id && snapshot.knownUserIds.has(m.id)) continue;
          if (matchesPromptText(m.text, fp)) {
            anchorIndex = i;
            if (m.id) snapshot.anchorUserId = m.id;
            break;
          }
        }
      }

      if (anchorIndex === -1 && (!fp.norm || (hasFiles && snapshot.userCount > 0))) {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i];
          if (m.role !== 'user') continue;
          if (m.id && snapshot.knownUserIds.has(m.id)) continue;
          if (m.id || i >= snapshot.userCount) {
            anchorIndex = i;
            if (m.id) snapshot.anchorUserId = m.id;
            break;
          }
        }
      }

      if (anchorIndex === -1 && fp.norm) {
        let seenUsers = 0;
        for (let i = 0; i < messages.length; i += 1) {
          const m = messages[i];
          if (m.role !== 'user') continue;
          seenUsers += 1;
          if (m.id && snapshot.knownUserIds.has(m.id)) continue;
          if (seenUsers > snapshot.userCount && matchesPromptText(m.text, fp)) {
            anchorIndex = i;
            if (m.id) snapshot.anchorUserId = m.id;
          }
        }
      }
    }

    if (anchorIndex === -1) {
      return { anchored: false, assistantMessages: [], mediaMessages: [], combinedText: '', hasMedia: false, nextUser: false };
    }

    const assistantMessages = [];
    let nextUser=false;
    for (let i = anchorIndex + 1; i < messages.length; i += 1) {
      const m = messages[i];
      if (m.role === 'user') {nextUser=true;break;}
      if (m.role !== 'assistant') continue;
      if (m.id && snapshot.knownAssistantIds.has(m.id)) continue;
      assistantMessages.push(m);
    }

    // Native Muse user and assistant rows have different turn IDs. The first fresh
    // assistant response establishes the group; later same-group media rows belong to it.
    if(!snapshot.assistantTurnId) snapshot.assistantTurnId=assistantMessages.find(m=>m.turnId)?.turnId || '';
    const nativeTurnId=snapshot.assistantTurnId;
    const texts = assistantMessages.map((m) => m.text).filter(Boolean);
    const nonPassTexts = texts.filter((t) => !PURE_PASS_BUBBLE_RE.test(t));
    const finalTexts = nonPassTexts.length > 0 ? nonPassTexts : texts;

    return {
      anchored: true,
      assistantMessages,
      mediaMessages:assistantMessages.filter(m=>!nativeTurnId || m.turnId===nativeTurnId),
      nextUser,
      combinedText: finalTexts.join('\n\n').trim(),
      hasMedia: assistantMessages.some((m) => m.hasMedia),
    };
  }

  const MUSE_IMAGE_CARD='[data-testid="hatch-chat-attachment-presentation-image"]';
  const MUSE_IMAGE_INTENT = /(?:\u751f\u6210(?:\u4e00\u5f20|\u4e00\u5e45|\u51e0\u5f20|\u4e2a|\u65b0\u7684)?(?:\u56fe\u7247|\u56fe\u50cf|\u7167\u7247|\u63d2\u753b|\u56fe)|\u753b(?:\u4e00\u5f20|\u4e00\u5e45|\u5f20|\u5e45|\u4e2a|\u56fe)|\u51fa\u56fe|\u751f\u56fe|\u7ed8\u56fe|\u6765(?:\u4e00)?\u5f20(?:\u56fe|\u7167\u7247)|\u505a(?:\u4e00)?\u5f20(?:\u56fe|\u7167\u7247)|(?:\u627e|\u53d1|\u7ed9|\u4f20)(?:\u6211|\u4f60)?(?:\u4e00)?\u5f20(?:\u56fe|\u7167\u7247|\u5934\u50cf)|(?:\u751f\u6210|\u5236\u4f5c|\u8bbe\u8ba1|\u753b)(?:\u4e00\u4e2a|\u4e00\u5f20)?(?:\u5934\u50cf|logo)|(?:generate|create|draw|render|make|creating|generating|drawing)\s+(?:(?:an?|the|this|your|new|some)\s+){0,3}(?:image|picture|illustration|artwork|photo|poster|logo)s?)/i;
  const MUSE_IMAGE_BYTES=10*1024*1024;
  const MUSE_IMAGE_WAIT_MS=35000;
  const MUSE_RASTER=/^image\/(?:png|jpeg|gif|webp)$/i;
  function museImageSource(img) {
    // Empty img.src can resolve to the current HTML page: require an actual source attribute.
    const raw=(img.getAttribute('src')||'').trim(), srcset=(img.getAttribute('srcset')||'').trim();
    if(!raw&&!srcset)return '';
    return String(img.currentSrc||(raw&&(img.src||raw))||'').trim();
  }
  const museImageReady=img=>Boolean(museImageSource(img)&&img.complete&&img.naturalWidth>=64&&img.naturalHeight>=64);
  function museCardLocalSource(src) {
    if(/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]/i.test(src))return true;
    if(!src.startsWith('blob:'))return false;
    try{const url=new URL(src);return url.protocol==='blob:'&&url.origin==='https://muse.ai'&&src.startsWith('blob:https://muse.ai/')&&src.length>'blob:https://muse.ai/'.length&&!url.hash&&!url.search;}catch{return false;}
  }
  function inspectMuseMedia(elements,{allowUndecodedLocal=false,explicitCardsOnly=false}={}) {
    const images=new Set(),cardImages=new Set(),generatedCards=new Set(),missingCardRoots=new Map();
    let placeholders=0,cardMissingSource=0,cardInViewport=0,cardZeroLayout=0;
    for(const root of elements){
      const cards=Array.from(root.querySelectorAll(MUSE_IMAGE_CARD));
      for(const card of cards){
        if(generatedCards.has(card)){if(missingCardRoots.has(card)&&missingCardRoots.get(card)!==root)missingCardRoots.set(card,null);continue;}generatedCards.add(card);
        const rect=card.getBoundingClientRect?.();
        if(!rect||!Number.isFinite(rect.width)||!Number.isFinite(rect.height)||rect.width<=0||rect.height<=0)cardZeroLayout++;
        else if(Number.isFinite(rect.top)&&Number.isFinite(rect.bottom)&&Number.isFinite(rect.left)&&Number.isFinite(rect.right)&&rect.bottom>0&&rect.right>0&&rect.top<(window.innerHeight||document.documentElement?.clientHeight||0)&&rect.left<(window.innerWidth||document.documentElement?.clientWidth||0))cardInViewport++;
        const imgs=Array.from(card.querySelectorAll('img')).filter(img=>!img.hidden&&img.getAttribute('aria-hidden')!=='true');
        if(!imgs.length)placeholders++;
        if(!imgs.length||imgs.some(img=>!museImageSource(img))){cardMissingSource++;missingCardRoots.set(card,root);}
        for(const img of imgs){images.add(img);cardImages.add(img);}
      }
      if(!explicitCardsOnly)for(const img of root.querySelectorAll('img')){
        if(!isVisible(img))continue;
        const rect=img.getBoundingClientRect();
        if(Math.max(img.naturalWidth||0,rect.width||0)>=64&&Math.max(img.naturalHeight||0,rect.height||0)>=64)images.add(img);
      }
    }
    const list=[...images],readableImages=new Set();let missingSource=placeholders,decodePending=0,localSourceReady=0;
    let cardSourceBlob=0,cardSourceData=0,cardSourceSameOriginHttps=0,cardSourceOther=0;
    for(const img of list){
      const src=museImageSource(img),decoded=museImageReady(img);
      if(!src)missingSource++;else if(!decoded)decodePending++;
      if(cardImages.has(img)&&src){
        if(museCardLocalSource(src)&&src.startsWith('blob:'))cardSourceBlob++;
        else if(museCardLocalSource(src)&&src.startsWith('data:'))cardSourceData++;
        else {
          let sameOriginHttps=false;
          try{const u=new URL(src,location.href);sameOriginHttps=u.protocol==='https:'&&u.origin==='https://muse.ai'&&!u.username&&!u.password;}catch{}
          if(sameOriginHttps)cardSourceSameOriginHttps++;else cardSourceOther++;
        }
      }
      const localCard=allowUndecodedLocal&&cardImages.has(img)&&museCardLocalSource(src);
      if(localCard)localSourceReady++;
      if(decoded||localCard)readableImages.add(img);
    }
    return {images:list,readableImages,missingCardOwners:new Set([...missingCardRoots.values()].filter(Boolean)),candidates:list.length+placeholders,pendingImages:list.length-readableImages.size+placeholders,ready:readableImages.size,missingSource,decodePending,localSourceReady,generatedCards:generatedCards.size,cardPlaceholders:placeholders,cardMissingSource,cardImageNodes:cardImages.size,cardInViewport,cardZeroLayout,cardSourceBlob,cardSourceData,cardSourceSameOriginHttps,cardSourceOther,readableCount:readableImages.size,signature:JSON.stringify([placeholders,...list.map(img=>[museImageSource(img),museImageReady(img),readableImages.has(img)])])};
  }
  function museMediaCounters(media){
    const counters={};
    for(const key of ['candidates','pendingImages','missingSource','decodePending','localSourceReady','generatedCards','cardPlaceholders','cardMissingSource','cardImageNodes','cardInViewport','cardZeroLayout','cardSourceBlob','cardSourceData','cardSourceSameOriginHttps','cardSourceOther','readableCount'])counters[key]=Math.min(10000,Math.max(0,media[key]||0));
    return counters;
  }
  function museImageWakeIdentity(messages,snapshot,resolved,media) {
    const anchorId=snapshot.anchorUserId;
    const matches=anchorId?messages.filter(m=>m.role==='user'&&m.id===anchorId):[];
    const user=matches.length===1?matches[0]:null;
    const freshUsers=messages.filter(m=>m.role==='user'&&m.id&&!snapshot.knownUserIds.has(m.id));
    const wakeUserFound=Boolean(user),wakeUserKnown=Boolean(anchorId&&snapshot.knownUserIds.has(anchorId));
    const wakeUserFresh=Boolean(user&&anchorId&&!wakeUserKnown);
    // Earlier hydrated rows can introduce additional IDs; only the current anchor
    // must be the unique, fresh last user. Never wake across a later user row.
    const wakeUserUnique=Boolean(user&&messages.filter(m=>m.id===anchorId).length===1&&messages.filter(m=>m.role==='user').at(-1)===user);
    const assistantGroupKnown=Boolean(snapshot.assistantTurnId);
    const freshCards=resolved.mediaMessages.filter(m=>assistantGroupKnown&&m.id&&!snapshot.knownAssistantIds.has(m.id)&&m.turnId===snapshot.assistantTurnId&&media.missingCardOwners.has(m.el)&&messages.filter(row=>row.id===m.id).length===1);
    return {wakeUserFound,wakeUserKnown,wakeUserFresh,wakeUserUnique,wakeUserReused:Boolean(user&&snapshot.knownUserEls.has(user.el)),freshUserCount:Math.min(10000,freshUsers.length),anchorUserMatches:Math.min(10000,matches.length),assistantGroupKnown,wakeCardFresh:freshCards.length>0,freshCardCount:Math.min(10000,freshCards.length),nativePending:user?.sendState==='pending',nativeStateValid:['sent','unknown'].includes(user?.sendState)};
  }
  function notifyWakeWithProbe() {
    // Correlation only; no trust or delivery proof is derived from the page's ACK.
    const ticket=1+Math.floor(Math.random()*0x7ffffffe);
    const result={wakeDispatched:false,wakeAck:false};
    const listener=event=>{
      const detail=event.detail;
      if(result.wakeAck||detail?.imageWakeTicket!==ticket)return;
      for(const key of ['handled','applied','realHidden','turnActive','pageVisible','pageFocused'])if(typeof detail[key]!=='boolean')return;
      Object.assign(result,{wakeAck:true,wakeHandled:detail.handled,wakeApplied:detail.applied,mainHidden:detail.realHidden,mainTurnActive:detail.turnActive,mainVisible:detail.pageVisible,mainFocused:detail.pageFocused});
      for (const [field,key] of [['wakeObservedLegacy','observedLegacy'],['wakeObservedVisibility','observedVisibility'],['wakeObservedFocus','observedFocus']]) if (typeof detail[key] === 'boolean') result[field] = detail[key];
    };
    try{
      window.addEventListener('__qq_hub_pending_wake_ack__',listener);
      try { window.dispatchEvent(new CustomEvent('__qq_hub_image_wake_probe_start__',{detail:{imageWakeTicket:ticket}})); } catch {}
      // Exactly the same ordinary Event used by native pending-send recovery.
      result.wakeDispatched=notifyPageKeepalive('__qq_hub_pending_wake__');
      try { window.dispatchEvent(new CustomEvent('__qq_hub_image_wake_probe_end__',{detail:{imageWakeTicket:ticket}})); } catch {}
    }catch{}finally{window.removeEventListener('__qq_hub_pending_wake_ack__',listener);}
    return result;
  }
  function museMediaWait({resolved,media,prompt,firstAt,now,deadline}) {
    const pass=PURE_PASS_BUBBLE_RE.test(resolved.combinedText||'');
    const expected=resolved.anchored&&!pass&&(MUSE_IMAGE_INTENT.test(prompt||'')||MUSE_IMAGE_INTENT.test(resolved.combinedText||''));
    const eligible=resolved.anchored&&!resolved.nextUser&&!pass&&((expected&&media.ready===0)||media.pendingImages>0);
    const waiting=eligible&&now<Math.min((firstAt??now)+MUSE_IMAGE_WAIT_MS,deadline);
    return {expected,waiting};
  }
  function museRasterMime(buf) {
    if(buf.length<64)return null;
    if(buf[0]===0x89&&buf[1]===0x50&&buf[2]===0x4e&&buf[3]===0x47)return 'image/png';
    if(buf[0]===0xff&&buf[1]===0xd8&&buf[2]===0xff)return 'image/jpeg';
    if(String.fromCharCode(...buf.subarray(0,4))==='RIFF'&&String.fromCharCode(...buf.subarray(8,12))==='WEBP')return 'image/webp';
    if(String.fromCharCode(...buf.subarray(0,4))==='GIF8')return 'image/gif';
    return null;
  }
  function museFetchError(message,code,statusCode){return Object.assign(new Error(message),{code,...(Number.isInteger(statusCode)&&statusCode>=0&&statusCode<=599?{statusCode}:{})});}
  async function readMuseImage(src,limit,{signal,deadline=Date.now()+12000}={}) {
    if(signal?.aborted||Date.now()>=deadline)throw museFetchError('fetch','FETCH_TIMEOUT');
    let bytes,mime,statusCode;
    if(src.startsWith('data:')){
      const match=/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(src);
      if(!match)throw new Error('source');
      const size=Math.floor(match[2].length*3/4)-(match[2].match(/=+$/)?.[0].length||0);
      if(size>limit)throw new Error('limit');
      bytes=Uint8Array.from(atob(match[2]),c=>c.charCodeAt(0));mime=match[1].toLowerCase();
    }else{
      let url;try{url=new URL(src,location.href);}catch{throw new Error('source');}
      if(url.origin!=='https://muse.ai'||!['https:','blob:'].includes(url.protocol)||url.username||url.password)throw new Error('source');
      const timeout=AbortSignal.timeout(Math.max(1,Math.min(12000,deadline-Date.now())));
      const res=await fetch(url.href,{credentials:'include',redirect:'manual',signal:signal?AbortSignal.any([signal,timeout]):timeout});
      statusCode=res.status;
      if(res.type==='opaqueredirect'||(statusCode>=300&&statusCode<400)){await res.body?.cancel();throw museFetchError('fetch','FETCH_REDIRECT',statusCode);}
      if(!res.ok){await res.body?.cancel();throw museFetchError('fetch',[401,403,404,429].includes(statusCode)?'FETCH_HTTP_'+statusCode:statusCode>=500?'FETCH_HTTP_5XX':'FETCH_HTTP_OTHER',statusCode);}
      mime=(res.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
      if(!MUSE_RASTER.test(mime)&&mime!=='application/octet-stream'){await res.body?.cancel();throw museFetchError('source','FETCH_FORMAT',statusCode);}
      if(Number(res.headers.get('content-length'))>limit){await res.body?.cancel();throw new Error('limit');}
      const reader=res.body?.getReader();if(!reader)throw museFetchError('fetch','FETCH_EMPTY',statusCode);
      let size=0;const chunks=[];
      try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit){await reader.cancel();throw new Error('limit');}chunks.push(value);}}finally{reader.releaseLock();}
      bytes=new Uint8Array(size);let pos=0;for(const chunk of chunks){bytes.set(chunk,pos);pos+=chunk.byteLength;}
    }
    const actual=museRasterMime(bytes);
    if(!actual||(mime!=='application/octet-stream'&&mime!==actual))throw museFetchError('source','FETCH_FORMAT',statusCode);
    if(bytes.length>limit)throw new Error('limit');
    let binary='';for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode.apply(null,bytes.subarray(i,i+0x8000));
    return {mimeType:actual,base64:btoa(binary),bytes:bytes.length,statusCode};
  }
  async function extractImagesFromElements(elements,{stats={},signal,deadline=Date.now()+12000,trace=()=>{},allowUndecodedLocal=false,explicitCardsOnly=false,seenSources=new Set(),excludeBase64=new Set(),remainingBytes=MUSE_IMAGE_BYTES,remainingCount=4}={}) {
    const out=[],seen=seenSources;let remaining=remainingBytes,attempts=0;
    const media=inspectMuseMedia(elements,{allowUndecodedLocal,explicitCardsOnly});
    Object.assign(stats,{...museMediaCounters(media),captured:0,fetch:0,limit:0,sourceFailures:0});
    for(const img of media.images){
      if(!media.readableImages.has(img))continue;
      const src=museImageSource(img);if(!src||seen.has(src))continue;
      if(out.length>=remainingCount||remaining<64||attempts>=8||seen.size>=8){stats.limit++;continue;}
      seen.add(src);attempts++;
      try{const res=await readMuseImage(src,remaining,{signal,deadline});
        if(excludeBase64.has(res.base64))continue;
        excludeBase64.add(res.base64);remaining-=res.bytes;
        out.push({filename:'muse_'+(out.length+1)+'.'+res.mimeType.split('/')[1].replace('jpeg','jpg'),mimeType:res.mimeType,base64:res.base64,kind:'image'});
        trace('image_fetch',{code:'OK',bytes:res.bytes,...(Number.isInteger(res.statusCode)?{statusCode:res.statusCode}:{})});
      }catch(err){
        stats[err?.message==='limit'?'limit':err?.message==='source'?'sourceFailures':'fetch']++;
        const code=err?.code || (err?.message==='limit'?'LIMIT':err?.message==='source'?'SOURCE':['TimeoutError','AbortError'].includes(err?.name)?'FETCH_TIMEOUT':'FETCH_NETWORK');
        trace('image_fetch',{code,...(Number.isInteger(err?.statusCode)?{statusCode:err.statusCode}:{})});
      }
    }
    stats.captured=out.length;return out;
  }

  const MUSE_LATE_MEDIA_TTL=180000;
  const MUSE_LATE_MEDIA_LIMIT=6;
  const lateMediaTasks=new Map();
  const validLateTaskId=taskId=>typeof taskId==='string'&&/^turn_[a-z0-9]+_[a-f0-9]{8}$/.test(taskId);
  const mediaByteLength=attachment=>Math.floor(attachment.base64.length*3/4)-(attachment.base64.match(/=+$/)?.[0].length||0);
  function lateMediaCandidate(messages,snapshot,resolved,media,text) {
    if(PURE_PASS_BUBBLE_RE.test(text||'')||!resolved.anchored||resolved.nextUser||!media.cardMissingSource)return null;
    const identity=museImageWakeIdentity(messages,snapshot,resolved,media);
    if(!identity.wakeUserFresh||!identity.wakeUserUnique||identity.nativePending||!identity.nativeStateValid||!identity.assistantGroupKnown||!identity.wakeCardFresh)return null;
    const rows=resolved.mediaMessages.filter(m=>m.id&&!snapshot.knownAssistantIds.has(m.id)&&m.turnId===snapshot.assistantTurnId&&media.missingCardOwners.has(m.el)&&messages.filter(row=>row.id===m.id).length===1);
    if(!rows.length||rows.length>4)return null;
    return {userId:snapshot.anchorUserId,assistantTurnId:snapshot.assistantTurnId,cardIds:rows.map(m=>m.id)};
  }
  function pruneLateMedia(now=Date.now()) {
    for(const [id,task] of lateMediaTasks)if(task.expires<=now)cancelLateMedia(id);
  }
  function registerLateMedia(taskId,candidate,initial,seenSources,excludeBase64) {
    if(!validLateTaskId(taskId)||!candidate||lateMediaTasks.has(taskId)||initial.length>=4)return false;
    const remainingBytes=MUSE_IMAGE_BYTES-initial.reduce((sum,a)=>sum+mediaByteLength(a),0);
    if(remainingBytes<64||seenSources.size>=8)return false;
    pruneLateMedia();
    while(lateMediaTasks.size>=MUSE_LATE_MEDIA_LIMIT)cancelLateMedia(lateMediaTasks.keys().next().value);
    const record={...candidate,documentRef:document,instance:reloadInstance,url:location.href,expires:Date.now()+MUSE_LATE_MEDIA_TTL,controller:new AbortController(),busy:false,state:'pending',attachments:[],seenSources:new Set(seenSources),excludeBase64:new Set(excludeBase64),remainingBytes,remainingCount:4-initial.length};
    lateMediaTasks.set(taskId,record);
    record.expiryTimer=globalThis.setTimeout?.(()=>{if(lateMediaTasks.get(taskId)===record)cancelLateMedia(taskId);},MUSE_LATE_MEDIA_TTL);
    return true;
  }
  function exactLateMediaRows(record) {
    if(record.documentRef!==document||record.instance!==reloadInstance||record.url!==location.href)return null;
    // Only read message identity metadata on the surrounding thread. Image DOM is
    // inspected exclusively within the exact stored card rows of the original turn.
    const rows=Array.from(document.querySelectorAll(SELECTORS.message)).map(el=>({el,id:(el.getAttribute('data-message-id')||'').trim(),role:(el.getAttribute('data-message-role')||'').toLowerCase(),turnId:(el.getAttribute('data-message-turn-id')||'').trim()}));
    const users=rows.filter(r=>r.id===record.userId);
    if(users.length!==1||users[0].role!=='user')return null;
    const anchorIndex=rows.indexOf(users[0]);
    const nextUser=rows.findIndex((r,index)=>index>anchorIndex&&r.role==='user');
    const roots=[];
    for(const id of record.cardIds){
      const matches=rows.filter(r=>r.id===id);if(matches.length!==1)return null;
      const row=matches[0],idx=rows.indexOf(row);
      if(row.role!=='assistant'||row.turnId!==record.assistantTurnId||idx<=anchorIndex||(nextUser!==-1&&idx>=nextUser)||!row.el.querySelectorAll(MUSE_IMAGE_CARD).length)return null;
      roots.push(row.el);
    }
    return roots;
  }
  function cancelLateMedia(taskId){const task=lateMediaTasks.get(taskId);if(task){task.controller.abort();if(task.expiryTimer!==undefined)globalThis.clearTimeout?.(task.expiryTimer);lateMediaTasks.delete(taskId);}return {ok:true,state:'cancelled',attachments:[]};}
  async function pollLateMedia(taskId){
    if(!validLateTaskId(taskId))return {ok:true,state:'cancelled',attachments:[]};
    const record=lateMediaTasks.get(taskId);
    if(!record){pruneLateMedia();return {ok:true,state:'expired',attachments:[]};}
    if(record.expires<=Date.now()){cancelLateMedia(taskId);return {ok:true,state:'expired',attachments:[]};}
    if(record.documentRef!==document||record.instance!==reloadInstance||record.url!==location.href)return cancelLateMedia(taskId);
    if(record.state==='ready')return {ok:true,state:'ready',attachments:record.attachments};
    if(record.busy)return {ok:true,state:'pending',attachments:[]};
    const finish=()=>{
      record.state='ready';record.seenSources.clear();record.excludeBase64.clear();
      return {ok:true,state:'ready',attachments:record.attachments};
    };
    const terminal=()=>record.attachments.length?finish():cancelLateMedia(taskId);
    const roots=exactLateMediaRows(record);if(!roots)return terminal();
    const media=inspectMuseMedia(roots,{allowUndecodedLocal:true,explicitCardsOnly:true});
    if(!media.generatedCards)return terminal();
    record.busy=true;
    try{
      if(media.ready&&record.remainingCount>0&&record.remainingBytes>=64&&record.seenSources.size<8){
        const attachments=await extractImagesFromElements(roots,{allowUndecodedLocal:true,explicitCardsOnly:true,signal:record.controller.signal,deadline:Math.min(record.expires,Date.now()+12000),remainingBytes:record.remainingBytes,remainingCount:record.remainingCount,seenSources:record.seenSources,excludeBase64:record.excludeBase64});
        if(lateMediaTasks.get(taskId)!==record||record.controller.signal.aborted||record.documentRef!==document||record.instance!==reloadInstance||record.url!==location.href||record.expires<=Date.now())return cancelLateMedia(taskId);
        if(!exactLateMediaRows(record))return terminal();
        record.attachments.push(...attachments);record.remainingCount-=attachments.length;record.remainingBytes-=attachments.reduce((sum,a)=>sum+mediaByteLength(a),0);
      }
      const finalRoots=exactLateMediaRows(record);if(!finalRoots)return terminal();
      const remaining=inspectMuseMedia(finalRoots,{allowUndecodedLocal:true,explicitCardsOnly:true});
      if(record.attachments.length&&(!remaining.pendingImages||record.remainingCount<=0||record.remainingBytes<64||record.seenSources.size>=8||record.expires-Date.now()<=4000))return finish();
      if(!remaining.pendingImages&&!record.attachments.length)return cancelLateMedia(taskId);
      return {ok:true,state:'pending',attachments:[]};
    }finally{record.busy=false;}
  }

  function classifyApprovalButtonRole(label) {
    if (APPROVE_ALWAYS_RE.test(label)) return 'approve_always';
    if (APPROVE_RE.test(label)) return 'approve';
    if (DENY_RE.test(label)) return 'deny';
    return 'other';
  }

  function scanApprovals() {
    approvalDomRegistry.clear();
    const containers = [];
    const stack = document.querySelector(SELECTORS.approvalStack);
    if (stack && isVisible(stack)) {
      containers.push({ el: stack, source: 'approval_stack' });
    } else {
      for (const dlg of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) {
        if (!isVisible(dlg)) continue;
        const btns = Array.from(dlg.querySelectorAll('button')).filter(isEnabledButton);
        const roles = btns.map((b) => classifyApprovalButtonRole(cleanButtonLabel(b)));
        if (roles.some((r) => r === 'approve' || r === 'approve_always') && roles.some((r) => r === 'deny')) {
          containers.push({ el: dlg, source: 'dialog' });
        }
      }
    }

    const items = [];
    for (const { el, source } of containers) {
      const rawBtns = Array.from(el.querySelectorAll('button')).filter((b) => {
        if (!isEnabledButton(b)) return false;
        const lbl = cleanButtonLabel(b);
        return Boolean(lbl) && lbl.length <= 60;
      });
      if (rawBtns.length === 0) continue;

      const options = rawBtns.map((btnEl, index) => {
        const label = cleanButtonLabel(btnEl);
        return { index, label, role: classifyApprovalButtonRole(label), el: btnEl };
      });

      const fullText = (el.innerText || '').replace(/\r\n/g, '\n').trim();
      const lines = fullText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !options.some((o) => o.label === l));
      const heading = el.querySelector('h1, h2, h3, h4, [role="heading"]');
      const title = (heading?.textContent?.trim() || lines[0] || 'Meta Muse 请求授权确认').slice(0, 140);
      const description = (lines.length > 1 ? lines.slice(1).join('\n') : lines[0] || '').slice(0, 800);
      const id = `muse_${stableHash(`${title}|${description}|${options.map((o) => o.label).join('|')}`)}`;

      approvalDomRegistry.set(id, { container: el, buttons: options });
      items.push({
        id,
        agent: 'muse',
        kind: 'tool_approval',
        source,
        title,
        description,
        options: options.map(({ index, label, role }) => ({ index, label, role })),
        url: location.href,
        detectedAt: Date.now(),
      });
    }
    return items;
  }

  function pushApprovalsIfChanged(force = false) {
    const approvals = scanApprovals();
    const authState = detectAuthStateSync();
    const sig = JSON.stringify([authState, approvals.map((a) => [a.id, a.options.map((o) => o.label)])]);
    if (!force && sig === lastApprovalSignature) return approvals;
    lastApprovalSignature = sig;
    try {
      chrome.runtime.sendMessage({
        type: 'CONTENT_APPROVALS_UPDATE',
        tabUrl: location.href,
        authState,
        approvals,
      });
    } catch {}
    return approvals;
  }

  /**
   * Waits until the hydrated Lexical composer is ready AND initial thread history hydration
   * has finished (`data-initial-history-motion="complete"` or stable message count).
   */
  async function waitForPageHydrated(timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const authState = await detectAuthStateAsync({ force: false });
      if (authState === 'UNAUTHENTICATED' || authState === 'BLOCKED') {
        return { input: null, authState };
      }
      const input = findComposerInput({ allowFallback: false });
      const root = findComposerRoot();
      const busy = root?.getAttribute('aria-busy') === 'true';
      if (input && !busy) {
        // Wait for Muse's initial history hydration before snapshotting known message IDs.
        const historyDeadline = Math.min(deadline, Date.now() + 8000);
        let prevCount = document.querySelectorAll(SELECTORS.message).length;
        let stableTicks = 0;
        while (Date.now() < historyDeadline) {
          const logEl = document.querySelector('[role="log"][data-initial-history-motion]');
          const motion = logEl?.getAttribute('data-initial-history-motion');
          const curCount = document.querySelectorAll(SELECTORS.message).length;
          if (motion && motion !== 'complete') {
            prevCount = curCount;
            stableTicks = 0;
            await waitNextTick(250);
            continue;
          }
          if (curCount === prevCount) {
            stableTicks += 1;
            if (motion === 'complete' || stableTicks >= 2) break;
          } else {
            prevCount = curCount;
            stableTicks = 0;
          }
          await waitNextTick(250);
        }
        return { input, authState: 'READY' };
      }
      await waitNextTick(250);
    }
    const fallback = findComposerInput({ allowFallback: true });
    return { input: fallback, authState: await detectAuthStateAsync({ force: true }) };
  }

  async function openSidebarChatIfRequested(chat, newThread) {
    if (newThread) {
      const btn = Array.from(document.querySelectorAll('button')).find(
        (b) => isVisible(b) && /new side chat|新建/i.test(cleanButtonLabel(b)),
      );
      if (btn) {
        reliableClick(btn);
        await sleepUnthrottled(1000);
      }
      return;
    }
    if (chat === null || chat === undefined || chat === '') return;

    const rows = Array.from(document.querySelectorAll(SELECTORS.threadRow)).filter(isVisible);
    let targetRow = null;
    if (typeof chat === 'number') {
      targetRow = rows[chat] || null;
      if (!targetRow) throw Object.assign(new Error(`未找到序号为 ${chat} 的 Muse 会话`), { code: 'CHAT_NOT_FOUND' });
    } else {
      const q = String(chat).trim().toLowerCase();
      targetRow = rows.find((r) => (r.innerText || '').toLowerCase().includes(q)) || null;
      if (!targetRow) throw Object.assign(new Error(`未找到匹配「${chat}」的 Muse 会话`), { code: 'CHAT_NOT_FOUND' });
    }
    const alreadyActive =
      targetRow.getAttribute('aria-current') === 'page' || targetRow.getAttribute('aria-selected') === 'true';
    if (!alreadyActive) {
      reliableClick(targetRow);
      await sleepUnthrottled(1000);
    }
  }

  async function respondToApproval({ id, optionIndex, decision, waitFollowUp = false }) {
    scanApprovals();
    let entry = id ? approvalDomRegistry.get(id) : null;
    if (!entry && approvalDomRegistry.size === 1) {
      entry = Array.from(approvalDomRegistry.values())[0];
    }
    if (!entry) {
      return { ok: false, error: '当前 Muse 页面没有待审批卡片（可能已被处理或关闭）' };
    }

    let chosen = null;
    if (Number.isInteger(optionIndex) && optionIndex >= 0 && optionIndex < entry.buttons.length) {
      chosen = entry.buttons[optionIndex];
    } else if (decision === 'approve_always') {
      chosen = entry.buttons.find((b) => b.role === 'approve_always') || entry.buttons.find((b) => b.role === 'approve');
    } else if (decision === 'approve') {
      chosen = entry.buttons.find((b) => b.role === 'approve') || entry.buttons.find((b) => b.role === 'approve_always');
    } else if (decision === 'deny') {
      chosen = entry.buttons.find((b) => b.role === 'deny');
    }
    if (!chosen) {
      return { ok: false, error: '未在审批卡片中找到匹配的按钮' };
    }

    const beforeMsgs = collectMuseMessages();
    const beforeAssistantIds = new Set(beforeMsgs.filter((m) => m.role === 'assistant' && m.id).map((m) => m.id));
    const beforeAssistantCount = beforeMsgs.filter((m) => m.role === 'assistant').length;
    const beforeLastText = beforeMsgs.filter((m) => m.role === 'assistant').at(-1)?.text || '';

    if (!reliableClick(chosen.el)) {
      return { ok: false, error: `点击按钮「${chosen.label}」失败` };
    }

    await sleep(600);
    const remaining = pushApprovalsIfChanged(true);

    let followUpReply = '';
    let attachments = [];
    if (waitFollowUp && !activeTaskId && decision !== 'deny') {
      const startAt = Date.now();
      const deadline = startAt + 25_000;
      let lastText = '';
      let stableSince = startAt;
      let sawGen = false;
      let latestNewNodes = [];

      while (Date.now() < deadline) {
        const gen = isMuseGenerating();
        if (gen) sawGen = true;
        const msgs = collectMuseMessages().filter((m) => m.role === 'assistant');
        let fresh = msgs.filter((m) => (m.id ? !beforeAssistantIds.has(m.id) : false));
        if (fresh.length === 0 && msgs.length > beforeAssistantCount) {
          fresh = msgs.slice(beforeAssistantCount);
        } else if (fresh.length === 0 && msgs.length > 0 && msgs[msgs.length - 1].text !== beforeLastText) {
          fresh = [msgs[msgs.length - 1]];
        }
        const combined = fresh.map((m) => m.text).filter(Boolean).join('\n\n').trim();
        if (combined && combined !== lastText) {
          lastText = combined;
          latestNewNodes = fresh;
          stableSince = Date.now();
        }
        if (!gen && lastText && Date.now() - stableSince >= 1600) {
          followUpReply = lastText;
          break;
        }
        if (!sawGen && !lastText && Date.now() - startAt >= 5000) break;
        await sleep(300);
      }
      if (!followUpReply && lastText) followUpReply = lastText;
      if (latestNewNodes.length > 0) {
        attachments = await extractImagesFromElements(latestNewNodes.map((m) => m.el));
      }
    }

    return {
      ok: true,
      id: id || null,
      clickedLabel: chosen.label,
      followUpReply,
      attachments,
      approvals: remaining,
    };
  }

  async function runTurn({ taskId, prompt = '', files = [], timeoutMs = 240_000, chat = null, newThread = false }) {
    const hasFiles = Array.isArray(files) && files.length > 0;
    if (!String(prompt || '').trim() && !hasFiles) {
      return { ok: false, deliveryState: 'not_sent', code: 'EMPTY_PROMPT', error: 'prompt is empty' };
    }

    if (activeAbortController) {
      try { activeAbortController.abort(); } catch {}
    }
    const ctrl = new AbortController();
    activeAbortController = ctrl;
    activeTaskId = taskId;
    const receivedAt = Date.now();
    const trace = (stage, fields = {}) => diagnoseTurn(taskId, stage, { elapsedMs: Date.now() - receivedAt, ...fields });
    trace('content_received');
    let submitAttempted = false;
    let deliveryAnchored = false;
    let lastNativeState = null;
    let lastNativeVisibility = null;
    let lastNativeTraceAt = 0;
    let sawAssistant = false;
    let pendingSince = null;
    let wakeCount = 0;
    let lastWakeAt = 0;
    const observeDelivery = (messages, snapshot) => {
      if (submitAttempted) {
        const visual = resolveAnchoredTurn(messages, snapshot, { prompt, hasFiles });
        const user = messages.find(m => m.role === 'user' && !!snapshot.anchorUserId && m.id === snapshot.anchorUserId);
        const state = user?.sendState || 'unknown';
        const visibility = `${document.hidden}:${document.hasFocus()}`;
        if (state !== lastNativeState || visibility !== lastNativeVisibility || Date.now() - lastNativeTraceAt >= 10000 && !deliveryAnchored) {
          lastNativeState = state;
          lastNativeVisibility = visibility;
          lastNativeTraceAt = Date.now();
          trace('native_send_state', { anchored: visual.anchored, nativePending: state === 'pending', nativeConfirmed: state === 'sent' });
        }
        if (!sawAssistant && visual.assistantMessages.some(m => isMeaningfulNativeAssistant(m, snapshot))) {
          sawAssistant = true;
          trace('assistant_observed', { nativePending: state === 'pending' });
        }
        // Only wake a stalled native send. An optimistic bubble or a slow
        // generation alone is not enough. Never click again or infer delivery.
        if (state !== 'pending' || !document.hidden || sawAssistant || deliveryAnchored) {
          pendingSince = null;
        } else if (wakeCount < 2 && activeTaskId === taskId && !ctrl.signal.aborted) {
          const now = Date.now();
          pendingSince ??= now;
          if (now - pendingSince >= 1500 && (!wakeCount || now - lastWakeAt >= 10000)) {
            wakeCount++;
            lastWakeAt = now;
            trace('pending_wake', { nativePending: true });
            trace('pending_wake_result', {attempt:wakeCount,...notifyWakeWithProbe()});
          }
        }
      }
      if (deliveryAnchored || !submitAttempted || !hasDeliveryAnchor(messages, snapshot, prompt, hasFiles)) return;
      deliveryAnchored = true;
      trace('delivery_confirmed');
      chrome.runtime.sendMessage({ type: 'CONTENT_TURN_DELIVERY', taskId, state: 'anchored' }).catch(() => {});
    };

    const releaseLock = acquireActiveTurnLock();
    notifyPageKeepalive('__qq_hub_turn_start__');
    let lastMutWake = 0;
    const turnObserver = new MutationObserver(() => {
      const now = Date.now();
      if (now - lastMutWake >= 120) {
        lastMutWake = now;
        wakeTurnWaiter();
      }
    });
    if (document.body) {
      turnObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-busy', 'data-initial-history-motion', 'disabled', 'hidden','src','srcset'],
      });
    }

    try {
      await openSidebarChatIfRequested(chat, newThread);
      trace('chat_selected');
      const { input, authState } = await waitForPageHydrated(20_000);
      trace('composer_checked', { inputReady: !!input, authState, historyReady: document.querySelector('[role="log"]')?.getAttribute('data-initial-history-motion') === 'complete' });
      if (authState === 'UNAUTHENTICATED') {
        return { ok: false, deliveryState: 'not_sent', code: 'AUTH_REQUIRED', error: 'Meta Muse 尚未登录，请先在主浏览器打开 https://muse.ai/ 完成登录' };
      }
      if (authState === 'BLOCKED') {
        return { ok: false, deliveryState: 'not_sent', code: 'MUSE_BLOCKED', error: 'Meta Muse 页面触发人机验证，请在浏览器处理后重试' };
      }
      if (!input) {
        return { ok: false, deliveryState: 'not_sent', code: 'INPUT_NOT_READY', error: '未在当前 Muse 页面找到输入框（请确认已打开 https://muse.ai/）' };
      }
      if (ctrl.signal.aborted) throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });

      const composerRoot = findComposerRoot();
      const pendingFiles = composerRoot && (
        Array.from(composerRoot.querySelectorAll('input[type="file"]')).some(el => el.files?.length) ||
        !!composerRoot.querySelector('[data-attachment-id], [data-testid*="attachment-preview" i], [data-testid*="file-preview" i]') ||
        Array.from(composerRoot.querySelectorAll('button')).some(el => /remove (?:file|attachment|image)|删除附件|移除文件|移除图片/i.test(el.getAttribute('aria-label') || ''))
      );
      if (readInputValue(input).replace(/[\u200b\ufeff]/g, '').trim() || pendingFiles) {
        return { ok: false, deliveryState: 'not_sent', code: 'COMPOSER_DRAFT', error: '原网页存在未发送草稿或附件，请先确认处理后重试' };
      }
      const beforeMsgs = collectMuseMessages();
      const snapshot = createTurnSnapshot(beforeMsgs);
      const beforeErrorEl = document.querySelector(SELECTORS.errorNotice);
      const beforeErrorText = beforeErrorEl && isVisible(beforeErrorEl) ? (beforeErrorEl.innerText || '').trim() : '';

      if (hasFiles) {
        await attachFilesToComposer(input, composerRoot, files);
      }
      if (prompt) {
        await setInputValue(input, prompt);
        notifyPageKeepalive('__qq_hub_flush_raf__');
        await sleepUnthrottled(180, ctrl.signal);
      }
      if (ctrl.signal.aborted) throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
      const inputReady = !prompt || normalizePromptText(readInputValue(input)) === normalizePromptText(prompt);
      trace('input_prepared', { inputReady });
      if (!inputReady) throw Object.assign(new Error('Muse 输入框未完整收到消息，未点击发送'), { code: 'INPUT_NOT_READY' });

      // Hidden React/Lexical tabs may need several SW ticks before the Send control appears.
      let sendBtn = findSendButton(composerRoot);
      const buttonDeadline = Date.now() + 2000;
      while (!sendBtn && Date.now() < buttonDeadline && !ctrl.signal.aborted) {
        notifyPageKeepalive('__qq_hub_flush_raf__');
        await waitNextTick(250, ctrl.signal);
        sendBtn = findSendButton(composerRoot);
      }
      if (ctrl.signal.aborted) throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
      submitAttempted = true;
      trace('submit_attempt', { sendButton: !!sendBtn });
      if (sendBtn) {
        reliableClick(sendBtn);
      } else {
        dispatchEnterKey(input);
      }

      let sentConfirmed = false;
      const submitDeadline = Date.now() + 10000;
      while (Date.now() < submitDeadline) {
        await sleepUnthrottled(250, ctrl.signal);
        if (ctrl.signal.aborted) throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
        const curInput = readInputValue(input).trim();
        const currentMessages = collectMuseMessages();
        observeDelivery(currentMessages, snapshot);
        const anchoredNow = resolveAnchoredTurn(currentMessages, snapshot, { prompt, hasFiles }).anchored;
        const generating = isMuseGenerating();
        if (!curInput || generating || anchoredNow) {
          sentConfirmed = true;
          trace('submit_observed', { inputCleared: !curInput, generating, anchored: anchoredNow });
          break;
        }
      }
      if (!sentConfirmed) {
        trace('submit_unconfirmed');
        // An acknowledgement can be delayed while hidden; submitting again could duplicate the turn.
        throw Object.assign(new Error('Muse 发送结果未确认，未自动重复发送'), { code: 'SEND_UNCONFIRMED' });
      }

      // Wait for anchored assistant completion: strictly AFTER our newly sent user message.
      const startAt = Date.now();
      let deadline = startAt + timeoutMs;
      let sawGeneration = false;
      let prevGenerating = null;
      let sawAnchor = false;
      let sawNewContent = false;
      let lastCombinedText = '';
      let lastChangeAt = startAt;
      let lastApprovalCheck = 0;
      let approvalWaiting = false;
      let latestAssistantEls = [];
      let turnError = null;
      let mediaSignature='',firstMediaOrTextAt=null,observedImages=0,lateMediaLogged=false,imageExpected=false;
      let imageSourceSince=null,lastImageSourceState='',imageSourceTraceCount=0;
      let lastWakeBlockSignature='',wakeBlockedTraces=0,lastWakeGate=null,lastWakeCounters=null,lastWakeBlockCode='';
      const traceWakeBlocked=(code,gates,counters,final=false)=>{
        const signature=JSON.stringify([code,{...gates,cooldownMs:undefined},counters]);
        if(signature!==lastWakeBlockSignature&&(final?wakeBlockedTraces<12:wakeBlockedTraces<11)){
          lastWakeBlockSignature=signature;wakeBlockedTraces++;
          trace('image_source_wake_blocked',{code,...gates,...counters});
        }
      };

      while (Date.now() < deadline) {
        if (ctrl.signal.aborted) {
          throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
        }

        const now = Date.now();
        const generating = isMuseGenerating();
        if (generating && !sawGeneration) trace('generation_observed');
        if (prevGenerating !== generating) {
          prevGenerating = generating;
          trace('generation_state', { generating });
        }
        if (generating) sawGeneration = true;

        const msgs = collectMuseMessages();
        observeDelivery(msgs, snapshot);
        if (now - lastApprovalCheck >= 800) {
          lastApprovalCheck = now;
          const approvals = pushApprovalsIfChanged(false);
          if (approvals.length > 0) {
            if (!approvalWaiting) trace('approval_wait', { approvalCount: approvals.length });
            approvalWaiting = true;
            imageSourceSince=null;
            if(lastWakeGate&&lastWakeCounters?.cardMissingSource){lastWakeGate={...lastWakeGate,approvalPending:true,sourceWaitActive:false};lastWakeBlockCode='WAKE_APPROVAL';traceWakeBlocked(lastWakeBlockCode,lastWakeGate,lastWakeCounters);}
            lastChangeAt = now;
            deadline = Math.max(deadline, Math.min(startAt + timeoutMs + 180_000, now + 60_000));
            await waitNextTick(400, ctrl.signal);
            continue;
          }
          if (approvalWaiting) { approvalWaiting = false; trace('approval_resumed'); }
        }

        const resolved = resolveAnchoredTurn(msgs, snapshot, { prompt, hasFiles });
        if (resolved.anchored && !sawAnchor) {
          sawAnchor = true;
          trace('anchor_observed');
        }
        if (resolved.anchored && resolved.assistantMessages.length > 0) {
          latestAssistantEls = resolved.mediaMessages.map(m=>m.el);
          const combined = resolved.combinedText;
          if (combined !== lastCombinedText) {
            lastCombinedText = combined;
            lastChangeAt = now;
            if (combined.length > 0) sawNewContent = true;
          } else if (resolved.hasMedia && !sawNewContent) {
            sawNewContent = true;
            lastChangeAt = now;
          }
        }

        const errEl = document.querySelector(SELECTORS.errorNotice);
        if (errEl && isVisible(errEl)) {
          const errText = (errEl.innerText || '').trim();
          if (errText && errText !== beforeErrorText) {
            turnError = errText;
            if (!generating) break;
          }
        }

        const media=inspectMuseMedia(resolved.anchored?resolved.mediaMessages.map(m=>m.el):[],{allowUndecodedLocal:resolved.anchored});
        if(media.signature!==mediaSignature){mediaSignature=media.signature;lastChangeAt=now;}
        if(media.candidates>0)sawNewContent=true;
        observedImages=Math.max(observedImages,media.candidates);
        const mediaWait=museMediaWait({resolved,media,prompt,firstAt:firstMediaOrTextAt,now,deadline});
        imageExpected=mediaWait.expected;
        const counters=museMediaCounters(media);
        if(resolved.anchored&&(media.generatedCards>0||lastImageSourceState)){
          const pageVisible=typeof document.visibilityState==='string'?document.visibilityState==='visible':!document.hidden;
          const sourceState=JSON.stringify([document.hidden,pageVisible,document.hasFocus(),counters]);
          if(sourceState!==lastImageSourceState){
            lastImageSourceState=sourceState;
            if(imageSourceTraceCount<12){imageSourceTraceCount++;trace('image_source_state',{...counters,pageVisible});}
          }
        }
        // Native user/card ownership is visual and independent of the stronger delivery receipt.
        // A wake never changes deliveryAnchored or retries/submits a message.
        const identity=museImageWakeIdentity(msgs,snapshot,resolved,media);
        const currentTask=activeTaskId===taskId&&!ctrl.signal.aborted;
        const cooldownMs=wakeCount?Math.max(0,10000-(now-lastWakeAt)):0;
        const gates={...identity,anchored:resolved.anchored,nativeConfirmed:deliveryAnchored,wakeTaskCurrent:currentTask,nextUser:resolved.nextUser,approvalPending:approvalWaiting,generating,pass:PURE_PASS_BUBBLE_RE.test(resolved.combinedText||''),sourceWaitActive:mediaWait.waiting,pageVisible:typeof document.visibilityState==='string'?document.visibilityState==='visible':!document.hidden,wakeCount,cooldownMs};
        gates.wakeNativeStateValid=identity.nativeStateValid;
        delete gates.nativeStateValid;
        const hasPendingCard=media.cardMissingSource>0;
        let blocker=null;
        if(!currentTask)blocker='WAKE_INACTIVE';
        else if(resolved.nextUser)blocker='WAKE_NEXT_USER';
        else if(!resolved.anchored||!identity.wakeUserFresh||!identity.wakeUserUnique)blocker='WAKE_NO_NEW_USER';
        else if(identity.nativePending)blocker='WAKE_USER_PENDING';
        else if(!identity.nativeStateValid)blocker='WAKE_USER_STATE_UNAVAILABLE';
        else if(!identity.wakeCardFresh)blocker='WAKE_NO_FRESH_CARD';
        else if(!document.hidden)blocker='WAKE_FOREGROUND';
        else if(approvalWaiting)blocker='WAKE_APPROVAL';
        else if(generating)blocker='WAKE_GENERATING';
        else if(!mediaWait.waiting)blocker='WAKE_PASS_OR_DEADLINE';
        const waitingForCardSource=hasPendingCard&&!blocker;
        if(waitingForCardSource)imageSourceSince??=now;else imageSourceSince=null;
        const idleMs=now-lastChangeAt;
        const fastTextSettle=sawGeneration&&!imageExpected&&media.candidates===0&&media.generatedCards===0;
        const quietThreshold=fastTextSettle?650:sawGeneration?1400:2200;
        if(!blocker){if(wakeCount>=2)blocker='WAKE_BUDGET';else if(cooldownMs>0)blocker='WAKE_COOLDOWN';else if(!sawNewContent||idleMs<quietThreshold||imageSourceSince==null||now-imageSourceSince<1500)blocker='WAKE_SETTLING';}
        if(hasPendingCard){
          lastWakeGate=gates;lastWakeCounters=counters;lastWakeBlockCode=blocker||'';
          if(blocker)traceWakeBlocked(blocker,gates,counters);
        }
        if(resolved.nextUser){trace('reply_finished',{stableMs:idleMs,generating,anchored:resolved.anchored});break;}
        if(!generating&&sawNewContent&&idleMs>=quietThreshold){
          if(!mediaWait.waiting){trace('reply_finished',{stableMs:idleMs,generating:false,anchored:resolved.anchored});break;}
          if(firstMediaOrTextAt==null)firstMediaOrTextAt=now;
          if(!lateMediaLogged){lateMediaLogged=true;trace('image_settle_wait',{...counters,observedImages,imageExpected:Number(imageExpected),lateMediaWait:1});}
          if(waitingForCardSource&&!blocker){
            wakeCount++;lastWakeAt=now;
            trace('image_source_wake',{...counters,...gates,wakeCount,attempt:wakeCount});
            const result=notifyWakeWithProbe();
            trace('image_source_wake_result',{...result,attempt:wakeCount});
          }
          if(!turnError&&!approvalWaiting&&lateMediaCandidate(msgs,snapshot,resolved,media,lastCombinedText)){trace('reply_finished',{stableMs:idleMs,generating:false,anchored:resolved.anchored});break;}
        }

        await waitNextTick(!generating && sawNewContent && fastTextSettle ? 150 : 300, ctrl.signal);
      }

      // Final read from anchored assistant bubbles
      const finalMessages = collectMuseMessages();
      observeDelivery(finalMessages, snapshot);
      const finalResolved = resolveAnchoredTurn(finalMessages, snapshot, { prompt, hasFiles });
      latestAssistantEls=finalResolved.anchored?finalResolved.mediaMessages.map(m=>m.el):[];
      if (finalResolved.anchored && finalResolved.assistantMessages.length > 0) {
        if (finalResolved.combinedText) lastCombinedText = finalResolved.combinedText;
      }

      const stats={};
      if(lastWakeGate&&lastWakeCounters?.cardMissingSource){
        const finalMedia=inspectMuseMedia(latestAssistantEls,{allowUndecodedLocal:finalResolved.anchored});
        const expired=firstMediaOrTextAt!=null&&Date.now()>=Math.min(firstMediaOrTextAt+MUSE_IMAGE_WAIT_MS,deadline);
        const code=finalResolved.nextUser?'WAKE_NEXT_USER':!finalResolved.anchored?'WAKE_NO_NEW_USER':
          !finalMedia.generatedCards?'WAKE_CARD_REMOVED':!finalMedia.cardMissingSource?(finalMedia.readableCount>0?'WAKE_SOURCE_READY':'WAKE_SOURCE_NOT_READABLE'):
          expired?'WAKE_WAIT_EXPIRED':lastWakeBlockCode||'WAKE_PASS_OR_DEADLINE';
        trace('image_source_wait_finished',{code,...museMediaCounters(finalMedia),anchored:finalResolved.anchored,nativeConfirmed:deliveryAnchored,nextUser:finalResolved.nextUser,pageVisible:typeof document.visibilityState==='string'?document.visibilityState==='visible':!document.hidden,sourceWaitActive:false,wakeCount});
        if(finalMedia.cardMissingSource)traceWakeBlocked(code,{...lastWakeGate,sourceWaitActive:false,wakeCount},museMediaCounters(finalMedia),true);
      }
      const preCaptureMedia=inspectMuseMedia(latestAssistantEls,{allowUndecodedLocal:finalResolved.anchored});
      const lateCandidate=!turnError?lateMediaCandidate(finalMessages,snapshot,finalResolved,preCaptureMedia,lastCombinedText):null;
      const seenSources=new Set(),excludeBase64=new Set();
      const attachments=await extractImagesFromElements(latestAssistantEls,{stats,signal:ctrl.signal,deadline,trace,allowUndecodedLocal:finalResolved.anchored,seenSources,excludeBase64});
      const approvals = pushApprovalsIfChanged(false);
      trace('media_captured',{attachmentCount:attachments.length,...stats,observedImages,imageExpected:Number(imageExpected),lateMediaWait:Number(lateMediaLogged)});

      if (turnError && !lastCombinedText && attachments.length === 0) {
        throw Object.assign(new Error(turnError), { code: 'MUSE_ERROR' });
      }
      const lateMediaPending=!approvals.length&&!ctrl.signal.aborted&&registerLateMedia(taskId,lateCandidate,attachments,seenSources,excludeBase64);
      if (!lastCombinedText && attachments.length === 0 && approvals.length === 0 && !lateMediaPending) {
        trace('reply_deadline', { anchored: finalResolved.anchored, nativeConfirmed: deliveryAnchored });
        throw Object.assign(new Error(`Meta Muse 响应超时 (${Math.round(timeoutMs / 1000)}s)`), { code: 'TIMEOUT' });
      }

      const donePayload = {
        ok: true,
        lateMediaPending,
        deliveryState: deliveryAnchored ? 'anchored' : 'unknown',
        text: lastCombinedText,
        attachments,
        needsApproval: approvals.length > 0,
        approvals,
        tabUrl: location.href,
        authState: detectAuthStateSync(),
      };
      trace('content_done', { lateMediaPending, anchored: finalResolved.anchored, nativeConfirmed: deliveryAnchored, replyChars: lastCombinedText.length, attachmentCount: attachments.length, approvalCount: approvals.length });
      try {
        chrome.runtime.sendMessage({ type: 'CONTENT_TASK_DONE', taskId, ...donePayload });
      } catch {}
      return donePayload;
    } catch (err) {
      trace('content_error', { code: err?.code || 'TASK_ERROR' });
      const errPayload = {
        ok: false,
        deliveryState: deliveryAnchored ? 'anchored' : submitAttempted ? 'unknown' : 'not_sent',
        code: err?.code || 'TASK_ERROR',
        error: String(err?.message || err),
      };
      try {
        chrome.runtime.sendMessage({ type: 'CONTENT_TASK_DONE', taskId, ...errPayload });
      } catch {}
      return errPayload;
    } finally {
      turnObserver.disconnect();
      notifyPageKeepalive('__qq_hub_turn_end__');
      releaseLock();
      if (activeTaskId === taskId) {
        activeAbortController = null;
        activeTaskId = null;
      }
    }
  }

  function dumpDomDiagnostics() {
    const summarizeEl = (el) => {
      if (!el || !(el instanceof HTMLElement)) return null;
      const r = el.getBoundingClientRect();
      const attrs = {};
      for (const a of el.attributes) {
        if (/^(id|role|type|name|placeholder|contenteditable|aria-label|aria-modal|aria-busy|data-.+)$/i.test(a.name)) {
          attrs[a.name] = a.value.slice(0, 120);
        }
      }
      return {
        tag: el.tagName.toLowerCase(),
        classes: Array.from(el.classList).slice(0, 8),
        attrs,
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        textPreview: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140),
      };
    };

    const msgs = collectMuseMessages();
    const input = findComposerInput({ allowFallback: true });
    const root = findComposerRoot();
    const logEl = document.querySelector('[role="log"]');

    return {
      ok: true,
      url: location.href,
      title: document.title,
      authState: detectAuthStateSync(),
      isGenerating: isMuseGenerating(),
      historyMotion: logEl?.getAttribute('data-initial-history-motion') || null,
      counts: {
        messages: msgs.length,
        assistant: msgs.filter((m) => m.role === 'assistant').length,
        user: msgs.filter((m) => m.role === 'user').length,
      },
      composerInput: summarizeEl(input),
      composerRoot: summarizeEl(root),
      actionButtons: root ? Array.from(root.querySelectorAll('button')).filter(isVisible).map(summarizeEl) : [],
      recentMessages: msgs.slice(-6).map((m) => ({
        id: m.id,
        role: m.role,
        hasMedia: m.hasMedia,
        textPreview: m.text.slice(0, 160),
      })),
      approvals: scanApprovals(),
    };
  }

  // Observe DOM mutations so approval cards push immediately
  let approvalTimer = null;
  const observer = new MutationObserver(() => {
    if (approvalTimer) return;
    approvalTimer = setTimeout(() => {
      approvalTimer = null;
      pushApprovalsIfChanged(false);
    }, 600);
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Only semantic composer controls count as a draft; a send affordance or an
  // unrelated model/avatar image is not evidence of pending user input.
  function inspectReloadDraft() {
    const diagnostic={ready:false,busy:false,draftText:false,draftFiles:0,draftPreviews:0,editorCount:0,hidden:!!document.hidden,focused:!!document.hasFocus(),tabLoading:document.readyState!=='complete'};
    const input=findComposerInput({allowFallback:false});
    const root=findComposerRoot();
    const generating=isMuseGenerating(),approval=scanApprovals().length>0;
    diagnostic.busy=Boolean(activeTaskId||generating||approval);
    if(root&&input){
      const editable=Array.from(root.querySelectorAll(SELECTORS.hydratedEditor)).filter(isVisible);
      // A wrapper matching the same selector around a real editor is not a second editor.
      const editors=editable.filter(el=>!editable.some(other=>other!==el&&el.contains(other)));
      diagnostic.editorCount=Math.min(10000,editors.length);
      const rootKnown=root.matches(SELECTORS.composerRoot);
      diagnostic.ready=Boolean(!diagnostic.tabLoading&&rootKnown&&root.contains(input)&&editors.length===1&&editors[0]===input&&detectAuthStateSync()==='READY');
      diagnostic.draftText=Boolean(readInputValue(input).replace(/[\u200b\ufeff]/g,'').trim());
      diagnostic.draftFiles=Math.min(10000,Array.from(root.querySelectorAll('input[type="file"]')).reduce((sum,el)=>sum+(Number.isSafeInteger(el.files?.length)?el.files.length:0),0));
      const removeLabel=/^(?:remove|delete)\s+(?:file|attachment|image|photo|video|document)(?:\b|\s|:)|^(?:移除|删除)(?:附件|文件|图片|图像|照片|视频)/i;
      const removeButtons=Array.from(root.querySelectorAll('button')).filter(el=>isVisible(el)&&removeLabel.test((el.getAttribute('aria-label')||el.getAttribute('title')||'').trim()));
      const semantic='[data-attachment-id]:not([data-attachment-id=""]),[data-testid*="attachment-preview" i],[data-test-id*="attachment-preview" i],[data-testid*="file-preview" i],[data-test-id*="file-preview" i],[data-testid*="file-chip" i],[data-test-id*="file-chip" i],[data-testid*="attachment-chip" i],[data-test-id*="attachment-chip" i],file-preview,attachment-preview,file-chip,attachment-chip';
      const previews=Array.from(root.querySelectorAll(semantic)).filter(isVisible).filter(el=>Boolean(el.getAttribute('data-attachment-id')||String(el.innerText||el.textContent||'').trim()||removeButtons.some(button=>el.contains(button))||Array.from(el.querySelectorAll('img[src],video[src]')).some(media=>isVisible(media)&&String(media.getAttribute('src')||'').trim())));
      const indicators=[...previews,...removeButtons].filter((el,index,all)=>!all.some((other,i)=>i!==index&&other!==el&&other.contains(el)));
      diagnostic.draftPreviews=Math.min(10000,new Set(indicators).size);
    }
    const draft=Boolean(diagnostic.draftText||diagnostic.draftFiles||diagnostic.draftPreviews);
    const reasonCode=activeTaskId?'RELOAD_ACTIVE_TURN':approval?'RELOAD_APPROVAL':generating?'RELOAD_GENERATING':!diagnostic.ready?'RELOAD_CONTENT_NOT_READY':draft?'RELOAD_DRAFT':null;
    return {ok:true,protocol:1,instance:reloadInstance,url:location.href,ready:diagnostic.ready,busy:diagnostic.busy,draft,reasonCode,diagnostic,contentVersion:CONTENT_VERSION};
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if(msg.type==='POLL_LATE_MEDIA'){pollLateMedia(msg.taskId).then(sendResponse).catch(()=>sendResponse(cancelLateMedia(msg.taskId)));return true;}
    if(msg.type==='CANCEL_LATE_MEDIA'){sendResponse(cancelLateMedia(msg.taskId));return false;}
    if (msg.type === 'CHECK_RELOAD') {
      try { sendResponse(inspectReloadDraft()); }
      catch { sendResponse({ok:false,reasonCode:'RELOAD_CONTENT_UNKNOWN',diagnostic:{hidden:!!document.hidden,focused:!!document.hasFocus()}}); }
      return false;
    }

    if (msg.type === 'TURN_TICK') {
      notifyPageKeepalive('__qq_hub_flush_raf__');
      wakeTurnWaiter();
      sendResponse({ ok: true, hidden: document.hidden });
      return false;
    }

    if (msg.type === 'BRIDGE_PING') {
      sendResponse({ ok: true, contentVersion: CONTENT_VERSION });
      return false;
    }

    if (msg.type === 'PING_CONTENT' || msg.type === 'GET_STATUS') {
      detectAuthStateAsync({ force: false })
        .then((authState) => {
          sendResponse({
            ok: true,
            tabUrl: location.href,
            contentVersion: CONTENT_VERSION,
            authState,
            approvals: scanApprovals(),
          });
        })
        .catch(() => {
          sendResponse({
            ok: true,
            tabUrl: location.href,
            contentVersion: CONTENT_VERSION,
            authState: detectAuthStateSync(),
            approvals: scanApprovals(),
          });
        });
      return true;
    }

    if (msg.type === 'CANCEL_TASK') {
      if (activeAbortController && (!msg.taskId || msg.taskId === activeTaskId)) {
        activeAbortController.abort();
        const stopBtn = findStopButton();
        if (stopBtn) reliableClick(stopBtn);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'RUN_TURN') {
      runTurn(msg)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }

    if (msg.type === 'LIST_CHATS') {
      let chats = Array.from(document.querySelectorAll(SELECTORS.threadRow))
        .map((el) => ({
          title: (el.innerText || '').replace(/\s+/g, ' ').replace(/\s*More thread actions\s*$/i, '').trim(),
          active: el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true',
        }))
        .filter((c) => c.title);
      if (msg.query) {
        const q = String(msg.query).toLowerCase();
        chats = chats.filter((c) => c.title.toLowerCase().includes(q));
      }
      sendResponse({ ok: true, chats, threadUrl: location.href });
      return false;
    }

    if (msg.type === 'GET_MESSAGES') {
      (async () => {
        if (msg.target !== null && msg.target !== undefined && msg.target !== '') {
          await openSidebarChatIfRequested(msg.target, false);
        }
        const max = Math.max(1, Math.min(100, Number(msg.max || 20)));
        const all = collectMuseMessages();
        const sliced = all.slice(-max).map((m) => ({
          id: m.id,
          role: m.role,
          content: m.text,
          text: m.text,
        }));
        const logEl = document.querySelector('[role="log"]');
        const motion = logEl?.getAttribute('data-initial-history-motion');
        sendResponse({
          ok: true,
          messages: sliced,
          count: all.length,
          threadUrl: location.href,
          generating: isMuseGenerating(),
          busy: Boolean(activeTaskId),
          authState: detectAuthStateSync(),
          historyReady: !motion || motion === 'complete',
        });
      })().catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }

    if (msg.type === 'GET_APPROVALS') {
      detectAuthStateAsync({ force: false })
        .then((authState) => {
          sendResponse({
            ok: true,
            tabUrl: location.href,
            authState,
            approvals: scanApprovals(),
          });
        })
        .catch(() => {
          sendResponse({
            ok: true,
            tabUrl: location.href,
            authState: detectAuthStateSync(),
            approvals: scanApprovals(),
          });
        });
      return true;
    }

    if (msg.type === 'RESPOND_APPROVAL') {
      respondToApproval(msg)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }

    if (msg.type === 'DUMP_DOM') {
      sendResponse(dumpDomDiagnostics());
      return false;
    }

    return false;
  });

  setTimeout(() => pushApprovalsIfChanged(true), 1200);
})();
