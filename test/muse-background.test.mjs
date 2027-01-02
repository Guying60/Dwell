import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createNativeFocus } from '../src/muse-agent-bridge/extension/native-focus.js';
import { formatTurnDiagnostic } from '../src/muse-agent-bridge/daemon.mjs';

const source = await readFile(new URL('../src/muse-agent-bridge/extension/background.js', import.meta.url), 'utf8');
const pageScript = await readFile(new URL('../src/muse-agent-bridge/extension/page-keepalive.js', import.meta.url), 'utf8');
const { version } = JSON.parse(await readFile(new URL('../src/muse-agent-bridge/extension/manifest.json', import.meta.url)));
const worker = source.slice(source.indexOf('const STORAGE_KEY'), source.indexOf('chrome.runtime.onMessage.addListener'));
const taskId = 'turn_test_01234567';

function fixture({ frozen = false, missingContent = false, oldContent = false, useNativeFocus = false, late = false } = {}) {
  const calls = [], messages = [], focusCalls = [];
  const tab = { id: 7, windowId: 1, url: 'https://muse.ai/', active: false, discarded: false, frozen };
  let tick, tickResolve;
  const sandbox = {
    URL, setTimeout, clearTimeout, Date, createNativeFocus,
    setInterval(fn) { tick = fn; return 1; }, clearInterval() {},
    DEFAULT_BRIDGE_CONFIG: useNativeFocus ? {enabled:true} : {}, WebSocket: { OPEN: 1 },
    mockSocket: { readyState: 1, send(s) { messages.push(JSON.parse(s)); } },
    chrome: {
      tabs: {
        query: async () => [tab], get: async () => tab, update: async () => tab,
        sendMessage: async (_, msg) => {
          calls.push(msg.type);
          if (missingContent && msg.type === 'BRIDGE_PING') {
            missingContent = false;
            throw new Error('Receiving end does not exist');
          }
          if (msg.type === 'BRIDGE_PING' && oldContent) return undefined;
          if (msg.type === 'TURN_TICK') return new Promise(r => { tickResolve = r; });
          return { ok: true, text: '', ...(late&&msg.type==='RUN_TURN'?{lateMediaPending:true,tabUrl:tab.url}: {}) };
        },
      },
      windows: { get: async () => ({ state: 'normal' }) },
      ...(useNativeFocus ? {debugger:{getTargets:async()=>[{tabId:7,type:'page',attached:false}],attach:async()=>focusCalls.push('attach'),sendCommand:async(t,m,a)=>{assert.equal(t.tabId,7);assert.equal(m,'Emulation.setFocusEmulationEnabled');focusCalls.push(a.enabled?'on':'off');},detach:async()=>focusCalls.push('detach')}} : {}),
      scripting: { executeScript: async args => {
        calls.push(args.files?.[0] || `probe:${args.world}`);
        return [{ result: true }];
      } },
    },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(`${worker}\nsocket = mockSocket;`, context);
  const run = () => vm.runInContext(`handleDaemonMessage(${JSON.stringify(JSON.stringify({ type: 'RUN_TURN', taskId, prompt: 'fixture', timeoutMs: 30000 }))})`, context);
  return { calls, messages, focusCalls, run, context, tick: () => tick(), ack: () => tickResolve({ ok: true }) };
}

test('existing hidden Muse tab receives MAIN shim & readiness probe before exactly one submission', async () => {
  const f = fixture({ missingContent: true });
  await f.run();
  assert.deepEqual(f.calls, ['page-keepalive.js', 'probe:MAIN', 'BRIDGE_PING', 'page-keepalive.js', 'probe:MAIN', 'content-muse.js', 'BRIDGE_PING', 'RUN_TURN']);
  assert.ok(f.messages.some(m => m.stage === 'keepalive_ready' && m.active === false));
  assert.equal(f.messages.filter(m => m.type === 'TASK_DONE').length, 1);
});

test('actual worker dispatch uses exactly one owned focus session before submit and releases after PASS or late cancellation',async()=>{
  const f=fixture({useNativeFocus:true});await f.run();await vm.runInContext("nativeFocus.releaseAll('FOCUS_FINISHED')",f.context);
  assert.deepEqual(f.focusCalls,['attach','on','off','detach']);assert.equal(f.calls.filter(c=>c==='RUN_TURN').length,1);
  const late=fixture({useNativeFocus:true,late:true});await late.run();
  assert.deepEqual(late.focusCalls,['attach','on']);assert.ok(late.messages.some(m=>m.type==='TASK_DONE'&&m.lateMediaPending));
  await late.context.handleDaemonMessage(JSON.stringify({type:'CANCEL_LATE_MEDIA',taskId}));await vm.runInContext("nativeFocus.releaseAll('FOCUS_FINISHED')",late.context);
  assert.deepEqual(late.focusCalls,['attach','on','off','detach']);assert.equal(late.calls.filter(c=>c==='RUN_TURN').length,1);assert.ok(late.calls.includes('CANCEL_LATE_MEDIA'));
});

test('worker keepalive readiness reports exact ACK support and preserves legacy fallback',async()=>{
  for(const wakeAckSupported of [false,true]){
    const f=fixture();
    f.context.chrome.scripting.executeScript=async args=>{
      f.calls.push(args.files?.[0]||`probe:${args.world}`);
      return [{result:args.func?{ready:true,wakeAckSupported}:true}];
    };
    await f.run();
    assert.ok(f.messages.some(m=>m.stage==='keepalive_ready'&&m.wakeAckSupported===wakeAckSupported));
    assert.equal(f.messages.filter(m=>m.type==='TASK_DONE').length,1);
  }
});

test('frozen or incompatible existing tab fails before submission', async () => {
  const frozen = fixture({ frozen: true });
  await frozen.run();
  assert.deepEqual(frozen.calls, []);
  assert.ok(frozen.messages.some(m => m.type === 'TASK_ERROR' && m.code === 'TAB_FROZEN'));
  const stale = fixture({ oldContent: true });
  await stale.run();
  assert.ok(!stale.calls.includes('RUN_TURN'));
  assert.ok(stale.messages.some(m => m.type === 'TASK_ERROR' && m.code === 'CONTENT_NOT_READY'));
});

test('a partial or unrecognized MAIN script cannot authorize a send', async () => {
  for (const installed of [true, 'unknown']) {
    const f = fixture();
    const page = vm.createContext({
      __QQ_HUB_PAGE_KEEPALIVE_LOADED__: installed, document: {},
      window: { requestAnimationFrame: function qqHubRaf() {}, cancelAnimationFrame: function qqHubCaf() {} },
    });
    f.context.chrome.scripting.executeScript = async ({ func }) => {
      const result = func ? vm.runInContext(`(${func})()`, page) : vm.runInContext(pageScript, page);
      return [{ result }];
    };
    await f.run();
    assert.ok(!f.calls.includes('RUN_TURN'));
    assert.ok(f.messages.some(m => m.type === 'TASK_ERROR' && m.code === 'KEEPALIVE_NOT_READY' && m.deliveryState === 'not_sent'));
  }
});

test('a repeated reload cannot discard the original page binding or interrupt a turn', async () => {
  const { context, messages, calls } = fixture();
  vm.runInContext("reloadBinding = { tabId: 7 }; activeTurnTickers.set('task', { tabId: 7 });", context);
  await context.reloadBoundExtension('busy');
  assert.equal(messages.at(-1).data.code, 'RELOAD_BUSY');
  vm.runInContext('activeTurnTickers.clear()', context);
  await context.reloadBoundExtension('waiting');
  assert.equal(messages.at(-1).data.code, 'RELOAD_MANUAL_REFRESH');
  assert.equal(vm.runInContext('reloadBinding.tabId', context), 7);
  assert.deepEqual(calls, []);
});

// An extension reload replaces the isolated content script but keeps the page
// and its existing MAIN-world animation hooks alive.
for (const installed of [true, '1.0.2']) {
  test(`Muse reload recovers the same hidden page with keepalive ${installed} without navigation`, async () => {
    const { context, calls } = fixture();
    const tab = { id: 7, url: 'https://muse.ai/thread/fixture', status: 'complete', active: false };
    const window = new EventTarget();
    const raf = window.requestAnimationFrame = function qqHubRaf() {};
    window.cancelAnimationFrame = function qqHubCaf() {};
    class Document extends EventTarget {
      get hidden() { return true; }
      get visibilityState() { return 'hidden'; }
      hasFocus() { return false; }
    }
    const document = new Document();
    let active = false, focuses = 0, injected = 0;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => !active });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => active ? 'visible' : 'hidden' });
    window.addEventListener('__qq_hub_turn_start__', () => { active = true; });
    window.addEventListener('__qq_hub_turn_end__', () => { active = false; });
    if (installed === '1.0.2') window.addEventListener('__qq_hub_pending_wake__', () => { focuses++; });
    window.addEventListener('focus', () => { if (document.hasFocus()) focuses++; });
    const page = vm.createContext({ __QQ_HUB_PAGE_KEEPALIVE_LOADED__: installed,
      window, document, Document, Event, FocusEvent: Event, performance, setTimeout, clearTimeout });
    context.chrome.tabs = {
      get: async id => { assert.equal(id, tab.id); return tab; },
      sendMessage: async (id, msg) => {
        assert.equal(id, tab.id);
        calls.push(msg.type);
        if (!injected) throw new Error('Receiving end does not exist');
        return { ok: true, protocol: 1, instance: 'fresh', ready: true, busy: false, draft: false,
          url: tab.url, tabUrl: tab.url, contentVersion: version, authState: 'READY' };
      },
    };
    context.chrome.storage = { local: { remove: async () => {} } };
    context.chrome.scripting.executeScript = async ({ target, files, func, args = [] }) => {
      assert.equal(target.tabId, tab.id);
      if (files?.[0] === 'content-muse.js') { injected++; return []; }
      const result = func ? vm.runInContext(`(${func})`, page)(...args) : vm.runInContext(pageScript, page);
      return [{ result }];
    };
    context.binding = { tabId: tab.id, url: tab.url, instance: 'old' };
    vm.runInContext('reloadBinding = binding;', context);
    await context.probeActiveTabStatus();
    assert.equal(await context.recoverReloadBinding(), true);
    assert.equal(injected, 1);
    assert.equal(context.versionInfo().contentVersion, version);
    assert.equal(vm.runInContext('reloadReady && !reloadBinding', context), true);
    assert.ok(!calls.includes('RUN_TURN'));
    await context.ensurePageKeepalive(tab.id);
    assert.equal(window.requestAnimationFrame, raf);
    for (const event of ['turn_start', 'pending_wake', 'turn_end']) window.dispatchEvent(new Event(`__qq_hub_${event}__`));
    assert.equal(focuses, 1);
    assert.equal(document.hasFocus(), false);
  });
}

