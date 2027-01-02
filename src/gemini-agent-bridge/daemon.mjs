#!/usr/bin/env node
/**
 * Self-owned local bridge daemon for Google Gemini Agent (https://gemini.google.com/agent)
 * with graceful fallback to classic /app chats. Zero third-party dependencies (Node 22+).
 *
 * Exposes:
 *   GET  /health                     -> bridge & extension health
 *   GET  /v1/models                  -> OpenAI model list
 *   GET  /v1/bridge/status           -> extension connection & tab status
 *   POST /v1/uploads                 -> binary upload -> upload_id
 *   GET  /attachments/:id/:filename  -> Bearer-protected reply attachment download
 *   POST /v1/chat/completions        -> OpenAI-compatible turn (text + images + approvals aware)
 *   GET  /v1/agent/messages          -> read latest messages from the active Gemini Agent thread
 *   GET  /v1/approvals               -> inspect active approval / auth cards on the page
 *   POST /v1/approvals/respond       -> click an approval button in the page (non-blocking during turn)
 *   GET  /v1/agent/dom-dump          -> live DOM diagnostic snapshot of the Gemini Agent page
 *   WS   /ws                         -> loopback WebSocket channel for our MV3 extension
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptWebSocketUpgrade } from '../ws-server.mjs';
import { DeliveryReceipts } from '../delivery-receipts.mjs';
import { reloadAckFields, reloadFailure, reloadReasonMessage } from '../reload-diagnostics.mjs';
import { BridgeAttachmentStore, BridgeUploadStore } from './store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_VERSION = '1.0.8';
const EXPECTED_EXTENSION_VERSION = '1.0.8';
const safeVersion = value => typeof value === 'string' && /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(value) ? value : null;
const WS_SUBPROTOCOL = 'gemini-agent-bridge';
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const MAX_JSON_BODY_BYTES = 24 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = 16 * 1024 * 1024;

const TURN_DIAG_STAGES = new Set([
  'daemon_dispatched','worker_received','tab_selected','content_dispatched','content_received','composer_ready',
  'submit_attempt','anchor_observed','first_fresh_reply','generation_state','pass_candidate','pass_quiet_wait',
  'approval_wait','image_settle_wait','image_fetch','reply_finished','reply_deadline','reply_timeout','content_done','content_error',
  'worker_error','daemon_done','daemon_error','daemon_timeout','socket_lost',
]);
const IMAGE_DIAGNOSTIC_CODES = new Set(['OK','SCOPE','PERMISSION','SOURCE','LIMIT','FETCH_REDIRECT','FETCH_REDIRECT_OK','FETCH_REDIRECT_UNOBSERVED','FETCH_REDIRECT_AMBIGUOUS','FETCH_REDIRECT_REJECTED','FETCH_REDIRECT_PERMISSION','FETCH_REDIRECT_STALE','FETCH_REDIRECT_CHAIN','FETCH_HTTP_401','FETCH_HTTP_403','FETCH_HTTP_404','FETCH_HTTP_429','FETCH_HTTP_5XX','FETCH_HTTP_OTHER','FETCH_NETWORK','FETCH_TIMEOUT','FETCH_TRANSPORT','FETCH_EMPTY','FETCH','DIAG_BUSY','DIAG_NOT_READY','DIAG_NO_IMAGE','DIAG_AMBIGUOUS','DIAG_STALE']);
const LOG_CODES = new Set(['TASK_ERROR','EXTENSION_EXEC_ERROR','TAB_FROZEN','KEEPALIVE_INJECTION_TIMEOUT','KEEPALIVE_NOT_READY','CONTENT_PING_TIMEOUT','CONTENT_NOT_READY','INPUT_NOT_READY','SEND_FAILED','SEND_UNCONFIRMED','TIMEOUT','CANCELLED','AUTH_REQUIRED','MUSE_BLOCKED','MUSE_ERROR','CHAT_NOT_FOUND','EMPTY_PROMPT','COMPOSER_DRAFT','RELOAD_BUSY','RELOAD_UNAVAILABLE','RELOAD_MANUAL_REFRESH','EXTENSION_DISCONNECTED','EXTENSION_TIMEOUT','RECEIPT_UNAVAILABLE','GEMINI_BLOCKED','SCOPE','PERMISSION','SOURCE','FETCH','LIMIT','OK','ATTACHMENT_STORE_ERROR','INVALID_REQUEST','FETCH_HTTP_401','FETCH_HTTP_403','FETCH_HTTP_404','FETCH_HTTP_429','FETCH_HTTP_5XX','FETCH_HTTP_OTHER','FETCH_NETWORK','FETCH_TIMEOUT','FETCH_TRANSPORT','FETCH_EMPTY','FETCH_FORMAT','FETCH_RETRY','FETCH_REDIRECT','FETCH_REDIRECT_OK','FETCH_REDIRECT_UNOBSERVED','FETCH_REDIRECT_AMBIGUOUS','FETCH_REDIRECT_REJECTED','FETCH_REDIRECT_PERMISSION','FETCH_REDIRECT_STALE','FETCH_REDIRECT_CHAIN','DIAG_BUSY','DIAG_NOT_READY','DIAG_NO_IMAGE','DIAG_AMBIGUOUS','DIAG_STALE']);
function addRedirectDiagnostic(target, data) {
  if (Number.isSafeInteger(data?.redirectStatus) && data.redirectStatus >= 300 && data.redirectStatus <= 399) target.redirectStatus = data.redirectStatus;
  for (const key of ['targetStatus','targetAnonymousStatus','targetCredentialedStatus']) if (Number.isSafeInteger(data?.[key]) && data[key] >= 0 && data[key] <= 599) target[key] = data[key];
  if (typeof data?.redirected === 'boolean') target.redirected = data.redirected;
}

export function formatGeminiImageDiagnostic(data) {
  const diagnostic = { code: IMAGE_DIAGNOSTIC_CODES.has(data?.code) ? data.code : 'FETCH_TRANSPORT' };
  if (['selection','permission','fetch'].includes(data?.stage)) diagnostic.stage = data.stage;
  for (const key of ['anonymousStatus','credentialedStatus']) if (Number.isSafeInteger(data?.[key]) && data[key]>=0 && data[key]<=599) diagnostic[key]=data[key];
  addRedirectDiagnostic(diagnostic, data);
  if (['OK','FETCH_REDIRECT_OK'].includes(diagnostic.code)) {
    if (Number.isSafeInteger(data?.bytes) && data.bytes >= 64 && data.bytes <= 10*1024*1024) diagnostic.bytes = data.bytes;
    if (['image/png','image/jpeg','image/webp','image/gif'].includes(data?.mimeType)) diagnostic.mimeType = data.mimeType;
  }
  return diagnostic;
}

export function formatGeminiTurnDiagnostic(msg) {
  if (!/^turn_[a-z0-9]+_[a-f0-9]{8}$/.test(msg?.taskId || '') || !TURN_DIAG_STAGES.has(msg.stage)) return null;
  const data = { taskId: msg.taskId, stage: msg.stage };
  for (const key of ['elapsedMs','stableMs','pendingImages','queueWaitMs','queuedTurns','inputChars','replyChars','attachmentCount','approvalCount','timeoutMs','tabId','workerStartedAt']) {
    if (Number.isSafeInteger(msg[key]) && msg[key] >= 0 && (['tabId','workerStartedAt'].includes(key) || msg[key] < 86400000)) data[key] = msg[key];
  }
  for (const key of ['active','frozen','discarded','inputReady','sendButton','anchored','pass','stalePass','approval','generating','stop','progress','historicalStop','historicalProgress','currentProgress','hidden','focused','minimized','inputCleared']) {
    if (typeof msg[key] === 'boolean') data[key] = msg[key];
  }
  if (LOG_CODES.has(msg.code)) data.code = msg.code;
  if (msg.stage === 'image_fetch') addRedirectDiagnostic(data, msg);
  if (['worker_received','content_received'].includes(msg.stage) && safeVersion(msg.version)) data.version = msg.version;
  return 'TURN_DIAG ' + JSON.stringify(data);
}

function isLoopbackAddr(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function decodeHexToken(hex) {
  if (!/^[a-f0-9]+$/i.test(hex) || hex.length % 2 !== 0) return '';
  try {
    return Buffer.from(hex, 'hex').toString('utf8');
  } catch {
    return '';
  }
}

function extractHttpToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m?.[1]) return m[1].trim();
  }
  return '';
}

function extractWsSubprotocolAuth(req) {
  const raw = String(req.headers['sec-websocket-protocol'] || '');
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  let hasBase = false;
  let token = '';
  for (const part of parts) {
    if (part === WS_SUBPROTOCOL) hasBase = true;
    else if (part.startsWith('auth.')) token = decodeHexToken(part.slice(5));
  }
  if (!token) token = extractHttpToken(req);
  return { hasBase, token };
}

function readBufferBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks, total)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBufferBody(req, MAX_JSON_BODY_BYTES);
  const raw = buf.toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function extractPromptAndInlineImages(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const systemParts = [];
  let userText = '';
  const inlineImages = [];

  const textOf = (content) => {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const texts = [];
      for (const part of content) {
        if (typeof part === 'string') texts.push(part);
        else if (part?.type === 'text' && part.text) texts.push(String(part.text));
      }
      return texts.join('\n');
    }
    return '';
  };

  for (const m of messages) {
    if (m?.role === 'system') {
      const t = textOf(m.content).trim();
      if (t) systemParts.push(t);
    }
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    userText = textOf(m.content).trim();
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === 'image_url' && part.image_url) {
          const url = typeof part.image_url === 'string' ? part.image_url : part.image_url.url;
          if (typeof url === 'string' && /^data:image\/[^;]+;base64,/i.test(url)) {
            const match = /^data:(image\/[^;]+);base64,(.+)$/i.exec(url);
            if (match) {
              const ext = match[1].includes('jpeg') ? '.jpg' : match[1].includes('webp') ? '.webp' : match[1].includes('gif') ? '.gif' : '.png';
              inlineImages.push({
                filename: `image_${inlineImages.length + 1}${ext}`,
                mimeType: match[1],
                base64: match[2],
              });
            }
          }
        }
      }
    }
    break;
  }

  const prompt = [...systemParts, userText].filter(Boolean).join('\n\n').trim();
  return { prompt, inlineImages };
}

export function createGeminiAgentDaemon({
  host = process.env.GEMINI_BRIDGE_HOST || '127.0.0.1',
  port = Number(process.env.GEMINI_BRIDGE_PORT || 8765),
  token = process.env.GEMINI_BRIDGE_TOKEN || 'gemini-bridge',
  attachmentsDir = process.env.GEMINI_BRIDGE_ATTACHMENTS_DIR ||
    path.join(os.tmpdir(), 'dwell-gemini-attachments'),
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
  logger = (...args) => console.error('[gemini-agent-bridge]', ...args),
} = {}) {
  const uploadStore = new BridgeUploadStore();
  const attachmentStore = new BridgeAttachmentStore(attachmentsDir);
  const startedAt = Date.now();

  let extConn = null;
  let extMeta = {
    version: null,
    contentVersion: null,
    tabUrl: null,
    pageMode: 'unknown',
    tabId: null,
    tabFrozen: null,
    tabDiscarded: null,
    authState: 'UNKNOWN',
    lastSeenAt: 0,
    lastPongAt: 0,
  };
  let cachedApprovals = [];
  const receipts = new DeliveryReceipts({ onChange: receipt => {
    const { request_id, task_id, state, code } = receipt;
    logger(`DELIVERY_RECEIPT ${JSON.stringify({ request_id, task_id, state, ...(LOG_CODES.has(code) ? { code } : {}) })}`);
  } });
  let activeTurn = null; // { taskId, resolve, reject, timer, onDelta }
  let turnQueue = Promise.resolve();
  let queuedTurns = 0;
  let reloadUntil = 0;
  let reloadPending = false;
  let reloadCompleted = false;
  let reloadAccepted = false;
  let reloadConnection = null;
  const pendingRpc = new Map(); // reqId -> { resolve, reject, timer }

  // Browser lifecycle is independent of the worker WebSocket. Only the
  // authenticated current worker's bound tab observations can update it.
  function updateTabSnapshot(msg) {
    if (!Object.hasOwn(msg, 'tabId')) return;
    const id = Number.isSafeInteger(msg.tabId) && msg.tabId >= 0 ? msg.tabId : null;
    const changed = id !== extMeta.tabId;
    extMeta.tabId = id;
    for (const [dst, src] of [['tabFrozen', 'tabFrozen'], ['tabDiscarded', 'tabDiscarded']]) {
      if (id === null || changed || Object.hasOwn(msg, src)) extMeta[dst] = id !== null && typeof msg[src] === 'boolean' ? msg[src] : null;
    }
  }
  function tabHealth(connected) {
    return { tabFrozen: connected ? extMeta.tabFrozen : null, tabDiscarded: connected ? extMeta.tabDiscarded : null };
  }

  function isExtensionHealthy() {
    if (!extConn || extConn.readyState !== 'OPEN') return false;
    if (!extMeta.lastSeenAt) return true;
    return Date.now() - extMeta.lastSeenAt < heartbeatTimeoutMs;
  }

  function sendToExtension(msg) {
    if (!extConn || extConn.readyState !== 'OPEN') {
      throw Object.assign(new Error('Gemini Agent 浏览器扩展未连接'), { statusCode: 503, code: 'EXTENSION_DISCONNECTED' });
    }
    const ok = extConn.send(JSON.stringify(msg));
    if (!ok) {
      throw Object.assign(new Error('向 Gemini 扩展发送指令失败'), { statusCode: 503, code: 'EXTENSION_DISCONNECTED' });
    }
  }

  function callExtensionRpc(action, payload = {}, timeoutMs = 15_000) {
    const tracked = action === 'RELOAD_EXTENSION' || action === 'RESPOND_APPROVAL' || action === 'DIAGNOSE_GENERATED_IMAGE';
    const requestedAt = Date.now();
    if (action !== 'RELOAD_EXTENSION' && Date.now() < reloadUntil) {
      return Promise.reject(Object.assign(new Error('扩展正在重新加载'), { statusCode: 409, code: 'RELOAD_BUSY' }));
    }
    const reqId = `rpc_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    if (tracked) logger('RPC_DIAG ' + JSON.stringify({ reqId, action, stage: 'requested', timeoutMs }));
    return new Promise((resolve, reject) => {
      try {
        sendToExtension({ type: 'RPC_REQUEST', reqId, action, payload });
      } catch (err) {
        if (tracked) logger('RPC_DIAG ' + JSON.stringify({ reqId, action, stage: 'dispatch_failed', elapsedMs: Date.now() - requestedAt }));
        reject(err);
        return;
      }
      const timer = setTimeout(() => {
        pendingRpc.delete(reqId);
        if (tracked) logger('RPC_DIAG ' + JSON.stringify({ reqId, action, stage: 'timeout', elapsedMs: Date.now() - requestedAt }));
        reject(Object.assign(new Error(`扩展响应超时 (${action})`), { statusCode: 504, code: 'EXTENSION_TIMEOUT' }));
      }, timeoutMs);
      timer.unref?.();
      pendingRpc.set(reqId, { resolve, reject, timer, ...(tracked ? { action, requestedAt } : {}) });
    });
  }

  function normalizeApprovals(list = [], authState = extMeta.authState, tabUrl = extMeta.tabUrl) {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item !== 'object') continue;
      out.push({
        id: String(item.id || `gem_${out.length + 1}`),
        agent: 'gemini',
        kind: item.kind || 'tool_approval',
        title: String(item.title || 'Gemini Agent 请求确认操作').slice(0, 140),
        description: String(item.description || '').slice(0, 800),
        options: Array.isArray(item.options)
          ? item.options.map((opt, idx) => ({
              index: Number.isInteger(opt.index) ? opt.index : idx,
              label: String(opt.label || `选项 ${idx + 1}`).slice(0, 80),
              role: opt.role || 'other',
            }))
          : [],
        url: item.url || tabUrl || 'https://gemini.google.com/agent',
        screenshotDataUrl: typeof item.screenshotDataUrl === 'string' ? item.screenshotDataUrl : null,
        detectedAt: Number(item.detectedAt) || Date.now(),
      });
    }

    if (out.length === 0 && authState === 'UNAUTHENTICATED') {
      out.push({
        id: 'gemini_auth_required',
        agent: 'gemini',
        kind: 'auth_required',
        title: 'Gemini 账号需要重新登录',
        description: '检测到 Gemini 页面处于未登录状态，请在浏览器中完成 Google 登录后重试。',
        options: [],
        url: tabUrl || 'https://gemini.google.com/agent',
        screenshotDataUrl: null,
        detectedAt: Date.now(),
      });
    } else if (out.length === 0 && authState === 'BLOCKED') {
      out.push({
        id: 'gemini_captcha_blocked',
        agent: 'gemini',
        kind: 'captcha_blocked',
        title: 'Gemini 页面触发人机验证 / 风控',
        description: '检测到异常流量或人机验证提示，请切到浏览器窗口手动完成后再继续。',
        options: [],
        url: tabUrl || 'https://gemini.google.com/agent',
        screenshotDataUrl: null,
        detectedAt: Date.now(),
      });
    }
    return out;
  }

  function handleExtensionMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    extMeta.lastSeenAt = Date.now();

    if (msg.type === 'BRIDGE_DIAGNOSTIC' && msg.stage === 'reload_recovery') {
      const allowed = ['RELOAD_RECEIVER_MISSING','RELOAD_RECOVERY_EXPIRED','RELOAD_RECOVERY_ALREADY_ATTEMPTED',
        'RELOAD_RECOVERY_INJECTED','RELOAD_RECOVERY_READY','RELOAD_RECOVERY_FAILED','RELOAD_BOUND_CHANGED',
        'RELOAD_TAB_DISCARDED','RELOAD_TAB_FROZEN','RELOAD_BINDING_RECOVERY','RELOAD_CONTENT_UNKNOWN',
        'RELOAD_ACTIVE_TURN','RELOAD_DRAFT','RELOAD_CONTENT_NOT_READY','RELOAD_CHECK_TIMEOUT'];
      if (allowed.includes(msg.reasonCode)) logger('BRIDGE_STATE ' + JSON.stringify({stage:'reload_recovery',reasonCode:msg.reasonCode}));
      return;
    }

    if (msg.type === 'BRIDGE_DIAGNOSTIC' && msg.stage === 'tab_lifecycle' && Number.isSafeInteger(msg.tabId)) {
      const status = { stage: 'tab_lifecycle', tabId: msg.tabId };
      for (const key of ['frozen', 'discarded', 'active']) if (typeof msg[key] === 'boolean') status[key] = msg[key];
      // Lifecycle events from an old/unbound tab must not overwrite health.
      if (msg.tabId === extMeta.tabId) {
        if (typeof msg.frozen === 'boolean') extMeta.tabFrozen = msg.frozen;
        if (typeof msg.discarded === 'boolean') extMeta.tabDiscarded = msg.discarded;
      }
      if ('frozen' in status || 'discarded' in status || 'active' in status) logger('BRIDGE_STATE ' + JSON.stringify(status));
      return;
    }

    // Only the extension's content-side explicit native user-message proof counts.
    if (msg.type === 'TURN_DIAGNOSTIC') {
      if (activeTurn?.taskId === msg.taskId) {
        if (msg.stage === 'tab_selected' && Number.isSafeInteger(msg.tabId)) {
          updateTabSnapshot({ tabId: msg.tabId, tabFrozen: msg.frozen, tabDiscarded: msg.discarded });
        }
        const line = formatGeminiTurnDiagnostic(msg);
        if (line) logger(line);
      }
      return;
    }
    if (msg.type === 'TURN_DELIVERY' && msg.state === 'anchored') {
      receipts.byTaskUpdate(msg.taskId, 'anchored');
      return;
    }

    if (msg.type === 'HELLO') {
      updateTabSnapshot(msg);
      if (reloadPending && reloadAccepted && Date.now() < reloadUntil && extConn !== reloadConnection && msg.reloadReady === true && safeVersion(msg.version) === EXPECTED_EXTENSION_VERSION && safeVersion(msg.contentVersion) === EXPECTED_EXTENSION_VERSION) {
        reloadPending = false;
        reloadCompleted = true;
        reloadUntil = 0;
        reloadConnection = null;
      }
      extMeta.version = safeVersion(msg.version);
      extMeta.contentVersion = safeVersion(msg.contentVersion);
      if (msg.tabUrl) extMeta.tabUrl = msg.tabUrl;
      if (msg.pageMode) extMeta.pageMode = msg.pageMode;
      if (msg.authState) extMeta.authState = msg.authState;
      if (Array.isArray(msg.approvals)) cachedApprovals = normalizeApprovals(msg.approvals, extMeta.authState, extMeta.tabUrl);
      logger('BRIDGE_STATE ' + JSON.stringify({
        stage: 'hello', ready: extMeta.authState === 'READY',
        authState: ['READY','LOADING','UNKNOWN','UNAUTHENTICATED','BLOCKED'].includes(extMeta.authState) ? extMeta.authState : 'UNKNOWN',
        version: /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(extMeta.version) ? extMeta.version : 'unknown',
        connected: true, tabBound: Boolean(extMeta.tabUrl), pendingApprovals: cachedApprovals.length,
        reloadPending, reloadCompleted, ...(Number.isSafeInteger(msg.workerStartedAt) ? { workerStartedAt: msg.workerStartedAt } : {}),
      }));
      return;
    }

    if (msg.type === 'PONG' || msg.type === 'STATUS') {
      updateTabSnapshot(msg);
      if (msg.version !== undefined) extMeta.version = safeVersion(msg.version);
      if (msg.contentVersion !== undefined) extMeta.contentVersion = safeVersion(msg.contentVersion);
      const previousAuth = extMeta.authState;
      const previousApprovals = cachedApprovals.length;
      extMeta.lastPongAt = Date.now();
      if (msg.tabUrl !== undefined) extMeta.tabUrl = msg.tabUrl;
      if (msg.pageMode) extMeta.pageMode = msg.pageMode;
      if (msg.authState) extMeta.authState = msg.authState;
      if (Array.isArray(msg.approvals)) {
        cachedApprovals = normalizeApprovals(msg.approvals, extMeta.authState, extMeta.tabUrl);
      }
      if (previousAuth !== extMeta.authState || previousApprovals !== cachedApprovals.length) {
        logger('BRIDGE_STATE ' + JSON.stringify({ stage: 'status_changed', authState: ['READY','LOADING','UNKNOWN','UNAUTHENTICATED','BLOCKED'].includes(extMeta.authState) ? extMeta.authState : 'UNKNOWN', pendingApprovals: cachedApprovals.length }));
      }
      return;
    }

    if (msg.type === 'APPROVALS_UPDATE') {
      const beforeCount = cachedApprovals.length;
      if (msg.tabUrl) extMeta.tabUrl = msg.tabUrl;
      if (msg.authState) extMeta.authState = msg.authState;
      cachedApprovals = normalizeApprovals(msg.approvals || [], extMeta.authState, extMeta.tabUrl);
      if (beforeCount !== cachedApprovals.length) logger('BRIDGE_STATE ' + JSON.stringify({ stage: 'approval_count_changed', pendingApprovals: cachedApprovals.length }));
      return;
    }

    if (msg.type === 'RPC_RESPONSE' && msg.reqId && pendingRpc.has(msg.reqId)) {
      const pending = pendingRpc.get(msg.reqId);
      pendingRpc.delete(msg.reqId);
      clearTimeout(pending.timer);
      if (pending.action) logger('RPC_DIAG ' + JSON.stringify({ reqId: msg.reqId, action: pending.action, stage: 'ack', elapsedMs: Date.now() - pending.requestedAt, ok: msg.ok !== false, ...(pending.action === 'RELOAD_EXTENSION' ? reloadAckFields(msg) : {}) }));
      if (msg.ok === false) {
        pending.reject(Object.assign(new Error(msg.error || 'Extension RPC failed'), { statusCode: 502, code: msg.code }));
      } else {
        pending.resolve(msg.data ?? {});
      }
      return;
    }

    if (msg.type === 'TASK_DONE' || msg.type === 'TASK_ERROR') {
      const state = msg.deliveryState === 'anchored' ? 'anchored' : msg.type === 'TASK_ERROR' && msg.deliveryState === 'not_sent' ? 'not_sent' : 'unknown';
      receipts.byTaskUpdate(msg.taskId, state, msg.code);
    }

    if (msg.type === 'TASK_DONE' && activeTurn && msg.taskId === activeTurn.taskId) {
      const turn = activeTurn;
      logger(formatGeminiTurnDiagnostic({ taskId: turn.taskId, stage: 'daemon_done', elapsedMs: Date.now() - turn.startedAt, replyChars: typeof msg.text === 'string' ? msg.text.length : 0, attachmentCount: Array.isArray(msg.attachments) ? msg.attachments.length : 0, approvalCount: Array.isArray(msg.approvals) ? msg.approvals.length : 0, anchored: msg.deliveryState === 'anchored' }));
      activeTurn = null;
      clearTimeout(turn.timer);
      if (msg.tabUrl) extMeta.tabUrl = msg.tabUrl;
      if (msg.pageMode) extMeta.pageMode = msg.pageMode;
      if (Array.isArray(msg.approvals)) cachedApprovals = normalizeApprovals(msg.approvals, extMeta.authState, extMeta.tabUrl);
      turn.resolve(msg);
      return;
    }

    if (msg.type === 'TASK_ERROR' && activeTurn && msg.taskId === activeTurn.taskId) {
      const turn = activeTurn;
      logger(formatGeminiTurnDiagnostic({ taskId: turn.taskId, stage: 'daemon_error', elapsedMs: Date.now() - turn.startedAt, code: msg.code }));
      activeTurn = null;
      clearTimeout(turn.timer);
      if (msg.code === 'AUTH_REQUIRED') extMeta.authState = 'UNAUTHENTICATED';
      if (msg.code === 'GEMINI_BLOCKED') extMeta.authState = 'BLOCKED';
      turn.reject(
        Object.assign(new Error(msg.error || 'Gemini Agent 执行失败'), {
          statusCode: msg.code === 'TIMEOUT' ? 504 : msg.code === 'AUTH_REQUIRED' ? 503 : 502,
          code: msg.code || 'TASK_ERROR',
        }),
      );
    }
  }

  function detachExtension(reason = 'disconnected', { preserveActiveTurn = false } = {}) {
    if (extConn) logger('BRIDGE_STATE ' + JSON.stringify({ stage: 'socket_closed', reason, activeTurn: Boolean(activeTurn), pendingRpc: pendingRpc.size, queuedTurns, preserveActiveTurn, expectedReload: reason === 'socket_closed' && reloadPending && reloadAccepted && reloadConnection === extConn && Date.now() < reloadUntil && !activeTurn && !pendingRpc.size && !queuedTurns }));
    if (activeTurn) logger(formatGeminiTurnDiagnostic({ taskId: activeTurn.taskId, stage: 'socket_lost', elapsedMs: Date.now() - activeTurn.startedAt }));
    const prev = extConn;
    extConn = null;
    extMeta.tabId = null; extMeta.tabFrozen = null; extMeta.tabDiscarded = null;
    if (prev && prev.readyState !== 'CLOSED') {
      try { prev.close(1001, reason); } catch {}
    }
    for (const [reqId, pending] of pendingRpc) {
      clearTimeout(pending.timer);
      pendingRpc.delete(reqId);
      pending.reject(Object.assign(new Error(`Gemini 扩展连接断开 (${reason})`), { statusCode: 503 }));
    }
    if (activeTurn && !preserveActiveTurn) {
      const turn = activeTurn;
      activeTurn = null;
      clearTimeout(turn.timer);
      turn.reject(Object.assign(new Error(`执行期间扩展断开 (${reason})`), { statusCode: 503 }));
    }
  }

  function runTurnSerial(prompt, files, timeoutMs, receipt) {
    if (Date.now() < reloadUntil) return Promise.reject(Object.assign(new Error('扩展正在重新加载'), { statusCode: 409, code: 'RELOAD_BUSY' }));
    queuedTurns += 1;
    const queuedAt = Date.now();
    const task = turnQueue.then(() => executeTurn(prompt, files, timeoutMs, receipt, queuedAt));
    turnQueue = task.catch(() => {});
    return task.finally(() => { queuedTurns -= 1; });
  }

  function executeTurn(prompt, files, timeoutMs, receipt, queuedAt) {
    return new Promise((resolve, reject) => {
      const taskId = `turn_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      const startedAt = Date.now();
      if (!extConn || extConn.readyState !== 'OPEN') {
        receipts.update(receipt, 'not_sent', 'EXTENSION_DISCONNECTED');
      } else {
        receipts.bind(receipt, taskId);
      }
      try {
        sendToExtension({
          type: 'RUN_TURN',
          taskId,
          prompt,
          files,
          timeoutMs,
        });
      } catch (err) {
        reject(err);
        return;
      }

      const timer = setTimeout(() => {
        if (activeTurn?.taskId === taskId) {
          logger(formatGeminiTurnDiagnostic({ taskId, stage: 'daemon_timeout', elapsedMs: Date.now() - startedAt, code: 'TIMEOUT' }));
          activeTurn = null;
          try {
            sendToExtension({ type: 'CANCEL_TASK', taskId });
          } catch {}
          reject(Object.assign(new Error(`Gemini Agent 响应超时 (${Math.round(timeoutMs / 1000)}s)`), { statusCode: 504, code: 'TIMEOUT' }));
        }
      }, timeoutMs + 5000);
      timer.unref?.();

      activeTurn = { taskId, resolve, reject, timer, startedAt };
      logger(formatGeminiTurnDiagnostic({ taskId, stage: 'daemon_dispatched', elapsedMs: Date.now() - startedAt, queueWaitMs: startedAt - queuedAt, queuedTurns, inputChars: typeof prompt === 'string' ? prompt.length : 0, attachmentCount: Array.isArray(files) ? files.length : 0, timeoutMs }));
    });
  }

  function persistReplyAttachments(rawAttachments = []) {
    const saved = [];
    for (const att of Array.isArray(rawAttachments) ? rawAttachments.slice(0, 6) : []) {
      if (!att?.base64) continue;
      try {
        const meta = attachmentStore.saveBase64(att);
        saved.push({
          id: meta.id,
          filename: meta.filename,
          mimeType: meta.mimeType,
          size: meta.size,
          kind: meta.kind,
          stored: true,
          path: meta.path,
          downloadPath: meta.downloadPath,
        });
      } catch (err) {
        logger('IMAGE_CAPTURE ' + JSON.stringify({ stage: 'store_rejected', code: 'ATTACHMENT_STORE_ERROR' }));
      }
    }
    return saved;
  }

  const hbTimer =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          if (!extConn || extConn.readyState !== 'OPEN') return;
          if (extMeta.lastSeenAt && Date.now() - extMeta.lastSeenAt > heartbeatTimeoutMs) {
            logger('extension heartbeat stale, closing socket');
            detachExtension('heartbeat_timeout');
            return;
          }
          try {
            extConn.ping();
            extConn.send(JSON.stringify({ type: 'PING', ts: Date.now() }));
          } catch {}
        }, heartbeatIntervalMs)
      : null;
  hbTimer?.unref?.();

  function requireAuth(req, res) {
    if (!token) return true;
    const provided = extractHttpToken(req);
    if (safeTokenEqual(provided, token)) return true;
    sendJson(res, 401, { error: { message: 'Unauthorized', type: 'authentication_error' } });
    return false;
  }

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackAddr(req.socket.remoteAddress)) {
      sendJson(res, 403, { error: { message: 'Loopback access only' } });
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      sendJson(res, 400, { error: { message: 'Malformed URL' } });
      return;
    }

    const { method } = req;
    const { pathname } = url;
    let receipt = null;

    try {
      if (method === 'GET' && (pathname === '/health' || pathname === '/')) {
        const connected = isExtensionHealthy();
        sendJson(res, 200, {
          ok: true,
          bridge: 'gemini-agent-bridge',
          serverVersion: BRIDGE_VERSION,
          extensionConnected: connected,
          extensionHealthy: connected,
          ...tabHealth(connected),
          extensionVersion: connected ? extMeta.version : null,
          contentVersion: connected ? extMeta.contentVersion : null,
          expectedExtensionVersion: EXPECTED_EXTENSION_VERSION,
          extensionOutdated: connected && (extMeta.version !== EXPECTED_EXTENSION_VERSION || (Boolean(extMeta.tabUrl) && extMeta.contentVersion !== EXPECTED_EXTENSION_VERSION)),
          activeTabUrl: extMeta.tabUrl,
          pageMode: extMeta.pageMode,
          authState: extMeta.authState,
          pendingApprovals: cachedApprovals.length,
          activeTaskId: activeTurn?.taskId || null,
          reloadPending: reloadPending && Date.now() < reloadUntil,
          reloadCompleted,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        });
        return;
      }

      if (!requireAuth(req, res)) return;

      if (method === 'GET' && pathname === '/v1/turn-status') {
        const id = url.searchParams.get('request_id');
        const status = receipts.status(receipts.get(id));
        sendJson(res, status ? 200 : 404, status || { error: { code: 'RECEIPT_UNAVAILABLE', message: 'Delivery receipt unavailable' } });
        return;
      }

      if (method === 'POST' && pathname === '/v1/bridge/diagnose-image') {
        if (!token) { sendJson(res,503,{error:{code:'AUTH_REQUIRED'}});return; }
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') || url.search) {sendJson(res,400,{error:{code:'INVALID_REQUEST'}});return;}
        const raw=(await readBufferBody(req,1024)).toString('utf8').trim();
        if (!/^\{\s*\}$/.test(raw)) {sendJson(res,400,{error:{code:'INVALID_REQUEST'}});return;}
        if (activeTurn || queuedTurns || cachedApprovals.length || pendingRpc.size || Date.now() < reloadUntil) {sendJson(res,409,{error:{code:'DIAG_BUSY'}});return;}
        if (!isExtensionHealthy()) {sendJson(res,503,{error:{code:'EXTENSION_DISCONNECTED'}});return;}
        if (!extMeta.tabUrl || extMeta.authState !== 'READY' || extMeta.version !== EXPECTED_EXTENSION_VERSION || extMeta.contentVersion !== EXPECTED_EXTENSION_VERSION) {sendJson(res,409,{error:{code:'DIAG_NOT_READY'}});return;}
        try {
          const data=await callExtensionRpc('DIAGNOSE_GENERATED_IMAGE',{nonce:crypto.randomBytes(16).toString('hex')},22000);
          const diagnostic = formatGeminiImageDiagnostic(data);
          sendJson(res,200,{ok:true,diagnostic});
        } catch {sendJson(res,503,{error:{code:'FETCH_TRANSPORT'}});}
        return;
      }

      if (method === 'POST' && pathname === '/v1/bridge/reload-extension') {
        if (!token) { sendJson(res, 503, { error: { code: 'AUTH_REQUIRED', message: '必须配置桥接身份验证' } }); return; }
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
          sendJson(res, 400, { error: { code: 'INVALID_REQUEST', message: '需要空 JSON 对象' } }); return;
        }
        const raw = (await readBufferBody(req, 1024)).toString('utf8').trim();
        if (!/^\{\s*\}$/.test(raw) || url.search) {
          sendJson(res, 400, { error: { code: 'INVALID_REQUEST', message: '仅接受空 JSON 对象' } }); return;
        }
        if (activeTurn || queuedTurns || cachedApprovals.length || pendingRpc.size || Date.now() < reloadUntil) {
          logger('RPC_DIAG ' + JSON.stringify({ action: 'RELOAD_EXTENSION', stage: 'precheck_refused', reasonCode: 'RELOAD_DAEMON_BUSY', queuedTurns, pendingApprovals: cachedApprovals.length, pendingRpc: pendingRpc.size, activeTurn: Boolean(activeTurn), reloadPending }));
          sendJson(res, 409, { error: { code: 'RELOAD_BUSY', reasonCode: 'RELOAD_DAEMON_BUSY', message: reloadReasonMessage('gemini','RELOAD_DAEMON_BUSY') } }); return;
        }
        if (!isExtensionHealthy()) { logger('RPC_DIAG ' + JSON.stringify({ action: 'RELOAD_EXTENSION', stage: 'precheck_refused', reasonCode: 'RELOAD_EXTENSION_DISCONNECTED' })); sendJson(res, 503, { error: { code: 'EXTENSION_DISCONNECTED', reasonCode: 'RELOAD_EXTENSION_DISCONNECTED', message: reloadReasonMessage('gemini','RELOAD_EXTENSION_DISCONNECTED') } }); return; }
        reloadUntil = Date.now() + 20_000;
        reloadPending = true;
        reloadCompleted = false;
        reloadAccepted = false;
        reloadConnection = extConn;
        try {
          const data = await callExtensionRpc('RELOAD_EXTENSION', {}, 8000);
          if (data?.accepted !== true) {
            reloadUntil = 0;
            reloadPending = false;
            reloadConnection = null;
            const failure = reloadFailure('gemini', data);
            sendJson(res, failure.statusCode, { error: failure.error });
            return;
          }
          reloadAccepted = true;
          sendJson(res, 200, { ok: true, accepted: true });
        } catch (err) {
          // The command may already have been accepted. Preserve the existing reload lock.
          const reasonCode = err?.code === 'EXTENSION_TIMEOUT' ? 'RELOAD_RPC_TIMEOUT' : 'RELOAD_EXTENSION_DISCONNECTED';
          sendJson(res, err?.statusCode || 503, { error: { code: 'RELOAD_UNAVAILABLE', reasonCode, message: reloadReasonMessage('gemini', reasonCode) } });
        }
        return;
      }

      if (method === 'GET' && pathname === '/v1/models') {
        sendJson(res, 200, {
          object: 'list',
          data: [
            { id: 'gemini-agent', object: 'model', created: 0, owned_by: 'google-gemini-agent' },
            { id: 'gemini-web', object: 'model', created: 0, owned_by: 'google-gemini-agent' },
          ],
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/bridge/status') {
        const connected = isExtensionHealthy();
        sendJson(res, 200, {
          ok: true,
          bridge: 'gemini-agent-bridge',
          extensionConnected: connected,
          ...tabHealth(connected),
          extensionVersion: connected ? extMeta.version : null,
          contentVersion: connected ? extMeta.contentVersion : null,
          expectedExtensionVersion: EXPECTED_EXTENSION_VERSION,
          extensionOutdated: connected && (extMeta.version !== EXPECTED_EXTENSION_VERSION || (Boolean(extMeta.tabUrl) && extMeta.contentVersion !== EXPECTED_EXTENSION_VERSION)),
          extension: {
            connected,
            version: extMeta.version,
            tabUrl: extMeta.tabUrl,
            pageMode: extMeta.pageMode,
            authState: extMeta.authState,
          },
          pendingApprovals: cachedApprovals.length,
        });
        return;
      }

      if (method === 'POST' && pathname === '/v1/uploads') {
        const buf = await readBufferBody(req, MAX_UPLOAD_BODY_BYTES);
        let filename = 'upload.bin';
        try {
          filename = decodeURIComponent(String(req.headers['x-filename'] || 'upload.bin'));
        } catch {
          filename = 'upload.bin';
        }
        const mimeType = String(req.headers['x-mime-type'] || req.headers['content-type'] || 'application/octet-stream');
        const saved = uploadStore.save(buf, filename, mimeType);
        sendJson(res, 201, saved);
        return;
      }

      if (method === 'GET' && pathname.startsWith('/attachments/')) {
        const parts = pathname.slice('/attachments/'.length).split('/');
        const id = parts[0] || '';
        let filename = '';
        try {
          filename = parts[1] ? decodeURIComponent(parts[1]) : '';
        } catch {
          sendJson(res, 400, { error: { message: 'Invalid filename encoding' } });
          return;
        }
        const meta = attachmentStore.resolve(id, filename);
        if (!meta) {
          sendJson(res, 404, { error: { message: 'Attachment not found' } });
          return;
        }
        const buf = await fs.promises.readFile(meta.path);
        res.writeHead(200, {
          'Content-Type': meta.mimeType,
          'Content-Length': buf.length,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=3600',
        });
        res.end(buf);
        return;
      }

      if (method === 'POST' && pathname === '/v1/chat/completions') {
        const body = await readJsonBody(req);
        receipt = receipts.register(body.delivery_request_id);
        const { prompt, inlineImages } = extractPromptAndInlineImages(body);
        const uploadedFiles = uploadStore.resolveMany(body.file_ids);
        const files = [...uploadedFiles, ...inlineImages].slice(0, 4);
        if (!prompt && files.length === 0) {
          receipts.update(receipt, 'not_sent', 'EMPTY_PROMPT');
          sendJson(res, 400, { error: { message: 'Prompt or image is required' }, ...(receipt ? { delivery_status: receipts.status(receipt) } : {}) });
          return;
        }

        const timeoutMs = Math.max(15_000, Math.min(600_000, Number(body.timeout_ms || 240_000)));
        const result = await runTurnSerial(prompt, files, timeoutMs, receipt);
        const attachments = persistReplyAttachments(result.attachments);
        const capture = result.imageCapture;
        if (capture) {
          const summary = {};
          for (const key of ['candidates', 'captured', 'unready', 'source', 'fetch', 'limit', 'unanchored', 'observedImages', 'observedPlaceholders', 'lazyFetched', 'imageExpected', 'lateMediaWait']) {
            if (Number.isSafeInteger(capture[key]) && capture[key] >= 0 && capture[key] <= 10000) summary[key] = capture[key];
          }
          logger(`IMAGE_CAPTURE ${JSON.stringify({ ...summary, stored: attachments.length })}`);
        }
        const replyText = String(result.text || '').trim();
        const model = String(body.model || 'gemini-agent');

        sendJson(res, 200, {
          id: `chatcmpl-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
          object: 'chat.completion',
          ...(receipt ? { delivery_status: receipts.status(receipt) } : {}),
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: replyText,
                ...(attachments.length ? { attachments } : {}),
              },
              finish_reason: 'stop',
            },
          ],
          ...(attachments.length ? { attachments } : {}),
          ...(result.needsApproval ? { needs_approval: true } : {}),
          ...(result.tabUrl ? { tab_url: result.tabUrl } : {}),
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/agent/messages') {
        if (!isExtensionHealthy()) {
          sendJson(res, 200, { ok: false, messages: [], detail: 'extension_disconnected' });
          return;
        }
        const max = Math.max(1, Math.min(50, Number(url.searchParams.get('max') || 10)));
        const data = await callExtensionRpc('GET_MESSAGES', { max }, 10_000);
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (method === 'GET' && (pathname === '/v1/approvals' || pathname === '/v1/agent/approvals')) {
        if (!isExtensionHealthy()) {
          sendJson(res, 200, { ok: true, extensionConnected: false, approvals: [] });
          return;
        }
        try {
          const data = await callExtensionRpc('GET_APPROVALS', {}, 6_000);
          if (data.tabUrl) extMeta.tabUrl = data.tabUrl;
          if (data.pageMode) extMeta.pageMode = data.pageMode;
          if (data.authState) extMeta.authState = data.authState;
          cachedApprovals = normalizeApprovals(data.approvals || [], extMeta.authState, extMeta.tabUrl);
        } catch {
          // Fall back to latest pushed approvals if page is briefly busy
        }
        sendJson(res, 200, {
          ok: true,
          extensionConnected: true,
          pageMode: extMeta.pageMode,
          tabUrl: extMeta.tabUrl,
          approvals: cachedApprovals,
        });
        return;
      }

      if (method === 'POST' && (pathname === '/v1/approvals/respond' || pathname === '/v1/agent/approvals/respond')) {
        const body = await readJsonBody(req);
        const data = await callExtensionRpc(
          'RESPOND_APPROVAL',
          {
            id: body.id || null,
            optionIndex: body.optionIndex ?? null,
            decision: body.decision || null,
            waitFollowUp: !activeTurn && body.waitFollowUp !== false,
          },
          30_000,
        );
        if (Array.isArray(data.approvals)) {
          cachedApprovals = normalizeApprovals(data.approvals, extMeta.authState, extMeta.tabUrl);
        } else if (body.id) {
          cachedApprovals = cachedApprovals.filter((a) => a.id !== body.id);
        }
        const attachments = persistReplyAttachments(data.attachments);
        sendJson(res, 200, {
          ok: true,
          clickedLabel: data.clickedLabel || null,
          followUpReply: data.followUpReply || '',
          attachments,
          approvals: cachedApprovals,
        });
        return;
      }

      if (method === 'GET' && (pathname === '/v1/agent/dom-dump' || pathname === '/v1/approvals/dom-dump')) {
        const data = await callExtensionRpc('DUMP_DOM', {}, 10_000);
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      sendJson(res, 404, { error: { message: `Unknown route: ${method} ${pathname}` } });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      if (receipt && receipt.state === 'dispatching') receipts.update(receipt, receipt.task_id ? 'unknown' : 'not_sent', err?.code);
      const deliveryStatus = err?.deliveryStatus || receipts.status(receipt);
      sendJson(res, status, {
        ...(deliveryStatus ? { delivery_status: deliveryStatus } : {}),
        error: {
          message: err?.message || String(err),
          code: err?.code || null,
        },
      });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    if (!isLoopbackAddr(req.socket.remoteAddress)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const { hasBase, token: provided } = extractWsSubprotocolAuth(req);
    if (!hasBase && req.headers['sec-websocket-protocol']) {
      logger('rejected incompatible websocket subprotocol (expected gemini-agent-bridge)');
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (token && !safeTokenEqual(provided, token)) {
      logger('rejected unauthorized extension websocket');
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const conn = acceptWebSocketUpgrade(req, socket, head, { protocol: hasBase ? WS_SUBPROTOCOL : '' });
    if (!conn) return;

    if (extConn && extConn !== conn) {
      // Keep any in-flight turn alive across transient MV3 service-worker reconnects
      detachExtension('replaced_by_new_connection', { preserveActiveTurn: true });
    }
    extConn = conn;
    extMeta.lastSeenAt = Date.now();
    extMeta.lastPongAt = Date.now();

    conn.on('pong', () => {
      if (extConn !== conn) return;
      extMeta.lastSeenAt = Date.now();
      extMeta.lastPongAt = Date.now();
    });
    conn.on('message', (raw) => {
      if (extConn === conn && typeof raw === 'string') handleExtensionMessage(raw);
    });
    conn.on('error', () => {
      if (extConn === conn) detachExtension('socket_error', { preserveActiveTurn: true });
    });
    conn.on('close', () => {
      if (extConn === conn) detachExtension('socket_closed', { preserveActiveTurn: true });
    });
  });

  function close() {
    if (hbTimer) clearInterval(hbTimer);
    detachExtension('daemon_shutdown');
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          logger(`listening on http://${host}:${addr.port}/v1 (ws://${host}:${addr.port}/ws)`);
          resolve(addr);
        });
      }),
    close,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const daemon = createGeminiAgentDaemon();
  daemon.listen().catch((err) => {
    console.error('[gemini-agent-bridge] fatal:', ['EADDRINUSE','EACCES','ENOENT'].includes(err?.code) ? err.code : 'STARTUP_ERROR');
    process.exit(1);
  });
  const stop = () => daemon.close().finally(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
