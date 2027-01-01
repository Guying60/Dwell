import { DEFAULT_BRIDGE_CONFIG } from './config.js';

const STORAGE_KEY = 'qq_hub_muse_agent_bridge_cfg';
const ALARM_NAME = 'muse-agent-bridge-keepalive';
const WS_SUBPROTOCOL = 'muse-agent-bridge';
const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000];
const STALE_THRESHOLD_MS = 60000;
const workerStartedAt = Date.now();

let config = { ...DEFAULT_BRIDGE_CONFIG };
let socket = null;
let connected = false;
let lastError = null;
let lastDaemonSeenAt = 0;
let reconnectAttempt = 0;
let reconnectTimer = null;
let keepaliveTimer = null;
let bootPromise = null;
let activeTabInfo = { tabId: null, url: null, authState: 'UNKNOWN' };
let cachedApprovals = [];
const deliveredTaskIds = new Set();
const activeTurnTickers = new Map();

function diagnose(taskId, stage, fields = {}) {
  sendWs({ type: 'TURN_DIAGNOSTIC', taskId, stage, workerStartedAt, at: Date.now(), ...fields });
}

async function tabState(tab) {
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  return { tabId: tab.id, active: !!tab.active, discarded: !!tab.discarded,
    frozen: tab.frozen ?? null, minimized: win ? win.state === 'minimized' : null };
}

function bounded(promise, ms, code) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms);
  })]).finally(() => clearTimeout(timer));
}

async function ensurePageKeepalive(tabId) {
  await bounded(chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN', files: ['page-keepalive.js'], injectImmediately: true,
  }), 7000, 'KEEPALIVE_INJECTION_TIMEOUT');
  const results = await bounded(chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN', injectImmediately: true,
    func: () => globalThis.__QQ_HUB_PAGE_KEEPALIVE_LOADED__ === true && window.requestAnimationFrame.name === 'qqHubRaf',
  }), 3000, 'KEEPALIVE_INJECTION_TIMEOUT');
  if (!results?.some(r => r.result === true)) {
    throw Object.assign(new Error('Muse 页面保活脚本未确认加载'), { code: 'KEEPALIVE_NOT_READY' });
  }
}

function stopTurnTicker(taskId) {
  const entry = activeTurnTickers.get(taskId);
  if (!entry) return;
  clearInterval(entry.interval);
  clearTimeout(entry.safety);
  activeTurnTickers.delete(taskId);
}

function stopAllTurnTickers() {
  for (const taskId of Array.from(activeTurnTickers.keys())) {
    stopTurnTicker(taskId);
  }
}

function startTurnTicker(taskId, tabId, timeoutMs = 240000) {
  if (!taskId || typeof tabId !== 'number') return;
  stopTurnTicker(taskId);
  // MV3 Service Worker timers are exempt from Chromium's 1s/60s background-tab timer clamping;
  // periodic TURN_TICK IPC messages keep in-flight waits responsive even when the tab is hidden >5m.
  let awaiting = false, lastAck = Date.now(), lastTick = lastAck, lastReport = 0, stalled = false;
  const interval = setInterval(() => {
    const now = Date.now();
    if (now - lastTick > 2000) diagnose(taskId, 'worker_tick_gap', { tabId, elapsedMs: now - lastTick });
    lastTick = now;
    if (now - lastAck > 3000 && now - lastReport > 10000) {
      lastReport = now;
      stalled = true;
      chrome.tabs.get(tabId).then(tabState).then(state => {
        if (activeTurnTickers.has(taskId)) diagnose(taskId, 'tick_stalled', { ...state, elapsedMs: Date.now() - lastAck });
      }).catch(() => diagnose(taskId, 'tick_stalled', { tabId, elapsedMs: Date.now() - lastAck }));
    }
    // Frozen tabs may hold IPC messages indefinitely; never queue hundreds of tick requests.
    if (awaiting) return;
    awaiting = true;
    chrome.tabs.sendMessage(tabId, { type: 'TURN_TICK', taskId }).then(res => {
      if (res?.ok) {
        if (stalled) diagnose(taskId, 'tick_resumed', { tabId, elapsedMs: Date.now() - lastAck, hidden: res.hidden });
        stalled = false;
        lastAck = Date.now();
      }
    }).catch(() => {}).finally(() => { awaiting = false; });
  }, 350);
  const safety = setTimeout(() => stopTurnTicker(taskId), (Number(timeoutMs) || 240000) + 15000);
  activeTurnTickers.set(taskId, { interval, safety, tabId });
}

function isLoopbackWsUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return false;
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

function sanitizeWsUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (!isLoopbackWsUrl(u.href)) return '';
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return '';
  }
}

function encodeTokenHex(token) {
  const bytes = new TextEncoder().encode(String(token || ''));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function isMuseUrl(url) {
  try {
    const u = new URL(url);
    return u.origin === 'https://muse.ai';
  } catch {
    return false;
  }
}

function resolveTargetThreadUrl(chat) {
  if (typeof chat !== 'string') return null;
  const s = chat.trim();
  if (!s) return null;
  if (/^https:\/\/muse\.ai\//i.test(s)) return s;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
    return `https://muse.ai/thread/${s}`;
  }
  return null;
}

async function loadConfig() {
  try {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    const saved = res?.[STORAGE_KEY] || {};
    const useSaved = saved.userCustomized === true;
    const wsUrl =
      (useSaved ? sanitizeWsUrl(saved.wsUrl) : '') ||
      sanitizeWsUrl(DEFAULT_BRIDGE_CONFIG.wsUrl) ||
      'ws://127.0.0.1:8787/ws';
    const token =
      useSaved && typeof saved.token === 'string' && saved.token.trim()
        ? saved.token.trim()
        : DEFAULT_BRIDGE_CONFIG.token;
    const enabled = useSaved && typeof saved.enabled === 'boolean' ? saved.enabled : DEFAULT_BRIDGE_CONFIG.enabled;
    config = { enabled, wsUrl, token };
  } catch {
    config = { ...DEFAULT_BRIDGE_CONFIG };
  }
  return config;
}

async function saveConfig(next) {
  const wsUrl = sanitizeWsUrl(next.wsUrl);
  if (!wsUrl) throw new Error('仅允许连接本机回环地址 (ws://127.0.0.1 / localhost)');
  config = {
    enabled: Boolean(next.enabled),
    wsUrl,
    token: String(next.token || '').trim() || DEFAULT_BRIDGE_CONFIG.token,
  };
  await chrome.storage.local.set({ [STORAGE_KEY]: { ...config, userCustomized: true } });
  disconnectSocket();
  if (config.enabled) {
    await ensureAlarm(true);
    connectSocket();
  } else {
    await ensureAlarm(false);
  }
  return getPopupStatus();
}

async function ensureAlarm(enable) {
  try {
    if (enable) {
      await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
    } else {
      await chrome.alarms.clear(ALARM_NAME);
    }
  } catch {}
}

function sendWs(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function disconnectSocket() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
  stopAllTurnTickers();
  const prev = socket;
  socket = null;
  connected = false;
  if (prev && (prev.readyState === WebSocket.OPEN || prev.readyState === WebSocket.CONNECTING)) {
    try { prev.close(1000, 'reconfigure'); } catch {}
  }
}

function startKeepalive() {
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  keepaliveTimer = setInterval(() => {
    if (!connected || !socket || socket.readyState !== WebSocket.OPEN) return;
    sendWs({
      type: 'STATUS',
      ts: Date.now(),
      tabUrl: activeTabInfo.url,
      authState: activeTabInfo.authState,
    });
  }, 15000);
}

function emitTaskDoneOnce(taskId, payload) {
  stopTurnTicker(taskId);
  if (!taskId || deliveredTaskIds.has(taskId)) return;
  deliveredTaskIds.add(taskId);
  if (deliveredTaskIds.size > 30) {
    const first = deliveredTaskIds.values().next().value;
    if (first) deliveredTaskIds.delete(first);
  }
  sendWs({ type: 'TASK_DONE', taskId, ...payload });
}

function emitTaskErrorOnce(taskId, code, error) {
  stopTurnTicker(taskId);
  if (!taskId || deliveredTaskIds.has(taskId)) return;
  deliveredTaskIds.add(taskId);
  if (deliveredTaskIds.size > 30) deliveredTaskIds.delete(deliveredTaskIds.values().next().value);
  sendWs({ type: 'TASK_ERROR', taskId, code, error });
}

function scheduleReconnect() {
  if (!config.enabled || reconnectTimer) return;
  const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSocket();
  }, delay);
}

function waitTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs
      .get(tabId)
      .then((t) => {
        if (t?.status === 'complete') finish();
      })
      .catch(finish);
  });
}

async function findMuseTab({ openIfMissing = false, targetUrl = null } = {}) {
  const tabs = (await chrome.tabs.query({ url: 'https://muse.ai/*' })).filter(
    (t) => typeof t.id === 'number' && isMuseUrl(t.url || ''),
  );

  let chosen = null;
  if (targetUrl) {
    chosen = tabs.find((t) => t.url === targetUrl) || null;
  }
  if (!chosen) {
    for (const tab of tabs) {
      try {
        const win = await chrome.windows.get(tab.windowId);
        if (tab.active && win.state !== 'minimized') {
          chosen = tab;
          break;
        }
      } catch {}
    }
  }
  if (!chosen) chosen = tabs[0] || null;

  if (chosen) {
    await chrome.tabs.update(chosen.id, { autoDiscardable: false }).catch(() => {});
    if (chosen.discarded) {
      await chrome.tabs.reload(chosen.id).catch(() => {});
      await waitTabComplete(chosen.id, 20000);
      chosen = await chrome.tabs.get(chosen.id).catch(() => chosen);
    }
    if (targetUrl && chosen.url !== targetUrl) {
      await chrome.tabs.update(chosen.id, { url: targetUrl });
      await waitTabComplete(chosen.id, 20000);
      chosen = await chrome.tabs.get(chosen.id).catch(() => chosen);
    }
    activeTabInfo = {
      ...activeTabInfo,
      tabId: chosen.id,
      url: chosen.url || null,
    };
    return chosen;
  }

  if (!openIfMissing) return null;

  const url = targetUrl || 'https://muse.ai/';
  const created = await chrome.tabs.create({ url, active: false });
  if (typeof created.id !== 'number') throw new Error('无法创建 Meta Muse 标签页');
  await chrome.tabs.update(created.id, { autoDiscardable: false }).catch(() => {});
  await waitTabComplete(created.id, 20000);
  const fresh = await chrome.tabs.get(created.id).catch(() => created);
  activeTabInfo = {
    ...activeTabInfo,
    tabId: fresh.id,
    url: fresh.url || url,
  };
  return fresh;
}

async function sendToTabContent(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const msg = String(err?.message || err);
    if (!/Receiving end does not exist|Could not establish connection/i.test(msg)) {
      throw err;
    }
    await ensurePageKeepalive(tabId);
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content-muse.js'],
    });
    await new Promise((r) => setTimeout(r, 250));
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

async function captureTabScreenshotIfVisible(tab) {
  if (!tab?.active || tab.windowId == null) return null;
  try {
    const win = await chrome.windows.get(tab.windowId);
    if (win.state === 'minimized') return null;
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    return typeof dataUrl === 'string' && dataUrl.startsWith('data:image/') ? dataUrl : null;
  } catch {
    return null;
  }
}