test('MAIN image-wake ACK distinguishes received versus actually applied, without claiming delivery', () => {
  const window = new EventTarget();
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  let hidden=true, focuses=0;
  class Document extends EventTarget {
    get hidden(){ return hidden; }
    get visibilityState(){ return hidden?'hidden':'visible'; }
    hasFocus(){ return !hidden; }
  }
  const document=new Document(), originalFocus=document.hasFocus;
  const context=vm.createContext({window,document,Document,Event,CustomEvent,FocusEvent:Event,performance,setTimeout,clearTimeout});
  assert.equal(vm.runInContext(pageScript,context),true);
  assert.equal(vm.runInContext('globalThis.__QQ_HUB_PAGE_WAKE_ACK__',context),1);
  const replies=[];
  window.addEventListener('focus',()=>focuses++);
  window.addEventListener('__qq_hub_pending_wake_ack__',event=>replies.push(JSON.parse(JSON.stringify(event.detail))));
  const wake=imageWakeTicket=>{
    window.dispatchEvent(new CustomEvent('__qq_hub_image_wake_probe_start__',{detail:{imageWakeTicket}}));
    window.dispatchEvent(new Event('__qq_hub_pending_wake__'));
    window.dispatchEvent(new CustomEvent('__qq_hub_image_wake_probe_end__',{detail:{imageWakeTicket}}));
  };
  wake(1);
  assert.deepEqual(replies.at(-1),{imageWakeTicket:1,handled:true,applied:false,realHidden:true,turnActive:false,pageVisible:false,pageFocused:false,observedLegacy:false,observedVisibility:false,observedFocus:false});
  window.dispatchEvent(new Event('__qq_hub_turn_start__'));
  wake(2);
  assert.deepEqual(replies.at(-1),{imageWakeTicket:2,handled:true,applied:true,realHidden:true,turnActive:true,pageVisible:true,pageFocused:true,observedLegacy:false,observedVisibility:true,observedFocus:true});
  assert.equal(focuses,1);
  hidden=false;
  document.dispatchEvent(new Event('visibilitychange'));
  wake(3);
  assert.deepEqual(replies.at(-1),{imageWakeTicket:3,handled:true,applied:false,realHidden:false,turnActive:true,pageVisible:true,pageFocused:true,observedLegacy:false,observedVisibility:false,observedFocus:false});
  assert.equal(focuses,1);
  window.dispatchEvent(new Event('__qq_hub_pending_wake__'));
  assert.equal(replies.length,3,'legacy text wake does not request an ACK');
  window.dispatchEvent(new Event('__qq_hub_turn_end__'));
  assert.equal(document.hasFocus,originalFocus);
  assert.equal(vm.runInContext('globalThis.__QQ_HUB_PAGE_WAKE_ACK_MODE__',context),'native');
});

