import { DEFAULT_BRIDGE_CONFIG } from './config.js';
import { createNativeFocus } from './native-focus.js';

const STORAGE_KEY = 'qq_hub_muse_agent_bridge_cfg';
const FOCUS_PREF_KEY = STORAGE_KEY + '_native_focus_enabled';
let nativeFocusEnabled = true;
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
const EXTENSION_VERSION = chrome.runtime?.getManifest?.().version || '1.0.14';
let observedContent = null;
function observeContentVersion(tab, response) {
  observedContent = tab?.id != null ? { tabId: tab.id, url: tab.url, version: typeof response?.contentVersion === 'string' ? response.contentVersion : null } : null;
}
function versionInfo() {
  return { extensionVersion: EXTENSION_VERSION, contentVersion: observedContent?.tabId === activeTabInfo.tabId && observedContent?.url === activeTabInfo.url ? observedContent.version : null };
}
let cachedApprovals = [];
// Only lifecycle transitions for the already-bound tab; never log URL/title or polling ticks.
chrome.tabs.onUpdated?.addListener((id, change) => {
  if (change.status === 'loading' || change.url !== undefined || change.discarded === true || change.frozen === true) {
    void nativeFocus.releaseTab(id, 'FOCUS_NAVIGATION');
  }
  if (id !== activeTabInfo.tabId) return;
  if (change.status === 'loading' || change.url !== undefined || change.discarded === true) observedContent = null;
  const state = { type: 'BRIDGE_DIAGNOSTIC', stage: 'tab_lifecycle', tabId: id };
  for (const key of ['frozen', 'discarded']) if (typeof change[key] === 'boolean') state[key] = change[key];
  if ('frozen' in state || 'discarded' in state) sendWs(state);
});
chrome.tabs.onActivated?.addListener(({ tabId }) => {
  if (tabId === activeTabInfo.tabId) sendWs({ type: 'BRIDGE_DIAGNOSTIC', stage: 'tab_lifecycle', tabId, active: true });
  void nativeFocus.refresh();
});
chrome.tabs.onRemoved?.addListener(id => { void nativeFocus.releaseTab(id, 'FOCUS_TARGET_CLOSED'); });
chrome.tabs.onReplaced?.addListener((_, id) => { void nativeFocus.releaseTab(id, 'FOCUS_TARGET_CLOSED'); });
chrome.windows.onFocusChanged?.addListener(() => { void nativeFocus.refresh(); });
let reloadScheduled = false;
let reloadAcked = false;
let reloadBinding = null;
let preferredReloadTab = null;
let reloadReady = false;
const RELOAD_BINDING_KEY = STORAGE_KEY + '_reload_binding';

