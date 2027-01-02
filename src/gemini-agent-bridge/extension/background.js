import { DEFAULT_BRIDGE_CONFIG } from './config.js';
import { MAX_TURN_IMAGE_BYTES, validateImageRequest, downloadGeneratedImage, diagnoseGeneratedImage } from './generated-image.js';

const STORAGE_KEY = 'qq_hub_gemini_agent_bridge_cfg';
const ALARM_NAME = 'gemini-agent-bridge-keepalive';
const WS_SUBPROTOCOL = 'gemini-agent-bridge';
const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000];
const STALE_THRESHOLD_MS = 60000;

let config = { ...DEFAULT_BRIDGE_CONFIG };
let socket = null;
let connected = false;
let lastError = null;
let lastDaemonSeenAt = 0;
let reconnectAttempt = 0;
let reconnectTimer = null;
let keepaliveTimer = null;
let bootPromise = null;
let activeTabInfo = { tabId: null, url: null, pageMode: 'unknown', authState: 'UNKNOWN' };
let boundTabLifecycle=null;
function rememberTabLifecycle(tab){
  if(!tab||!Number.isSafeInteger(tab.id)||tab.id!==activeTabInfo.tabId||tab.url!==activeTabInfo.url){boundTabLifecycle=null;return;}
  boundTabLifecycle={tabId:tab.id,url:tab.url,...(typeof tab.frozen==='boolean'?{tabFrozen:tab.frozen}:{}),...(typeof tab.discarded==='boolean'?{tabDiscarded:tab.discarded}:{})};
}
function tabLifecycleInfo(){
  const current=boundTabLifecycle;
  if(!current||current.tabId!==activeTabInfo.tabId||current.url!==activeTabInfo.url)return {tabId:null};
  return {tabId:current.tabId,...(typeof current.tabFrozen==='boolean'?{tabFrozen:current.tabFrozen}:{}),...(typeof current.tabDiscarded==='boolean'?{tabDiscarded:current.tabDiscarded}:{})};
}
let cachedApprovals = [];
let contentVersion = null;
let imageDiagnosisBusy = false;
const usedImageDiagnosisNonces = new Set();
const extensionVersion = chrome.runtime.getManifest().version;
// Only lifecycle transitions for the already-bound tab; never log URL/title or polling ticks.
chrome.tabs.onUpdated?.addListener((id, change, tab) => {
  if (id !== activeTabInfo.tabId) return;
  if(tab?.url!==undefined&&tab.url!==activeTabInfo.url)boundTabLifecycle=null;
  else if(tab?.url===activeTabInfo.url)rememberTabLifecycle(tab);
  else if(boundTabLifecycle?.tabId===id){if(typeof change.frozen==='boolean')boundTabLifecycle.tabFrozen=change.frozen;if(typeof change.discarded==='boolean')boundTabLifecycle.tabDiscarded=change.discarded;}
  const state = { type: 'BRIDGE_DIAGNOSTIC', stage: 'tab_lifecycle', tabId: id };
  for (const key of ['frozen', 'discarded']) if (typeof change[key] === 'boolean') state[key] = change[key];
  if ('frozen' in state || 'discarded' in state) sendWs(state);
});
chrome.tabs.onRemoved?.addListener(id=>{if(id===activeTabInfo.tabId)boundTabLifecycle=null;});
chrome.tabs.onActivated?.addListener(({ tabId }) => {
  if (tabId === activeTabInfo.tabId) sendWs({ type: 'BRIDGE_DIAGNOSTIC', stage: 'tab_lifecycle', tabId, active: true });
});
let reloadScheduled = false;
let reloadAcked = false;
let reloadBinding = null;
let preferredReloadTab = null;
let reloadReady = false;
let reloadRecoveryInProgress = false;
let lastReloadRecoveryReport = null;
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
  const busyReason=()=>(activeTurnTickers.size || imageDiagnosisBusy)?'RELOAD_ACTIVE_TURN':cachedApprovals.length?'RELOAD_APPROVAL':null;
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
  const tabReason=(tab,url,id)=>!tab||tab.id!==id||tab.url!==url||!(isAgentUrl(tab.url||'')||isAppUrl(tab.url||''))?'RELOAD_BOUND_CHANGED':tab.discarded?'RELOAD_TAB_DISCARDED':tab.frozen?'RELOAD_TAB_FROZEN':tab.status!=='complete'?'RELOAD_TAB_LOADING':null;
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
  if (!reloadBinding || reloadScheduled || reloadRecoveryInProgress) return false;
  const binding = reloadBinding, recoverySocket = socket;
  reloadRecoveryInProgress = true;
  const report = (reasonCode) => {
    if (lastReloadRecoveryReport?.binding !== binding) lastReloadRecoveryReport = { binding, reasons: new Set() };
    if (lastReloadRecoveryReport.reasons.has(reasonCode)) return;
    lastReloadRecoveryReport.reasons.add(reasonCode);
    try { sendWs({ type: 'BRIDGE_DIAGNOSTIC', stage: 'reload_recovery', reasonCode }); } catch {}
  };
  const idle = () => socket === recoverySocket && connected && reloadBinding === binding && !reloadScheduled && !activeTurnTickers.size && !cachedApprovals.length && !imageDiagnosisBusy;
  const bound = tab => tab?.id === binding.tabId && tab.url === binding.url &&
    (isAgentUrl(tab.url || '') || isAppUrl(tab.url || '')) && tab.status === 'complete' && !tab.discarded && !tab.frozen;
  const current = async () => idle() && bound(await chrome.tabs.get(binding.tabId)) && idle();
  const limited = async (operation, ms) => {
    let timer;
    try {
      return await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('recovery timeout'), { code: 'RELOAD_CHECK_TIMEOUT' })), ms);
      })]);
    } finally { clearTimeout(timer); }
  };
  const check = documentId => limited(chrome.tabs.sendMessage(binding.tabId, { type: 'CHECK_RELOAD' },
    documentId ? { documentId } : { frameId: 0 }), 2000);
  try {
    if (!Number.isSafeInteger(binding.tabId) || binding.tabId < 0 || typeof binding.instance !== 'string' ||
      !binding.instance || binding.instance.length > 128 || !(isAgentUrl(binding.url) || isAppUrl(binding.url))) {
      report('RELOAD_BOUND_CHANGED'); return false;
    }
    const tab = await chrome.tabs.get(binding.tabId);
    if (tab?.frozen || tab?.discarded) { report(tab.discarded ? 'RELOAD_TAB_DISCARDED' : 'RELOAD_TAB_FROZEN'); return false; }
    if (!bound(tab) || !idle()) { report('RELOAD_BOUND_CHANGED'); return false; }
    let result;
    try { result = await check(); }
    catch (err) {
      // A missing receiver proves the old content context disappeared. A
      // closed message port, timeout, or an old receiver is NOT that proof.
      if (!/Receiving end does not exist/i.test(String(err?.message || err))) throw err;
      report('RELOAD_RECEIVER_MISSING');
      const expiry = binding.expires;
      if (!Number.isSafeInteger(expiry) || expiry <= Date.now() || expiry > Date.now() + 60000) {
        report('RELOAD_RECOVERY_EXPIRED'); return false;
      }
      if (binding.recoveryInjectionAttempted) { report('RELOAD_RECOVERY_ALREADY_ATTEMPTED'); return false; }
      if (!await current()) { report('RELOAD_BOUND_CHANGED'); return false; }

      // Consume the one authorized attempt in storage before touching the
      // document. A worker restart or an injection timeout cannot repeat it.
      const stored = (await chrome.storage.local.get(RELOAD_BINDING_KEY))[RELOAD_BINDING_KEY];
      if (!stored || stored.tabId !== binding.tabId || stored.url !== binding.url ||
        stored.instance !== binding.instance || stored.expires !== expiry || stored.recoveryInjectionAttempted ||
        !idle() || !await current() || Date.now() >= expiry) {
        report('RELOAD_BINDING_RECOVERY'); return false;
      }
      binding.recoveryInjectionAttempted = true;
      await chrome.storage.local.set({ [RELOAD_BINDING_KEY]: { tabId: binding.tabId, url: binding.url,
        instance: binding.instance, expires: expiry, recoveryInjectionAttempted: true } });
      const canInject = async () => Date.now() < expiry && await current() && Date.now() < expiry;
      const execute = spec => limited(chrome.scripting.executeScript(spec), Math.max(1, Math.min(2000, expiry - Date.now())));
      if (!await canInject()) { report('RELOAD_BOUND_CHANGED'); return false; }
      // Obtain an exact top-level document ID using a URL equality check only;
      // target both existing packaged scripts to THAT document, not a new tab
      // or a same-origin page that subsequently replaces the original.
      const probe = await execute({target:{tabId:binding.tabId,frameIds:[0]},
        func: expected => window.top === window && location.href === expected, args:[binding.url]});
      const doc = probe?.length === 1 && probe[0].frameId === 0 && probe[0].result === true &&
        typeof probe[0].documentId === 'string' && probe[0].documentId;
      if (!doc || !await canInject()) { report('RELOAD_BOUND_CHANGED'); return false; }
      const target = {tabId:binding.tabId,documentIds:[doc]};
      const sameDocument = records => records?.length === 1 && records[0].frameId === 0 && records[0].documentId === doc;
      const main = await execute({ target, world:'MAIN', files:['page-keepalive.js'] });
      if (!sameDocument(main) || !await canInject()) { report('RELOAD_BOUND_CHANGED'); return false; }
      const isolated = await execute({ target, files:['content-agent.js'] });
      if (!sameDocument(isolated) || !await canInject()) { report('RELOAD_BOUND_CHANGED'); return false; }
      report('RELOAD_RECOVERY_INJECTED');
      result = await check(doc);
    }
    if (!result?.ok || result.protocol !== 1 || result.url !== binding.url || typeof result.instance !== 'string' ||
      !result.instance || result.instance === binding.instance || result.contentVersion !== extensionVersion) {
      report('RELOAD_CONTENT_UNKNOWN'); return false;
    }
    if (result.busy !== false || result.draft !== false || result.ready !== true) {
      report(result.busy === true ? 'RELOAD_ACTIVE_TURN' : result.draft === true ? 'RELOAD_DRAFT' : 'RELOAD_CONTENT_NOT_READY');
      return false;
    }
    if (!await current()) { report('RELOAD_BOUND_CHANGED'); return false; }
    await chrome.storage.local.remove(RELOAD_BINDING_KEY);
    if (!idle()) return false;
    preferredReloadTab = binding;
    reloadBinding = null;
    reloadReady = true;
    contentVersion = result.contentVersion;
    activeTabInfo = { ...activeTabInfo, tabId: tab.id, url: tab.url, authState: 'READY' };
    rememberTabLifecycle(tab);
    lastError = null;
    report('RELOAD_RECOVERY_READY');
    return true;
  } catch (err) {
    report(err?.code === 'RELOAD_CHECK_TIMEOUT' ? 'RELOAD_CHECK_TIMEOUT' : 'RELOAD_RECOVERY_FAILED');
    lastError = '页面脚本未恢复，请手动刷新原标签页';
    return false;
  } finally { reloadRecoveryInProgress = false; }
}