test('already-injected protocol 2 gets a bracketed passive probe independent of event-listener order', () => {
  const window=new EventTarget();
  const raf=window.requestAnimationFrame=function qqHubRaf(){};
  const caf=window.cancelAnimationFrame=function qqHubCaf(){};
  let hidden=true, active=false, focuses=0, notifies=0, applied=true;
  class Document extends EventTarget {
    get hidden(){return hidden;}
    get visibilityState(){return hidden?'hidden':'visible';}
    hasFocus(){return !hidden || (active&&applied);}
  }
  const document=new Document();
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden&&!active});
  Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>document.hidden?'hidden':'visible'});
  window.addEventListener('__qq_hub_pending_wake__',event=>{
    // Reproduce the working ordinary-event path and the faulty image-only path.
    if(event.constructor!==Event)return;
    if(!active||!hidden||!applied)return;
    document.dispatchEvent(new Event('visibilitychange')); notifies++;
    window.dispatchEvent(new Event('focus'));focuses++;
  });
  const replies=[];
  window.addEventListener('__qq_hub_pending_wake_ack__',event=>replies.push(JSON.parse(JSON.stringify(event.detail))));
  const old=vm.createContext({__QQ_HUB_PAGE_KEEPALIVE_LOADED__:2,__QQ_HUB_PAGE_WAKE_ACK__:1,__QQ_HUB_PAGE_WAKE_ACK_MODE__:'observed',window,document,Document,Event,CustomEvent});
  assert.equal(vm.runInContext(pageScript,old),true);
  assert.equal(vm.runInContext(pageScript,old),true,'reinjection must not register duplicate observers');
  assert.equal(vm.runInContext('globalThis.__QQ_HUB_PAGE_WAKE_ACK_MODE__',old),'observed');
  assert.equal(vm.runInContext('globalThis.__QQ_HUB_PAGE_WAKE_PROBE__',old),1);
  assert.equal(window.requestAnimationFrame,raf);
  assert.equal(window.cancelAnimationFrame,caf);
  const wake=imageWakeTicket=>{
    window.dispatchEvent(new CustomEvent('__qq_hub_image_wake_probe_start__',{detail:{imageWakeTicket}}));
    window.dispatchEvent(new Event('__qq_hub_pending_wake__'));
    window.dispatchEvent(new CustomEvent('__qq_hub_image_wake_probe_end__',{detail:{imageWakeTicket}}));
  };
  wake(1);
  assert.equal(replies.at(-1).applied,false);
  active=true;
  wake(2);
  assert.deepEqual(replies.at(-1),{imageWakeTicket:2,handled:true,applied:true,realHidden:true,turnActive:true,pageVisible:true,pageFocused:true,observedLegacy:true,observedVisibility:true,observedFocus:true});
  applied=false;
  wake(3);
  assert.equal(replies.at(-1).applied,false,'a projected visible state alone does not prove the old handler emitted anything');
  hidden=false;
  wake(4);
  assert.equal(replies.at(-1).applied,false);
  assert.equal(replies.length,4);
  window.dispatchEvent(new Event('__qq_hub_pending_wake__'));
  assert.equal(replies.length,4,'legacy text wakes do not emit image ACKs');
  assert.equal(focuses,1); assert.equal(notifies,1);
});

