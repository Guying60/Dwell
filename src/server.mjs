import { reloadReason, safeReloadDiagnostic } from './reload-diagnostics.mjs';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAutoStartEnabled, isAutoStartSupported, setAutoStartEnabled } from './autostart.mjs';
import { getShortcutsStatus, installShortcuts, uninstallShortcuts } from './shortcuts.mjs';
import { AvatarStore, isValidQqNumber } from './avatar-store.mjs';
import { ConfigStore } from './config-store.mjs';
import { streamHistoryExport } from './history-export.mjs';
import { logger, diagnostic, diagnosticError } from './logger.mjs';
import { SetupService } from './setup-service.mjs';
import { SimulationLedger, SIMULATION_TTL_MS, validSimulationId } from './simulation-ledger.mjs';
import { acceptWebSocketUpgrade, verifyOneBotToken } from './ws-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, 'web');
const tracedRoutes = new Map([
  ['/api/simulate','simulate'], ['/api/simulate/status','draft_status'],
  ['/api/messages/retry','message_retry'], ['/api/history','history_page'],
  ['/api/history/export','history_export'], ['/api/history/search','history_search'], ['/api/approvals/respond','approval_respond'],
  ['/api/control/confirm','control_confirm'], ['/api/action','control_action'],
  ['/api/setup/action','setup_action'], ['/api/shutdown','shutdown'],
  ['/api/bridge/reload-extension','extension_reload'], ['/api/config','save_config'],
  ['/api/bridge/diagnose-image','generated_image_diagnostic'],
  ['/api/events','events'],
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isLocalActionRequest(req, action) {
  if (!isLoopbackAddress(req.socket.remoteAddress) || (req.headers['x-dwell-action'] ?? req.headers['x-qunxi-action']) !== action) return false;
  if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') return false;
  if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return false;
  try {
    const host = new URL(`http://${req.headers.host || ''}`);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname) && !host.username && !host.password &&
      host.pathname === '/' && !host.search && !host.hash && Number(host.port || 80) === req.socket.localPort && req.headers.origin === host.origin;
  } catch { return false; }
}

function isLocalReadRequest(req, action) {
  if (!isLoopbackAddress(req.socket.remoteAddress) || (req.headers['x-dwell-action'] ?? req.headers['x-qunxi-action']) !== action) return false;
  if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return false;
  try {
    const host = new URL('http://' + (req.headers.host || ''));
    return ['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname) && !host.username && !host.password &&
      host.pathname === '/' && !host.search && !host.hash && Number(host.port || 80) === req.socket.localPort &&
      (!req.headers.origin || req.headers.origin === host.origin);
  } catch { return false; }
}

function validateSimulationScope(scope, cfg) {
  if (!scope || !Number.isSafeInteger(scope.ownerQq) || !Number.isSafeInteger(scope.groupId) ||
      scope.ownerQq !== cfg.qq.owner_qq || scope.groupId !== cfg.qq.group_id) {
    throw new HttpError(409, '消息所属群聊或主人已变化');
  }
}

function validSimulationTime(createdAt) {
  return Number.isSafeInteger(createdAt) && createdAt > 0 && createdAt <= Date.now() + 5 * 60 * 1000;
}

function simulationExpired(createdAt) { return Date.now() - createdAt > SIMULATION_TTL_MS; }

function callSimulationLedger(fn) {
  try { return fn(); } catch (err) { throw new HttpError(err.statusCode || 503, err.message); }
}

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function historyNumber(params, name, minimum) {
  const raw = params.get(name);
  if (raw === null) return null;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum) throw new HttpError(400, 'Invalid history parameter');
  return value;
}

function checkHistoryVersion(params, transcript, required) {
  const version = historyNumber(params, 'historyVersion', 0);
  if (version === null && required) throw new HttpError(400, 'Missing history version');
  if (version !== null && version !== transcript.historyVersion) throw new HttpError(409, 'History changed');
}

async function serveStatic(req, res, relPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    return false;
  }
  const filePath = path.resolve(WEB_DIR, decoded);
  if (!filePath.startsWith(WEB_DIR + path.sep)) return false;

  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return false;
    const etag = `W/"${stat.size}-${stat.mtimeMs}"`;
    const headers = { 'Cache-Control': 'no-cache', ETag: etag };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    const data = await fs.promises.readFile(filePath);
    res.writeHead(200, {
      ...headers,
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        fail(new HttpError(413, 'Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks, total).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function sendAvatarImage(req, res, record) {
  if (!record) {
    sendJson(res, 404, { ok: false, error: 'Avatar not available' });
    return;
  }
  const headers = {
    'Content-Type': record.mime,
    'Cache-Control': record.cacheControl || 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  };
  if (record.etag) {
    headers.ETag = record.etag;
    if (req.headers['if-none-match'] === record.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  res.writeHead(200, headers);
  res.end(record.buf);
}

/**
 * Thin HTTP Dashboard + SSE + OneBot v11 Reverse WebSocket adapter.
 */
export function createHubServer({
  rootDir = path.resolve(__dirname, '..'),
  config,
  configPath = null,
  configStore = null,
  onebot,
  bridges,
  orchestrator,
  bridgeManager = null,
  mediaStore = null,
  avatarStore = null,
  setupService = null,
  onShutdown = null,
  onEnableDockerBind = null,
  simulationLedgerPath = null,
  controlNow = Date.now,
}) {
  const store = configStore || new ConfigStore({ config, configPath });
  const cfg = store.config;
  const simulateLedger = new SimulationLedger(simulationLedgerPath);
  const pendingSimulation = new Set();
  const controlChallenges = new Map();
  const draftStates = new Map(); // bounded; repeated status polling emits only on change
  let shutdownRequested = false;
  const CONTROL_TTL = 60000;
  const controlActions = new Set(['clear','reset','shutdown']);
  const actionBlocker = action => {
    if (shutdownRequested) return '中枢正在关闭';
    if (pendingSimulation.size) return '正在接收网页消息，请等待消息接收状态确认';
    return typeof orchestrator.controlActionBlocker === 'function'
      ? orchestrator.controlActionBlocker(action)
      : orchestrator.extensionReloadBlocker?.() || null;
  };
  const exactKeys = (obj, keys) => Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj,k)));
  const pruneChallenges = () => {
    for (const [token, record] of controlChallenges) if (record.expires <= controlNow()) controlChallenges.delete(token);
  };
  function requireControl(req, action, body, keys) {
    const fail = (status, reasonCode, message) => {
      if (req.trace) Object.assign(req.trace, { action, reasonCode });
      throw new HttpError(status, message);
    };
    if (!isLocalActionRequest(req, 'control-' + action)) fail(403, 'ORIGIN_OR_AUTH_REJECTED', '仅允许本机同源控制台执行已确认操作');
    if (!exactKeys(body, keys) || !validSimulationId(body.challenge)) fail(400, 'CHALLENGE_MISSING', '缺少有效的一次性确认凭证');
    pruneChallenges();
    const record = controlChallenges.get(body.challenge);
    if (!record || record.action !== action || record.origin !== req.headers.origin ||
        record.ownerQq !== cfg.qq.owner_qq || record.groupId !== cfg.qq.group_id) fail(409, 'CHALLENGE_STALE_OR_MISMATCH', '确认已失效、已使用或归属变化，请重新确认');
    controlChallenges.delete(body.challenge);
    if (action === 'shutdown' && record.force === true) {
      if (shutdownRequested) fail(409, 'CONTROL_BUSY', '中枢正在关闭');
    } else {
      const blocker = actionBlocker(action);
      if (blocker) fail(409, 'CONTROL_BUSY', blocker);
    }
    logger.info('http', diagnostic('CONTROL_ACTION', { httpRequestId: req.trace?.id, action, force: record.force ? true : undefined, stage: 'confirmed' }));
    return record;
  }
  const avatars = avatarStore || new AvatarStore(null);
  const sseClients = new Map(); // res -> { compact: boolean, keepAlive: Timeout }
  let listenersAttached = false;

  const isKnownAvatarRole = (role) => role === 'owner' || Object.prototype.hasOwnProperty.call(cfg.agents, role);
  const resolveMemberQq = (role) => {
    if (role === 'owner') return isValidQqNumber(cfg.qq.owner_qq, 'owner') ? cfg.qq.owner_qq : 0;
    if (!Object.prototype.hasOwnProperty.call(cfg.agents, role)) return 0;
    const configured = cfg.agents[role]?.qq;
    if (isValidQqNumber(configured, role)) return configured;
    const conn = onebot.getStatus()?.[role];
    if (conn?.connected && isValidQqNumber(conn.selfId, role)) return conn.selfId;
    return 0;
  };
  const buildAvatarsState = () => {
    const roles = ['owner', ...Object.keys(cfg.agents)];
    const qqByRole = Object.fromEntries(roles.map((r) => [r, resolveMemberQq(r)]));
    return avatars.getStateForRoles(roles, qqByRole);
  };

  const sseFrame = (event) => `data: ${JSON.stringify(event)}\n\n`;

  const removeSseClient = (res) => {
    const meta = sseClients.get(res);
    if (!meta) return;
    clearInterval(meta.keepAlive);
    sseClients.delete(res);
    logger.debug('http', diagnostic('SSE_CONNECTION', { connectionId: meta.id, stage: 'closed', clientCount: sseClients.size, elapsedMs: Date.now() - meta.startedAt }));
  };

  let broadcastState;
  const setup =
    setupService ||
    new SetupService({
      rootDir,
      config: cfg,
      onebot,
      bridges,
      bridgeManager,
      onStateChange: () => broadcastState(),
      onNotice: (msg, level) => orchestrator.recordSystemNotice(msg, level),
      onEnableDockerBind,
    });

  const buildState = (state = null, { includeTranscript = true } = {}) => {
    const base = state || orchestrator.getState({ includeTranscript });
    const bridgeProcs = bridgeManager ? bridgeManager.getStatus() : {};
    const pendingBlocker = shutdownRequested ? '中枢正在关闭' : pendingSimulation.size ? '正在接收网页消息，请等待消息接收状态确认' : null;
    const controlBlockers = Object.fromEntries([...controlActions].map(action => [action, pendingBlocker || base.runtime?.control_blockers?.[action] || null]));
    return {
      ...base,
      runtime: { ...base.runtime, control_blockers: controlBlockers },
      avatars: buildAvatarsState(),
      bridge_procs: bridgeProcs,
      setup: setup.getStatus(bridgeProcs),
    };
  };

  const broadcastSse = (event) => {
    if (!sseClients.size) return;
    let state = null;
    let fullState = null;
    if (event.type === 'state') {
      if (event.payload) {
        state = buildState(event.payload);
        fullState = state;
      } else {
        const currentScope = `${cfg.qq.owner_qq}:${cfg.qq.group_id}`;
        let needsFull = false;
        for (const meta of sseClients.values()) {
          if (!meta.compact || meta.scopeKey !== currentScope) {
            needsFull = true;
            break;
          }
        }
        state = buildState(null, { includeTranscript: needsFull });
        if (needsFull) fullState = state;
      }
    }
    let fullFrame;
    let compactFrame;
    for (const [res, meta] of sseClients) {
      try {
        const scopeKey = state ? String(state.qq.owner_qq) + ':' + String(state.qq.group_id) : null;
        const newScope = scopeKey !== null && meta.scopeKey !== scopeKey;
        if (scopeKey !== null) meta.scopeKey = scopeKey;
        const isEmptyTranscript = Array.isArray(state?.transcript) && state.transcript.length === 0;
        if (meta.compact && state && !isEmptyTranscript && !newScope) {
          compactFrame ??= sseFrame({ type: 'state', payload: { ...state, transcript: undefined } });
          res.write(compactFrame);
        } else {
          if (state && !fullState) fullState = buildState(null, { includeTranscript: true });
          fullFrame ??= sseFrame(state ? { type: 'state', payload: fullState } : event);
          res.write(fullFrame);
        }
      } catch {
        removeSseClient(res);
      }
    }
  };

  broadcastState = () => broadcastSse({ type: 'state' });
  const onBridgeChange = ({ logMsg, level }) => {
    if (logMsg) orchestrator.recordSystemNotice(logMsg, level || 'info');
    broadcastState();
  };
  const onLogEntry = (entry) => broadcastSse({ type: 'log', payload: entry });

  const attachListeners = () => {
    if (listenersAttached) return;
    listenersAttached = true;
    orchestrator.on('hub_event', broadcastSse);
    onebot.on('status_change', broadcastState);
    bridgeManager?.on('change', onBridgeChange);
    logger.on('entry', onLogEntry);
  };

  const detachListeners = () => {
    if (listenersAttached) {
      listenersAttached = false;
      orchestrator.off('hub_event', broadcastSse);
      onebot.off('status_change', broadcastState);
      bridgeManager?.off('change', onBridgeChange);
      logger.off('entry', onLogEntry);
    }
    for (const res of Array.from(sseClients.keys())) {
      removeSseClient(res);
    }
  };

  attachListeners();

  async function readActionBody(req, maxBytes) {
    const body = await readJsonBody(req, maxBytes);
    if (shutdownRequested) throw new HttpError(409, '中枢正在关闭');
    return body;
  }

  async function handleRequest(req, res) {
    if (!cfg.server.allow_remote_http && !isLoopbackAddress(req.socket.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: local access only' });
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
      return;
    }

    const { method } = req;
    const { pathname } = url;
    const route = tracedRoutes.get(pathname);
    if (route) req.trace = { id: randomUUID(), route, startedAt: Date.now() };
    const trace = (code, fields, level = 'debug') => logger[level]('http', diagnostic(code, {
      httpRequestId: req.trace?.id, route, elapsedMs: req.trace ? Date.now() - req.trace.startedAt : undefined, ...fields
    }));
    if (shutdownRequested && method === 'POST') throw new HttpError(409, '中枢正在关闭');

    if (method === 'GET' && !pathname.startsWith('/api/')) {
      const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (await serveStatic(req, res, rel)) return;
    }

    if (method === 'GET' && pathname.startsWith('/api/avatar/qq/')) {
      let uinRaw;
      try {
        uinRaw = decodeURIComponent(pathname.slice('/api/avatar/qq/'.length));
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid QQ number' });
        return;
      }
      if (!/^[1-9][0-9]{4,12}$/.test(uinRaw)) {
        sendJson(res, 400, { ok: false, error: 'Invalid QQ number' });
        return;
      }
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const record = await avatars.fetchQqAvatar(Number(uinRaw), { forceRefresh });
      sendAvatarImage(req, res, record);
      return;
    }

    if (pathname.startsWith('/api/avatar/')) {
      let role;
      try {
        role = decodeURIComponent(pathname.slice('/api/avatar/'.length));
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid avatar role' });
        return;
      }
      if (!role || role.includes('/') || !isKnownAvatarRole(role)) {
        sendJson(res, 404, { ok: false, error: 'Unknown avatar role' });
        return;
      }
      if (method === 'GET') {
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const record = await avatars.resolveRoleAvatar(role, resolveMemberQq(role), { forceRefresh });
        sendAvatarImage(req, res, record);
        return;
      }
      if (method === 'POST') {
        const body = await readActionBody(req, 8 * 1024 * 1024);
        let qqAvailable = null;
        if (body.dataUrl) {
          avatars.setCustomAvatar(role, body.dataUrl);
          logger.info('http', `已更新 ${role} 自定义头像`);
        } else if (body.mode) {
          const qq = resolveMemberQq(role);
          const refresh = Boolean(body.refresh);
          avatars.setMode(role, body.mode, { qq, refresh, clearCustom: Boolean(body.clearCustom) });
          if (body.mode === 'qq' && qq > 0) {
            const fetched = await avatars.fetchQqAvatar(qq, { forceRefresh: refresh });
            qqAvailable = Boolean(fetched);
          }
          logger.info('http', `已切换 ${role} 头像模式`, `mode=${body.mode}${refresh ? ' refresh=1' : ''}`);
        } else if (body.clearCustom) {
          avatars.clearCustom(role);
          logger.info('http', `已清除 ${role} 自定义头像`);
        } else {
          throw new HttpError(400, 'dataUrl or mode is required');
        }
        broadcastState();
        const all = buildAvatarsState();
        sendJson(res, 200, { ok: true, avatar: all[role], avatars: all, qqAvailable });
        return;
      }
      if (method === 'DELETE') {
        avatars.clearCustom(role);
        logger.info('http', `已清除 ${role} 自定义头像`);
        broadcastState();
        const all = buildAvatarsState();
        sendJson(res, 200, { ok: true, avatar: all[role], avatars: all });
        return;
      }
    }

    if (method === 'GET' && pathname.startsWith('/api/media/') && mediaStore) {
      let id;
      try {
        id = decodeURIComponent(pathname.slice('/api/media/'.length));
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid media id' });
        return;
      }
      const file = await mediaStore.resolveFileAsync(id);
      if (!file) {
        sendJson(res, 404, { ok: false, error: 'Media not found' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(file.buf);
      return;
    }

    if (method === 'GET' && pathname === '/api/logs') {
      sendJson(res, 200, {
        ok: true,
        logs: logger.recent({
          level: url.searchParams.get('level') || '',
          scope: url.searchParams.get('scope') || '',
          limit: url.searchParams.get('limit') || 300,
        }),
        file: logger.getCurrentLogFile(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/logs/download') {
      const logFile = logger.getCurrentLogFile();
      let body;
      if (logFile) {
        body = await fs.promises.readFile(logFile, 'utf8').catch(() => logger.formatRecent());
      } else {
        body = logger.formatRecent();
      }
      const name = logFile ? path.basename(logFile) : 'hub.log';
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, buildState());
      return;
    }

    if (method === 'GET' && pathname === '/api/health') {
      const [bridgeChecks] = await Promise.all([
        Promise.all(Object.entries(bridges).map(async ([k, b]) => [k, await b.checkHealth()])),
        Promise.all(Object.keys(cfg.agents).map(k => onebot.checkAccount(k))),
      ]);
      const checks = Object.fromEntries(bridgeChecks);
      broadcastState();
      sendJson(res, 200, { ok: true, bridges: checks, onebot: onebot.getStatus() });
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const initial = buildState();
      res.write(sseFrame({ type: 'state', payload: initial }));
      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          removeSseClient(res);
        }
      }, 20000);
      keepAlive.unref();
      const id = randomUUID(), compact = url.searchParams.get('compact') === '1';
      sseClients.set(res, { id, startedAt: Date.now(), compact, keepAlive,
        scopeKey: String(initial.qq.owner_qq) + ':' + String(initial.qq.group_id) });
      trace('SSE_CONNECTION', { connectionId: id, stage: 'connected', compact, clientCount: sseClients.size, count: initial.transcript?.length || 0 });
      req.on('close', () => removeSseClient(res));
      return;
    }

    if (method === 'GET' && pathname === '/api/autostart') {
      sendJson(res, 200, {
        ok: true,
        supported: isAutoStartSupported(),
        enabled: await getAutoStartEnabled(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/shortcuts') {
      sendJson(res, 200, await getShortcutsStatus(rootDir));
      return;
    }

    if (method === 'POST' && pathname === '/api/shortcuts') {
      if (!isLocalActionRequest(req, 'shortcuts')) throw new HttpError(403, '仅允许本机同源控制台管理快捷方式');
      const body = await readActionBody(req);
      const action = body?.action;
      if (action === 'install') {
        const result = await installShortcuts(rootDir, {
          desktop: body.desktop !== false,
          startMenu: body.startMenu !== false,
        });
        sendJson(res, 200, result);
        return;
      }
      if (action === 'uninstall') {
        const result = await uninstallShortcuts(rootDir);
        sendJson(res, 200, result);
        return;
      }
      throw new HttpError(400, 'Unknown shortcut action');
    }

    if (method === 'GET' && pathname === '/api/config') {
      const autostart = { supported: isAutoStartSupported(), enabled: await getAutoStartEnabled() };
      sendJson(res, 200, store.toPublicView(autostart));
      return;
    }

    if (method === 'GET' && pathname === '/api/setup') {
      sendJson(res, 200, setup.getStatus());
      return;
    }

    if (method === 'GET' && pathname === '/api/approvals') {
      sendJson(res, 200, { ok: true, approvals: orchestrator.approvals.list() });
      return;
    }

    if (method === 'POST' && pathname === '/api/approvals/refresh') {
      const approvals = await orchestrator.approvals.pollAll();
      broadcastState();
      sendJson(res, 200, { ok: true, approvals });
      return;
    }

    if (method === 'POST' && pathname === '/api/approvals/respond') {
      const body = await readActionBody(req);
      const optionIndex =
        body.optionIndex !== undefined && body.optionIndex !== null && body.optionIndex !== ''
          ? Number(body.optionIndex)
          : null;
      const result = await orchestrator.approvals.respond({
        target: body.shortId ?? body.target ?? body.id ?? null,
        decision: body.decision || null,
        optionIndex: Number.isInteger(optionIndex) ? optionIndex : null,
        actor: 'web',
      });
      broadcastState();
      sendJson(res, 200, {
        ok: true,
        clickedLabel: result.clickedLabel,
        approvals: orchestrator.approvals.list(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/history/export') {
      if (!isLocalReadRequest(req, 'history-export')) throw new HttpError(403, '仅允许本机同源控制台导出群聊历史');
      const owner = url.searchParams.get('ownerQq'), group = url.searchParams.get('groupId');
      if (!/^\d+$/.test(owner || '') || !/^\d+$/.test(group || '')) throw new HttpError(400, '缺少历史记录归属');
      const scope = { ownerQq: Number(owner), groupId: Number(group) };
      validateSimulationScope(scope, cfg);
      await streamHistoryExport(res, orchestrator.transcriptStore, scope, new URL(`http://${req.headers.host}`).origin);
      return;
    }

    if (method === 'GET' && pathname === '/api/history/search') {
      if (!isLocalReadRequest(req, 'history-search')) throw new HttpError(403, '仅允许本机同源控制台读取群聊历史');
      const owner = url.searchParams.get('ownerQq'), group = url.searchParams.get('groupId');
      if (!/^\d+$/.test(owner || '') || !/^\d+$/.test(group || '')) throw new HttpError(400, '缺少历史记录归属');
      validateSimulationScope({ ownerQq: Number(owner), groupId: Number(group) }, cfg);

      const params = url.searchParams;
      const q = params.get('q') ?? '';
      const mode = params.get('mode') ?? 'all';
      const sender = params.get('sender') ?? 'all';
      const before = historyNumber(params, 'before', 1);
      const from = historyNumber(params, 'from', 0);
      const to = historyNumber(params, 'to', 0);
      const limit = Math.min(50, historyNumber(params, 'limit', 1) ?? 40);
      if (q.length > 200 || !['all','text','image'].includes(mode) ||
          !['all','owner','muse','gemini','other'].includes(sender) ||
          (from !== null && to !== null && from >= to)) throw new HttpError(400, 'Invalid history search');
      const transcript = orchestrator.transcriptStore;
      checkHistoryVersion(params, transcript, before !== null);
      const page = transcript.search({ q, mode, sender, before, from, to, limit });
      trace('HISTORY_SEARCH', { result: 'ok', pageSize: limit, count: page.items.length, hasMore: page.hasMore });
      sendJson(res, 200, { ok: true, ...page });
      return;
    }

    if (method === 'GET' && pathname === '/api/history') {
      if (!isLocalReadRequest(req, 'history')) throw new HttpError(403, '仅允许本机同源控制台读取群聊历史');
      const owner = url.searchParams.get('ownerQq'), group = url.searchParams.get('groupId');
      if (!/^\d+$/.test(owner || '') || !/^\d+$/.test(group || '')) throw new HttpError(400, '缺少历史记录归属');
      validateSimulationScope({ ownerQq: Number(owner), groupId: Number(group) }, cfg);

      const params = url.searchParams;
      const before = historyNumber(params, 'before', 1);
      const around = historyNumber(params, 'around', 1);
      const after = historyNumber(params, 'after', 1);
      const limit = historyNumber(params, 'limit', 1) ?? 80;
      if ([before, around, after].filter(n => n !== null).length > 1) throw new HttpError(400, 'Conflicting history cursors');
      const transcript = orchestrator.transcriptStore;
      checkHistoryVersion(params, transcript, around !== null || after !== null);
      const location = around !== null || after !== null || params.has('historyVersion');
      const bounded = Math.min(location ? 80 : 100, limit);
      const page = location ? transcript.locationPage({ before, around, after, limit: bounded })
        : transcript.page({ before, limit: bounded });
      if (!page) throw new HttpError(404, 'History message not found');
      trace('HISTORY_PAGE', { result: 'ok', pageSize: bounded, count: page.entries.length, hasMore: page.hasMore });
      sendJson(res, 200, { ok: true, ...page });
      return;
    }

    if (method === 'GET' && pathname === '/api/simulate/status') {
      if (!isLocalReadRequest(req, 'simulate-status')) throw new HttpError(403, '仅允许本机同源控制台查询消息接收状态');
      const clientMessageId = url.searchParams.get('clientMessageId');
      const createdAt = Number(url.searchParams.get('clientCreatedAt'));
      if (!url.searchParams.has('ownerQq') || !url.searchParams.has('groupId')) throw new HttpError(400, '缺少消息归属');
      const scope = { ownerQq: Number(url.searchParams.get('ownerQq')), groupId: Number(url.searchParams.get('groupId')) };
      validateSimulationScope(scope, cfg);
      if (!validSimulationId(clientMessageId) || !validSimulationTime(createdAt)) throw new HttpError(400, '无效消息编号或创建时间');
      const record = callSimulationLedger(() => simulateLedger.get(clientMessageId));
      if (record && (record.ownerQq !== scope.ownerQq || record.groupId !== scope.groupId || record.createdAt !== createdAt)) {
        throw new HttpError(409, '消息编号不属于当前群聊、主人或创建时间');
      }
      const state = record?.state === 'accepted' ? 'accepted'
        : pendingSimulation.has(clientMessageId) ? 'pending'
        : record || simulationExpired(createdAt) ? 'unknown'
        : 'not_found';
      if (draftStates.get(clientMessageId) !== state) {
        if (draftStates.size >= 500) draftStates.delete(draftStates.keys().next().value);
        draftStates.set(clientMessageId, state);
        trace('DRAFT_RECONCILE', { clientMessageId, messageId: record?.id, status: state });
      }
      sendJson(res, 200, { ok: true, clientMessageId, accepted: state === 'accepted', state,
        ...(state === 'accepted' ? { id: record.id } : {}) });
      return;
    }

    if (method === 'POST' && pathname === '/api/simulate') {
      const body = await readActionBody(req, 16 * 1024 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '无效消息请求');
      const text = String(body.text || '').trim();
      const rawImgs = Array.isArray(body.images) ? body.images : [];
      const clientMessageId = body.clientMessageId;
      // Legacy simulated messages are accepted for compatibility, but may not
      // impersonate an owner issuing dangerous two-step reset commands.
      if (clientMessageId === undefined && /^\/reset(?:\s|$)/i.test(text)) throw new HttpError(403, '网页重置指令必须从本机同源控制台提交');
      let receipt = null, scope, createdAt, fingerprint;
      if (clientMessageId !== undefined) {
        if (!isLocalActionRequest(req, 'simulate-message')) throw new HttpError(403, '仅允许本机同源控制台提交带消息编号的请求');
        if (!validSimulationId(clientMessageId)) throw new HttpError(400, '无效消息编号');
        scope = body.scope;
        validateSimulationScope(scope, cfg);
        createdAt = body.clientCreatedAt;
        if (!validSimulationTime(createdAt)) throw new HttpError(400, '无效消息创建时间');
        if (simulationExpired(createdAt)) throw new HttpError(409, '该消息编号已过期，无法确认之前是否接收，请勿重试');
        if (body.text !== undefined && typeof body.text !== 'string') throw new HttpError(400, '无效消息文本');
        if ((body.images !== undefined && !Array.isArray(body.images)) || rawImgs.length > 4 || rawImgs.some(img => !img || typeof img.dataUrl !== 'string' || !img.dataUrl || (img.filename !== undefined && typeof img.filename !== 'string'))) throw new HttpError(400, '无效图片附件');
        if (rawImgs.length && !mediaStore) throw new HttpError(503, '图片存储不可用');
        fingerprint = createHash('sha256').update(JSON.stringify([text, rawImgs.map(img => [img.dataUrl, img.filename || ''])])).digest('hex');
        receipt = callSimulationLedger(() => simulateLedger.get(clientMessageId));
        if (receipt && (receipt.ownerQq !== scope.ownerQq || receipt.groupId !== scope.groupId || receipt.createdAt !== createdAt || receipt.fingerprint !== fingerprint)) throw new HttpError(409, '消息编号与原请求不一致');
        if (receipt) {
          trace('WEB_INGRESS', { clientMessageId, messageId: receipt.id, stage: 'deduplicated', status: pendingSimulation.has(clientMessageId) && receipt.state !== 'accepted' ? 'pending' : receipt.state !== 'accepted' || !simulateLedger.available ? 'unknown' : 'accepted' });
          if (pendingSimulation.has(clientMessageId) && receipt.state !== 'accepted') {
            sendJson(res, 202, { ok: true, accepted: false, state: 'pending', clientMessageId });
          } else if (receipt.state !== 'accepted' || !simulateLedger.available) {
            sendJson(res, 409, { ok: false, accepted: false, state: 'unknown', clientMessageId, error: '消息已保留但接收结果不确定，请勿重复发送' });
          } else {
            sendJson(res, 200, { ok: true, accepted: true, state: 'accepted', id: receipt.id, clientMessageId, images: receipt.images });
          }
          return;
        }
      }
      if (!text && rawImgs.length === 0) {
        throw new HttpError(400, 'text or images is required');
      }
      const savedImages = [];
      trace('WEB_INGRESS', { clientMessageId, stage: 'validated', textLength: text.length, imageCount: rawImgs.length });
      if (mediaStore && rawImgs.length > 0) {
        for (const img of rawImgs.slice(0, 4)) {
          if (img?.dataUrl) savedImages.push(mediaStore.saveDataUrl(img.dataUrl, img.filename));
        }
      }
      if (clientMessageId !== undefined) {
        // Persist reservation before handing off, including slash commands (which can act immediately).
        // A crash before the transcript acknowledgement leaves an unknown reservation, never a retry.
        receipt = callSimulationLedger(() => simulateLedger.reserve({ clientMessageId, createdAt, ownerQq: scope.ownerQq, groupId: scope.groupId, fingerprint }));
        trace('WEB_INGRESS', { clientMessageId, stage: 'reserved', imageCount: savedImages.length });
      }
      if (receipt) pendingSimulation.add(clientMessageId);
      try {
        const id = await new Promise((resolve, reject) => {
          const accept = id => {
            try {
              if (receipt) callSimulationLedger(() => simulateLedger.accept(receipt, id, savedImages));
              trace('WEB_INGRESS', { clientMessageId, messageId: id, stage: 'accepted', imageCount: savedImages.length });
              resolve(id);
            } catch (err) { reject(err); throw err; }
          };
          orchestrator.handleSimulatedOwnerMessage(text, savedImages, accept).then(() => {
            // A normal accepted slash command passes null explicitly; a missing callback is unknown.
            if (receipt && receipt.state !== 'accepted') reject(new HttpError(409, '消息接收结果不确定，请勿重复发送'));
            else resolve(null);
          }, err => {
            orchestrator.recordSystemNotice('模拟发送异常: ' + err.message, 'error');
            reject(err);
          });
        });
        sendJson(res, 200, { ok: true, id, images: savedImages, ...(receipt ? { clientMessageId, accepted: true, state: 'accepted' } : {}) });
      } catch (err) {
        trace('WEB_INGRESS', { clientMessageId, stage: 'failed', reasonCode: 'ACCEPTANCE_UNCONFIRMED', statusCode: err.statusCode || 400 }, 'warn');
        throw err;
      } finally {
        if (receipt) {
          pendingSimulation.delete(clientMessageId);
          broadcastState();
        }
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/messages/retry') {
      if (!isLocalActionRequest(req, 'retry-message')) throw new HttpError(403, '仅允许本机同源控制台重试消息');
      const body = await readActionBody(req);
      if (!body || Object.keys(body).length !== 3 || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(body.id || '') || !['muse', 'gemini'].includes(body.agent) || !Number.isSafeInteger(body.attempt) || body.attempt < 0) throw new HttpError(400, '无效的消息重试请求');
      try { sendJson(res, 200, orchestrator.retryOwnerMessage(body.id, body.agent, body.attempt)); }
      catch (err) { throw new HttpError(409, err.message); }
      return;
    }

    if (method === 'POST' && pathname === '/api/ping') {
      const { agent } = await readActionBody(req);
      const b = bridges[agent];
      if (!b) throw new HttpError(400, `未知 Agent: ${agent}`);
      const result = await b.testConnection();
      broadcastState();
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === '/api/bridge/reload-extension') {
      // Docker reverse WS needs an all-interface listener, but extension reload is a local UI action only.
      if (!isLocalActionRequest(req, 'reload-extension')) throw new HttpError(403, '仅允许本机同源控制台重载浏览器扩展');
      const body = await readActionBody(req);
      if (!body || Object.keys(body).length !== 1 || !['muse', 'gemini'].includes(body.agent)) throw new HttpError(400, '仅支持内置 Muse / Gemini 扩展');
      const key = body.agent;
      const bridge = bridges[key];
      const proc = bridgeManager?.getStatus()?.[key];
      if (!bridge?.reloadExtension || !proc?.managed || proc.state !== 'running' || !Number.isInteger(proc.pid) || proc.pid <= 0) {
        throw new HttpError(409, '请先启动中枢管理的内置桥接和对应浏览器扩展');
      }
      const blocker = orchestrator.extensionReloadBlocker();
      if (blocker) {
        if (req.trace) req.trace.reasonCode = 'RELOAD_LOCAL_BUSY';
        trace('EXTENSION_RELOAD', { agent: key, stage: 'precheck_refused', reasonCode: 'RELOAD_LOCAL_BUSY' }, 'warn');
        throw new HttpError(409, blocker);
      }
      trace('EXTENSION_RELOAD', { agent: key, stage: 'request' }, 'info');
      const pending = bridge.reloadExtension(proc.port);
      broadcastState();
      try {
        const result = await pending;
        await bridge.checkHealth().catch(() => {});
        trace('EXTENSION_RELOAD', { agent: key, stage: 'acknowledged' }, 'info');
        sendJson(res, 200, result);
      } catch (err) {
        const reasonCode = reloadReason(err.reloadReason, 'ACK_UNCONFIRMED');
        if (req.trace) req.trace.reasonCode = reasonCode;
        trace('EXTENSION_RELOAD', { agent: key, stage: 'failed', reasonCode, ...safeReloadDiagnostic(err.reloadDiagnostic) }, 'warn');
        throw new HttpError(409, err.message || '扩展未确认重载请求');
      } finally {
        broadcastState();
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/bridge/diagnose-image') {
      if (!isLocalActionRequest(req, 'diagnose-generated-image')) throw new HttpError(403, '仅允许本机同源控制台诊断已有生成图');
      const body = await readActionBody(req);
      if (!exactKeys(body, [])) throw new HttpError(400, '诊断不接受网址、文件或图片参数');
      const bridge = bridges.gemini, proc=bridgeManager?.getStatus()?.gemini;
      if (!bridge?.diagnoseExistingImage || !proc?.managed || proc.state !== 'running' || !Number.isInteger(proc.pid) || proc.pid <= 0) throw new HttpError(409,'请先启动本机受管 Gemini 桥接');
      const blocker = actionBlocker('diagnose-image');
      if (blocker) throw new HttpError(409, blocker);
      const pending = bridge.diagnoseExistingImage(proc.port);
      broadcastState();
      try { sendJson(res,200,await pending); }
      catch{ throw new HttpError(409,'图片诊断未完成，请检查 Gemini 扩展与原网页版本和空闲状态'); }
      finally { broadcastState(); }
      return;
    }

    if (method === 'POST' && pathname === '/api/config') {
      const body = await readActionBody(req);
      store.validatePatch(body);
      const assertScopeIdle = () => {
        const changingScope = (body.qq?.group_id !== undefined && Number(body.qq.group_id) !== cfg.qq.group_id) ||
          (body.qq?.owner_qq !== undefined && Number(body.qq.owner_qq) !== cfg.qq.owner_qq);
        if (changingScope && (pendingSimulation.size || orchestrator.extensionReloadBlocker?.())) {
          throw new HttpError(409, '当前群聊正在接收或发送消息，请稍后再更换群号或主人');
        }
      };
      assertScopeIdle();
      if (typeof body.autostart === 'boolean' && isAutoStartSupported()) {
        await setAutoStartEnabled(body.autostart, rootDir);
        assertScopeIdle();
      }
      const previousOwner = cfg.qq.owner_qq, previousGroup = cfg.qq.group_id;
      store.applyPatch(body);
      if (cfg.qq.owner_qq !== previousOwner || cfg.qq.group_id !== previousGroup) {
        controlChallenges.clear();
        orchestrator.historyScopeChanged({ ownerQq: previousOwner, groupId: previousGroup });
      }
      store.save();
      bridgeManager?.refreshConfig(cfg);
      orchestrator.startProactivePollers();
      await Promise.all(Object.values(bridges).map((b) => b.checkHealth()));
      trace('CONFIG_SAVE', { result: 'ok', scopeChanged: cfg.qq.owner_qq !== previousOwner || cfg.qq.group_id !== previousGroup }, 'info');
      orchestrator.recordSystemNotice('已保存配置并即时生效', 'info');
      broadcastState();
      sendJson(res, 200, { ok: true, state: buildState() });
      return;
    }

    if (method === 'POST' && pathname === '/api/control/confirm') {
      if (!isLocalActionRequest(req, 'control-confirm')) throw new HttpError(403, '仅允许本机同源控制台确认操作');
      const body = await readActionBody(req);
      const hasForce = body && typeof body === 'object' && Object.hasOwn(body, 'force');
      const validShape = hasForce
        ? exactKeys(body, ['action','scope','force']) && body.action === 'shutdown' && typeof body.force === 'boolean'
        : exactKeys(body, ['action','scope']);
      if (!validShape || !controlActions.has(body.action) || !exactKeys(body.scope, ['ownerQq','groupId'])) throw new HttpError(400, '无效确认请求');
      validateSimulationScope(body.scope, cfg);
      if (body.action === 'shutdown' && !onShutdown) throw new HttpError(409, '当前中枢不支持网页退出');
      const force = body.action === 'shutdown' && body.force === true;
      if (force) {
        if (shutdownRequested) throw new HttpError(409, '中枢正在关闭');
      } else {
        const blocker = actionBlocker(body.action);
        if (blocker) throw new HttpError(409, blocker);
      }
      pruneChallenges();
      for (const [token, record] of controlChallenges) {
        if (record.action === body.action && record.origin === req.headers.origin &&
            record.ownerQq === cfg.qq.owner_qq && record.groupId === cfg.qq.group_id) controlChallenges.delete(token);
      }
      if (controlChallenges.size >= 32) throw new HttpError(409, '确认请求过多，请稍后重新确认');
      const challenge = randomUUID();
      controlChallenges.set(challenge, { action: body.action, force, origin: req.headers.origin, ownerQq: cfg.qq.owner_qq,
        groupId: cfg.qq.group_id, expires: controlNow() + CONTROL_TTL });
      trace('CONTROL_ACTION', { action: body.action, force: force || undefined, stage: 'challenge_issued' }, 'info');
      sendJson(res, 200, { ok: true, challenge });
      return;
    }

    if (method === 'POST' && pathname === '/api/setup/action') {
      const body = await readActionBody(req);
      const { action } = body || {};
      if (action === 'clear_chat') {
        requireControl(req, 'clear', body, ['action','challenge']);
        orchestrator.clearTranscript();
        trace('CONTROL_ACTION', { action: 'clear', stage: 'completed' }, 'info');
        sendJson(res, 200, { ok: true });
        return;
      }
      const result = await setup.runAction(action);
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && pathname === '/api/routing') {
      const body = await readActionBody(req);
      orchestrator.updateRouting(body);
      store.save();
      sendJson(res, 200, { ok: true, state: buildState() });
      return;
    }

    if (method === 'POST' && pathname === '/api/bridges' && bridgeManager) {
      bridgeManager.ensureAll();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && pathname === '/api/shutdown' && onShutdown) {
      const body = await readActionBody(req);
      const record = requireControl(req, 'shutdown', body, ['challenge']);
      shutdownRequested = true;
      controlChallenges.clear();
      orchestrator.beginControlledShutdown?.();
      trace('CONTROL_ACTION', { action: 'shutdown', force: record.force ? true : undefined, stage: 'completed' }, 'info');
      sendJson(res, 200, { ok: true });
      setTimeout(onShutdown, 120);
      return;
    }

    if (method === 'POST' && pathname === '/api/action') {
      const body = await readActionBody(req);
      if (body?.action === 'reset') {
        requireControl(req, 'reset', body, ['action','challenge']);
        orchestrator.resetConversation();
        trace('CONTROL_ACTION', { action: 'reset', stage: 'completed' }, 'info');
        sendJson(res, 200, { ok: true });
        return;
      }
      if (body.action === 'trigger' && body.agent) {
        orchestrator.manualTriggerAgent(body.agent, body.hint || '').catch((err) => {
          orchestrator.recordSystemNotice(`手动触发失败: ${err.message}`, 'error');
        });
        sendJson(res, 200, { ok: true });
        return;
      }
      throw new HttpError(400, 'Unknown action');
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      const status = err instanceof HttpError ? err.statusCode : 400;
      if (req.trace || status >= 500 || !(err instanceof HttpError)) {
        logger[status >= 500 || !(err instanceof HttpError) ? 'error' : 'warn']('http', diagnostic('HTTP_REQUEST_FAILED', {
          httpRequestId: req.trace?.id, route: req.trace?.route, statusCode: status,
          action: req.trace?.action,
          elapsedMs: req.trace ? Date.now() - req.trace.startedAt : undefined,
          reasonCode: req.trace?.reasonCode || (status === 403 ? 'FORBIDDEN' : status === 409 ? 'CONFLICT_OR_BLOCKED' : status === 400 ? 'INVALID_OR_FAILED' : status === 413 ? 'BODY_TOO_LARGE' : 'SERVICE_FAILURE'),
          errorCode: err instanceof HttpError ? undefined : diagnosticError(err),
        }));
      }
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: err.message });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  // OneBot v11 Reverse WebSocket endpoint: ws://<host>:<port>/onebot/<botKey>
  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const match = url.pathname.match(/^\/onebot\/([a-zA-Z0-9_-]+)\/?$/);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const botKey = match[1].toLowerCase();
    if (!cfg.agents[botKey]) {
      socket.write('HTTP/1.1 404 Unknown Bot\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!verifyOneBotToken(req, cfg.qq.onebot_access_token)) {
      logger.warn('http', `拒绝未授权的 OneBot WS 连接 (${botKey})`);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const conn = acceptWebSocketUpgrade(req, socket, head);
    if (!conn) return;

    onebot.attachReverseSocket(botKey, conn, req.headers['x-self-id']);
    orchestrator.recordSystemNotice(`OneBot (${cfg.agents[botKey].display_name}) 反向 WS 已接入`, 'info');
  });

  // Re-attach on listen so host rebind (close -> listen) never leaves SSE deaf
  server.on('listening', attachListeners);
  server.on('close', detachListeners);
  server.dispose = () => {
    detachListeners();
    setup.dispose();
  };

  return server;
}
