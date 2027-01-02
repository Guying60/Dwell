/* eslint-disable no-console */
/**
 * Self-owned content script for Google Gemini Agent (https://gemini.google.com/agent)
 * with graceful fallback for classic /app chats.
 *
 * Strictly Trusted-Types / CSP compliant: zero innerHTML / outerHTML / eval.
 */
(() => {
  if (globalThis.__QQ_HUB_GEMINI_AGENT_CONTENT_LOADED__) return;
  globalThis.__QQ_HUB_GEMINI_AGENT_CONTENT_LOADED__ = true;
  const reloadInstance = globalThis.crypto?.randomUUID?.() || String(Date.now()) + Math.random();
  const CONTENT_VERSION = '1.0.8';

  const BLOCKED_RE = /(?:captcha|recaptcha|unusual traffic|verify you are human|人机验证|异常流量)/i;
  const APPROVE_ALWAYS_RE = /(?:always\s*allow|allow\s*always|remember|trust\s*always|始终允许|总是允许|永久允许|以后都允许)/i;
  const APPROVE_RE = /^(?:allow|approve|confirm|continue|accept|grant|permit|proceed|run|yes|ok|authorize|允许|同意|确认|授权|继续|执行|批准|接受|好的|通过)(?:\b|\s|[（(]|$)/i;
  const DENY_RE = /^(?:deny|reject|cancel|decline|block|stop|no|dismiss|refuse|don't\s*allow|拒绝|取消|不允许|不同意|拦截|终止|放弃)(?:\b|\s|[（(]|$)/i;
  const IGNORE_BUTTON_RE = /^(?:reply to message|more options|thumbs up|thumbs down|good response|bad response|copy|share|edit|close sidebar|search chats|filter|toggle|open input menu|microphone|voice|use microphone|ask gemini|new chat|agent|library|images|scheduled|students|settings|help|send|send message|stop|stop response|发送|停止回答|答得好|答得不好|复制|分享)$/i;
  const VEGA_ROW = '[data-testid="vega-bubble-action-row"]';
  const VEGA_RESPONSE = '[data-testid="vega-response-card"]';
  const VEGA_IMAGE = '[data-testid="image-media-container"]';
  const VEGA_ASSISTANT_STACK = '[data-testid="vega-assistant-turn-stack"]';
  const LATE_MEDIA_SETTLE_MS = 10000;
  // Hub MediaStore caps images at 10 MiB; keep the entire base64 WS turn below 16 MiB.
  const TURN_IMAGE_BYTES = 10 * 1024 * 1024;
  const RASTER_MIME = /^(?:image\/(?:png|jpeg|gif|webp))$/i;

  const APPROVAL_CONTEXT_RE = /(?:permission|approve|approval|authorize|authorization|confirm|confirmation|allow\s+(?:gemini|access|this|the)|would you like|do you want|take over|action requires|wants to|请求授权|需要授权|是否允许|请确认|确认操作|确认执行|授权访问|接管)/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let activeAbortController = null;
  let activeTaskId = null;
  let diagnosticSelection = null;
  const approvalDomRegistry = new Map(); // approvalId -> { container, buttons: [{ index, label, role, el }] }
  let lastApprovalSignature = '';
  const turnWakeResolvers = new Set();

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
    } catch {}
  }

  function acquireActiveTurnLock() {
    let release = () => {};
    try {
      if (typeof navigator !== 'undefined' && navigator.locks?.request) {
        const hold = new Promise((r) => { release = r; });
        navigator.locks.request('qq-hub-gemini-active-turn', { mode: 'shared' }, () => hold).catch(() => {});
      }
    } catch {}
    return () => {
      try { release(); } catch {}
    };
  }

  function getPageMode() {
    const p = location.pathname || '';
    if (/^\/(?:u\/\d+\/)?agent(?:\/|$)/i.test(p)) return 'agent';
    if (/^\/(?:u\/\d+\/)?app(?:\/|$)/i.test(p)) return 'app';
    return 'other';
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
    // Material Symbols buttons render icon ligature text (e.g. "mic", "plus"); prefer aria-label
    if (aria && (!text || /^[a-z0-9_]+$/.test(text))) return aria;
    return text || aria;
  }

  function buttonDescriptor(el) {
    return [
      el.getAttribute('aria-label') || '',
      el.getAttribute('title') || '',
      el.getAttribute('data-testid') || '',
      el.getAttribute('data-test-id') || '',
      (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(),
    ]
      .filter(Boolean)
      .join(' ');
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

  function findComposerInput() {
    const selectors = [
      'div[data-test-id="prompt-input"][data-lexical-editor="true"]',
      '[data-test-id="prompt-input"][contenteditable="true"]',
      'textarea[aria-label*="Ask Gemini" i]',
      '[contenteditable="true"][aria-label*="Ask Gemini" i]',
      '[role="textbox"][aria-label*="Ask Gemini" i]',
      'textarea[placeholder*="Ask Gemini" i]',
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'div[role="textbox"][aria-label*="Gemini" i]',
      'main textarea',
      'main [contenteditable="true"][role="textbox"]',
      'main [contenteditable="true"]',
      'textarea',
    ];
    for (const sel of selectors) {
      const matches = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      if (matches.length > 0) return matches[matches.length - 1];
    }
    return null;
  }

  function findComposerContainer(input) {
    if (!input) return null;
    let cur = input.parentElement;
    for (let depth = 0; depth < 7 && cur && cur !== document.body; depth += 1) {
      const btns = cur.querySelectorAll('button');
      if (btns.length >= 1 && cur.getBoundingClientRect().height < 260) {
        if (
          cur.tagName === 'FORM' ||
          cur.querySelector('button[aria-label*="Open input menu" i], button[aria-label*="Send" i], button[aria-label*="发送"], button[aria-label*="Microphone" i], button[aria-label*="Voice" i]')
        ) {
          return cur;
        }
      }
      cur = cur.parentElement;
    }
    return input.closest('form') || input.parentElement;
  }

  function detectAuthState() {
    if (/accounts\.google\.com/i.test(location.href)) return 'UNAUTHENTICATED';
    const bodyText = (document.body?.innerText || '').slice(0, 3000);
    if (BLOCKED_RE.test(bodyText)) return 'BLOCKED';
    if (findComposerInput()) return 'READY';
    const signIn = document.querySelector('a[href*="accounts.google.com"], button[aria-label*="Sign in" i], button[aria-label*="登录"]');
    if (signIn && isVisible(signIn)) return 'UNAUTHENTICATED';
    return 'LOADING';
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

    // Clear existing content in contenteditable / Lexical / Quill
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(input);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand('delete', false);
    } catch {}

    // 1. Prefer synthetic ClipboardEvent('paste'): works in background tabs on Lexical
    //    without window focus and updates Lexical EditorState so Send replaces Dictate (mic).
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      notifyPageKeepalive('__qq_hub_flush_raf__');
      await sleepUnthrottled(100);
      if (readInputValue(input).trim()) return;
    } catch {}

    // 2. Fallback: execCommand('insertText')
    try {
      input.focus();
      const inserted = document.execCommand('insertText', false, text);
      notifyPageKeepalive('__qq_hub_flush_raf__');
      await sleepUnthrottled(100);
      if (inserted && readInputValue(input).trim()) return;
    } catch {}

    // 3. Fallback: beforeinput + direct textContent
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
      notifyPageKeepalive('__qq_hub_flush_raf__');
      await sleepUnthrottled(80);
      if (readInputValue(input).trim()) return;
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
      try { el.click(); return true; } catch { return false; }
    }
  }

  const NON_SEND_BUTTON_RE =
    /\b(?:mic|mic_off|plus|add|menu|dictat\w*|microphone|voice|audio|attach|upload|stop|cancel|close|keyboard_voice)\b|open input menu|add file|停止|语音|麦克风|听写|上传|附件/i;
  const SEND_ICON_TEXT_RE = /^(?:send|arrow_upward|north|arrow_up|发送|提交)$/i;

  function isExcludedComposerButton(btn) {
    if (!isEnabledButton(btn)) return true;
    // Dictate / mic buttons are toggle buttons with aria-pressed
    if (btn.hasAttribute('aria-pressed')) return true;
    return NON_SEND_BUTTON_RE.test(buttonDescriptor(btn));
  }

  function findSendButton(composerRoot) {
    const scope = composerRoot || document;
    const directSelectors = [
      'button[aria-label*="Send message" i]',
      'button[aria-label="Send" i]',
      'button[aria-label*="Submit" i]',
      'button[aria-label*="发送"]',
      'button[aria-label*="提交"]',
      'button.send-button',
      'button[type="submit"]',
    ];
    for (const sel of directSelectors) {
      const btn = Array.from(scope.querySelectorAll(sel)).find((b) => !isExcludedComposerButton(b));
      if (btn) return btn;
    }
    if (composerRoot) {
      // Only accept explicit send icon ligatures (never blindly click unknown buttons like "mic"/"plus")
      const byIcon = Array.from(composerRoot.querySelectorAll('button')).find((b) => {
        if (isExcludedComposerButton(b)) return false;
        const rawText = (b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
        return SEND_ICON_TEXT_RE.test(rawText);
      });
      if (byIcon) return byIcon;
    }
    return null;
  }

  function findStopButton() {
    const selectors = [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'button.stop-button',
      '[data-testid*="stop" i]',
    ];
    for (const sel of selectors) {
      const btn = Array.from(document.querySelectorAll(sel)).find(isVisible);
      if (btn) return btn;
    }
    return null;
  }

  function generationSignals(historical = []) {
    const stop = findStopButton();
    const main = document.querySelector('main') || document.body;
    const progress = Array.from(main.querySelectorAll('[role="progressbar"], mat-progress-spinner, [aria-busy="true"]')).filter(isVisible);
    const inHistory = el => historical.some(root => root === el || root?.contains?.(el));
    return {
      generating: Boolean(stop || progress.length), stop: Boolean(stop), progress: progress.length > 0,
      historicalStop: Boolean(stop && inHistory(stop)),
      historicalProgress: progress.some(inHistory), currentProgress: progress.some(el => !inHistory(el)),
    };
  }

  function isAgentGenerating() {
    return generationSignals().generating;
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

    const wantsImage = files.every((f) => String(f?.mimeType || '').startsWith('image/'));
    const allInputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const pickFileInput = () => {
      if (composerRoot) {
        const local = composerRoot.querySelector('input[type="file"]');
        if (local) return local;
      }
      if (wantsImage) {
        const imgInput = allInputs.find((i) => /image|\*/i.test(i.getAttribute('accept') || ''));
        if (imgInput) return imgInput;
      }
      const anyInput = allInputs.find((i) => !i.getAttribute('accept') || i.getAttribute('accept') === '*/*');
      return anyInput || allInputs[0] || null;
    };

    const fileInput = pickFileInput();
    if (fileInput) {
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await sleepUnthrottled(900);
      return;
    }

    // Fallback: synthetic paste event on the Lexical/React editor
    input.focus();
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    input.dispatchEvent(pasteEvent);
    await sleepUnthrottled(900);
  }

  /**
   * Extracts clean markdown-ish text from a message element while preserving paragraph,
   * heading, and list-item line breaks (without mutating the live DOM).
   */
  function extractBubbleText(el) {
    const clone = el.cloneNode(true);
    if (!(clone instanceof HTMLElement)) return '';

    const removeSelectors = [
      'button',
      '[role="toolbar"]',
      '[aria-hidden="true"]',
      'svg',
      'model-thoughts',
      '[data-thought]',
      '.thought-process',
      '.thinking-container',
      'message-actions',
    ];
    for (const sel of removeSelectors) {
      clone.querySelectorAll(sel).forEach((n) => n.remove());
    }

    const parts = [];
    const BLOCK_TAGS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'BLOCKQUOTE', 'TR']);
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

    return parts
      .join('')
      .replace(/\r\n/g, '\n')
      .split('\`\`\`')
      .map((part, i) => i % 2 ? part : part.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n'))
      .join('\`\`\`')
      .trim();
  }

  /**
   * Lists ordered chat bubbles on either /agent (React + Base UI "Vega") or /app (Angular).
   * Returns Array<{ role: 'user' | 'assistant', el: HTMLElement, text: string }>.
   */
  function approvedGeneratedSource(src) {
    if (!src) return false;
    try {
      const u = new URL(src, location.origin);
      return u.origin === 'https://lh3.google.com' && /^\/gg(?:\/|$)/.test(u.pathname) && !u.username && !u.password;
    } catch { return false; }
  }

  function approvedSrcset(img) {
    return [...new Set((img.getAttribute('srcset') || '').split(',').map(s => s.trim().split(/\s+/)[0]).filter(approvedGeneratedSource))];
  }

  function approvedGeneratedImage(img) {
    return approvedGeneratedSource(img.currentSrc || img.src) || approvedSrcset(img).length > 0;
  }

  function hasGeneratedMedia(root) {
    return Boolean(root.querySelector(VEGA_IMAGE) || Array.from(root.querySelectorAll('img')).some(approvedGeneratedImage));
  }

  function collectConversationBubbles() {
    const mode = getPageMode();

    // New /agent DOM (Vega): official [data-testid="vega-bubble-action-row"] rows
    const vegaRows = Array.from(document.querySelectorAll(VEGA_ROW)).filter(isVisible);
    if (vegaRows.length > 0) {
      // Nano Banana output is a standalone response card BETWEEN text rows, not a descendant
      // of either action row. Only assistant response cards with image media qualify here.
      const rows = Array.from(document.querySelectorAll(`${VEGA_ROW},${VEGA_RESPONSE}`)).filter(el => {
        if (el.matches(VEGA_ROW)) return isVisible(el);
        // The current Vega card may initially have no media child or no layout box while
        // hydrated in a background tab. The assistant-turn stack is the ownership signal.
        if (el.querySelector(VEGA_ROW)) return false;
        const inStack = Boolean(el.closest(VEGA_ASSISTANT_STACK));
        return (inStack || hasGeneratedMedia(el)) && (isVisible(el) || inStack && !el.hidden && el.getAttribute('aria-hidden') !== 'true');
      });
      return rows.map((row) => {
        if (row.matches(VEGA_RESPONSE)) return { role: 'assistant', el: row, text: '', imageCard: hasGeneratedMedia(row), mediaShell: true };
        const replyBtn = row.querySelector('button[aria-label="Reply to message"]');
        const explicitRole = (row.getAttribute('data-role') || row.getAttribute('data-message-role') || '').toLowerCase();
        let role = 'assistant';
        if (explicitRole === 'user' || explicitRole === 'human') {
          role = 'user';
        } else if (explicitRole === 'assistant' || explicitRole === 'model' || row.closest(VEGA_ASSISTANT_STACK)) {
          role = 'assistant';
        } else if (replyBtn && isVisible(replyBtn)) {
          const btnRect = replyBtn.getBoundingClientRect();
          const contentCandidate = Array.from(row.children).find((ch) => !ch.contains(replyBtn) && isVisible(ch));
          if (contentCandidate) {
            const cRect = contentCandidate.getBoundingClientRect();
            role = btnRect.right <= cRect.left + 8 ? 'user' : 'assistant';
          } else {
            const rowRect = row.getBoundingClientRect();
            role = btnRect.left < rowRect.left + rowRect.width / 2 - 40 ? 'user' : 'assistant';
          }
        }
        const responseCard = role === 'assistant' ? row.closest(VEGA_RESPONSE) : null;
        const imageCard = responseCard?.querySelectorAll(VEGA_ROW).length === 1 && hasGeneratedMedia(responseCard);
        return { role, el: imageCard ? responseCard : row, text: extractBubbleText(row), imageCard: Boolean(imageCard) };
      });
    }

    // Classic /app DOM
    if (mode === 'app' || document.querySelector('model-response, user-query')) {
      const nodes = Array.from(document.querySelectorAll('user-query, model-response')).filter(isVisible);
      if (nodes.length > 0) {
        return nodes.map((el) => ({
          role: el.tagName.toLowerCase() === 'user-query' ? 'user' : 'assistant',
          el,
          text: extractBubbleText(el),
        }));
      }
    }

    // New /agent DOM (React + Base UI): anchor on per-message "Reply to message" buttons
    const replyBtns = Array.from(document.querySelectorAll('button[aria-label="Reply to message"]')).filter(isVisible);
    if (replyBtns.length > 0) {
      const rows = [];
      const seen = new Set();
      for (const btn of replyBtns) {
        let row = btn.parentElement;
        for (let depth = 0; depth < 6 && row && row !== document.body; depth += 1) {
          const replyCount = row.querySelectorAll('button[aria-label="Reply to message"]').length;
          if (replyCount > 1) {
            row = null;
            break;
          }
          const txt = extractBubbleText(row);
          const hasImg = row.querySelector('img');
          if (txt.length > 0 || hasImg) {
            // Walk one more level if parent still wraps exactly this single message
            if (
              row.parentElement &&
              row.parentElement !== document.body &&
              row.parentElement.querySelectorAll('button[aria-label="Reply to message"]').length === 1 &&
              row.parentElement.getBoundingClientRect().width > row.getBoundingClientRect().width + 20
            ) {
              row = row.parentElement;
            }
            break;
          }
          row = row.parentElement;
        }
        if (!row || seen.has(row)) continue;
        seen.add(row);

        // Determine user vs assistant:
        // On /agent: user bubbles are right-aligned with action buttons to the LEFT of the bubble;
        // assistant bubbles are left-aligned with action buttons to the RIGHT of the bubble.
        const btnRect = btn.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        const rowMid = rowRect.left + rowRect.width / 2;
        const explicitRole = (row.getAttribute('data-role') || row.getAttribute('data-message-role') || '').toLowerCase();
        let role = 'assistant';
        if (explicitRole === 'user' || explicitRole === 'human') {
          role = 'user';
        } else if (explicitRole === 'assistant' || explicitRole === 'model') {
          role = 'assistant';
        } else {
          // Compare text/content block X vs Reply button X
          const contentCandidate = Array.from(row.children).find((ch) => !ch.contains(btn) && isVisible(ch));
          if (contentCandidate) {
            const cRect = contentCandidate.getBoundingClientRect();
            role = btnRect.right <= cRect.left + 8 ? 'user' : 'assistant';
          } else {
            role = btnRect.left < rowMid - 40 ? 'user' : 'assistant';
          }
        }

        rows.push({
          role,
          el: row,
          text: extractBubbleText(row),
        });
      }
      if (rows.length > 0) return rows;
    }

    // Generic fallback: [data-message-role] or [data-response-id]
    const fallbackNodes = Array.from(
      document.querySelectorAll('[data-message-role], [data-response-id]'),
    ).filter(isVisible);
    return fallbackNodes.map((el) => {
      const r = (el.getAttribute('data-message-role') || '').toLowerCase();
      return {
        role: r === 'user' ? 'user' : 'assistant',
        el,
        text: extractBubbleText(el),
      };
    });
  }

  function collectImageCandidates(bubbles, includeGenericShells = false) {
    const images = new Set();
    let placeholders = 0;
    for (const bubble of bubbles) {
      if (bubble.role !== 'assistant') continue;
      // A generic standalone tool/card shell may not be media at all. Only an explicit
      // anchored image-intent turn treats a still-unmaterialized shell as a placeholder.
      if (bubble.mediaShell && !bubble.imageCard) {
        const generated = Array.from(bubble.el.querySelectorAll('img')).filter(approvedGeneratedImage);
        for (const img of generated) images.add(img);
        if (!generated.length && includeGenericShells) placeholders++;
        continue;
      }
      const containers = bubble.imageCard ? Array.from(bubble.el.querySelectorAll(VEGA_IMAGE)) : [];
      if (containers.length) {
        for (const container of containers) {
          const imgs = Array.from(container.querySelectorAll('img')).filter(img => !img.hidden && img.getAttribute('aria-hidden') !== 'true');
          if (!imgs.length) placeholders++;
          for (const img of imgs) images.add(img);
        }
      } else {
        let found = false;
        for (const img of bubble.el.querySelectorAll('img')) {
          const rect = img.getBoundingClientRect();
          // An exact approved generated CDN source is a stronger media signal than layout
          // dimensions. Other assets still require the existing visible, non-icon size.
          if (approvedGeneratedImage(img) || isVisible(img) && rect.width >= 64 && rect.height >= 64) {
            images.add(img); found = true;
          }
        }
        if (bubble.imageCard && !found) placeholders++;
      }
    }
    return { images: [...images], placeholders };
  }

  const imageSource = img => {
    const selected = img.currentSrc || img.src;
    if (selected) return selected;
    const choices = approvedSrcset(img);
    return choices.length === 1 ? choices[0] : '';
  };
  const imageReady = img => Boolean(imageSource(img) && img.complete && img.naturalWidth >= 64 && img.naturalHeight >= 64);

  function latestDiagnosticImage(bubbles) {
    const latest = [...bubbles].reverse().find(b => b.role === 'assistant' && b.imageCard && isVisible(b.el));
    if (!latest) return {code:'DIAG_NO_IMAGE'};
    const sources = [...new Set(collectImageCandidates([latest]).images.filter(img => isVisible(img) && imageReady(img)).map(imageSource).filter(approvedGeneratedSource))];
    if (sources.length !== 1) return {code:sources.length ? 'DIAG_AMBIGUOUS' : 'DIAG_NO_IMAGE'};
    return {source:sources[0]};
  }

  function snapshotReply(bubbles, expectedPrompt) {
    const assistants = bubbles.filter(b => b.role === 'assistant');
    const users = bubbles.filter(b => b.role === 'user');
    return { assistants, users, expectedPrompt, priorImages: new Set(collectImageCandidates(assistants).images.map(imageSource)) };
  }

  function hasDeliveryAnchor(bubbles, snapshot, hasFiles) {
    const normalize = s => String(s || '').replace(/\s+/g, ' ').trim();
    const users = bubbles.filter(b => b.role === 'user');
    const expected = normalize(snapshot.expectedPrompt);
    return users.length > snapshot.users.length && users.some((b, index) =>
      index === users.length - 1 && index >= snapshot.users.length &&
      (!snapshot.users.length || users[index - 1]?.el === snapshot.users.at(-1).el) &&
      !snapshot.users.some(old => old.el === b.el) &&
      normalize(b.text) === expected &&
      (!hasFiles || !!b.el.querySelector('img[src]'))
    );
  }

  function freshReply(bubbles, snapshot) {
    if (snapshot.expectedPrompt !== undefined) {
      const normalize = s => String(s || '').replace(/\s+/g, ' ').trim();
      const expected = normalize(snapshot.expectedPrompt);
      const oldLast = snapshot.users.at(-1);
      const oldIndex = bubbles.findIndex(b => b.el === oldLast?.el);
      const currentUsers = bubbles.filter(b => b.role === 'user');
      const newCount = currentUsers.length;
      const i = bubbles.findIndex((b, index) => {
        if (b.role !== 'user' || snapshot.users.some(old => old.el === b.el) || index <= oldIndex) return false;
        if (oldIndex < 0 && b !== currentUsers.at(-1)) return false;
        const text = normalize(b.text);
        const matches = !expected || text.includes(expected) || (expected.length > 96 && text.includes(expected.slice(0, 48)) && text.includes(expected.slice(-48)));
        return matches && (oldIndex >= 0 || newCount > snapshot.users.length || (expected && text !== normalize(oldLast?.text)));
      });
      if (i >= 0) {
        const next = bubbles.findIndex((b, j) => j > i && b.role === 'user');
        const fresh = bubbles.slice(i + 1, next === -1 ? undefined : next).filter(b => b.role === 'assistant');
        return { textBubbles: fresh, imageBubbles: fresh, unanchored: 0, anchored: true };
      }
    }
    const assistants = bubbles.filter(b => b.role === 'assistant');
    const latest = assistants.at(-1);
    const fresh = assistants.length > snapshot.assistants.length ? assistants.slice(snapshot.assistants.length)
      : latest?.text && latest.text !== snapshot.assistants.at(-1)?.text ? [latest] : [];
    // Retain the text fallback on a changing DOM, but never forward old/private images
    // for an unanchored new user turn. Approval follow-ups reuse the current turn.
    const latestUser = bubbles.filter(b => b.role === 'user').at(-1);
    const approvalSameUser = Boolean(latestUser && latestUser.el === snapshot.users.at(-1)?.el);
    const safe = snapshot.expectedPrompt === undefined && approvalSameUser;
    const unanchored = safe ? 0 : collectImageCandidates(fresh).images.length;
    return { textBubbles: fresh, imageBubbles: safe ? fresh : [], unanchored, anchored: false };
  }

  async function readImageResponse(res, limit) {
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw new Error('redirect');
    if (!res.ok) throw new Error('fetch');
    const mimeType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!RASTER_MIME.test(mimeType)) throw new Error('source');
    if (Number(res.headers.get('content-length')) > limit) { await res.body?.cancel(); throw new Error('limit'); }
    const reader = res.body?.getReader();
    if (!reader) throw new Error('fetch');
    let bytes = 0;
    const chunks = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) { await reader.cancel(); throw new Error('limit'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    if (bytes < 64) throw new Error('fetch');
    let binary = '';
    for (const chunk of chunks) {
      for (let i = 0; i < chunk.length; i += 0x8000) binary += String.fromCharCode.apply(null, chunk.subarray(i, i + 0x8000));
    }
    return { bytes, mimeType, base64: btoa(binary) };
  }

  function diagnoseImageFetch(code) {
    try { if (activeTaskId) chrome.runtime.sendMessage({ type: 'CONTENT_TURN_DIAGNOSTIC', taskId: activeTaskId, stage: 'image_fetch', code }).catch(() => {}); } catch {}
  }

  async function readImageSource(src, limit) {
    if (src.startsWith('data:')) {
      const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(src);
      if (!m) throw new Error('source');
      const bytes = Math.floor(m[2].length * 3 / 4) - (m[2].match(/=+$/)?.[0].length || 0);
      if (bytes > limit) throw new Error('limit');
      if (bytes < 64) throw new Error('source');
      return { bytes, mimeType: m[1].toLowerCase(), base64: m[2] };
    }
    const u = new URL(src, location.origin);
    const local = u.origin === location.origin && (u.protocol === 'https:' || u.protocol === 'blob:');
    const generated = u.origin === 'https://lh3.google.com' && /^\/gg(?:\/|$)/.test(u.pathname);
    if ((!local && !generated) || u.username || u.password) throw new Error('source');
    // Never fetch arbitrary URLs found in model-generated HTML or send its link back to the Hub.
    const read = async credentials => readImageResponse(await fetch(u.href, {
      credentials, redirect: 'manual', signal: AbortSignal.timeout(12000),
    }), limit);
    if (generated) {
      // The SW has the user-approved permission for the exact Google CDN. A bound turn can
      // fetch the original bytes across origins without trying to bypass page-level CORS.
      if (activeTaskId) {
        try {
          const reply = await chrome.runtime.sendMessage({ type: 'READ_GENERATED_IMAGE', taskId: activeTaskId, source: u.href, limit });
          if (!reply || typeof reply.ok !== 'boolean') diagnoseImageFetch('FETCH_TRANSPORT');
          if (reply?.ok && RASTER_MIME.test(reply.mimeType) && Number.isSafeInteger(reply.bytes) && reply.bytes >= 64 && reply.bytes <= limit && typeof reply.base64 === 'string' && reply.base64.length === Math.ceil(reply.bytes / 3) * 4) return reply;
          if (reply?.code === 'limit' || reply?.code === 'source') throw new Error(reply.code);
          if (reply?.code === 'cancelled') throw new Error('cancelled');
          if (reply?.redirected === true || Number.isInteger(reply?.redirectStatus) || (typeof reply?.reason === 'string' && reply.reason.startsWith('FETCH_REDIRECT'))) throw new Error('redirect');
          // The worker owned this request. Do not duplicate the same source in the page.
          throw new Error('fetch');
        } catch (err) {
          if (['limit', 'source', 'cancelled', 'redirect', 'fetch'].includes(err?.message)) throw err;
          diagnoseImageFetch('FETCH_TRANSPORT'); throw new Error('fetch');
        }
      }
      // No bound turn: do not read an old or unrelated generated image.
      throw new Error('cancelled');
    }
    return read('include');
  }

  async function extractImagesFromBubbles(bubbles, skipSources = new Set(), includeGenericShells = false) {
    const { images, placeholders } = collectImageCandidates(bubbles, includeGenericShells);
    const attachments = [];
    const stats = { candidates: images.length + placeholders, captured: 0, unready: placeholders, source: 0, fetch: 0, limit: 0, lazyFetched: 0 };
    const seenUrls = new Set(skipSources);
    let remaining = TURN_IMAGE_BYTES;
    for (const img of images) {
      const src = imageSource(img);
      const lazy = !imageReady(img);
      if (lazy && !approvedGeneratedSource(src)) { stats.unready++; continue; }
      if (seenUrls.has(src)) continue;
      seenUrls.add(src);
      if (attachments.length >= 4 || remaining < 64) { stats.limit++; continue; }
      try {
        const result = await readImageSource(src, remaining);
        if (lazy) stats.lazyFetched++;
        const ext = result.mimeType.split('/')[1].replace('jpeg', 'jpg');
        attachments.push({ filename: `gemini_${attachments.length + 1}.${ext}`, mimeType: result.mimeType, base64: result.base64, kind: 'image' });
        remaining -= result.bytes;
      } catch (err) {
        stats[err?.message === 'limit' ? 'limit' : err?.message === 'source' ? 'source' : 'fetch']++;
      }
    }
    stats.captured = attachments.length;
    return { attachments, imageCapture: stats };
  }

  function classifyApprovalButtonRole(label) {
    if (APPROVE_ALWAYS_RE.test(label)) return 'approve_always';
    if (APPROVE_RE.test(label)) return 'approve';
    if (DENY_RE.test(label)) return 'deny';
    return 'other';
  }

  /**
   * Scans the live DOM for interactive approval / confirmation / permission cards or dialogs.
   * Deliberately conservative to avoid false positives on regular chat controls.
   */
  function scanApprovals() {
    approvalDomRegistry.clear();
    const results = [];
    const seenContainers = new Set();

    const candidateContainers = new Set();

    // 1. Explicit dialogs / alertdialogs
    for (const dlg of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], mat-dialog-container')) {
      if (isVisible(dlg)) candidateContainers.add(dlg);
    }

    // 2. Explicit approval/confirmation containers (if Google uses semantic data attributes/tags)
    for (const node of document.querySelectorAll('[data-approval], [data-testid*="approv" i], [data-testid*="confirm" i], [data-testid*="permission" i], [class*="approval" i], [class*="confirmation" i]')) {
      if (isVisible(node)) candidateContainers.add(node);
    }

    // 3. Semantic button cluster detection inside main / near composer:
    //    If a compact container holds an approve-like button paired with a deny-like button (or explicit approval text),
    //    treat it as an interactive approval card.
    const mainScope = document.querySelector('main') || document.body;
    const allActionButtons = Array.from(mainScope.querySelectorAll('button')).filter((b) => {
      if (!isEnabledButton(b)) return false;
      if (b.closest('nav, [aria-label="Side Navigation"]')) return false;
      const lbl = cleanButtonLabel(b);
      if (!lbl || lbl.length > 48 || IGNORE_BUTTON_RE.test(lbl)) return false;
      const role = classifyApprovalButtonRole(lbl);
      return role !== 'other';
    });

    for (const btn of allActionButtons) {
      let box = btn.parentElement;
      for (let depth = 0; depth < 6 && box && box !== document.body && box !== mainScope; depth += 1) {
        const rect = box.getBoundingClientRect();
        if (rect.height > 720) break;
        const buttonsInBox = Array.from(box.querySelectorAll('button')).filter((b) => {
          if (!isEnabledButton(b)) return false;
          const lbl = cleanButtonLabel(b);
          return lbl && lbl.length <= 48 && !IGNORE_BUTTON_RE.test(lbl);
        });
        const roles = new Set(buttonsInBox.map((b) => classifyApprovalButtonRole(cleanButtonLabel(b))));
        const hasApprove = roles.has('approve') || roles.has('approve_always');
        const hasDeny = roles.has('deny');
        const text = (box.innerText || '').trim();
        if ((hasApprove && hasDeny) || (hasApprove && APPROVAL_CONTEXT_RE.test(text) && text.length >= 12)) {
          candidateContainers.add(box);
          break;
        }
        box = box.parentElement;
      }
    }

    for (const container of candidateContainers) {
      if (!isVisible(container)) continue;
      // Avoid nested duplicates: prefer the tightest relevant container
      if (Array.from(seenContainers).some((other) => other.contains(container) || container.contains(other))) {
        continue;
      }

      const rawButtons = Array.from(container.querySelectorAll('button')).filter((b) => {
        if (!isEnabledButton(b)) return false;
        const lbl = cleanButtonLabel(b);
        return lbl && lbl.length <= 60 && !IGNORE_BUTTON_RE.test(lbl);
      });
      if (rawButtons.length === 0 || rawButtons.length > 6) continue;

      const options = rawButtons.map((el, index) => {
        const label = cleanButtonLabel(el);
        return { index, label, role: classifyApprovalButtonRole(label), el };
      });
      const hasKnownDecision = options.some((o) => o.role === 'approve' || o.role === 'approve_always' || o.role === 'deny');
      const fullText = (container.innerText || '').replace(/\r\n/g, '\n').trim();
      if (!hasKnownDecision && !APPROVAL_CONTEXT_RE.test(fullText)) continue;

      // Skip harmless non-approval dialogs (e.g. image lightbox / settings / search)
      if (/image preview|图片预览|search chats|settings|设置|keyboard shortcuts/i.test(fullText) && !APPROVAL_CONTEXT_RE.test(fullText)) {
        continue;
      }

      seenContainers.add(container);

      const heading = container.querySelector('h1, h2, h3, h4, [role="heading"]');
      const lines = fullText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !options.some((o) => o.label === l));
      const title = (heading?.textContent?.trim() || lines[0] || 'Gemini Agent 请求授权确认').slice(0, 140);
      const description = (lines.length > 1 ? lines.slice(1).join('\n') : lines[0] || '').slice(0, 800);
      const id = `gem_${stableHash(`${title}|${description}|${options.map((o) => o.label).join('|')}`)}`;

      approvalDomRegistry.set(id, { container, buttons: options });
      results.push({
        id,
        agent: 'gemini',
        kind: 'tool_approval',
        title,
        description,
        options: options.map(({ index, label, role }) => ({ index, label, role })),
        url: location.href,
        detectedAt: Date.now(),
      });
    }

    return results;
  }

  function pushApprovalsIfChanged(force = false) {
    const approvals = scanApprovals();
    const authState = detectAuthState();
    const sig = JSON.stringify([authState, approvals.map((a) => [a.id, a.options.map((o) => o.label)])]);
    if (!force && sig === lastApprovalSignature) return approvals;
    lastApprovalSignature = sig;
    try {
      chrome.runtime.sendMessage({
        type: 'CONTENT_APPROVALS_UPDATE',
        tabUrl: location.href,
        pageMode: getPageMode(),
        authState,
        approvals,
      });
    } catch {}
    return approvals;
  }

  async function respondToApproval({ id, optionIndex, decision, waitFollowUp = false }) {
    scanApprovals();
    let entry = id ? approvalDomRegistry.get(id) : null;
    if (!entry && approvalDomRegistry.size === 1) {
      entry = Array.from(approvalDomRegistry.values())[0];
    }
    if (!entry) {
      return { ok: false, error: '当前页面未找到对应的待审批卡片（可能已被处理或关闭）' };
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
      return { ok: false, error: '未在审批卡片中找到匹配的操作按钮' };
    }

    const replySnapshot = snapshotReply(collectConversationBubbles());

    const clicked = reliableClick(chosen.el);
    if (!clicked) {
      return { ok: false, error: `点击按钮「${chosen.label}」失败` };
    }

    await sleep(600);
    const remaining = pushApprovalsIfChanged(true);

    let followUpReply = '';
    let attachments = [];
    if (waitFollowUp && decision !== 'deny') {
      const waitRes = await waitForAssistantCompletion({
        replySnapshot,
        timeoutMs: 25_000,
        quietWindowMs: 1800,
        signal: null,
        allowEmptyOnIdle: true,
      });
      followUpReply = waitRes.text;
      attachments = waitRes.attachments;
    }

    return {
      ok: true,
      clickedLabel: chosen.label,
      followUpReply,
      attachments,
      approvals: remaining,
    };
  }

  const CONTROL_PASS_RE = /^[\s"'\x60\[\]【】()（）.。!！,，~～-]*(?:PASS|SKIP|NO[_\s-]?REPLY|SILENCE|暂不回复|不回复|跳过|略过)[\s"'\x60\[\]【】()（）.。!！,，~～-]*$/i;

  function freshReplyText(fresh, replySnapshot) {
    const raw = fresh.textBubbles.map(b => b.text).filter(Boolean).join('\n\n').trim();
    const pass = CONTROL_PASS_RE.test(raw);
    const stalePass = pass && replySnapshot.expectedPrompt !== undefined && !fresh.anchored;
    return { text: stalePass ? '' : raw, pass, stalePass };
  }

  const IMAGE_INTENT_RE = /(?:生成(?:一张|一幅|几张|新的)?(?:图片|图像|照片|插画|配图)|图像生成|图片生成|生图|出图|画(?:一张|一幅|个|张|给|出来)|(?:帮我|给我|为你|为我)画|绘制|制作(?:一张|一幅)?(?:图片|插画|海报|头像)|(?:generate|create|draw|render|make|creating|generating|drawing)\s+(?:(?:an?|the|this|your|new|some)\s+){0,3}(?:image|picture|illustration|artwork|photo|poster|logo)s?)/i;
  function expectsImage(prompt, reply) { return IMAGE_INTENT_RE.test(String(prompt || '')) || IMAGE_INTENT_RE.test(String(reply || '')); }

  async function waitForAssistantCompletion({
    replySnapshot,
    timeoutMs = 240_000,
    quietWindowMs = 2000,
    signal = null,
    allowEmptyOnIdle = false,
    observeDelivery = () => {},
    trace = () => {},
  }) {
    const startAt = Date.now();
    let deadline = startAt + timeoutMs;
    let lastCombinedText = '';
    let lastChangeAt = startAt;
    let sawGeneration = false;
    let sawNewContent = false;
    let sawApproval = false;
    let lastApprovalCheck = 0;
    let lastImageState = '';
    let pendingImageSince = 0;
    let lastGeneratingAt = 0, lateMediaLogged = false, observedImageCandidates = 0, observedPlaceholders = 0;
    const skipSources = replySnapshot.expectedPrompt === undefined ? replySnapshot.priorImages : new Set();
    const historical = [...replySnapshot.users, ...replySnapshot.assistants].map(b => b.el);
    let priorSignals = '', firstReply = false, previousPass = '', quietLogged = false, approvalLogged = false;

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
      }

      const now = Date.now();
      const signals = generationSignals(historical);
      const generating = signals.generating;
      const signalsKey = JSON.stringify(signals);
      if (signalsKey !== priorSignals) {
        priorSignals = signalsKey;
        trace('generation_state', signals);
      }
      if (generating) { sawGeneration = true; lastGeneratingAt = now; }

      const bubbles = collectConversationBubbles();
      observeDelivery(bubbles);
      if (now - lastApprovalCheck >= 800) {
        lastApprovalCheck = now;
        const approvals = pushApprovalsIfChanged(false);
        if (approvals.length > 0) {
          sawApproval = true;
          if (!approvalLogged) trace('approval_wait', { approval: true });
          approvalLogged = true;
          // Keep extending stability while waiting for the owner to approve remotely
          lastChangeAt = now;
          deadline = Math.max(deadline, Math.min(startAt + timeoutMs + 180_000, now + 60_000));
          await waitNextTick(400, signal);
          continue;
        }
      }

      const fresh = freshReply(bubbles, replySnapshot);
      const reply = freshReplyText(fresh, replySnapshot);
      const combined = reply.text;
      if (!firstReply && (combined || reply.pass)) {
        firstReply = true;
        trace('first_fresh_reply', { anchored: fresh.anchored, pass: reply.pass, stalePass: reply.stalePass });
      }
      const passKey = reply.pass ? String(fresh.anchored) : '';
      if (passKey && passKey !== previousPass) trace('pass_candidate', { anchored: fresh.anchored, stalePass: reply.stalePass, ...signals });
      previousPass = passKey;
      const imageExpected = fresh.anchored && !reply.pass && expectsImage(replySnapshot.expectedPrompt, combined);
      const { images, placeholders } = collectImageCandidates(fresh.imageBubbles, imageExpected);
      const newImgs = images.filter(img => !skipSources.has(imageSource(img)));
      observedImageCandidates = Math.max(observedImageCandidates, newImgs.length);
      observedPlaceholders = Math.max(observedPlaceholders, placeholders);
      const pending = placeholders + newImgs.filter(img => !imageReady(img)).length;
      const imageState = JSON.stringify([placeholders, newImgs.map(img => [imageSource(img), imageReady(img)])]);
      if (pending && !pendingImageSince) pendingImageSince = now;
      else if (!pending) pendingImageSince = 0;
      if (combined !== lastCombinedText || imageState !== lastImageState) {
        lastCombinedText = combined;
        lastImageState = imageState;
        lastChangeAt = now;
        if (combined.length > 0 || newImgs.some(img => imageReady(img) || approvedGeneratedSource(imageSource(img)))) sawNewContent = true;
      }

      const idleMs = now - lastChangeAt;
      if (!generating && reply.pass && !reply.stalePass && !quietLogged) {
        quietLogged = true;
        trace('pass_quiet_wait', { anchored: fresh.anchored, stableMs: idleMs, pendingImages: pending });
      }
      const lateMediaWait = imageExpected && observedImageCandidates === 0 && observedPlaceholders === 0 &&
        now - Math.max(lastChangeAt, lastGeneratingAt) < LATE_MEDIA_SETTLE_MS;
      if (!generating && sawNewContent && lateMediaWait && idleMs >= quietWindowMs && !lateMediaLogged) {
        lateMediaLogged = true;
        trace('image_settle_wait', { anchored: true, stableMs: idleMs, pendingImages: pending });
      }
      if (!generating && sawNewContent && (combined.length > 0 || newImgs.some(img => imageReady(img) || approvedGeneratedSource(imageSource(img)))) && idleMs >= quietWindowMs && !lateMediaWait && (!pending || now - pendingImageSince >= 12000)) {
        const imageResult = await extractImagesFromBubbles(fresh.imageBubbles, skipSources, imageExpected);
        Object.assign(imageResult.imageCapture, { unanchored: fresh.unanchored, observedImages: observedImageCandidates, observedPlaceholders, imageExpected: Number(imageExpected), lateMediaWait: Number(lateMediaLogged) });
        trace('reply_finished', { anchored: fresh.anchored, pass: reply.pass, stableMs: idleMs, pendingImages: pending });
        return { text: lastCombinedText, ...imageResult, needsApproval: false };
      }
      if (allowEmptyOnIdle && !generating && !sawGeneration && !sawApproval && now - startAt >= 4500) {
        trace('reply_finished', { anchored: false, pass: false });
        return { text: '', attachments: [], needsApproval: false };
      }

      await waitNextTick(300, signal);
    }

    const finalApprovals = pushApprovalsIfChanged(true);
    const finalBubbles = collectConversationBubbles();
    observeDelivery(finalBubbles);
    const latest = freshReply(finalBubbles, replySnapshot);
    const finalImageExpected = latest.anchored && !CONTROL_PASS_RE.test(lastCombinedText) && expectsImage(replySnapshot.expectedPrompt, lastCombinedText);
    const imageResult = await extractImagesFromBubbles(latest.imageBubbles, skipSources, finalImageExpected);
    Object.assign(imageResult.imageCapture, { unanchored: latest.unanchored, observedImages: observedImageCandidates, observedPlaceholders, imageExpected: Number(finalImageExpected), lateMediaWait: Number(lateMediaLogged) });
    const finalReply = freshReplyText(latest, replySnapshot);
    // An old unanchored PASS, or a PASS still accompanied by actual generation at deadline,
    // is not proof of a completed turn. Retain ordinary reply/image/approval behavior.
    if (CONTROL_PASS_RE.test(lastCombinedText) && (finalReply.stalePass || !latest.anchored && replySnapshot.expectedPrompt !== undefined || isAgentGenerating())) {
      lastCombinedText = '';
    }
    if (lastCombinedText || imageResult.attachments.length > 0 || finalApprovals.length > 0) {
      trace('reply_deadline', { anchored: latest.anchored, pass: CONTROL_PASS_RE.test(lastCombinedText), approval: finalApprovals.length > 0 });
      return { text: lastCombinedText, ...imageResult, needsApproval: finalApprovals.length > 0 };
    }
    trace('reply_timeout');
    throw Object.assign(new Error(`Gemini Agent 响应超时 (${Math.round(timeoutMs / 1000)}s)`), { code: 'TIMEOUT' });
  }

  async function waitForComposerReady(timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const authState = detectAuthState();
      if (authState === 'UNAUTHENTICATED' || authState === 'BLOCKED') {
        return { input: null, authState };
      }
      const input = findComposerInput();
      if (input) return { input, authState: 'READY' };
      await waitNextTick(300);
    }
    return { input: findComposerInput(), authState: detectAuthState() };
  }

  async function runTurn({ taskId, prompt, files = [], timeoutMs = 240_000 }) {
    const receivedAt = Date.now();
    let diagCount = 0;
    const trace = (stage, fields = {}) => {
      if (diagCount++ >= 80 && !['reply_finished','reply_timeout','reply_deadline','content_done','content_error'].includes(stage)) return;
      try { chrome.runtime.sendMessage({ type: 'CONTENT_TURN_DIAGNOSTIC', taskId, stage, elapsedMs: Date.now() - receivedAt, hidden: document.hidden, focused: document.hasFocus(), ...fields }).catch(() => {}); } catch {}
    };
    trace('content_received', { version: CONTENT_VERSION });
    let submitAttempted = false;
    let deliveryAnchored = false;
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
        attributeFilter: ['aria-busy', 'disabled', 'hidden'],
      });
    }

    try {
      const { input, authState } = await waitForComposerReady(15_000);
      trace('composer_ready', { inputReady: Boolean(input) });
      if (authState === 'UNAUTHENTICATED') {
        return { ok: false, deliveryState: 'not_sent', code: 'AUTH_REQUIRED', error: 'Gemini 尚未登录，请先在浏览器完成 Google 登录' };
      }
      if (authState === 'BLOCKED') {
        return { ok: false, deliveryState: 'not_sent', code: 'GEMINI_BLOCKED', error: 'Gemini 页面触发人机验证，请在浏览器处理后重试' };
      }
      if (!input) {
        return { ok: false, deliveryState: 'not_sent', code: 'INPUT_NOT_READY', error: '未在当前 Gemini 页面找到输入框（请确认已打开 https://gemini.google.com/agent）' };
      }

      if (activeAbortController) {
        try { activeAbortController.abort(); } catch {}
      }
      const ctrl = new AbortController();
      activeAbortController = ctrl;
      activeTaskId = taskId;

      const composerRoot = findComposerContainer(input);
      const pendingFiles = composerRoot && (
        Array.from(composerRoot.querySelectorAll('input[type="file"]')).some(el => el.files?.length) ||
        !!composerRoot.querySelector('[data-attachment-id], [data-testid*="attachment-preview" i], [data-testid*="file-preview" i]') ||
        Array.from(composerRoot.querySelectorAll('button')).some(el => /remove (?:file|attachment|image)|删除附件|移除文件|移除图片/i.test(el.getAttribute('aria-label') || ''))
      );
      if (readInputValue(input).replace(/[\u200b\ufeff]/g, '').trim() || pendingFiles) {
        return { ok: false, deliveryState: 'not_sent', code: 'COMPOSER_DRAFT', error: '原网页存在未发送草稿或附件，请先确认处理后重试' };
      }
      const replySnapshot = snapshotReply(collectConversationBubbles(), prompt);
      const observeDelivery = bubbles => {
        if (deliveryAnchored || !submitAttempted || !hasDeliveryAnchor(bubbles, replySnapshot, files.length > 0)) return;
        deliveryAnchored = true;
        trace('anchor_observed', { anchored: true });
        chrome.runtime.sendMessage({ type: 'CONTENT_TURN_DELIVERY', taskId, state: 'anchored' }).catch(() => {});
      };

      if (files.length > 0) {
        await attachFilesToComposer(input, composerRoot, files);
      }

      if (prompt) {
        await setInputValue(input, prompt);
        await sleepUnthrottled(150, ctrl.signal);
      }

      if (prompt && readInputValue(input).replace(/\s+/g, ' ').trim() !== String(prompt).replace(/\s+/g, ' ').trim()) {
        throw Object.assign(new Error('Gemini 输入框未完整收到消息，未点击发送'), { code: 'INPUT_NOT_READY' });
      }

      // Wait briefly for Lexical/React to swap Dictate (mic) -> Send button
      let sendBtn = null;
      const sendWaitEnd = Date.now() + 1200;
      while (Date.now() < sendWaitEnd) {
        notifyPageKeepalive('__qq_hub_flush_raf__');
        sendBtn = findSendButton(composerRoot);
        if (sendBtn) break;
        await waitNextTick(150, ctrl.signal);
      }

      if (ctrl.signal.aborted) throw Object.assign(new Error('Task cancelled'), { code: 'CANCELLED' });
      submitAttempted = true;
      trace('submit_attempt', { sendButton: Boolean(sendBtn) });
      if (sendBtn) {
        reliableClick(sendBtn);
      } else {
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      }

      // A slow acknowledgement is ambiguous; never click Send a second time.
      observeDelivery(collectConversationBubbles());

      const result = await waitForAssistantCompletion({
        replySnapshot,
        timeoutMs,
        signal: ctrl.signal,
        observeDelivery,
        trace,
      });

      const approvals = pushApprovalsIfChanged(false);
      const donePayload = {
        ok: true,
        deliveryState: deliveryAnchored ? 'anchored' : 'unknown',
        text: result.text,
        attachments: result.attachments,
        imageCapture: result.imageCapture,
        needsApproval: result.needsApproval || approvals.length > 0,
        approvals,
        tabUrl: location.href,
        pageMode: getPageMode(),
        authState: detectAuthState(),
      };
      trace('content_done', { anchored: deliveryAnchored, pass: CONTROL_PASS_RE.test(result.text || ''), approval: donePayload.needsApproval, attachmentCount: result.attachments?.length || 0, replyChars: String(result.text || '').length, approvalCount: approvals.length });
      // Also push directly to background so completion survives an MV3 service-worker restart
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

  /**
   * Produces a structured DOM diagnostic snapshot (tags, roles, aria-labels, data-*, classes, geometry)
   * without using innerHTML/outerHTML, so selectors can be verified directly against live /agent pages.
   */
  function dumpDomDiagnostics() {
    const summarizeEl = (el) => {
      if (!el || !(el instanceof HTMLElement)) return null;
      const r = el.getBoundingClientRect();
      const attrs = {};
      for (const a of el.attributes) {
        if (/^(id|role|type|name|placeholder|contenteditable|aria-label|aria-modal|aria-pressed|aria-busy|data-.+)$/i.test(a.name)) {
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

    const input = findComposerInput();
    const composerRoot = findComposerContainer(input);
    const bubbles = collectConversationBubbles();
    const approvals = scanApprovals();
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'))
      .filter(isVisible)
      .map(summarizeEl);
    const composerButtons = composerRoot
      ? Array.from(composerRoot.querySelectorAll('button')).filter(isVisible).map(summarizeEl)
      : [];

    return {
      ok: true,
      url: location.href,
      title: document.title,
      pageMode: getPageMode(),
      authState: detectAuthState(),
      isGenerating: isAgentGenerating(),
      composerInput: summarizeEl(input),
      composerRoot: summarizeEl(composerRoot),
      composerButtons,
      fileInputs: Array.from(document.querySelectorAll('input[type="file"]')).map((i) => ({
        accept: i.getAttribute('accept') || '',
        multiple: Boolean(i.multiple),
        id: i.id || '',
      })),
      bubbleCount: bubbles.length,
      recentBubbles: bubbles.slice(-6).map((b) => ({
        role: b.role,
        textPreview: b.text.slice(0, 160),
        imgCount: b.el.querySelectorAll('img').length,
        node: summarizeEl(b.el),
      })),
      dialogs,
      approvals,
    };
  }

  // Observe DOM mutations so background/idle approval cards surface immediately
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
    const input=findComposerInput();
    const root=findComposerContainer(input);
    const generating=isAgentGenerating(),approval=scanApprovals().length>0;
    diagnostic.busy=Boolean(activeTaskId||generating||approval);
    if(root&&input){
      const editable=Array.from(root.querySelectorAll('textarea,[contenteditable="true"],[data-lexical-editor="true"]')).filter(isVisible);
      // A wrapper matching the same selector around a real editor is not a second editor.
      const editors=editable.filter(el=>!editable.some(other=>other!==el&&el.contains(other)));
      diagnostic.editorCount=Math.min(10000,editors.length);
      const rootKnown=root.tagName==='FORM'||Boolean(root.querySelector('button[aria-label*="Open input menu" i],button[aria-label*="Send" i],button[aria-label*="发送"],button[aria-label*="Microphone" i],button[aria-label*="Voice" i]'));
      diagnostic.ready=Boolean(!diagnostic.tabLoading&&rootKnown&&root.contains(input)&&editors.length===1&&editors[0]===input&&detectAuthState()==='READY');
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

    if (msg.type === 'DIAGNOSE_GENERATED_IMAGE_SOURCE' || msg.type === 'DIAGNOSE_GENERATED_IMAGE_VERIFY') {
      const nonce = msg.nonce;
      const code = value => sendResponse({ok:false,code:value});
      if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce) || msg.expectedUrl !== location.href || window.top !== window) { code('DIAG_STALE'); return false; }
      if (activeTaskId || isAgentGenerating() || scanApprovals().length) { code('DIAG_BUSY'); return false; }
      if (detectAuthState() !== 'READY') { code('DIAG_NOT_READY'); return false; }
      const selection = latestDiagnosticImage(collectConversationBubbles());
      if (msg.type === 'DIAGNOSE_GENERATED_IMAGE_VERIFY') {
        const old = diagnosticSelection; diagnosticSelection = null;
        if (!old || old.nonce !== nonce || old.expires < Date.now() || old.page !== location.href || old.source !== selection.source || msg.instance !== reloadInstance) { code('DIAG_STALE'); return false; }
        sendResponse({ok:true,nonce,instance:reloadInstance}); return false;
      }
      if (!selection.source) { code(selection.code); return false; }
      if (diagnosticSelection?.nonce === nonce) { code('DIAG_STALE'); return false; }
      diagnosticSelection = {nonce,source:selection.source,page:location.href,expires:Date.now()+5000};
      sendResponse({ok:true,nonce,instance:reloadInstance,source:selection.source,contentVersion:CONTENT_VERSION});
      return false;
    }

    if (msg.type === 'CHECK_RELOAD') {
      try { sendResponse(inspectReloadDraft()); }
      catch { sendResponse({ok:false,reasonCode:'RELOAD_CONTENT_UNKNOWN',diagnostic:{hidden:!!document.hidden,focused:!!document.hasFocus()}}); }
      return false;
    }

    if (msg.type === 'TURN_TICK') {
      notifyPageKeepalive('__qq_hub_flush_raf__');
      wakeTurnWaiter();
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'PING_CONTENT' || msg.type === 'GET_STATUS') {
      sendResponse({
        ok: true,
        contentVersion: CONTENT_VERSION,
        tabUrl: location.href,
        pageMode: getPageMode(),
        authState: detectAuthState(),
        approvals: scanApprovals(),
      });
      return false;
    }

    if (msg.type === 'CANCEL_TASK') {
      if (activeAbortController && (!msg.taskId || msg.taskId === activeTaskId)) {
        activeAbortController.abort();
      }
      const stopBtn = findStopButton();
      if (stopBtn) reliableClick(stopBtn);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'RUN_TURN') {
      runTurn(msg)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }

    if (msg.type === 'GET_MESSAGES') {
      const max = Math.max(1, Math.min(50, Number(msg.max || 10)));
      const bubbles = collectConversationBubbles()
        .filter((b) => Boolean(b.text))
        .slice(-max);
      sendResponse({
        ok: true,
        tabUrl: location.href,
        pageMode: getPageMode(),
        generating: isAgentGenerating(),
        busy: Boolean(activeTaskId),
        authState: detectAuthState(),
        messages: bubbles.map((b) => {
          const id = (b.el?.getAttribute?.('data-message-id') || b.el?.getAttribute?.('data-response-id') || '').trim();
          return { ...(id ? { id } : {}), role: b.role, content: b.text };
        }),
      });
      return false;
    }

    if (msg.type === 'GET_APPROVALS') {
      sendResponse({
        ok: true,
        tabUrl: location.href,
        pageMode: getPageMode(),
        authState: detectAuthState(),
        approvals: scanApprovals(),
      });
      return false;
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

  // Initial scan on load
  setTimeout(() => pushApprovalsIfChanged(true), 1200);
})();