test('blocked TURN_TICK does not accumulate pending IPC requests', async () => {
  const f = fixture();
  vm.runInContext(`startTurnTicker('${taskId}', 7, 30000)`, f.context);
  try {
    f.tick(); f.tick(); f.tick();
    assert.deepEqual(f.calls, ['TURN_TICK']);
    f.ack();
    await new Promise(r => setImmediate(r));
    f.tick();
    assert.deepEqual(f.calls, ['TURN_TICK', 'TURN_TICK']);
    f.ack();
  } finally { vm.runInContext(`stopTurnTicker('${taskId}')`, f.context); }
});

test('diagnostic formatter allows only structured stage metadata', () => {
  const line = formatTurnDiagnostic({ taskId, stage: 'submit_observed', elapsedMs: 350, anchored: true, hidden: false,
    prompt: 'private utterance', url: 'private URL', reply: 'private reply', code: 'secret-token', token: 'secret-token' });
  assert.deepEqual(JSON.parse(line.slice('TURN_DIAG '.length)), { taskId, stage: 'submit_observed', elapsedMs: 350, hidden: false, anchored: true });
  assert.equal(formatTurnDiagnostic({ taskId, stage: 'private-text' }), null);
});

test('loadConfig reads gitignored config.local.json override and falls back to DEFAULT_BRIDGE_CONFIG when absent', async () => {
  let localPayload = { enabled: true, wsUrl: 'ws://127.0.0.1:18787/ws', token: 'custom-tok' };
  const sandbox = {
    URL, setTimeout, clearTimeout, Date, createNativeFocus,
    setInterval() { return 1; }, clearInterval() {},
    DEFAULT_BRIDGE_CONFIG: { enabled: true, wsUrl: 'ws://127.0.0.1:8787/ws', token: 'muse-local' },
    WebSocket: { OPEN: 1 },
    fetch: async (url) => {
      assert.equal(url, 'chrome-extension://test-ext/config.local.json');
      if (!localPayload) return { ok: false, status: 404 };
      return { ok: true, json: async () => localPayload };
    },
    chrome: {
      runtime: { getManifest: () => ({ version }), getURL: (p) => `chrome-extension://test-ext/${p}` },
      storage: { local: { get: async () => ({}) } },
      tabs: {},
      windows: {},
      scripting: {},
    },
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(worker, ctx);
  const overridden = await vm.runInContext('loadConfig()', ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(overridden)), {
    enabled: true,
    wsUrl: 'ws://127.0.0.1:18787/ws',
    token: 'custom-tok',
  });

  localPayload = null;
  const fallback = await vm.runInContext('loadConfig()', ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(fallback)), {
    enabled: true,
    wsUrl: 'ws://127.0.0.1:8787/ws',
    token: 'muse-local',
  });
});