function sendReloadReadyHello() {
  sendWs({ type: 'HELLO', version: extensionVersion, contentVersion, ...tabLifecycleInfo(), reloadReady: true,
    tabUrl: activeTabInfo.url, authState: activeTabInfo.authState, approvals: cachedApprovals,
      pageMode: activeTabInfo.pageMode,
  });
}
const deliveredTaskIds = new Set();
const activeTurnTickers = new Map(); // taskId -> { interval, safety }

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
  const interval = setInterval(() => {
    chrome.tabs.sendMessage(tabId, { type: 'TURN_TICK', taskId }).catch(() => {});
  }, 350);
  const safety = setTimeout(() => stopTurnTicker(taskId), (Number(timeoutMs) || 240000) + 15000);
  activeTurnTickers.set(taskId, { interval, safety, tabId, imageBytes: 0, imageCount: 0, imageInFlight: false });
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

function isAgentUrl(url) {
  try {
    const u = new URL(url);
    return u.origin === 'https://gemini.google.com' && /^\/(?:u\/\d+\/)?agent(?:\/|$)/i.test(u.pathname);
  } catch {
    return false;
  }
}

function isAppUrl(url) {
  try {
    const u = new URL(url);
    return u.origin === 'https://gemini.google.com' && /^\/(?:u\/\d+\/)?app(?:\/|$)/i.test(u.pathname);
  } catch {
    return false;
  }
}