async function probeActiveTabStatus() {
  const tab = await findMuseTab({ openIfMissing: false });
  if (!tab) {
    activeTabInfo = { tabId: null, url: null, authState: 'UNKNOWN' };
    cachedApprovals = [];
    return;
  }
  try {
    const res = await sendToTabContent(tab.id, { type: 'GET_STATUS' });
    if (res?.ok) {
      activeTabInfo = {
        tabId: tab.id,
        url: res.tabUrl || tab.url || null,
        authState: res.authState || 'UNKNOWN',
      };
      if (Array.isArray(res.approvals)) cachedApprovals = res.approvals;
    }
  } catch {}
}

async function handleDaemonMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  lastDaemonSeenAt = Date.now();

  if (msg.type === 'PING') {
    await probeActiveTabStatus();
    sendWs({
      type: 'PONG',
      ts: Date.now(),
      tabUrl: activeTabInfo.url,
      authState: activeTabInfo.authState,
      approvals: cachedApprovals,
    });
    return;
  }

  if (msg.type === 'CANCEL_TASK') {
    const tabId = activeTurnTickers.get(msg.taskId)?.tabId;
    stopTurnTicker(msg.taskId);
    deliveredTaskIds.add(msg.taskId);
    if (deliveredTaskIds.size > 30) deliveredTaskIds.delete(deliveredTaskIds.values().next().value);
    if (tabId != null) {
      chrome.tabs.sendMessage(tabId, { type: 'CANCEL_TASK', taskId: msg.taskId }).catch(() => {});
    }
    return;
  }

  if (msg.type === 'RUN_TURN') {
    const { taskId, prompt, files, timeoutMs, chat, newThread } = msg;
    diagnose(taskId, 'worker_received');
    try {
      const targetUrl = resolveTargetThreadUrl(chat);
      const tab = await findMuseTab({ openIfMissing: true, targetUrl });
      const state = await tabState(await chrome.tabs.get(tab.id).catch(() => tab));
      diagnose(taskId, 'tab_selected', state);
      if (state.frozen) throw Object.assign(new Error('Muse 标签页被浏览器冻结；请将 muse.ai 加入不休眠的网站'), { code: 'TAB_FROZEN' });
      // Manifest document_start only covers navigation; an already-open tab may lack the MAIN shim.
      await ensurePageKeepalive(tab.id);
      diagnose(taskId, 'keepalive_ready', { ...state, shim: true });
      const ready = await bounded(sendToTabContent(tab.id, { type: 'BRIDGE_PING' }), 7000, 'CONTENT_PING_TIMEOUT');
      if (!ready?.ok) throw Object.assign(new Error('Muse 页面仍运行旧版扩展脚本，请刷新 Muse 页面'), { code: 'CONTENT_NOT_READY' });
      if (deliveredTaskIds.has(taskId)) return;
      startTurnTicker(taskId, tab.id, timeoutMs);
      diagnose(taskId, 'content_dispatched', { tabId: tab.id });
      const res = await sendToTabContent(tab.id, {
        type: 'RUN_TURN',
        taskId,
        prompt,
        files: Array.isArray(files) ? files : [],
        timeoutMs: Number(timeoutMs) || 240000,
        chat: targetUrl ? null : chat ?? null,
        newThread: Boolean(newThread),
      });
      if (!res || res.ok === false) {
        emitTaskErrorOnce(taskId, res?.code || 'TASK_ERROR', res?.error || 'Meta Muse 页面执行失败');
        return;
      }
      activeTabInfo = {
        tabId: tab.id,
        url: res.tabUrl || tab.url || null,
        authState: res.authState || 'READY',
      };
      if (Array.isArray(res.approvals)) cachedApprovals = res.approvals;
      emitTaskDoneOnce(taskId, {
        text: res.text || '',
        attachments: Array.isArray(res.attachments) ? res.attachments : [],
        needsApproval: Boolean(res.needsApproval),
        approvals: cachedApprovals,
        tabUrl: activeTabInfo.url,
        authState: activeTabInfo.authState,
      });
    } catch (err) {
      diagnose(taskId, 'worker_error', { code: err?.code || 'EXTENSION_EXEC_ERROR' });
      emitTaskErrorOnce(taskId, err?.code || 'EXTENSION_EXEC_ERROR', String(err?.message || err));
    } finally {
      stopTurnTicker(taskId);
    }
    return;
  }

  if (msg.type === 'RPC_REQUEST') {
    const { reqId, action, payload } = msg;
    try {
      const targetUrl = action === 'GET_MESSAGES' ? resolveTargetThreadUrl(payload?.target) : null;
      const openIfMissing = action === 'DUMP_DOM';
      const tab = await findMuseTab({ openIfMissing, targetUrl });
      if (!tab) {
        if (action === 'GET_APPROVALS') {
          sendWs({ type: 'RPC_RESPONSE', reqId, ok: true, data: { approvals: [], tabUrl: null, authState: 'UNKNOWN' } });
          return;
        }
        if (action === 'GET_MESSAGES') {
          sendWs({ type: 'RPC_RESPONSE', reqId, ok: true, data: { messages: [], count: 0, threadUrl: null } });
          return;
        }
        if (action === 'LIST_CHATS') {
          sendWs({ type: 'RPC_RESPONSE', reqId, ok: true, data: { chats: [], threadUrl: null } });
          return;
        }
        throw new Error('未找到打开的 Meta Muse 标签页 (https://muse.ai/)');
      }

      const contentPayload = { ...(payload || {}) };
      if (targetUrl) contentPayload.target = null;
      const res = await sendToTabContent(tab.id, { type: action, ...contentPayload });
      if (!res || res.ok === false) {
        sendWs({ type: 'RPC_RESPONSE', reqId, ok: false, error: res?.error || `${action} 失败`, code: res?.code || null });
        return;
      }

      if (action === 'GET_APPROVALS' && Array.isArray(res.approvals)) {
        if (res.approvals.length > 0 && !res.approvals[0].screenshotDataUrl) {
          const shot = await captureTabScreenshotIfVisible(tab);
          if (shot) res.approvals[0].screenshotDataUrl = shot;
        }
        cachedApprovals = res.approvals;
        activeTabInfo = {
          tabId: tab.id,
          url: res.tabUrl || tab.url || null,
          authState: res.authState || 'READY',
        };
      }

      sendWs({ type: 'RPC_RESPONSE', reqId, ok: true, data: res });
    } catch (err) {
      sendWs({ type: 'RPC_RESPONSE', reqId, ok: false, error: String(err?.message || err) });
    }
  }
}