async function reloadBoundExtension(reqId) {
  let stage='preflight',observedTab=null,observedContent=null;
  const diagnostic=()=>{
    const data={checkStage:stage};
    for(const key of ['active','frozen','discarded'])if(typeof observedTab?.[key]==='boolean')data[key]=observedTab[key];
    if(typeof observedTab?.status==='string')data.tabLoading=observedTab.status!=='complete';
    const detail=observedContent?.diagnostic;
    for(const key of ['draftText','ready','busy','hidden','focused','tabLoading'])if(typeof detail?.[key]==='boolean')data[key]=detail[key];
    for(const key of ['draftFiles','draftPreviews','editorCount'])if(Number.isSafeInteger(detail?.[key])&&detail[key]>=0&&detail[key]<=10000)data[key]=detail[key];
    for(const key of ['ready','busy'])if(typeof observedContent?.[key]==='boolean'&&!(key in data))data[key]=observedContent[key];
    return data;
  };
  const busyReason=()=>(activeTurnTickers.size || (typeof lateMediaTasks!=='undefined'&&lateMediaTasks.size) || nativeFocus.state().owned)?'RELOAD_ACTIVE_TURN':cachedApprovals.length?'RELOAD_APPROVAL':null;
  const refuse=reasonCode=>{
    const code=['RELOAD_DRAFT','RELOAD_ACTIVE_TURN','RELOAD_APPROVAL','RELOAD_GENERATING','RELOAD_PENDING'].includes(reasonCode)?'RELOAD_BUSY':['RELOAD_CONTENT_UNKNOWN','RELOAD_CONTENT_NOT_READY','RELOAD_BINDING_RECOVERY'].includes(reasonCode)?'RELOAD_MANUAL_REFRESH':'RELOAD_UNAVAILABLE';
    const safe=diagnostic();if(['RELOAD_ACTIVE_TURN','RELOAD_APPROVAL','RELOAD_GENERATING','RELOAD_PENDING'].includes(reasonCode))safe.busy=true;
    return sendWs({type:'RPC_RESPONSE',reqId,ok:true,data:{accepted:false,code,reasonCode,diagnostic:safe}});
  };
  if(reloadScheduled)return refuse('RELOAD_PENDING');
  const initialBusy=busyReason();if(initialBusy)return refuse(initialBusy);
  if(reloadBinding){stage='recovery';return refuse('RELOAD_BINDING_RECOVERY');}
  reloadScheduled=true;reloadReady=false;
  const deadline=Date.now()+5000;
  const tabReason=(tab,url,id)=>!tab||tab.id!==id||tab.url!==url||!isMuseUrl(tab.url||'')?'RELOAD_BOUND_CHANGED':tab.discarded?'RELOAD_TAB_DISCARDED':tab.frozen?'RELOAD_TAB_FROZEN':tab.status!=='complete'?'RELOAD_TAB_LOADING':null;
  const check=async tab=>{
    let timer;
    try{const result=await Promise.race([chrome.tabs.sendMessage(tab.id,{type:'CHECK_RELOAD'}),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(0,deadline-Date.now()));})]);return result||{reasonCode:'RELOAD_CHECK_TIMEOUT'};}
    finally{clearTimeout(timer);}
  };
  const contentReason=(result,tab)=>{
    if(result?.reasonCode==='RELOAD_CHECK_TIMEOUT')return 'RELOAD_CHECK_TIMEOUT';
    if(!result?.ok||result.protocol!==1||!result.instance||result.url!==tab.url||typeof result.ready!=='boolean'||typeof result.busy!=='boolean'||typeof result.draft!=='boolean')return 'RELOAD_CONTENT_UNKNOWN';
    if(result.busy)return ['RELOAD_ACTIVE_TURN','RELOAD_APPROVAL','RELOAD_GENERATING'].includes(result.reasonCode)?result.reasonCode:'RELOAD_ACTIVE_TURN';
    if(!result.ready)return 'RELOAD_CONTENT_NOT_READY';
    if(result.draft)return 'RELOAD_DRAFT';
    return null;
  };
  try{
    const boundId=activeTabInfo.tabId,boundUrl=activeTabInfo.url;
    if(boundId==null||!boundUrl)return refuse('RELOAD_BOUND_MISSING');
    observedTab=await chrome.tabs.get(boundId);
    let blocked=tabReason(observedTab,boundUrl,boundId);if(blocked)return refuse(blocked);
    if(activeTabInfo.tabId!==boundId||activeTabInfo.url!==boundUrl)return refuse('RELOAD_BOUND_CHANGED');
    stage='first';observedContent=await check(observedTab);
    blocked=contentReason(observedContent,observedTab);if(blocked)return refuse(blocked);
    blocked=busyReason();if(blocked)return refuse(blocked);
    const firstInstance=observedContent.instance;
    await chrome.storage.local.set({[RELOAD_BINDING_KEY]:{tabId:boundId,url:boundUrl,instance:firstInstance,expires:Date.now()+60000}});
    stage='confirm';observedContent=null;observedTab=await chrome.tabs.get(boundId);
    blocked=tabReason(observedTab,boundUrl,boundId);if(blocked)return refuse(blocked);
    if(activeTabInfo.tabId!==boundId||activeTabInfo.url!==boundUrl)return refuse('RELOAD_BOUND_CHANGED');
    observedContent=await check(observedTab);
    blocked=contentReason(observedContent,observedTab);if(blocked)return refuse(blocked);
    if(observedContent.instance!==firstInstance||activeTabInfo.tabId!==boundId||activeTabInfo.url!==boundUrl)return refuse('RELOAD_BOUND_CHANGED');
    blocked=busyReason();if(blocked)return refuse(blocked);
    if(Date.now()>=deadline)return refuse('RELOAD_CHECK_TIMEOUT');
    stage='accepted';if(!sendWs({type:'RPC_RESPONSE',reqId,ok:true,data:{accepted:true,diagnostic:diagnostic()}}))return;
    reloadAcked=true;setTimeout(()=>chrome.runtime.reload(),250);
  }catch{refuse('RELOAD_CONTENT_UNKNOWN');}
  finally{if(!reloadAcked){reloadScheduled=false;await chrome.storage.local.remove(RELOAD_BINDING_KEY).catch(()=>{});}}
}

