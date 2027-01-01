#!/usr/bin/env node
/**
 * Thin wrapper around vendor/Muse-Chat-MCP that preserves its Playwright browser driver
 * and OpenAI shim API while adding non-blocking live approval inspection, screenshots,
 * and remote click execution over [data-hatch-composer-approval-stack].
 */
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTurnSnapshot, resolveAnchoredTurn } from './muse-agent-bridge/turn-matcher.mjs';

const MUSE_DIR = path.resolve(process.env.MUSE_DIR || process.cwd());
const PORT = Number(process.env.MUSE_SHIM_PORT || 8787);
const HOST = process.env.MUSE_SHIM_HOST || '127.0.0.1';
const DEFAULT_TIMEOUT_MS = Number(process.env.MUSE_SHIM_TIMEOUT_MS || 240000);
const MODEL_IDS = (process.env.MUSE_SHIM_MODELS || 'muse-spark-1.3,muse-spark-1.3-contributor,muse')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const log = (...a) => console.error('[muse-bridge-runner]', ...a);
const rid = () => `chatcmpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const nowSec = () => Math.floor(Date.now() / 1000);
const approxTokens = (s) => Math.max(1, Math.ceil((s || '').length / 4));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { driver, SELECTORS } = await import(pathToFileURL(path.join(MUSE_DIR, 'muse-driver.mjs')).href);

const APPROVAL_SELECTOR = SELECTORS?.approvalStack || '[data-hatch-composer-approval-stack]';
let activeChatCount = 0;

function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p && (p.text ?? p.content ?? '')))
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

function buildPrompt(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => textOf(m.content))
    .filter(Boolean)
    .join('\n\n');

  let userText = '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role === 'user' || m.role === 'tool') {
      userText = textOf(m.content);
      break;
    }
  }

  return [system, userText].filter(Boolean).join('\n\n').trim();
}

function collectFiles(body) {
  const out = [];
  if (Array.isArray(body.files)) for (const f of body.files) if (f) out.push(f);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (!part || typeof part === 'string') continue;
      const t = part.type;
      if ((t === 'image_url' || t === 'input_image') && part.image_url) {
        out.push({ url: typeof part.image_url === 'string' ? part.image_url : part.image_url.url });
      } else if (t === 'file' && part.file) {
        const f = part.file;
        if (f.file_url) out.push({ url: f.file_url });
        else if (f.file_data) {
          const d = String(f.file_data);
          if (/^data:/i.test(d)) out.push({ url: d });
          else out.push({ buffer: d, name: f.filename || 'file', mimeType: f.mime_type || 'application/octet-stream' });
        }
      }
    }
  }
  return out;
}

/**
 * Inspects Muse approval cards directly on `driver.page` WITHOUT going through `driver._serial()`,
 * so approval inspection and clicking never deadlock an in-flight `driver.chat()` call.
 */
async function inspectMuseApprovals() {
  if (!driver.isRunning()) return [];
  const p = driver.page;
  if (!p || p.isClosed()) return [];

  const extracted = await p
    .evaluate((approvalSel) => {
      const APPROVE_ALWAYS_RE = /(?:always\s*allow|allow\s*always|remember|始终允许|总是允许|永久允许)/i;
      const APPROVE_RE = /^(?:allow|approve|confirm|continue|accept|grant|permit|proceed|run|yes|ok|authorize|允许|同意|确认|授权|继续|执行|批准|通过)(?:\b|\s|[（(]|$)/i;
      const DENY_RE = /^(?:deny|reject|cancel|decline|block|stop|no|dismiss|refuse|don't\s*allow|拒绝|取消|不允许|不同意|拦截|终止|放弃)(?:\b|\s|[（(]|$)/i;

      const isVisible = (el) => {
        if (!el || !(el instanceof HTMLElement)) return false;
        if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const classify = (label) => {
        if (APPROVE_ALWAYS_RE.test(label)) return 'approve_always';
        if (APPROVE_RE.test(label)) return 'approve';
        if (DENY_RE.test(label)) return 'deny';
        return 'other';
      };

      const hash = (str) => {
        let h1 = 0x811c9dc5;
        let h2 = 0x01000193;
        for (let i = 0; i < str.length; i += 1) {
          const c = str.charCodeAt(i);
          h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
        }
        return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
      };

      const containers = [];
      const stack = document.querySelector(approvalSel);
      if (stack && isVisible(stack)) {
        containers.push({ el: stack, source: 'approval_stack' });
      } else {
        for (const dlg of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) {
          if (!isVisible(dlg)) continue;
          const btns = Array.from(dlg.querySelectorAll('button')).filter((b) => isVisible(b) && !b.disabled);
          const roles = btns.map((b) => classify((b.innerText || b.getAttribute('aria-label') || '').trim()));
          if (roles.some((r) => r === 'approve' || r === 'approve_always') && roles.some((r) => r === 'deny')) {
            containers.push({ el: dlg, source: 'dialog' });
          }
        }
      }

      const items = [];
      for (const { el, source } of containers) {
        const rawBtns = Array.from(el.querySelectorAll('button')).filter((b) => {
          if (!isVisible(b) || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
          const lbl = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          return Boolean(lbl) && lbl.length <= 60;
        });
        if (rawBtns.length === 0) continue;

        const options = rawBtns.map((b, idx) => {
          const label = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          return { index: idx, label, role: classify(label) };
        });

        const fullText = (el.innerText || '').replace(/\r\n/g, '\n').trim();
        const lines = fullText
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !options.some((o) => o.label === l));
        const heading = el.querySelector('h1, h2, h3, h4, [role="heading"]');
        const title = (heading?.textContent?.trim() || lines[0] || 'Meta Muse 请求授权确认').slice(0, 140);
        const description = (lines.length > 1 ? lines.slice(1).join('\n') : lines[0] || '').slice(0, 800);
        const id = `muse_${hash(`${title}|${description}|${options.map((o) => o.label).join('|')}`)}`;

        items.push({
          id,
          agent: 'muse',
          kind: 'tool_approval',
          source,
          title,
          description,
          options,
          url: location.href,
          detectedAt: Date.now(),
        });
      }
      return items;
    }, APPROVAL_SELECTOR)
    .catch(() => []);

  if (extracted.length > 0) {
    try {
      const targetSel = extracted[0].source === 'approval_stack' ? APPROVAL_SELECTOR : '[role="dialog"], [role="alertdialog"]';
      const buf = await p.locator(targetSel).first().screenshot({ type: 'png', timeout: 2500 });
      if (buf && buf.length > 0) {
        extracted[0].screenshotDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
      }
    } catch {}
  }

  return extracted;
}

async function respondMuseApproval({ id, optionIndex, decision, waitFollowUp = true }) {
  if (!driver.isRunning()) {
    throw Object.assign(new Error('Muse 浏览器尚未启动'), { statusCode: 503 });
  }
  const p = driver.page;
  if (!p || p.isClosed()) {
    throw Object.assign(new Error('Muse 页面不可用'), { statusCode: 503 });
  }

  const beforeCount = await p.locator(SELECTORS.assistant).count().catch(() => 0);
  const beforeLast =
    beforeCount > 0 ? await p.locator(SELECTORS.assistant).last().innerText().catch(() => '') : '';

  const clicked = await p.evaluate(
    ({ approvalSel, optionIndex: optIdx, decision: dec }) => {
      const APPROVE_ALWAYS_RE = /(?:always\s*allow|allow\s*always|remember|始终允许|总是允许|永久允许)/i;
      const APPROVE_RE = /^(?:allow|approve|confirm|continue|accept|grant|permit|proceed|run|yes|ok|authorize|允许|同意|确认|授权|继续|执行|批准|通过)(?:\b|\s|[（(]|$)/i;
      const DENY_RE = /^(?:deny|reject|cancel|decline|block|stop|no|dismiss|refuse|don't\s*allow|拒绝|取消|不允许|不同意|拦截|终止|放弃)(?:\b|\s|[（(]|$)/i;

      const isVisible = (el) => {
        if (!el || !(el instanceof HTMLElement)) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const classify = (label) => {
        if (APPROVE_ALWAYS_RE.test(label)) return 'approve_always';
        if (APPROVE_RE.test(label)) return 'approve';
        if (DENY_RE.test(label)) return 'deny';
        return 'other';
      };

      let container = document.querySelector(approvalSel);
      if (!container || !isVisible(container)) {
        container =
          Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')).find(
            (d) => isVisible(d) && d.querySelectorAll('button').length > 0,
          ) || null;
      }
      if (!container) return { ok: false, error: '当前页面没有待审批卡片' };

      const btns = Array.from(container.querySelectorAll('button'))
        .filter((b) => isVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true')
        .map((el, index) => {
          const label = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          return { index, label, role: classify(label), el };
        })
        .filter((b) => b.label);

      let chosen = null;
      if (Number.isInteger(optIdx) && optIdx >= 0 && optIdx < btns.length) {
        chosen = btns[optIdx];
      } else if (dec === 'approve_always') {
        chosen = btns.find((b) => b.role === 'approve_always') || btns.find((b) => b.role === 'approve');
      } else if (dec === 'approve') {
        chosen = btns.find((b) => b.role === 'approve') || btns.find((b) => b.role === 'approve_always');
      } else if (dec === 'deny') {
        chosen = btns.find((b) => b.role === 'deny');
      }
      if (!chosen) return { ok: false, error: '未找到匹配的审批按钮' };

      chosen.el.click();
      return { ok: true, clickedLabel: chosen.label };
    },
    { approvalSel: APPROVAL_SELECTOR, optionIndex, decision },
  );

  if (!clicked?.ok) {
    throw Object.assign(new Error(clicked?.error || '点击 Muse 审批按钮失败'), { statusCode: 404 });
  }

  await sleep(600);
  const remaining = await inspectMuseApprovals();

  let followUpReply = '';
  if (waitFollowUp && activeChatCount === 0 && decision !== 'deny') {
    const deadline = Date.now() + 25_000;
    let lastText = '';
    let stableSince = Date.now();
    let started = false;

    while (Date.now() < deadline) {
      const stop = await p.locator(SELECTORS.stopButton).count().catch(() => 0);
      if (stop > 0) started = true;
      const n = await p.locator(SELECTORS.assistant).count().catch(() => 0);
      if (n > beforeCount) {
        const txt = await p.locator(SELECTORS.assistant).last().innerText().catch(() => '');
        if (txt !== lastText) {
          lastText = txt;
          stableSince = Date.now();
        }
        if (stop === 0 && Date.now() - stableSince > 1500) {
          followUpReply = txt.trim();
          break;
        }
      } else if (n === beforeCount && n > 0) {
        const txt = await p.locator(SELECTORS.assistant).last().innerText().catch(() => '');
        if (txt && txt !== beforeLast) {
          if (txt !== lastText) {
            lastText = txt;
            stableSince = Date.now();
          }
          if (stop === 0 && Date.now() - stableSince > 1500) {
            followUpReply = txt.trim();
            break;
          }
        }
      }
      if (!started && !lastText && Date.now() > deadline - 20_000) break;
      await sleep(300);
    }
    if (!followUpReply && lastText) followUpReply = lastText.trim();
  }

  return {
    ok: true,
    id: id || null,
    clickedLabel: clicked.clickedLabel,
    followUpReply,
    attachments: [],
    approvals: remaining,
  };
}

function readBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(data));
}

/**
 * Sends a prompt via `driver.page` while waiting for full history hydration and anchoring
 * reply capture strictly AFTER the newly sent user message (`data-message-id` + DOM order),
 * preventing cold-start / pagination hydration from returning stale historical replies.
 */
async function runAnchoredPlaywrightChat(prompt, { timeoutMs = DEFAULT_TIMEOUT_MS, newThread = false, files = [], chat } = {}) {
  return driver._serial(async () => {
    const hasFiles = Array.isArray(files) && files.length > 0;
    if ((!prompt || !prompt.trim()) && !hasFiles) throw new Error('prompt is empty');

    const p = await driver.requirePage();
    if (newThread) await driver._newChat();
    else if (chat !== undefined && chat !== null && chat !== '') await driver._openChat(chat);
    else await driver.gotoApp();
    await driver.waitForComposer();

    // Prefer hydrated Lexical editor and wait for initial thread history hydration before snapshotting.
    await p.locator('[data-lexical-editor="true"]').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
    const historyDeadline = Date.now() + 8000;
    let prevMsgCount = await p.locator(SELECTORS.message).count().catch(() => 0);
    let stableTicks = 0;
    while (Date.now() < historyDeadline) {
      const motion = await p
        .evaluate(() => document.querySelector('[role="log"][data-initial-history-motion]')?.getAttribute('data-initial-history-motion') || null)
        .catch(() => null);
      const curCount = await p.locator(SELECTORS.message).count().catch(() => 0);
      if (motion && motion !== 'complete') {
        prevMsgCount = curCount;
        stableTicks = 0;
        await sleep(250);
        continue;
      }
      if (curCount === prevMsgCount) {
        stableTicks += 1;
        if (motion === 'complete' || stableTicks >= 2) break;
      } else {
        prevMsgCount = curCount;
        stableTicks = 0;
      }
      await sleep(250);
    }

    const readDomMessages = () =>
      p
        .evaluate((msgSel) => {
          return Array.from(document.querySelectorAll(msgSel)).map((el) => {
            const clone = el.cloneNode(true);
            clone.querySelectorAll?.('button, [role="toolbar"], [aria-hidden="true"], svg, [data-message-accessibility-surrogate="true"], [data-message-search-surrogate="true"], .sr-only').forEach((n) => n.remove());
            const text = (clone.innerText || clone.textContent || '')
              .replace(/^(?:你|用户消息|助手消息|You|User message|Assistant message)\s*[:：]\s*/i, '')
              .trim();
            return {
              id: (el.getAttribute('data-message-id') || '').trim(),
              role: (el.getAttribute('data-message-role') || '').toLowerCase(),
              text,
              hasMedia: Boolean(el.querySelector('img[src], video[src]')),
            };
          });
        }, SELECTORS.message)
        .catch(() => []);

    const snapshot = createTurnSnapshot(await readDomMessages());
    const beforeError = await p
      .locator(SELECTORS.errorNotice)
      .first()
      .innerText()
      .catch(() => '');

    if (hasFiles && typeof driver._toFilePayloads === 'function') {
      const payloads = await driver._toFilePayloads(files);
      if (payloads.length) {
        await p.locator(SELECTORS.fileInput).first().setInputFiles(payloads);
        await sleep(800);
      }
    }

    const editor = p.locator('[data-lexical-editor="true"]').first();
    const targetEditor = (await editor.count().catch(() => 0)) > 0 ? editor : p.locator(SELECTORS.editor).first();
    await targetEditor.click();
    await p.keyboard.press('Control+A').catch(() => {});
    await p.keyboard.press('Delete').catch(() => {});
    try {
      if (prompt) await p.keyboard.insertText(prompt);
    } catch {}
    await sleep(120);
    if (prompt && !(await driver.composerText()).trim()) {
      await p.keyboard.type(prompt, { delay: 1 });
    }
    await sleep(150);

    const t0 = Date.now();
    await p.keyboard.press('Enter');

    let sent = false;
    for (let i = 0; i < 10; i += 1) {
      await sleep(300);
      const txt = (await driver.composerText()).trim();
      const stop = await p.locator(SELECTORS.stopButton).count().catch(() => 0);
      const anchoredNow = resolveAnchoredTurn(await readDomMessages(), snapshot, { prompt, hasFiles }).anchored;
      if (txt.length === 0 || stop > 0 || anchoredNow) {
        sent = true;
        break;
      }
    }
    if (!sent) {
      const slot = p.locator(`${SELECTORS.actionSlot} button`).last();
      if (await slot.count().catch(() => 0)) {
        await slot.click({ timeout: 5000 }).catch(() => {});
      }
      await p.keyboard.press('Control+Enter').catch(() => {});
    }

    let deadline = t0 + timeoutMs;
    let started = false;
    let lastText = '';
    let sawNewContent = false;
    let stableSince = Date.now();
    let timedOut = false;
    let turnError = null;

    while (Date.now() < deadline) {
      const stop = await p.locator(SELECTORS.stopButton).count().catch(() => 0);
      if (stop > 0) started = true;

      const hasApproval = (await p.locator(APPROVAL_SELECTOR).count().catch(() => 0)) > 0;
      if (hasApproval) {
        stableSince = Date.now();
        deadline = Math.max(deadline, Math.min(t0 + timeoutMs + 180_000, Date.now() + 60_000));
        await sleep(400);
        continue;
      }

      const resolved = resolveAnchoredTurn(await readDomMessages(), snapshot, { prompt, hasFiles });
      if (resolved.anchored && resolved.assistantMessages.length > 0) {
        const txt = resolved.combinedText;
        if (txt !== lastText) {
          lastText = txt;
          stableSince = Date.now();
          if (txt.length > 0) sawNewContent = true;
        } else if (resolved.hasMedia && !sawNewContent) {
          sawNewContent = true;
          stableSince = Date.now();
        }
        const idle = Date.now() - stableSince;
        if (stop === 0 && sawNewContent && ((started && idle > 1200) || (!started && idle > 2200))) {
          break;
        }
      }

      if (await p.locator(SELECTORS.errorNotice).count().catch(() => 0)) {
        const errTxt = (await p.locator(SELECTORS.errorNotice).first().innerText().catch(() => '')).trim();
        if (errTxt && errTxt !== beforeError.trim()) {
          turnError = errTxt;
          if (stop === 0) break;
        }
      }
      await sleep(300);
    }
    if (Date.now() >= deadline) timedOut = true;

    const finalResolved = resolveAnchoredTurn(await readDomMessages(), snapshot, { prompt, hasFiles });
    const items = finalResolved.anchored
      ? finalResolved.assistantMessages.map((m) => m.text).filter(Boolean)
      : [];
    const reply = (finalResolved.combinedText || lastText).trim();
    const needsApproval = (await p.locator(APPROVAL_SELECTOR).count().catch(() => 0)) > 0;

    return {
      reply,
      messages: items,
      threadUrl: p.url(),
      elapsedMs: Date.now() - t0,
      ...(turnError ? { error: turnError } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      ...(needsApproval ? { needsApproval: true } : {}),
    };
  });
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '').split('?')[0];
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': '*',
    });
    return res.end();
  }

  try {
    if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/')) {
      let st = { browserRunning: false, loggedIn: false };
      try { st = await driver.status(); } catch {}
      const approvals = await inspectMuseApprovals().catch(() => []);
      return sendJson(res, 200, { ok: true, ...st, pendingApprovals: approvals.length, models: MODEL_IDS });
    }

    if (req.method === 'GET' && urlPath === '/v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: MODEL_IDS.map((m) => ({ id: m, object: 'model', created: 0, owned_by: 'muse' })),
      });
    }

    if (req.method === 'GET' && urlPath === '/v1/muse/chats') {
      const params = new URL(req.url, 'http://localhost').searchParams;
      return sendJson(res, 200, await driver.listChats(params.get('query') || undefined));
    }

    if (req.method === 'GET' && urlPath === '/v1/muse/chat') {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const target = params.get('target');
      if (target) await driver.openChat(/^\d+$/.test(target) ? Number(target) : target);
      return sendJson(res, 200, await driver.readChat(Number(params.get('max')) || 100));
    }

    if (req.method === 'GET' && urlPath === '/v1/muse/media') {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const target = params.get('target');
      const download = params.get('download') === '1' || params.get('download') === 'true';
      return sendJson(res, 200, await driver.chatMedia(target || undefined, { download, dir: params.get('dir') || undefined }));
    }

    if (req.method === 'GET' && (urlPath === '/v1/approvals' || urlPath === '/v1/muse/approvals')) {
      const approvals = await inspectMuseApprovals();
      return sendJson(res, 200, { ok: true, approvals });
    }

    if (req.method === 'POST' && (urlPath === '/v1/approvals/respond' || urlPath === '/v1/muse/approvals/respond')) {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const result = await respondMuseApproval(body);
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET' && (urlPath === '/v1/approvals/dom-dump' || urlPath === '/v1/muse/dom-dump')) {
      const data = await driver.dumpDom(20000);
      return sendJson(res, 200, { ok: true, ...data });
    }

    if (req.method === 'POST' && urlPath === '/v1/chat/completions') {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const prompt = buildPrompt(body);
      const files = collectFiles(body);
      const timeoutMs = Number(req.headers['x-muse-timeout-ms']) || DEFAULT_TIMEOUT_MS;
      const newThread = req.headers['x-muse-thread'] === 'new';
      let chat = req.headers['x-muse-chat'] !== undefined ? req.headers['x-muse-chat'] : body.chat;
      if (typeof chat === 'string') {
        const s = chat.trim();
        if (!s) chat = undefined;
        else if (/^\d+$/.test(s)) chat = Number(s);
      }

      activeChatCount += 1;
      try {
        const r = await runAnchoredPlaywrightChat(prompt, { timeoutMs, newThread, files, chat });
        if (r.error && !r.reply) throw new Error(r.error);
        const model = String(body.model || 'muse');
        return sendJson(res, 200, {
          id: rid(),
          object: 'chat.completion',
          created: nowSec(),
          model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: r.reply || '' },
              finish_reason: 'stop',
            },
          ],
          ...(r.needsApproval ? { needs_approval: true } : {}),
          usage: {
            prompt_tokens: approxTokens(prompt),
            completion_tokens: approxTokens(r.reply),
            total_tokens: approxTokens(prompt) + approxTokens(r.reply),
          },
        });
      } finally {
        activeChatCount = Math.max(0, activeChatCount - 1);
      }
    }

    return sendJson(res, 404, { error: { message: `Unknown route: ${req.method} ${urlPath}` } });
  } catch (err) {
    const status = Number(err?.statusCode) || 502;
    log('error:', err?.message || err);
    return sendJson(res, status, { error: { message: err?.message || String(err) } });
  }
});

server.listen(PORT, HOST, () => {
  log(`Muse approval-aware bridge listening on http://${HOST}:${PORT}/v1`);
});

const shutdown = async () => {
  await driver.close().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