function pageModeOf(url) {
  if (isAgentUrl(url)) return 'agent';
  if (isAppUrl(url)) return 'app';
  return 'unknown';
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
    const res = await chrome.storage.local.get(STORAGE_KEY);
    const saved = res?.[STORAGE_KEY] || {};
    const wsUrl = sanitizeWsUrl(saved.wsUrl) || sanitizeWsUrl(base.wsUrl) || 'ws://127.0.0.1:8765/ws';
    const token = typeof saved.token === 'string' && saved.token.trim() ? saved.token.trim() : base.token;
    const enabled = typeof saved.enabled === 'boolean' ? saved.enabled : base.enabled;
    const preferMode = saved.preferMode === 'app' ? 'app' : base.preferMode || 'agent';
    config = { enabled, wsUrl, token, preferMode };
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
    preferMode: next.preferMode === 'app' ? 'app' : 'agent',
  };
  await chrome.storage.local.set({ [STORAGE_KEY]: config });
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
  // Chrome/Edge MV3 resets the 30s service-worker idle timer on active WS traffic.
  keepaliveTimer = setInterval(() => {
    if (!connected || !socket || socket.readyState !== WebSocket.OPEN) return;
    sendWs({
      type: 'STATUS',
      version: extensionVersion, contentVersion, ...tabLifecycleInfo(),
      ts: Date.now(),
      tabUrl: activeTabInfo.url,
      pageMode: activeTabInfo.pageMode,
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

function emitTaskErrorOnce(taskId, code, error, deliveryState) {
  stopTurnTicker(taskId);
  if (!taskId || deliveredTaskIds.has(taskId)) return;
  deliveredTaskIds.add(taskId);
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

async function findGeminiTab({ openIfMissing = false, observeOnly = false } = {}) {
  if(observeOnly&&Number.isSafeInteger(activeTabInfo.tabId)){
    const current=await chrome.tabs.get(activeTabInfo.tabId).catch(()=>null);
    if(current&&current.url===activeTabInfo.url&&(isAgentUrl(current.url)||isAppUrl(current.url))){rememberTabLifecycle(current);return current;}
    boundTabLifecycle=null;contentVersion=null;
    activeTabInfo={tabId:null,url:null,pageMode:'unknown',authState:'UNKNOWN'};
  }
  if (reloadBinding) {
    const tab = await chrome.tabs.get(reloadBinding.tabId).catch(() => null);
    if (!tab || tab.url !== reloadBinding.url || !(isAgentUrl(tab.url || '') || isAppUrl(tab.url || '')) || (!observeOnly&&(tab.discarded||tab.frozen))) {
      lastError = '原桥接标签页不可用；请手动刷新并重新连接';
      return null;
    }
    activeTabInfo = { ...activeTabInfo, tabId: tab.id, url: tab.url };
    rememberTabLifecycle(tab);return tab;
  }
  if (preferredReloadTab) {
    const tab = await chrome.tabs.get(preferredReloadTab.tabId).catch(() => null);
    if (tab && tab.url === preferredReloadTab.url && (isAgentUrl(tab.url || '') || isAppUrl(tab.url || '')) && (observeOnly||(!tab.discarded&&!tab.frozen))) {
      activeTabInfo = { ...activeTabInfo, tabId: tab.id, url: tab.url };
      rememberTabLifecycle(tab);return tab;
    }
    preferredReloadTab = null;
  }
  const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
  const agentTabs = tabs.filter((t) => typeof t.id === 'number' && isAgentUrl(t.url || ''));
  const appTabs = tabs.filter((t) => typeof t.id === 'number' && isAppUrl(t.url || ''));

  const pickBest = async (list) => {
    for (const tab of list) {
      try {
        const win = await chrome.windows.get(tab.windowId);
        if (tab.active && win.state !== 'minimized') return tab;
      } catch {}
    }
    return list[0] || null;
  };

  let chosen = null;
  if (config.preferMode === 'app') {
    chosen = (await pickBest(appTabs)) || (await pickBest(agentTabs));
  } else {
    chosen = (await pickBest(agentTabs)) || (await pickBest(appTabs));
  }

  if (chosen) {
    if(!observeOnly)await chrome.tabs.update(chosen.id, { autoDiscardable: false }).catch(() => {});
    if (!observeOnly && chosen.discarded) {
      await chrome.tabs.reload(chosen.id).catch(() => {});
      await waitTabComplete(chosen.id, 20000);
      chosen = await chrome.tabs.get(chosen.id).catch(() => chosen);
    }
    const bindingChanged=activeTabInfo.tabId!==chosen.id||activeTabInfo.url!==chosen.url;
    if(bindingChanged)contentVersion=null;
    activeTabInfo = {
      ...activeTabInfo,
      ...(bindingChanged?{authState:'UNKNOWN'}:{}),
      tabId: chosen.id,
      url: chosen.url || null,
      pageMode: pageModeOf(chosen.url || ''),
    };
    rememberTabLifecycle(chosen);return chosen;
  }

  if (!openIfMissing || observeOnly) return null;

  const targetUrl = config.preferMode === 'app' ? 'https://gemini.google.com/app' : 'https://gemini.google.com/agent';
  const created = await chrome.tabs.create({ url: targetUrl, active: false });
  if (typeof created.id !== 'number') throw new Error('无法创建 Gemini 标签页');
  await chrome.tabs.update(created.id, { autoDiscardable: false }).catch(() => {});
  await waitTabComplete(created.id, 20000);
  const fresh = await chrome.tabs.get(created.id);
  activeTabInfo = {
    ...activeTabInfo,
    tabId: fresh.id,
    url: fresh.url || targetUrl,
    pageMode: pageModeOf(fresh.url || targetUrl),
  };
  rememberTabLifecycle(fresh);return fresh;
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
    chrome.tabs.get(tabId).then((t) => {
      if (t?.status === 'complete') finish();
    }).catch(finish);
  });
}

async function sendToTabContent(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const msg = String(err?.message || err);
    if (!/Receiving end does not exist|Could not establish connection/i.test(msg)) {
      throw err;
    }
    // Recover content script after extension reload without refreshing the user's open tab
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['page-keepalive.js'] });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content-agent.js'],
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
  let tab;try{tab=await findGeminiTab({openIfMissing:false,observeOnly:true});}catch{boundTabLifecycle=null;contentVersion=null;return;}
  if(!tab){contentVersion=null;boundTabLifecycle=null;activeTabInfo={tabId:null,url:null,pageMode:'unknown',authState:'UNKNOWN'};cachedApprovals=[];return;}
  if(tab.frozen||tab.discarded||tab.status!=='complete')return;
  let timer;
  try{
    const selectedId=tab.id,selectedUrl=tab.url;
    const res=await Promise.race([chrome.tabs.sendMessage(selectedId,{type:'GET_STATUS'},{frameId:0}),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),2000);})]);
    if(activeTabInfo.tabId!==selectedId||activeTabInfo.url!==selectedUrl)return;
    if(res?.ok&&(!res.tabUrl||res.tabUrl===selectedUrl)){
      contentVersion=res.contentVersion||null;activeTabInfo={tabId:selectedId,url:selectedUrl,pageMode:res.pageMode||pageModeOf(selectedUrl||''),authState:res.authState||'UNKNOWN'};
      if(Array.isArray(res.approvals))cachedApprovals=res.approvals;
    }else contentVersion=null;
  }catch{if(activeTabInfo.tabId===tab.id&&activeTabInfo.url===tab.url)contentVersion=null;}
  finally{clearTimeout(timer);}
}