async function recoverReloadBinding() {
  if (!reloadBinding || reloadScheduled) return false;
  const binding = reloadBinding;
  try {
    const tab = await chrome.tabs.get(binding.tabId);
    if (tab.url !== binding.url || !isMuseUrl(tab.url || '') || tab.status !== 'complete' || tab.discarded || tab.frozen) return false;
    let timer;
    const result = await Promise.race([
      chrome.tabs.sendMessage(tab.id, { type: 'CHECK_RELOAD' }),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 2000); }),
    ]).finally(() => clearTimeout(timer));
    if (!result?.ok || result.protocol !== 1 || !result.ready || result.busy || result.draft || !result.instance || result.instance === binding.instance || result.url !== binding.url || result.contentVersion !== EXTENSION_VERSION) return false;
    await ensurePageKeepalive(tab.id);
    const current = await chrome.tabs.get(binding.tabId);
    if (reloadBinding !== binding || current.url !== binding.url || current.discarded || current.frozen || current.status !== 'complete') return false;
    await chrome.storage.local.remove(RELOAD_BINDING_KEY);
    if (reloadBinding !== binding) return false;
    preferredReloadTab = binding;
    reloadBinding = null;
    reloadReady = true;
    activeTabInfo = { ...activeTabInfo, tabId: tab.id, url: tab.url, authState: 'READY' };
    observeContentVersion(tab, result);
    lastError = null;
    return true;
  } catch { lastError = '页面脚本未恢复，请手动刷新原标签页'; return false; }
}

function sendReloadReadyHello() {
  sendWs({ type: 'HELLO', version: EXTENSION_VERSION, reloadReady: true, ...versionInfo(),
    tabUrl: activeTabInfo.url, authState: activeTabInfo.authState, approvals: cachedApprovals,
      workerStartedAt,
  });
}
const deliveredTaskIds = new Set();
const activeTurnTickers = new Map();
const lateMediaTasks = new Map();
const LATE_MEDIA_MAX = 6;
const LATE_MEDIA_TTL = 180000;

const nativeFocus = createNativeFocus({ chrome,
  enabled: () => Boolean(config.enabled && nativeFocusEnabled && !reloadScheduled && !reloadBinding && !cachedApprovals.length),
  current: entry => entry.connection === socket && socket?.readyState === WebSocket.OPEN && activeTabInfo.tabId === entry.tabId && activeTabInfo.url === entry.url && (activeTurnTickers.get(entry.taskId)?.connection === entry.connection || lateMediaTasks.get(entry.taskId)?.connection === entry.connection),
  diagnose,
  onUserStop: () => { nativeFocusEnabled = false; void chrome.storage.local.set({ [FOCUS_PREF_KEY]: false }).catch(() => {}); },
});
async function setNativeFocusEnabled(enabled) {
  nativeFocusEnabled = enabled === true;
  if (!nativeFocusEnabled) await nativeFocus.releaseAll('FOCUS_USER_STOP');
  await chrome.storage.local.set({ [FOCUS_PREF_KEY]: nativeFocusEnabled });
}


function diagnose(taskId, stage, fields = {}) {
  sendWs({ type: 'TURN_DIAGNOSTIC', taskId, stage, workerStartedAt, at: Date.now(), ...versionInfo(), ...fields });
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
  const injection = await bounded(chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN', files: ['page-keepalive.js'], injectImmediately: true,
  }), 7000, 'KEEPALIVE_INJECTION_TIMEOUT');
  if (injection?.some(r => r.result === false)) throw Object.assign(new Error('Muse page shim refused upgrade'), { code: 'KEEPALIVE_NOT_READY' });
  const results = await bounded(chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN', injectImmediately: true,
    // 1.0.2 shipped the same keepalive protocol under its build number.
    func: () => ({
      ready: [2, '1.0.2'].includes(globalThis.__QQ_HUB_PAGE_KEEPALIVE_LOADED__) &&
        window.requestAnimationFrame.name === 'qqHubRaf' && window.cancelAnimationFrame.name === 'qqHubCaf',
      wakeAckSupported: globalThis.__QQ_HUB_PAGE_WAKE_PROBE__ === 1 && globalThis.__QQ_HUB_PAGE_WAKE_ACK__ === 1,
      wakeAckMode: globalThis.__QQ_HUB_PAGE_WAKE_PROBE__ === 1 ? globalThis.__QQ_HUB_PAGE_WAKE_ACK_MODE__ : null,
    }),
  }), 3000, 'KEEPALIVE_INJECTION_TIMEOUT');
  const probe = results?.find(r => r.result === true || r.result?.ready === true);
  if (!probe) {
    throw Object.assign(new Error('Muse 页面保活脚本未更新或未加载，请刷新原 Muse 标签页'), { code: 'KEEPALIVE_NOT_READY' });
  }
  return { wakeAckSupported: probe.result?.wakeAckSupported === true, ...(['native','observed'].includes(probe.result?.wakeAckMode) ? {wakeAckMode:probe.result.wakeAckMode} : {}) };
}

