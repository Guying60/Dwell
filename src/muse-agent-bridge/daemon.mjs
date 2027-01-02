#!/usr/bin/env node
/**
 * Self-owned local bridge daemon for Meta Muse (https://muse.ai).
 * Runs directly against the user's main Chrome/Edge browser via our built-in MV3 extension
 * (no separate Playwright browser window, zero third-party npm dependencies, Node 22+).
 *
 * Exposes:
 *   GET  /health                     -> bridge & extension health
 *   GET  /v1/models                  -> OpenAI model list
 *   GET  /v1/bridge/status           -> extension connection & tab status
 *   POST /v1/uploads                 -> binary upload -> upload_id
 *   GET  /attachments/:id/:filename  -> Bearer-protected reply attachment download
 *   POST /v1/chat/completions        -> OpenAI-compatible turn (text + images + approvals aware)
 *   GET  /v1/muse/chats              -> list chats from the Muse sidebar
 *   GET  /v1/muse/chat               -> read latest messages from the active (or target) Muse chat
 *   GET  /v1/agent/messages          -> alias of /v1/muse/chat for uniform polling
 *   GET  /v1/approvals               -> inspect active [data-hatch-composer-approval-stack] cards
 *   POST /v1/approvals/respond       -> click an approval button in the page (non-blocking during turn)
 *   GET  /v1/muse/dom-dump           -> live DOM diagnostic snapshot of the Muse page
 *   WS   /ws                         -> loopback WebSocket channel for our MV3 extension
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeAttachmentStore, BridgeUploadStore, assertSafeFile } from '../gemini-agent-bridge/store.mjs';
import { acceptWebSocketUpgrade } from '../ws-server.mjs';
import { DeliveryReceipts } from '../delivery-receipts.mjs';

const BRIDGE_VERSION = '1.0.12';
const EXPECTED_EXTENSION_VERSION = '1.0.12';
const validVersion = version => typeof version === 'string' && /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(version) ? version : null;
const WS_SUBPROTOCOL = 'muse-agent-bridge';
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const MAX_JSON_BODY_BYTES = 24 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MODELS = ['muse', 'muse-spark-1.3', 'muse-spark-1.3-contributor'];
const DIAG_STAGES = new Set([
  'daemon_dispatched', 'daemon_done', 'daemon_error', 'daemon_timeout', 'socket_lost',
  'native_focus_attached', 'native_focus_released', 'native_focus_skipped', 'native_focus_detached', 'native_focus_error',
  'worker_received', 'worker_error', 'tab_selected', 'keepalive_ready', 'content_dispatched',
  'worker_tick_gap', 'tick_stalled', 'tick_resumed', 'content_received', 'chat_selected',
  'composer_checked', 'input_prepared', 'submit_attempt', 'submit_observed', 'submit_unconfirmed',
  'generation_observed', 'generation_state', 'anchor_observed', 'native_send_state', 'pending_wake', 'pending_wake_result', 'late_media_registration', 'assistant_observed', 'delivery_confirmed', 'approval_wait', 'approval_resumed', 'image_wait', 'image_settle_wait', 'image_fetch', 'image_source_state', 'image_source_wake', 'image_source_wake_blocked', 'image_source_wake_result', 'image_source_wait_finished', 'reply_finished', 'media_captured', 'reply_deadline', 'content_done', 'content_error',
]);

// Only bounded metadata reaches logs, never the prompt, reply, DOM content, URL or auth token.
const LOG_CODES = new Set(['TASK_ERROR','EXTENSION_EXEC_ERROR','TAB_FROZEN','KEEPALIVE_INJECTION_TIMEOUT','KEEPALIVE_NOT_READY','CONTENT_PING_TIMEOUT','CONTENT_NOT_READY','INPUT_NOT_READY','SEND_FAILED','SEND_UNCONFIRMED','TIMEOUT','CANCELLED','AUTH_REQUIRED','MUSE_BLOCKED','MUSE_ERROR','CHAT_NOT_FOUND','EMPTY_PROMPT','COMPOSER_DRAFT','RELOAD_BUSY','RELOAD_UNAVAILABLE','RELOAD_MANUAL_REFRESH','EXTENSION_DISCONNECTED','EXTENSION_TIMEOUT','RECEIPT_UNAVAILABLE','GEMINI_BLOCKED','SCOPE','PERMISSION','SOURCE','FETCH','LIMIT','OK','FETCH_HTTP_401','FETCH_HTTP_403','FETCH_HTTP_404','FETCH_HTTP_429','FETCH_HTTP_5XX','FETCH_HTTP_OTHER','FETCH_NETWORK','FETCH_TIMEOUT','FETCH_REDIRECT','FETCH_FORMAT','FETCH_EMPTY','ATTACHMENT_STORE_ERROR','INVALID_REQUEST','WAKE_NO_NEW_USER','WAKE_USER_PENDING','WAKE_NO_FRESH_CARD','WAKE_NEXT_USER','WAKE_FOREGROUND','WAKE_INACTIVE','WAKE_APPROVAL','WAKE_GENERATING','WAKE_PASS_OR_DEADLINE','WAKE_BUDGET','WAKE_COOLDOWN','WAKE_SETTLING','WAKE_USER_STATE_UNAVAILABLE','WAKE_CARD_REMOVED','WAKE_SOURCE_READY','WAKE_SOURCE_NOT_READABLE','WAKE_WAIT_EXPIRED','LATE_MEDIA_REGISTRATION_REJECTED','FOCUS_PERMISSION','FOCUS_OCCUPIED','FOCUS_ATTACH_FAILED','FOCUS_ENABLE_FAILED','FOCUS_DETACH_FAILED','FOCUS_DETACH_RESET','FOCUS_BINDING_CHANGED','FOCUS_NAVIGATION','FOCUS_TARGET_CLOSED','FOCUS_USER_STOP','FOCUS_FINISHED','FOCUS_CANCELLED','FOCUS_DISCONNECTED','FOCUS_APPROVAL','FOCUS_RELOAD','FOCUS_ERROR','FOCUS_EXPIRED','FOCUS_SETUP_TIMEOUT']);
const RELOAD_REASONS = new Set(['RELOAD_BOUND_MISSING','RELOAD_BOUND_CHANGED','RELOAD_TAB_FROZEN','RELOAD_TAB_DISCARDED','RELOAD_TAB_LOADING','RELOAD_CONTENT_UNKNOWN','RELOAD_CONTENT_NOT_READY','RELOAD_DRAFT','RELOAD_ACTIVE_TURN','RELOAD_APPROVAL','RELOAD_GENERATING','RELOAD_PENDING','RELOAD_BINDING_RECOVERY','RELOAD_CHECK_TIMEOUT','RELOAD_RPC_REFUSED','RELOAD_RPC_TIMEOUT','RELOAD_DAEMON_BUSY','RELOAD_EXTENSION_DISCONNECTED']);
export function formatTurnDiagnostic(msg) {
  if (!/^turn_[a-z0-9]+_[a-f0-9]{8}$/.test(msg?.taskId || '') || !DIAG_STAGES.has(msg.stage)) return null;
  const result = { taskId: msg.taskId, stage: msg.stage };
  for (const key of ['at', 'workerStartedAt', 'elapsedMs', 'stableMs', 'tabId', 'queueWaitMs', 'queuedTurns', 'inputChars', 'replyChars', 'attachmentCount', 'approvalCount', 'timeoutMs']) {
    if (Number.isSafeInteger(msg[key]) && msg[key] >= 0) result[key] = msg[key];
  }
  if (['image_wait', 'image_settle_wait', 'image_fetch', 'image_source_state', 'image_source_wake', 'image_source_wake_blocked', 'image_source_wake_result', 'image_source_wait_finished', 'media_captured'].includes(msg.stage)) {
    for (const key of ['candidates','pendingImages','captured','fetch','limit','sourceFailures','observedImages','observedPlaceholders','missingSource','decodePending','localSourceReady','generatedCards','cardPlaceholders','cardMissingSource','cardInViewport','cardZeroLayout','cardImageNodes','cardSourceBlob','cardSourceData','cardSourceSameOriginHttps','cardSourceOther','readableCount']) {
      if (Number.isSafeInteger(msg[key]) && msg[key] >= 0 && msg[key] <= 10000) result[key] = msg[key];
    }
    for (const key of ['imageExpected','lateMediaWait']) {
      if (msg[key] === 0 || msg[key] === 1) result[key] = msg[key];
    }
  }
  for (const key of ['active', 'discarded', 'frozen', 'minimized', 'shim', 'hidden', 'focused', 'inputReady', 'historyReady', 'sendButton', 'inputCleared', 'generating', 'anchored', 'nativePending', 'nativeConfirmed','lateMediaPending','lateMediaRegistered']) {
    if (typeof msg[key] === 'boolean' || msg[key] === null) result[key] = msg[key];
  }
  if (['pending_wake_result','image_source_state','image_source_wake','image_source_wake_blocked','image_source_wake_result','image_source_wait_finished'].includes(msg.stage)) {
    for (const key of ['wakeUserFound','wakeUserFresh','wakeUserUnique','wakeUserReused','wakeCardFresh','wakeTaskCurrent','nextUser','approvalPending','sourceWaitActive','pageVisible','wakeDispatched','wakeAck','wakeHandled','wakeApplied','mainHidden','mainTurnActive','mainVisible','mainFocused','wakeUserKnown','assistantGroupKnown','pass','wakeObservedLegacy','wakeObservedVisibility','wakeObservedFocus','wakeNativeStateValid']) if (typeof msg[key] === 'boolean') result[key] = msg[key];
    for (const key of ['freshUserCount','anchorUserMatches','freshCardCount','wakeCount']) if (Number.isSafeInteger(msg[key]) && msg[key] >= 0 && msg[key] <= (key === 'wakeCount' ? 2 : 10000)) result[key] = msg[key];
    if (Number.isSafeInteger(msg.attempt) && msg.attempt >= 0 && msg.attempt <= 2) result.attempt = msg.attempt;
    if (Number.isSafeInteger(msg.cooldownMs) && msg.cooldownMs >= 0 && msg.cooldownMs <= 60000) result.cooldownMs = msg.cooldownMs;
  }
  if (msg.stage === 'keepalive_ready' && typeof msg.wakeAckSupported === 'boolean') result.wakeAckSupported = msg.wakeAckSupported;
  if (msg.stage === 'keepalive_ready' && ['native','observed'].includes(msg.wakeAckMode)) result.wakeAckMode = msg.wakeAckMode;
  if (msg.stage === 'image_fetch') {
    if (Number.isSafeInteger(msg.statusCode) && msg.statusCode >= 0 && msg.statusCode <= 599) result.statusCode = msg.statusCode;
    if (Number.isSafeInteger(msg.bytes) && msg.bytes >= 0 && msg.bytes <= 10*1024*1024) result.bytes = msg.bytes;
  }
  if (['READY', 'LOADING', 'UNKNOWN', 'UNAUTHENTICATED', 'BLOCKED'].includes(msg.authState)) result.authState = msg.authState;
  if (LOG_CODES.has(msg.code)) result.code = msg.code;
  for (const key of ['extensionVersion', 'contentVersion']) {
    if (validVersion(msg[key])) result[key] = msg[key];
    else if (msg[key] === null) result[key] = null;
  }
  return `TURN_DIAG ${JSON.stringify(result)}`;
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

function extFromMime(mime) {
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('gif')) return '.gif';
  if (mime.includes('png')) return '.png';
  return '.bin';
}

function extractPromptAndInlineFiles(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const systemParts = [];
  let userText = '';
  const inlineFiles = [];

  const pushSafeInline = ({ filename, mimeType, base64 }) => {
    const cleanB64 = String(base64 || '').replace(/\s+/g, '');
    if (!cleanB64) return;
    const buf = Buffer.from(cleanB64, 'base64');
    assertSafeFile(buf, filename, mimeType);
    inlineFiles.push({ filename, mimeType, base64: cleanB64 });
  };

  const pushDataUrl = (url, fallbackName = '') => {
    if (typeof url !== 'string') return;
    const match = /^data:([^;,]+);base64,(.+)$/is.exec(url.trim());
    if (!match) return;
    const mimeType = match[1].trim();
    pushSafeInline({
      filename: fallbackName || `attachment_${inlineFiles.length + 1}${extFromMime(mimeType)}`,
      mimeType,
      base64: match[2],
    });
  };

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
    if (m?.role !== 'user' && m?.role !== 'tool') continue;
    userText = textOf(m.content).trim();
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part || typeof part === 'string') continue;
        if ((part.type === 'image_url' || part.type === 'input_image') && part.image_url) {
          const url = typeof part.image_url === 'string' ? part.image_url : part.image_url.url;
          pushDataUrl(url);
        } else if (part.type === 'file' && part.file) {
          const f = part.file;
          if (f.file_data) {
            const d = String(f.file_data);
            if (/^data:/i.test(d)) pushDataUrl(d, f.filename || '');
            else {
              pushSafeInline({
                filename: f.filename || `file_${inlineFiles.length + 1}.bin`,
                mimeType: f.mime_type || 'application/octet-stream',
                base64: d,
              });
            }
          }
        }
      }
    }
    break;
  }

  if (Array.isArray(body?.files)) {
    for (const f of body.files) {
      if (!f) continue;
      if (typeof f === 'string') {
        pushDataUrl(f);
      } else if (f.url) {
        pushDataUrl(f.url, f.name || f.filename || '');
      } else if (f.buffer || f.base64) {
        pushSafeInline({
          filename: f.name || f.filename || `file_${inlineFiles.length + 1}.bin`,
          mimeType: f.mimeType || 'application/octet-stream',
          base64: String(f.base64 || f.buffer),
        });
      }
    }
  }

  const prompt = [...systemParts, userText].filter(Boolean).join('\n\n').trim();
  return { prompt, inlineFiles };
}

function parseChatTarget(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  return s;
}

export function createMuseAgentDaemon({
  host = process.env.MUSE_BRIDGE_HOST || '127.0.0.1',
  port = Number(process.env.MUSE_BRIDGE_PORT || process.env.MUSE_SHIM_PORT || 8787),
  token = process.env.MUSE_BRIDGE_TOKEN ?? 'muse-local',
  attachmentsDir = process.env.MUSE_BRIDGE_ATTACHMENTS_DIR ||
    path.join(os.tmpdir(), 'dwell-muse-attachments'),
  models = DEFAULT_MODELS,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
  logger = (...args) => console.error('[muse-agent-bridge]', ...args),
} = {}) {
  const uploadStore = new BridgeUploadStore();
  const attachmentStore = new BridgeAttachmentStore(attachmentsDir);
  const startedAt = Date.now();
  const modelIds = Array.isArray(models) && models.length ? models : DEFAULT_MODELS;

  let extConn = null;
  let extMeta = {
    version: null,
    contentVersion: null,
    tabUrl: null,
    authState: 'UNKNOWN',
    lastSeenAt: 0,
    lastPongAt: 0,
  };
  let cachedApprovals = [];
  const receipts = new DeliveryReceipts({ onChange: receipt => {
    const { request_id, task_id, state, code } = receipt;
    logger(`DELIVERY_RECEIPT ${JSON.stringify({ request_id, task_id, state, ...(LOG_CODES.has(code) ? { code } : {}) })}`);
  } });
  let activeTurn = null; // { taskId, resolve, reject, timer }
  let turnQueue = Promise.resolve();
  let queuedTurns = 0;
  let reloadUntil = 0;
  let reloadPending = false;
  let reloadCompleted = false;
  let reloadAccepted = false;
  let reloadConnection = null;
  const pendingRpc = new Map();
  const lateMediaTasks = new Map();
  const LATE_MEDIA_MAX = 6;
  const LATE_MEDIA_TTL = 180000;


  function isExtensionHealthy() {
    if (!extConn || extConn.readyState !== 'OPEN') return false;
    if (!extMeta.lastSeenAt) return true;
    return Date.now() - extMeta.lastSeenAt < heartbeatTimeoutMs;
  }

  function sendToExtension(msg) {
    if (!extConn || extConn.readyState !== 'OPEN') {
      throw Object.assign(new Error('Meta Muse 浏览器扩展未连接，请确认主浏览器已加载 Muse 扩展并打开 https://muse.ai/'), {
        statusCode: 503,
        code: 'EXTENSION_DISCONNECTED',
      });
    }
    const ok = extConn.send(JSON.stringify(msg));
    if (!ok) {
      throw Object.assign(new Error('向 Muse 扩展发送指令失败'), { statusCode: 503, code: 'EXTENSION_DISCONNECTED' });
    }
  }

  function callExtensionRpc(action, payload = {}, timeoutMs = 15_000) {
    const tracked = action === 'RELOAD_EXTENSION' || action === 'RESPOND_APPROVAL';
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
        reject(Object.assign(new Error(`Muse 扩展响应超时 (${action})`), { statusCode: 504, code: 'EXTENSION_TIMEOUT' }));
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
        id: String(item.id || `muse_${out.length + 1}`),
        agent: 'muse',
        kind: item.kind || 'tool_approval',
        title: String(item.title || 'Meta Muse 请求授权确认').slice(0, 140),
        description: String(item.description || '').slice(0, 800),
        options: Array.isArray(item.options)
          ? item.options.map((opt, idx) => ({
              index: Number.isInteger(opt.index) ? opt.index : idx,
              label: String(opt.label || `选项 ${idx + 1}`).slice(0, 80),
              role: opt.role || 'other',
            }))
          : [],
        url: item.url || tabUrl || 'https://muse.ai/',
        screenshotDataUrl: typeof item.screenshotDataUrl === 'string' ? item.screenshotDataUrl : null,
        detectedAt: Number(item.detectedAt) || Date.now(),
      });
    }

    if (out.length === 0 && authState === 'UNAUTHENTICATED') {
      out.push({
        id: 'muse_auth_required',
        agent: 'muse',
        kind: 'auth_required',
        title: 'Meta Muse 账号需要重新登录',
        description: '检测到 Muse 页面处于未登录状态，请在浏览器中完成 Meta 登录后重试。',
        options: [],
        url: tabUrl || 'https://muse.ai/',
        screenshotDataUrl: null,
        detectedAt: Date.now(),
      });
    } else if (out.length === 0 && authState === 'BLOCKED') {
      out.push({
        id: 'muse_captcha_blocked',
        agent: 'muse',
        kind: 'captcha_blocked',
        title: 'Meta Muse 页面触发人机验证 / 风控',
        description: '请切到浏览器窗口完成验证后再继续。',
        options: [],
        url: tabUrl || 'https://muse.ai/',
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

    if (msg.type === 'BRIDGE_DIAGNOSTIC' && msg.stage === 'tab_lifecycle' && Number.isSafeInteger(msg.tabId)) {
      const status = { stage: 'tab_lifecycle', tabId: msg.tabId };
      for (const key of ['frozen', 'discarded', 'active']) if (typeof msg[key] === 'boolean') status[key] = msg[key];
      if ('frozen' in status || 'discarded' in status || 'active' in status) logger('BRIDGE_STATE ' + JSON.stringify(status));
      return;
    }

    // Only the extension's content-side explicit native user-message proof counts.
    if (msg.type === 'TURN_DELIVERY' && msg.state === 'anchored') {
      receipts.byTaskUpdate(msg.taskId, 'anchored');
      return;
    }

    if (msg.type === 'TURN_DIAGNOSTIC') {
      if (activeTurn?.taskId === msg.taskId) {
        const line = formatTurnDiagnostic(msg);
        if (line) logger(line);
      }
      return;
    }

    if (msg.type === 'HELLO') {
      const extensionVersion = validVersion(msg.extensionVersion ?? msg.version);
      const contentVersion = validVersion(msg.contentVersion);
      if (reloadPending && reloadAccepted && Date.now() < reloadUntil && extConn !== reloadConnection && msg.reloadReady === true && extensionVersion === EXPECTED_EXTENSION_VERSION && contentVersion === EXPECTED_EXTENSION_VERSION) {
        reloadPending = false;
        reloadCompleted = true;
        reloadUntil = 0;
        reloadConnection = null;
      }
      extMeta.version = extensionVersion;
      extMeta.contentVersion = contentVersion;
      if (msg.tabUrl !== undefined) extMeta.tabUrl = msg.tabUrl;
      if (msg.authState) extMeta.authState = msg.authState;
      if (Array.isArray(msg.approvals)) cachedApprovals = normalizeApprovals(msg.approvals, extMeta.authState, extMeta.tabUrl);
      logger('BRIDGE_STATE ' + JSON.stringify({
        stage: 'hello', ready: extMeta.authState === 'READY',
        authState: ['READY','LOADING','UNKNOWN','UNAUTHENTICATED','BLOCKED'].includes(extMeta.authState) ? extMeta.authState : 'UNKNOWN',
        version: /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(extMeta.version) ? extMeta.version : 'unknown',
        extensionVersion, contentVersion, expectedExtensionVersion: EXPECTED_EXTENSION_VERSION,
        connected: true, tabBound: Boolean(extMeta.tabUrl), pendingApprovals: cachedApprovals.length,
        reloadPending, reloadCompleted, ...(Number.isSafeInteger(msg.workerStartedAt) ? { workerStartedAt: msg.workerStartedAt } : {}),
      }));
      return;
    }

    if (msg.type === 'PONG' || msg.type === 'STATUS') {
      const previousAuth = extMeta.authState;
      const previousApprovals = cachedApprovals.length;
      const previousExtensionVersion = extMeta.version;
      const previousContentVersion = extMeta.contentVersion;
      extMeta.lastPongAt = Date.now();
      if (msg.tabUrl !== undefined) extMeta.tabUrl = msg.tabUrl;
      if (msg.authState) extMeta.authState = msg.authState;
      if ('extensionVersion' in msg) extMeta.version = validVersion(msg.extensionVersion);
      if ('contentVersion' in msg) extMeta.contentVersion = validVersion(msg.contentVersion);
      if (Array.isArray(msg.approvals)) {
        cachedApprovals = normalizeApprovals(msg.approvals, extMeta.authState, extMeta.tabUrl);
      }
      if (previousAuth !== extMeta.authState || previousApprovals !== cachedApprovals.length || previousExtensionVersion !== extMeta.version || previousContentVersion !== extMeta.contentVersion) {
        logger('BRIDGE_STATE ' + JSON.stringify({ stage: 'status_changed', authState: ['READY','LOADING','UNKNOWN','UNAUTHENTICATED','BLOCKED'].includes(extMeta.authState) ? extMeta.authState : 'UNKNOWN', pendingApprovals: cachedApprovals.length, extensionVersion: extMeta.version, contentVersion: extMeta.contentVersion, expectedExtensionVersion: EXPECTED_EXTENSION_VERSION }));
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
      if (pending.action) logger('RPC_DIAG ' + JSON.stringify({ reqId: msg.reqId, action: pending.action, stage: 'ack', elapsedMs: Date.now() - pending.requestedAt, ok: msg.ok !== false, ...(pending.action === 'RELOAD_EXTENSION' ? { accepted: msg.data?.accepted === true, ...(msg.data?.accepted === true ? {} : { reasonCode: RELOAD_REASONS.has(msg.data?.reasonCode) ? msg.data.reasonCode : 'RELOAD_RPC_REFUSED' }) } : {}) }));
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
      logger(formatTurnDiagnostic({ taskId: turn.taskId, stage: 'daemon_done', elapsedMs: Date.now() - turn.startedAt, replyChars: typeof msg.text === 'string' ? msg.text.length : 0, attachmentCount: Array.isArray(msg.attachments) ? msg.attachments.length : 0, lateMediaPending: msg.lateMediaPending===true, approvalCount: Array.isArray(msg.approvals) ? msg.approvals.length : 0, anchored: msg.deliveryState === 'anchored' }));
      activeTurn = null;
      clearTimeout(turn.timer);
      if (msg.tabUrl) extMeta.tabUrl = msg.tabUrl;
      if (msg.authState) extMeta.authState = msg.authState;
      if (Array.isArray(msg.approvals)) cachedApprovals = normalizeApprovals(msg.approvals, extMeta.authState, extMeta.tabUrl);
      pruneLateMedia();
      const lateMediaTaskId = msg.lateMediaPending === true && !msg.needsApproval && turn.connection === extConn && isExtensionHealthy() && lateMediaTasks.size < LATE_MEDIA_MAX ? turn.taskId : null;
      if (lateMediaTaskId) lateMediaTasks.set(lateMediaTaskId, {connection: extConn, expires: Date.now() + LATE_MEDIA_TTL, polling: null, result: null});
      if(msg.lateMediaPending===true)logger(formatTurnDiagnostic({taskId:turn.taskId,stage:'late_media_registration',lateMediaPending:true,lateMediaRegistered:Boolean(lateMediaTaskId),...(!lateMediaTaskId?{code:'LATE_MEDIA_REGISTRATION_REJECTED'}:{})}));
      turn.resolve({...msg, lateMediaTaskId});
      return;
    }

    if (msg.type === 'TASK_ERROR' && activeTurn && msg.taskId === activeTurn.taskId) {
      const turn = activeTurn;
      logger(formatTurnDiagnostic({ taskId: turn.taskId, stage: 'daemon_error', elapsedMs: Date.now() - turn.startedAt, code: msg.code }));
      activeTurn = null;
      clearTimeout(turn.timer);
      if (msg.code === 'AUTH_REQUIRED') extMeta.authState = 'UNAUTHENTICATED';
      if (msg.code === 'MUSE_BLOCKED') extMeta.authState = 'BLOCKED';
      turn.reject(
        Object.assign(new Error(msg.error || 'Meta Muse 执行失败'), {
          statusCode: msg.code === 'TIMEOUT' ? 504 : msg.code === 'AUTH_REQUIRED' ? 503 : 502,
          code: msg.code || 'TASK_ERROR',
        }),
      );
    }
  }

  function detachExtension(reason = 'disconnected', { preserveActiveTurn = false } = {}) {
    if (extConn) logger('BRIDGE_STATE ' + JSON.stringify({ stage: 'socket_closed', reason, activeTurn: Boolean(activeTurn), pendingRpc: pendingRpc.size, queuedTurns, preserveActiveTurn }));
    if (activeTurn) logger(formatTurnDiagnostic({ taskId: activeTurn.taskId, stage: 'socket_lost', elapsedMs: Date.now() - activeTurn.startedAt }));
    const prev = extConn;
    extConn = null;
    lateMediaTasks.clear();
    if (prev && prev.readyState !== 'CLOSED') {
      try { prev.close(1001, reason); } catch {}
    }
    for (const [reqId, pending] of pendingRpc) {
      clearTimeout(pending.timer);
      pendingRpc.delete(reqId);
      pending.reject(Object.assign(new Error(`Muse 扩展连接断开 (${reason})`), { statusCode: 503 }));
    }
    if (activeTurn && !preserveActiveTurn) {
      const turn = activeTurn;
      activeTurn = null;
      clearTimeout(turn.timer);
      turn.reject(Object.assign(new Error(`执行期间 Muse 扩展断开 (${reason})`), { statusCode: 503 }));
    }
  }

  function runTurnSerial(opts) {
    if (Date.now() < reloadUntil) return Promise.reject(Object.assign(new Error('扩展正在重新加载'), { statusCode: 409, code: 'RELOAD_BUSY' }));
    queuedTurns += 1;
    const queuedAt = Date.now();
    const task = turnQueue.then(() => executeTurn(opts, queuedAt));
    turnQueue = task.catch(() => {});
    return task.finally(() => { queuedTurns -= 1; });
  }

  function executeTurn({ prompt, files, timeoutMs, chat, newThread, receipt }, queuedAt) {
    return new Promise((resolve, reject) => {
      const taskId = `turn_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      if (!extConn || extConn.readyState !== 'OPEN') {
        receipts.update(receipt, 'not_sent', 'EXTENSION_DISCONNECTED');
      } else {
        receipts.bind(receipt, taskId);
      }
      const startedAt = Date.now();
      try {
        sendToExtension({
          type: 'RUN_TURN',
          taskId,
          prompt,
          files,
          timeoutMs,
          chat,
          newThread: Boolean(newThread),
        });
      } catch (err) {
        reject(err);
        return;
      }

      const timer = setTimeout(() => {
        if (activeTurn?.taskId === taskId) {
          logger(formatTurnDiagnostic({ taskId, stage: 'daemon_timeout', elapsedMs: Date.now() - startedAt, code: 'TIMEOUT' }));
          activeTurn = null;
          try {
            sendToExtension({ type: 'CANCEL_TASK', taskId });
          } catch {}
          reject(Object.assign(new Error(`Meta Muse 响应超时 (${Math.round(timeoutMs / 1000)}s)`), { statusCode: 504, code: 'TIMEOUT' }));
        }
      }, timeoutMs + 5000);
      timer.unref?.();

      activeTurn = { taskId, resolve, reject, timer, startedAt, connection: extConn };
      logger(formatTurnDiagnostic({ taskId, stage: 'daemon_dispatched', elapsedMs: Date.now() - startedAt, queueWaitMs: startedAt - queuedAt, queuedTurns, inputChars: typeof prompt === 'string' ? prompt.length : 0, attachmentCount: Array.isArray(files) ? files.length : 0, timeoutMs }));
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

  function pruneLateMedia() {
    for (const [id, entry] of lateMediaTasks) if (entry.expires <= Date.now() || entry.connection !== extConn) lateMediaTasks.delete(id);
  }

  async function pollLateMedia(taskId) {
    const cancelled = {ok:true,state:'cancelled',attachments:[]};
    const pending = {ok:true,state:'pending',attachments:[]};
    const entry = lateMediaTasks.get(taskId);
    if (entry?.expires <= Date.now()) { lateMediaTasks.delete(taskId); return {ok:true,state:'expired',attachments:[]}; }
    pruneLateMedia();
    if (!entry || lateMediaTasks.get(taskId) !== entry || entry.connection !== extConn || !isExtensionHealthy()) return cancelled;
    if (entry.result) return entry.result;
    if (Date.now() < reloadUntil) return pending;
    if (!entry.polling) entry.polling = (async () => {
      try {
        const result = await callExtensionRpc('POLL_LATE_MEDIA', {taskId}, 8000);
        if (entry.connection !== extConn || lateMediaTasks.get(taskId) !== entry) return cancelled;
        if (Date.now() >= entry.expires) return {ok:true,state:'expired',attachments:[]};
        if (!result?.ok || !['pending','ready','expired','cancelled'].includes(result.state)) return cancelled;
        if (result.state !== 'ready') return {ok:true,state:result.state,attachments:[]};
        let total = 0;
        const bounded = [];
        for (const att of Array.isArray(result.attachments) ? result.attachments.slice(0,4) : []) {
          if (typeof att?.base64 !== 'string' || !['image/png','image/jpeg','image/webp','image/gif'].includes(att.mimeType)) continue;
          const bytes = Buffer.byteLength(att.base64, 'base64');
          if (bytes <= 0 || bytes > 10*1024*1024-total) continue;
          total += bytes;
          bounded.push({base64:att.base64,mimeType:att.mimeType,kind:'image',filename:'late-image.'+(att.mimeType === 'image/jpeg' ? 'jpg' : att.mimeType.split('/')[1])});
        }
        return {ok:true,state:'ready',attachments:persistReplyAttachments(bounded).map(({id,filename,mimeType,size,kind,downloadPath})=>({id,filename,mimeType,size,kind,downloadPath}))};
      } catch { return entry.connection === extConn && lateMediaTasks.get(taskId) === entry ? pending : cancelled; }
    })().then(result => {
      if (result.state !== 'pending') entry.result = result;
      return result;
    }).finally(() => { entry.polling = null; });
    return entry.polling;
  }

  const hbTimer =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          pruneLateMedia();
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
        const loggedIn = connected && extMeta.authState !== 'UNAUTHENTICATED' && extMeta.authState !== 'BLOCKED';
        sendJson(res, 200, {
          ok: true,
          bridge: 'muse-agent-bridge',
          serverVersion: BRIDGE_VERSION,
          extensionConnected: connected,
          extensionHealthy: connected,
          extensionVersion: extMeta.version,
          contentVersion: extMeta.contentVersion,
          expectedExtensionVersion: EXPECTED_EXTENSION_VERSION,
          extensionOutdated: connected && (extMeta.version !== EXPECTED_EXTENSION_VERSION || Boolean(extMeta.tabUrl) && extMeta.contentVersion !== EXPECTED_EXTENSION_VERSION),
          browserRunning: connected,
          loggedIn,
          activeTabUrl: extMeta.tabUrl,
          authState: extMeta.authState,
          pendingApprovals: cachedApprovals.length,
          activeTaskId: activeTurn?.taskId || null,
          reloadPending: reloadPending && Date.now() < reloadUntil,
          reloadCompleted,
          models: modelIds,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        });
        return;
      }

      if (!requireAuth(req, res)) return;

      if (method === 'POST' && (pathname === '/v1/late-media' || pathname === '/v1/late-media/cancel')) {
        if (!token) {sendJson(res,503,{error:{code:'AUTH_REQUIRED'}});return;}
        if (url.search || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {sendJson(res,400,{error:{code:'INVALID_REQUEST'}});return;}
        let body;
        try {body=JSON.parse((await readBufferBody(req,1024)).toString('utf8'));} catch {sendJson(res,400,{error:{code:'INVALID_REQUEST'}});return;}
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.task_id !== 'string' || !/^turn_[a-z0-9]+_[a-f0-9]{8}$/.test(body.task_id)) {sendJson(res,400,{error:{code:'INVALID_REQUEST'}});return;}
        if (pathname.endsWith('/cancel')) {
          const entry = lateMediaTasks.get(body.task_id);
          if (entry && entry.connection === extConn) {
            lateMediaTasks.delete(body.task_id);
            try { sendToExtension({ type: 'CANCEL_LATE_MEDIA', taskId: body.task_id }); } catch {}
          }
          sendJson(res,200,{ok:true,state:'cancelled',attachments:[]});return;
        }
        sendJson(res,200,await pollLateMedia(body.task_id));
        return;
      }

      if (method === 'GET' && pathname === '/v1/turn-status') {
        const id = url.searchParams.get('request_id');
        const status = receipts.status(receipts.get(id));
        sendJson(res, status ? 200 : 404, status || { error: { code: 'RECEIPT_UNAVAILABLE', message: 'Delivery receipt unavailable' } });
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
          sendJson(res, 409, { error: { code: 'RELOAD_BUSY', reasonCode: 'RELOAD_DAEMON_BUSY', message: '有任务或审批正在处理，暂不重载' } }); return;
        }
        if (!isExtensionHealthy()) { logger('RPC_DIAG ' + JSON.stringify({ action: 'RELOAD_EXTENSION', stage: 'precheck_refused', reasonCode: 'RELOAD_EXTENSION_DISCONNECTED' })); sendJson(res, 503, { error: { code: 'EXTENSION_DISCONNECTED', reasonCode: 'RELOAD_EXTENSION_DISCONNECTED', message: '扩展未连接，请手动加载' } }); return; }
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
            const reasonCode = RELOAD_REASONS.has(data?.reasonCode) ? data.reasonCode : 'RELOAD_RPC_REFUSED';
            const code = ['RELOAD_BUSY','RELOAD_MANUAL_REFRESH','RELOAD_UNAVAILABLE'].includes(data?.code) ? data.code : 'RELOAD_UNAVAILABLE';
            const messages = {
              RELOAD_TAB_FROZEN: 'Muse 标签页被浏览器冻结，请先恢复标签页', RELOAD_TAB_DISCARDED: 'Muse 标签页已被浏览器丢弃，请先恢复原标签页',
              RELOAD_TAB_LOADING: 'Muse 标签页仍在加载，请稍后重试', RELOAD_DRAFT: 'Muse 编辑区有未发出的草稿或附件，请先处理',
              RELOAD_ACTIVE_TURN: 'Muse 正在处理任务，请等待完成', RELOAD_APPROVAL: 'Muse 有待处理的授权，请先处理',
              RELOAD_GENERATING: 'Muse 正在生成回复，请等待完成', RELOAD_CONTENT_NOT_READY: 'Muse 编辑区未就绪，无法安全确认无草稿',
              RELOAD_CONTENT_UNKNOWN: '无法确认 Muse 页面脚本已就绪，请先保存草稿并刷新原标签页', RELOAD_CHECK_TIMEOUT: 'Muse 页面检查超时，请先恢复原标签页',
              RELOAD_BOUND_MISSING: '未找到原 Muse 标签页，请先打开页面', RELOAD_BOUND_CHANGED: '原 Muse 标签页已变化，请确认原页面',
              RELOAD_BINDING_RECOVERY: '上次 Muse 扩展重载尚未恢复，请保存草稿并刷新原标签页', RELOAD_PENDING: 'Muse 扩展正在重载，请稍后重试',
            };
            const message = messages[reasonCode] || (code === 'RELOAD_BUSY' ? 'Muse 页面可能有草稿或任务，暂不能安全重载' : 'Muse 扩展拒绝重载，无法确认原页面状态');
            sendJson(res, code === 'RELOAD_BUSY' ? 409 : 503, { error: { code, reasonCode, message } });
            return;
          }
          reloadAccepted = true;
          sendJson(res, 200, { ok: true, accepted: true });
        } catch (err) {
          // The command may have been accepted but the old socket may disappear before its ACK.
          // Leave readiness unknown instead of allowing an unsafe competing reload.
          throw err;
        }
        return;
      }

      if (method === 'GET' && pathname === '/v1/models') {
        sendJson(res, 200, {
          object: 'list',
          data: modelIds.map((id) => ({ id, object: 'model', created: 0, owned_by: 'meta-muse' })),
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/bridge/status') {
        const connected = isExtensionHealthy();
        sendJson(res, 200, {
          ok: true,
          bridge: 'muse-agent-bridge',
          extensionConnected: connected,
          extension: {
            connected,
            version: extMeta.version,
            contentVersion: extMeta.contentVersion,
            tabUrl: extMeta.tabUrl,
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
        const { prompt, inlineFiles } = extractPromptAndInlineFiles(body);
        const uploadedFiles = uploadStore.resolveMany(body.file_ids);
        const files = [...uploadedFiles, ...inlineFiles].slice(0, 4);
        if (!prompt && files.length === 0) {
          receipts.update(receipt, 'not_sent', 'EMPTY_PROMPT');
          sendJson(res, 400, { error: { message: 'Prompt or image is required' }, ...(receipt ? { delivery_status: receipts.status(receipt) } : {}) });
          return;
        }

        const rawTimeout = Number(req.headers['x-muse-timeout-ms'] || body.timeout_ms || 240_000);
        const timeoutMs = Math.max(15_000, Math.min(600_000, Number.isFinite(rawTimeout) ? rawTimeout : 240_000));
        const newThread = req.headers['x-muse-thread'] === 'new';
        const rawChat = req.headers['x-muse-chat'] !== undefined ? req.headers['x-muse-chat'] : body.chat;
        let chat = parseChatTarget(rawChat);
        if (typeof chat === 'string' && req.headers['x-muse-chat'] !== undefined) {
          try { chat = decodeURIComponent(chat); } catch {}
        }

        const result = await runTurnSerial({ prompt, files, timeoutMs, chat, newThread, receipt });
        const attachments = persistReplyAttachments(result.attachments);
        const replyText = String(result.text || '').trim();
        const model = String(body.model || 'muse');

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
          ...(result.lateMediaTaskId && lateMediaTasks.has(result.lateMediaTaskId) ? {late_media_task_id:result.lateMediaTaskId} : {}),
          ...(result.tabUrl ? { tab_url: result.tabUrl } : {}),
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/muse/chats') {
        if (!isExtensionHealthy()) {
          sendJson(res, 200, { ok: false, chats: [], detail: 'extension_disconnected' });
          return;
        }
        const query = url.searchParams.get('query') || '';
        const data = await callExtensionRpc('LIST_CHATS', { query }, 10_000);
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (method === 'GET' && (pathname === '/v1/muse/chat' || pathname === '/v1/agent/messages')) {
        if (!isExtensionHealthy()) {
          sendJson(res, 200, { ok: false, messages: [], detail: 'extension_disconnected' });
          return;
        }
        const max = Math.max(1, Math.min(100, Number(url.searchParams.get('max') || 20)));
        const target = parseChatTarget(url.searchParams.get('target'));
        const data = await callExtensionRpc('GET_MESSAGES', { max, target }, 10_000);
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (method === 'GET' && (pathname === '/v1/approvals' || pathname === '/v1/muse/approvals')) {
        if (!isExtensionHealthy()) {
          sendJson(res, 200, { ok: true, extensionConnected: false, approvals: [] });
          return;
        }
        try {
          const data = await callExtensionRpc('GET_APPROVALS', {}, 6_000);
          if (data.tabUrl) extMeta.tabUrl = data.tabUrl;
          if (data.authState) extMeta.authState = data.authState;
          cachedApprovals = normalizeApprovals(data.approvals || [], extMeta.authState, extMeta.tabUrl);
        } catch {
          // Fall back to latest pushed approvals if page is briefly busy
        }
        sendJson(res, 200, {
          ok: true,
          extensionConnected: true,
          tabUrl: extMeta.tabUrl,
          approvals: cachedApprovals,
        });
        return;
      }

      if (method === 'POST' && (pathname === '/v1/approvals/respond' || pathname === '/v1/muse/approvals/respond')) {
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

      if (method === 'GET' && (pathname === '/v1/muse/dom-dump' || pathname === '/v1/approvals/dom-dump')) {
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
      logger('rejected incompatible websocket subprotocol (expected muse-agent-bridge)');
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
      detachExtension('replaced_by_new_connection', { preserveActiveTurn: true });
    }
    extConn = conn;
    extMeta.version = null;
    extMeta.contentVersion = null;
    extMeta.lastSeenAt = Date.now();
    extMeta.lastPongAt = Date.now();

    conn.on('pong', () => {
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
  const daemon = createMuseAgentDaemon();
  daemon.listen().catch((err) => {
    console.error('[muse-agent-bridge] fatal:', ['EADDRINUSE','EACCES','ENOENT'].includes(err?.code) ? err.code : 'STARTUP_ERROR');
    process.exit(1);
  });
  const stop = () => daemon.close().finally(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