async function diagnoseBoundGeneratedImage(payload) {
  const fail = (code,stage='selection') => ({code,stage});
  const nonce = payload?.nonce;
  if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce) || usedImageDiagnosisNonces.has(nonce) || usedImageDiagnosisNonces.size >= 64) return fail('DIAG_STALE');
  if (imageDiagnosisBusy || reloadScheduled || reloadBinding || activeTurnTickers.size || cachedApprovals.length) return fail('DIAG_BUSY');
  usedImageDiagnosisNonces.add(nonce);
  const tabId = activeTabInfo.tabId, page = activeTabInfo.url, boundSocket = socket;
  if (tabId == null || !page || !(isAgentUrl(page) || isAppUrl(page)) || activeTabInfo.authState !== 'READY' || contentVersion !== extensionVersion) return fail('DIAG_NOT_READY');
  imageDiagnosisBusy = true;
  const current = async () => {
    const tab = await chrome.tabs.get(tabId);
    return socket === boundSocket && connected && !reloadScheduled && !activeTurnTickers.size && !cachedApprovals.length && activeTabInfo.tabId === tabId && activeTabInfo.url === page && tab.url === page && tab.status === 'complete' && !tab.frozen && !tab.discarded;
  };
  try {
    if (!await current()) return fail('DIAG_STALE');
    const selected = await chrome.tabs.sendMessage(tabId,{type:'DIAGNOSE_GENERATED_IMAGE_SOURCE',nonce,expectedUrl:page},{frameId:0});
    if (!selected?.ok) return fail(['DIAG_BUSY','DIAG_NOT_READY','DIAG_NO_IMAGE','DIAG_AMBIGUOUS','DIAG_STALE'].includes(selected?.code) ? selected.code : 'DIAG_STALE');
    if (selected.nonce !== nonce || typeof selected.instance !== 'string' || selected.contentVersion !== extensionVersion) return fail('DIAG_STALE');
    const request = validateImageRequest({source:selected.source,limit:MAX_TURN_IMAGE_BYTES},{tab:{id:tabId},frameId:0,url:page},{tabId});
    if (!request) return fail('SCOPE');
    if (!await current()) return fail('DIAG_STALE');
    const verified = await chrome.tabs.sendMessage(tabId,{type:'DIAGNOSE_GENERATED_IMAGE_VERIFY',nonce,expectedUrl:page,instance:selected.instance},{frameId:0});
    if (!verified?.ok || verified.nonce !== nonce || verified.instance !== selected.instance || !await current()) return fail('DIAG_STALE');
    if (!await chrome.permissions.contains({origins:['https://lh3.google.com/*']})) return fail('PERMISSION','permission');
    if (!await current()) return fail('DIAG_STALE');
    const result = await diagnoseGeneratedImage(request,fetch,{chromeApi:chrome,valid:current});
    return await current() ? result : fail('DIAG_STALE');
  } catch { return fail('FETCH_TRANSPORT'); }
  finally { imageDiagnosisBusy = false; }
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
      version: extensionVersion, contentVersion, ...tabLifecycleInfo(),
      ts: Date.now(),
      tabUrl: activeTabInfo.url,
      pageMode: activeTabInfo.pageMode,
      authState: activeTabInfo.authState,
      approvals: cachedApprovals,
    });
    return;
  }

  if (msg.type === 'CANCEL_TASK') {
    stopTurnTicker(msg.taskId);
    if (activeTabInfo.tabId != null) {
      sendToTabContent(activeTabInfo.tabId, { type: 'CANCEL_TASK', taskId: msg.taskId }).catch(() => {});
    }
    return;
  }

  if (msg.type === 'RUN_TURN') {
    if (await recoverReloadBinding()) sendReloadReadyHello();
    if (reloadScheduled || reloadBinding) {
      emitTaskErrorOnce(msg.taskId, 'RELOAD_BUSY', '扩展尚未完成重载，请勿重复发送', 'not_sent');
      return;
    }
    const { taskId, prompt, files, timeoutMs } = msg;
    const startedAt = Date.now();
    const diagnose = (stage, fields = {}) => sendWs({ type: 'TURN_DIAGNOSTIC', taskId, stage, elapsedMs: Date.now() - startedAt, ...fields });
    diagnose('worker_received', { version: chrome.runtime.getManifest().version });
    let contentDispatched = false;
    try {
      const tab = await findGeminiTab({ openIfMissing: true });
      diagnose('tab_selected', { tabId: tab.id, active: Boolean(tab.active), frozen: Boolean(tab.frozen), discarded: Boolean(tab.discarded) });
      if (tab.frozen) throw Object.assign(new Error('Gemini page frozen'), { code: 'TAB_FROZEN' });
      if (deliveredTaskIds.has(taskId)) return;
      startTurnTicker(taskId, tab.id, timeoutMs);
      contentDispatched = true;
      diagnose('content_dispatched');
      const res = await sendToTabContent(tab.id, {
        type: 'RUN_TURN',
        taskId,
        prompt,
        files: Array.isArray(files) ? files : [],
        timeoutMs: Number(timeoutMs) || 240000,
      });
      if (!res || res.ok === false) {
        emitTaskErrorOnce(taskId, res?.code || 'TASK_ERROR', res?.error || 'Gemini Agent 页面执行失败', res?.deliveryState);
        return;
      }
      activeTabInfo = {
        tabId: tab.id,
        url: res.tabUrl || tab.url || null,
        pageMode: res.pageMode || pageModeOf(tab.url || ''),
        authState: res.authState || 'READY',
      };
      if (Array.isArray(res.approvals)) cachedApprovals = res.approvals;
      emitTaskDoneOnce(taskId, {
        deliveryState: res.deliveryState,
        text: res.text || '',
        attachments: Array.isArray(res.attachments) ? res.attachments : [],
        imageCapture: res.imageCapture,
        needsApproval: Boolean(res.needsApproval),
        approvals: cachedApprovals,
        tabUrl: activeTabInfo.url,
        pageMode: activeTabInfo.pageMode,
      });
    } catch (err) {
      diagnose('worker_error', { code: err?.code || 'EXTENSION_EXEC_ERROR' });
      emitTaskErrorOnce(taskId, err?.code || 'EXTENSION_EXEC_ERROR', String(err?.message || err), contentDispatched ? 'unknown' : 'not_sent');
    } finally {
      stopTurnTicker(taskId);
    }
    return;
  }

  if (msg.type === 'RPC_REQUEST') {
    const { reqId, action, payload } = msg;
    if (action === 'DIAGNOSE_GENERATED_IMAGE') {
      const data = await diagnoseBoundGeneratedImage(payload);
      sendWs({type:'RPC_RESPONSE',reqId,ok:true,data});
      return;
    }
    if (action === 'RELOAD_EXTENSION') {
      await reloadBoundExtension(reqId);
      return;
    }
    if (reloadScheduled || reloadBinding || reloadRecoveryInProgress) {
      sendWs({ type: 'RPC_RESPONSE', reqId, ok: false, code: 'RELOAD_BUSY', error: '扩展正在重载' });
      return;
    }
    try {
      const openIfMissing = action === 'DUMP_DOM';
      const tab = await findGeminiTab({ openIfMissing });
      if (!tab) {
        if (action === 'GET_APPROVALS') {
          sendWs({ type: 'RPC_RESPONSE', reqId, ok: true, data: { approvals: [], tabUrl: null, pageMode: 'unknown', authState: 'UNKNOWN' } });
          return;
        }
        if (action === 'GET_MESSAGES') {
          sendWs({ type: 'RPC_RESPONSE', reqId, ok: true, data: { messages: [], tabUrl: null } });
          return;
        }
        throw new Error('未找到打开的 Gemini 标签页 (https://gemini.google.com/agent)');
      }

      if (action === 'GET_MESSAGES' && tab.frozen) {
        sendWs({
          type: 'RPC_RESPONSE',
          reqId,
          ok: true,
          data: { frozen: true, messages: [], tabUrl: tab.url || null, pageMode: pageModeOf(tab.url || '') },
        });
        return;
      }

      const res = await sendToTabContent(tab.id, { type: action, ...(payload || {}) });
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
          pageMode: res.pageMode || pageModeOf(tab.url || ''),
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
      version: extensionVersion, contentVersion, ...tabLifecycleInfo(),
      tabUrl: activeTabInfo.url,
      pageMode: activeTabInfo.pageMode,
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
  if (msg?.type === 'READ_GENERATED_IMAGE') {
    const task = activeTurnTickers.get(msg.taskId);
    const request = validateImageRequest(msg, sender, task);
    if (!request) {
      if (task && task.tabId === sender?.tab?.id) sendWs({ type: 'TURN_DIAGNOSTIC', taskId: msg.taskId, stage: 'image_fetch', code: 'SCOPE' });
      sendResponse({ ok: false, code: 'scope' }); return false;
    }
    if (task.imageInFlight || task.imageCount >= 4 || task.imageBytes >= MAX_TURN_IMAGE_BYTES - 64) {
      sendResponse({ ok: false, code: 'limit' }); return false;
    }
    task.imageInFlight = true;
    request.limit = Math.min(request.limit, MAX_TURN_IMAGE_BYTES - task.imageBytes);
    (async () => {
      if (!await chrome.permissions.contains({ origins: ['https://lh3.google.com/*'] })) {
        sendWs({ type: 'TURN_DIAGNOSTIC', taskId: msg.taskId, stage: 'image_fetch', code: 'PERMISSION' });
        return { ok: false, code: 'permission' };
      }
      const boundSocket=socket, boundUrl=sender.url || sender.tab.url;
      const current = async()=>{
        if(activeTurnTickers.get(msg.taskId)!==task || socket!==boundSocket || !connected || reloadScheduled)return false;
        const tab=await chrome.tabs.get(task.tabId);
        return tab.url===boundUrl && tab.status==='complete' && !tab.frozen && !tab.discarded;
      };
      const result = await downloadGeneratedImage(request,fetch,{chromeApi:chrome,valid:current});
      if (!await current()) return { ok: false, code: 'cancelled' };
      if (result.ok) { task.imageBytes += result.bytes; task.imageCount++; }
      sendWs({ type: 'TURN_DIAGNOSTIC', taskId: msg.taskId, stage: 'image_fetch', code: result.ok ? (result.redirected ? 'FETCH_REDIRECT_OK' : 'OK') : result.reason || String(result.code || 'fetch').toUpperCase(), ...(result.redirected?{redirected:true}:{}), ...(Number.isInteger(result.redirectStatus)?{redirectStatus:result.redirectStatus}:{}), ...(Number.isInteger(result.targetStatus)?{targetStatus:result.targetStatus}:{}) });
      return result;
    })().then(sendResponse).catch(() => { sendWs({ type: 'TURN_DIAGNOSTIC', taskId: msg.taskId, stage: 'image_fetch', code: 'FETCH_TRANSPORT' }); sendResponse({ ok: false, code: 'fetch' }); }).finally(() => { task.imageInFlight = false; });
    return true;
  }
  if (msg?.type === 'CONTENT_TURN_DIAGNOSTIC' && activeTurnTickers.get(msg.taskId)?.tabId === sender?.tab?.id && sender?.tab?.id != null) {
    // Daemon applies an exact allowlist; never include DOM, text, URLs or arbitrary payloads.
    sendWs({ ...msg, type: 'TURN_DIAGNOSTIC' });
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
    if (tab?.id != null) {
      activeTabInfo = {
        tabId: tab.id,
        url: msg.tabUrl || tab.url || activeTabInfo.url,
        pageMode: msg.pageMode || pageModeOf(tab.url || ''),
        authState: msg.authState || 'READY',
      };
    }
    if (Array.isArray(msg.approvals)) cachedApprovals = msg.approvals;
    if (msg.ok === false) {
      emitTaskErrorOnce(msg.taskId, msg.code || 'TASK_ERROR', msg.error || 'Gemini Agent 页面执行失败', deliveryState);
    } else {
      emitTaskDoneOnce(msg.taskId, {
        deliveryState,
        text: msg.text || '',
        attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
        imageCapture: msg.imageCapture,
        needsApproval: Boolean(msg.needsApproval),
        approvals: cachedApprovals,
        tabUrl: activeTabInfo.url,
        pageMode: activeTabInfo.pageMode,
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
        pageMode: msg.pageMode || pageModeOf(tab.url || ''),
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
        pageMode: activeTabInfo.pageMode,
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

  if (msg?.type === 'POPUP_OPEN_AGENT') {
    findGeminiTab({ openIfMissing: true })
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

chrome.runtime.onInstalled.addListener(() => { boot(); });
chrome.runtime.onStartup.addListener(() => { boot(); });
boot();