async function resumeFocusAfterApproval(taskId) {
  const ticker = activeTurnTickers.get(taskId);
  if (!ticker?.focusResumeReady || cachedApprovals.length || ticker.connection !== socket || ticker.focusDeadline <= Date.now()) return;
  ticker.focusResumeReady = false;
  const tab = await chrome.tabs.get(ticker.tabId).catch(() => null);
  if (!tab || tab.id !== activeTabInfo.tabId || tab.url !== activeTabInfo.url || activeTurnTickers.get(taskId) !== ticker || cachedApprovals.length) return;
  try { await bounded(nativeFocus.begin(taskId, tab, ticker.connection, ticker.focusDeadline - Date.now()), 7000, 'FOCUS_SETUP_TIMEOUT'); }
  catch { void nativeFocus.release(taskId, 'FOCUS_SETUP_TIMEOUT'); }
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
  const safety = setTimeout(() => { stopTurnTicker(taskId); void nativeFocus.release(taskId, 'FOCUS_EXPIRED'); }, (Number(timeoutMs) || 240000) + 15000);
  activeTurnTickers.set(taskId, { interval, safety, tabId, connection: socket, focusDeadline: Date.now() + Math.min(240000, Number(timeoutMs) || 240000) });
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

let runtimeDefaultConfig = { ...DEFAULT_BRIDGE_CONFIG };

async function loadDefaultConfig() {
  try {
    const url = chrome.runtime?.getURL?.('config.local.json');
    if (url && typeof fetch === 'function') {
      const res = await fetch(url, { cache: 'no-store' });
      if (res?.ok) {
        const local = await res.json();
        if (local && typeof local === 'object') {
          runtimeDefaultConfig = { ...DEFAULT_BRIDGE_CONFIG, ...local };
          return runtimeDefaultConfig;
        }
      }
    }
  } catch {}
  runtimeDefaultConfig = { ...DEFAULT_BRIDGE_CONFIG };
  return runtimeDefaultConfig;
}

async function loadConfig() {
  const base = await loadDefaultConfig();
  try {
    const res = await chrome.storage.local.get([STORAGE_KEY, FOCUS_PREF_KEY]);
    nativeFocusEnabled = res?.[FOCUS_PREF_KEY] !== false;
    const saved = res?.[STORAGE_KEY] || {};
    const useSaved = saved.userCustomized === true;
    const wsUrl =
      (useSaved ? sanitizeWsUrl(saved.wsUrl) : '') ||
      sanitizeWsUrl(base.wsUrl) ||
      'ws://127.0.0.1:8787/ws';
    const token =
      useSaved && typeof saved.token === 'string' && saved.token.trim()
        ? saved.token.trim()
        : base.token;
    const enabled = useSaved && typeof saved.enabled === 'boolean' ? saved.enabled : base.enabled;
    config = { enabled, wsUrl, token };
  } catch {
    config = { ...base };
  }
  return config;
}

async function saveConfig(next) {
  const wsUrl = sanitizeWsUrl(next.wsUrl);
  if (!wsUrl) throw new Error('仅允许连接本机回环地址 (ws://127.0.0.1 / localhost)');
  if (reloadScheduled || (reloadBinding && (activeTurnTickers.size || cachedApprovals.length))) throw new Error('请等待当前任务或重载完成');
  // An explicit Save & Reconnect in the extension popup may recover a closed original tab.
  if (reloadBinding) {
    await chrome.storage.local.remove(RELOAD_BINDING_KEY);
    reloadBinding = null; preferredReloadTab = null; reloadReady = false;
  }
  config = {
    enabled: Boolean(next.enabled),
    wsUrl,
    token: String(next.token || '').trim() || runtimeDefaultConfig.token || DEFAULT_BRIDGE_CONFIG.token,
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
  void nativeFocus.releaseAll('FOCUS_DISCONNECTED');
  lateMediaTasks.clear();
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
    pruneLateMedia();
    if (!connected || !socket || socket.readyState !== WebSocket.OPEN) return;
    sendWs({
      type: 'STATUS',
      ...versionInfo(),
      ts: Date.now(),
      tabUrl: activeTabInfo.url,
      authState: activeTabInfo.authState,
    });
  }, 15000);
}

function pruneLateMedia() {
  const now = Date.now();
  for (const [id, entry] of lateMediaTasks) if (entry.expires <= now || entry.connection !== socket) {
    lateMediaTasks.delete(id); void nativeFocus.release(id, 'FOCUS_EXPIRED');
  }
}

function registerLateMedia(taskId, payload, tab) {
  pruneLateMedia();
  const ticker = activeTurnTickers.get(taskId);
  if (payload.lateMediaPending !== true || payload.needsApproval || payload.approvals?.length || !/^turn_[a-z0-9]+_[a-f0-9]{8}$/.test(taskId) || !ticker || ticker.connection !== socket || !socket || socket.readyState !== WebSocket.OPEN || ticker.tabId !== tab?.id || tab.url !== payload.tabUrl || !isMuseUrl(tab.url || '') || tab.discarded || lateMediaTasks.size >= LATE_MEDIA_MAX) return false;
  lateMediaTasks.set(taskId, { tabId: tab.id, url: tab.url, connection: socket, expires: Date.now() + LATE_MEDIA_TTL, polling: null, result: null });
  return true;
}