function connectSocket() {
  if (!config.enabled) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  const wsUrl = sanitizeWsUrl(config.wsUrl);
  if (!wsUrl) {
    lastError = 'WebSocket 地址必须为本机地址';
    return;
  }

  const protocols = [WS_SUBPROTOCOL];
  if (config.token) {
    protocols.push(`auth.${encodeTokenHex(config.token)}`);
  }

  let ws;
  try {
    ws = new WebSocket(wsUrl, protocols);
  } catch (err) {
    lastError = String(err?.message || err);
    scheduleReconnect();
    return;
  }

  socket = ws;
  ws.addEventListener('open', async () => {
    if (socket !== ws) return;
    connected = true;
    lastError = null;
    reconnectAttempt = 0;
    lastDaemonSeenAt = Date.now();
    startKeepalive();
    await probeActiveTabStatus();
    sendWs({
      type: 'HELLO',
      version: chrome.runtime.getManifest().version || '1.0.0',
      workerStartedAt,
      tabUrl: activeTabInfo.url,
      authState: activeTabInfo.authState,
      approvals: cachedApprovals,
    });
  });

  ws.addEventListener('message', (evt) => {
    if (socket !== ws) return;
    if (typeof evt.data === 'string') {
      handleDaemonMessage(evt.data).catch(() => {});
    }
  });

  ws.addEventListener('error', () => {
    if (socket === ws) lastError = '无法连接本地桥接守护进程';
  });

  ws.addEventListener('close', () => {
    if (socket === ws) {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      socket = null;
      connected = false;
      scheduleReconnect();
    }
  });
}