async function pollLateMedia(payload) {
  pruneLateMedia();
  const cancelled = {ok:true,state:'cancelled',attachments:[]};
  const pending = {ok:true,state:'pending',attachments:[]};
  if (!payload || Object.keys(payload).length !== 1 || !/^turn_[a-z0-9]+_[a-f0-9]{8}$/.test(payload.taskId || '')) return cancelled;
  const entry = lateMediaTasks.get(payload.taskId);
  if (!entry || entry.connection !== socket || reloadScheduled || reloadBinding) return cancelled;
  if (entry.result) return entry.result;
  nativeFocus.refreshLate(payload.taskId);
  if (!entry.polling) entry.polling = (async () => {
    try {
      const tab = await chrome.tabs.get(entry.tabId);
      if (tab.url !== entry.url || !isMuseUrl(tab.url || '') || tab.discarded) return cancelled;
      if (tab.frozen || tab.status !== 'complete') return pending;
      if (lateMediaTasks.get(payload.taskId) !== entry || socket !== entry.connection) return cancelled;
      const result = await chrome.tabs.sendMessage(entry.tabId, {type:'POLL_LATE_MEDIA',taskId:payload.taskId});
      const current = await chrome.tabs.get(entry.tabId);
      if (lateMediaTasks.get(payload.taskId) !== entry || socket !== entry.connection || Date.now() >= entry.expires || current.url !== entry.url || current.discarded) return cancelled;
      if (!result?.ok || !['pending','ready','expired','cancelled'].includes(result.state)) return cancelled;
      if (result.state !== 'ready') return {ok:true,state:result.state,attachments:[]};
      let total = 0;
      const attachments = [];
      for (const att of Array.isArray(result.attachments) ? result.attachments.slice(0,4) : []) {
        if (typeof att?.base64 !== 'string' || !att.base64.length || !['image/png','image/jpeg','image/webp','image/gif'].includes(att.mimeType)) continue;
        const bytes = Math.ceil(att.base64.length * 3 / 4);
        if (bytes > 10*1024*1024-total) continue;
        total += bytes;attachments.push({base64:att.base64,mimeType:att.mimeType,kind:'image',filename:'late-image.'+(att.mimeType === 'image/jpeg' ? 'jpg' : att.mimeType.split('/')[1])});
      }
      return {ok:true,state:'ready',attachments};
    } catch { return cancelled; }
  })().then(result => {
    if (result.state !== 'pending') { entry.result = result; void nativeFocus.release(payload.taskId, 'FOCUS_FINISHED'); }
    return result;
  }).finally(() => { entry.polling = null; });
  let timer;
  return Promise.race([entry.polling,new Promise(resolve=>{timer=setTimeout(()=>resolve(pending),5000);})]).finally(()=>clearTimeout(timer));
}

function emitTaskDoneOnce(taskId, payload, tab = null) {
  if (!taskId || deliveredTaskIds.has(taskId)) return;
  const lateMediaPending = registerLateMedia(taskId, payload, tab);
  if(payload.lateMediaPending===true)diagnose(taskId,'late_media_registration',{lateMediaPending:true,lateMediaRegistered:lateMediaPending,...(!lateMediaPending?{code:'LATE_MEDIA_REGISTRATION_REJECTED'}:{})});
  if (lateMediaPending) nativeFocus.retainLate(taskId, lateMediaTasks.get(taskId).expires);
  else void nativeFocus.release(taskId, 'FOCUS_FINISHED');
  stopTurnTicker(taskId);
  deliveredTaskIds.add(taskId);
  if (deliveredTaskIds.size > 30) {
    const first = deliveredTaskIds.values().next().value;
    if (first) deliveredTaskIds.delete(first);
  }
  if (!sendWs({ type: 'TASK_DONE', taskId, ...payload, lateMediaPending })) { lateMediaTasks.delete(taskId); void nativeFocus.release(taskId, 'FOCUS_DISCONNECTED'); }
}