function getPopupStatus() {
  return {
    config: { ...config },
    connected,
    lastError,
    activeTabInfo: { ...activeTabInfo },
    pendingApprovals: cachedApprovals.length,
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'CONTENT_TURN_DIAGNOSTIC' && activeTurnTickers.get(msg.taskId)?.tabId === sender?.tab?.id) {
    diagnose(msg.taskId, msg.stage, { ...msg.fields, tabId: sender.tab.id });
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type === 'CONTENT_TASK_DONE' && msg.taskId) {
    const tab = sender?.tab;
    if (tab?.id != null) {
      activeTabInfo = {
        tabId: tab.id,
        url: msg.tabUrl || tab.url || activeTabInfo.url,
        authState: msg.authState || 'READY',
      };
    }
    if (Array.isArray(msg.approvals)) cachedApprovals = msg.approvals;
    if (msg.ok === false) {
      emitTaskErrorOnce(msg.taskId, msg.code || 'TASK_ERROR', msg.error || 'Meta Muse 页面执行失败');
    } else {
      emitTaskDoneOnce(msg.taskId, {
        text: msg.text || '',
        attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
        needsApproval: Boolean(msg.needsApproval),
        approvals: cachedApprovals,
        tabUrl: activeTabInfo.url,
        authState: activeTabInfo.authState,
      });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'CONTENT_APPROVALS_UPDATE') {
    const tab = sender?.tab;
    if (tab?.id != null) {
      activeTabInfo = {
        tabId: tab.id,
        url: msg.tabUrl || tab.url || activeTabInfo.url,
        authState: msg.authState || 'READY',
      };
    }
    cachedApprovals = Array.isArray(msg.approvals) ? msg.approvals : [];
    (async () => {
      if (cachedApprovals.length > 0 && tab && !cachedApprovals[0].screenshotDataUrl) {
        const shot = await captureTabScreenshotIfVisible(tab);
        if (shot) cachedApprovals[0].screenshotDataUrl = shot;
      }
      sendWs({
        type: 'APPROVALS_UPDATE',
        tabUrl: activeTabInfo.url,
        authState: activeTabInfo.authState,
        approvals: cachedApprovals,
      });
    })().catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'POPUP_GET_STATUS') {
    probeActiveTabStatus().finally(() => sendResponse(getPopupStatus()));
    return true;
  }

  if (msg?.type === 'POPUP_SAVE_CONFIG') {
    saveConfig(msg.config || {})
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  if (msg?.type === 'POPUP_RECONNECT') {
    disconnectSocket();
    reconnectAttempt = 0;
    connectSocket();
    sendResponse({ ok: true, status: getPopupStatus() });
    return false;
  }

  if (msg?.type === 'POPUP_OPEN_MUSE') {
    findMuseTab({ openIfMissing: true })
      .then(async (tab) => {
        if (tab?.id != null) {
          await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
        }
        sendResponse({ ok: true, tabUrl: tab?.url || null });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  return false;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  if (!config.enabled) return;
  if (connected && lastDaemonSeenAt && Date.now() - lastDaemonSeenAt > STALE_THRESHOLD_MS) {
    disconnectSocket();
  }
  if (!connected) connectSocket();
});

function boot() {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    await loadConfig();
    if (config.enabled) {
      await ensureAlarm(true);
      connectSocket();
    }
  })().finally(() => {
    bootPromise = null;
  });
  return bootPromise;
}

chrome.runtime.onInstalled.addListener(() => { boot(); });
chrome.runtime.onStartup.addListener(() => { boot(); });
boot();