function emitTaskErrorOnce(taskId, code, error, deliveryState) {
  void nativeFocus.release(taskId, 'FOCUS_ERROR');
  stopTurnTicker(taskId);
  if (!taskId || deliveredTaskIds.has(taskId)) return;
  deliveredTaskIds.add(taskId);
  if (deliveredTaskIds.size > 30) deliveredTaskIds.delete(deliveredTaskIds.values().next().value);
  sendWs({ type: 'TASK_ERROR', taskId, code, error, deliveryState });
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
  if (reloadBinding) {
    const tab = await chrome.tabs.get(reloadBinding.tabId).catch(() => null);
    if (!tab || tab.url !== reloadBinding.url || !isMuseUrl(tab.url || '') || tab.discarded || tab.frozen) {
      lastError = '原桥接标签页不可用；请手动刷新并重新连接';
      return null;
    }
    void nativeFocus.rebind(tab.id, tab.url);
    activeTabInfo = { ...activeTabInfo, tabId: tab.id, url: tab.url };
    return tab;
  }
  if (preferredReloadTab && (!targetUrl || targetUrl === preferredReloadTab.url)) {
    const tab = await chrome.tabs.get(preferredReloadTab.tabId).catch(() => null);
    if (tab && tab.url === preferredReloadTab.url && isMuseUrl(tab.url || '') && !tab.discarded && !tab.frozen) {
      void nativeFocus.rebind(tab.id, tab.url);
      activeTabInfo = { ...activeTabInfo, tabId: tab.id, url: tab.url };
      return tab;
    }
    preferredReloadTab = null;
  }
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
    void nativeFocus.rebind(chosen.id, chosen.url);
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
  void nativeFocus.rebind(fresh.id, fresh.url);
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
    void nativeFocus.releaseAll('FOCUS_BINDING_CHANGED');
    activeTabInfo = { tabId: null, url: null, authState: 'UNKNOWN' };
    observedContent = null;
    cachedApprovals = [];
    return;
  }
  try {
    const res = await sendToTabContent(tab.id, { type: 'GET_STATUS' });
    observeContentVersion(tab, res?.ok ? res : null);
    if (res?.ok) {
      void nativeFocus.rebind(tab.id, res.tabUrl || tab.url || null);
      activeTabInfo = {
        tabId: tab.id,
        url: res.tabUrl || tab.url || null,
        authState: res.authState || 'UNKNOWN',
      };
      if (Array.isArray(res.approvals)) cachedApprovals = res.approvals;
      if (cachedApprovals.length) void nativeFocus.releaseAll('FOCUS_APPROVAL');
    }
  } catch { observeContentVersion(tab, null); }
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
    if (await recoverReloadBinding()) sendReloadReadyHello();
    sendWs({
      type: 'PONG',
      ...versionInfo(),
      ts: Date.now(),
      tabUrl: activeTabInfo.url,
      authState: activeTabInfo.authState,
      approvals: cachedApprovals,
    });
    return;
  }

  if (msg.type === 'CANCEL_LATE_MEDIA') {
    const entry = lateMediaTasks.get(msg.taskId);
    if (!entry || entry.connection !== socket) return;
    lateMediaTasks.delete(msg.taskId);
    void nativeFocus.release(msg.taskId, 'FOCUS_CANCELLED');
    const tab = await chrome.tabs.get(entry.tabId).catch(() => null);
    if (tab?.url === entry.url && isMuseUrl(tab.url)) chrome.tabs.sendMessage(tab.id, { type: 'CANCEL_LATE_MEDIA', taskId: msg.taskId }).catch(() => {});
    return;
  }

  if (msg.type === 'CANCEL_TASK') {
    const tabId = activeTurnTickers.get(msg.taskId)?.tabId;
    void nativeFocus.release(msg.taskId, 'FOCUS_CANCELLED');
    stopTurnTicker(msg.taskId);
    lateMediaTasks.delete(msg.taskId);
    deliveredTaskIds.add(msg.taskId);
    if (deliveredTaskIds.size > 30) deliveredTaskIds.delete(deliveredTaskIds.values().next().value);
    if (tabId != null) {
      chrome.tabs.sendMessage(tabId, { type: 'CANCEL_TASK', taskId: msg.taskId }).catch(() => {});
    }
    return;
  }

  if (msg.type === 'RUN_TURN') {
    if (await recoverReloadBinding()) sendReloadReadyHello();
    if (reloadScheduled || reloadBinding) {
      emitTaskErrorOnce(msg.taskId, 'RELOAD_BUSY', '扩展尚未完成重载，请勿重复发送', 'not_sent');
      return;
    }
    const { taskId, prompt, files, timeoutMs, chat, newThread } = msg;
    diagnose(taskId, 'worker_received');
    let contentDispatched = false;
    const taskConnection = socket;
    try {
      const targetUrl = resolveTargetThreadUrl(chat);
      const tab = await findMuseTab({ openIfMissing: true, targetUrl });
      const state = await tabState(await chrome.tabs.get(tab.id).catch(() => tab));
      diagnose(taskId, 'tab_selected', state);
      if (state.frozen) throw Object.assign(new Error('Muse 标签页被浏览器冻结；请将 muse.ai 加入不休眠的网站'), { code: 'TAB_FROZEN' });
      // Manifest document_start only covers navigation; an already-open tab may lack the MAIN shim.
      const keepalive = await ensurePageKeepalive(tab.id);
      diagnose(taskId, 'keepalive_ready', { ...state, shim: true, wakeAckSupported: keepalive.wakeAckSupported, wakeAckMode: keepalive.wakeAckMode });
      const ready = await bounded(sendToTabContent(tab.id, { type: 'BRIDGE_PING' }), 7000, 'CONTENT_PING_TIMEOUT');
      observeContentVersion(tab, ready?.ok ? ready : null);
      if (!ready?.ok) throw Object.assign(new Error('Muse 页面仍运行旧版扩展脚本，请刷新 Muse 页面'), { code: 'CONTENT_NOT_READY' });
      if (deliveredTaskIds.has(taskId) || socket !== taskConnection) return;
      startTurnTicker(taskId, tab.id, timeoutMs);
      try { await bounded(nativeFocus.begin(taskId, tab, taskConnection, timeoutMs), 7000, 'FOCUS_SETUP_TIMEOUT'); }
      catch { void nativeFocus.release(taskId, 'FOCUS_SETUP_TIMEOUT'); diagnose(taskId, 'native_focus_error', { code: 'FOCUS_SETUP_TIMEOUT' }); }
      if (!activeTurnTickers.has(taskId) || deliveredTaskIds.has(taskId) || socket !== taskConnection) return;
      const currentTab = await chrome.tabs.get(tab.id).catch(() => null);
      if (!currentTab || currentTab.url !== tab.url || !isMuseUrl(currentTab.url) || currentTab.discarded || currentTab.frozen) {
        emitTaskErrorOnce(taskId, 'CONTENT_NOT_READY', 'Muse 绑定标签页已变更或不可用', 'not_sent'); return;
      }
      if (!activeTurnTickers.has(taskId) || deliveredTaskIds.has(taskId) || socket !== taskConnection) return;
      contentDispatched = true;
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
        emitTaskErrorOnce(taskId, res?.code || 'TASK_ERROR', res?.error || 'Meta Muse 页面执行失败', res?.deliveryState);
        return;
      }
      void nativeFocus.rebind(tab.id, res.tabUrl || tab.url || null);
      activeTabInfo = {
        tabId: tab.id,
        url: res.tabUrl || tab.url || null,
        authState: res.authState || 'READY',
      };
      if (Array.isArray(res.approvals)) cachedApprovals = res.approvals;
      if (cachedApprovals.length) void nativeFocus.releaseAll('FOCUS_APPROVAL');
      const completedTab = res.lateMediaPending === true ? await chrome.tabs.get(tab.id).catch(() => null) : null;
      emitTaskDoneOnce(taskId, {
        deliveryState: res.deliveryState,
        lateMediaPending: res.lateMediaPending === true,
        text: res.text || '',
        attachments: Array.isArray(res.attachments) ? res.attachments : [],
        needsApproval: Boolean(res.needsApproval),
        approvals: cachedApprovals,
        tabUrl: activeTabInfo.url,
        authState: activeTabInfo.authState,
      }, completedTab);
    } catch (err) {
      diagnose(taskId, 'worker_error', { code: err?.code || 'EXTENSION_EXEC_ERROR' });
      emitTaskErrorOnce(taskId, err?.code || 'EXTENSION_EXEC_ERROR', String(err?.message || err), contentDispatched ? 'unknown' : 'not_sent');
    } finally {
      if (!lateMediaTasks.has(taskId)) void nativeFocus.release(taskId, 'FOCUS_FINISHED');
      stopTurnTicker(taskId);
    }
    return;
  }

  if (msg.type === 'RPC_REQUEST') {
    const { reqId, action, payload } = msg;
    if (action === 'POLL_LATE_MEDIA') {
      const connection = socket;
      const data = await pollLateMedia(payload);
      if (socket === connection) sendWs({type:'RPC_RESPONSE',reqId,ok:true,data});
      return;
    }
    if (action === 'RELOAD_EXTENSION') {
      await reloadBoundExtension(reqId);
      return;
    }
    if (reloadScheduled) {
      sendWs({ type: 'RPC_RESPONSE', reqId, ok: false, code: 'RELOAD_BUSY', error: '扩展正在重载' });
      return;
    }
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

      if (action === 'GET_MESSAGES' && tab.frozen) {
        sendWs({
          type: 'RPC_RESPONSE',
          reqId,
          ok: true,
          data: { frozen: true, messages: [], count: 0, threadUrl: tab.url || null },
        });
        return;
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
        if (cachedApprovals.length) void nativeFocus.releaseAll('FOCUS_APPROVAL');
        void nativeFocus.rebind(tab.id, res.tabUrl || tab.url || null);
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
    if (reloadBinding && !(await recoverReloadBinding())) lastError = '页面尚未恢复，请手动刷新原标签页';
    sendWs({
      type: 'HELLO',
      reloadReady,
      version: EXTENSION_VERSION,
      ...versionInfo(),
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
      stopAllTurnTickers();
      void nativeFocus.releaseAll('FOCUS_DISCONNECTED');
      lateMediaTasks.clear();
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
    nativeFocusEnabled, nativeFocus: nativeFocus.state(),
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'CONTENT_TURN_DIAGNOSTIC' && activeTurnTickers.get(msg.taskId)?.tabId === sender?.tab?.id) {
    diagnose(msg.taskId, msg.stage, { ...msg.fields, tabId: sender.tab.id });
    if (msg.stage === 'approval_wait') { activeTurnTickers.get(msg.taskId).focusResumeReady = false; void nativeFocus.release(msg.taskId, 'FOCUS_APPROVAL'); }
    if (msg.stage === 'approval_resumed' && sender.frameId === 0 && sender.tab.id === activeTabInfo.tabId && sender.tab.url === activeTabInfo.url) {
      activeTurnTickers.get(msg.taskId).focusResumeReady = true; void resumeFocusAfterApproval(msg.taskId);
    }
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type === 'CONTENT_TURN_DELIVERY' && msg.state === 'anchored' && activeTurnTickers.get(msg.taskId)?.tabId === sender?.tab?.id) {
    sendWs({ type: 'TURN_DELIVERY', taskId: msg.taskId, state: 'anchored' });
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type === 'CONTENT_TASK_DONE' && msg.taskId) {
    const tab = sender?.tab;
    const deliveryState = activeTurnTickers.get(msg.taskId)?.tabId === tab?.id && tab?.id != null ? msg.deliveryState : undefined;
    if (msg.lateMediaPending === true && (activeTurnTickers.get(msg.taskId)?.tabId !== tab?.id || tab?.id == null || sender.frameId !== 0)) {sendResponse({ok:false});return false;}
    if (tab?.id != null) {
      void nativeFocus.rebind(tab.id, msg.tabUrl || tab.url || activeTabInfo.url);
      activeTabInfo = {
        tabId: tab.id,
        url: msg.tabUrl || tab.url || activeTabInfo.url,
        authState: msg.authState || 'READY',
      };
    }
    if (Array.isArray(msg.approvals)) cachedApprovals = msg.approvals;
    if (cachedApprovals.length || msg.needsApproval) void nativeFocus.releaseAll('FOCUS_APPROVAL');
    if (msg.ok === false) {
      emitTaskErrorOnce(msg.taskId, msg.code || 'TASK_ERROR', msg.error || 'Meta Muse 页面执行失败', deliveryState);
    } else {
      emitTaskDoneOnce(msg.taskId, {
        deliveryState,
        lateMediaPending: msg.lateMediaPending === true,
        text: msg.text || '',
        attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
        needsApproval: Boolean(msg.needsApproval),
        approvals: cachedApprovals,
        tabUrl: activeTabInfo.url,
        authState: activeTabInfo.authState,
      }, sender.frameId === 0 ? tab : null);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'CONTENT_APPROVALS_UPDATE') {
    const tab = sender?.tab;
    if (tab?.id != null) {
      void nativeFocus.rebind(tab.id, msg.tabUrl || tab.url || activeTabInfo.url);
      activeTabInfo = {
        tabId: tab.id,
        url: msg.tabUrl || tab.url || activeTabInfo.url,
        authState: msg.authState || 'READY',
      };
    }
    cachedApprovals = Array.isArray(msg.approvals) ? msg.approvals : [];
    if (cachedApprovals.length) void nativeFocus.releaseAll('FOCUS_APPROVAL');
    else if (sender.frameId === 0 && tab?.id === activeTabInfo.tabId && tab?.url === activeTabInfo.url) {
      for (const [taskId, ticker] of activeTurnTickers) if (ticker.tabId === tab.id && ticker.focusResumeReady) void resumeFocusAfterApproval(taskId);
    }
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

  if (msg?.type === 'POPUP_NATIVE_FOCUS' && !sender?.tab && sender?.url === chrome.runtime.getURL('popup.html') && typeof msg.enabled === 'boolean') {
    setNativeFocusEnabled(msg.enabled).then(() => sendResponse({ ok: true, status: getPopupStatus() })).catch(() => sendResponse({ ok: false }));
    return true;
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
      const savedReload = (await chrome.storage.local.get(RELOAD_BINDING_KEY))[RELOAD_BINDING_KEY];
      if (savedReload?.tabId != null && savedReload.url && savedReload.instance) {
        reloadBinding = savedReload;
      }
    if (config.enabled) {
      await ensureAlarm(true);
      connectSocket();
    }
  })().finally(() => {
    bootPromise = null;
  });
  return bootPromise;
}

chrome.runtime.onSuspend?.addListener(() => { void nativeFocus.releaseAll('FOCUS_DISCONNECTED'); });
chrome.runtime.onInstalled.addListener(() => { boot(); });
chrome.runtime.onStartup.addListener(() => { boot(); });
boot();
