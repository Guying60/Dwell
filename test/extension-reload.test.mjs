import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { createMuseAgentDaemon } from '../src/muse-agent-bridge/daemon.mjs';
import { createGeminiAgentDaemon } from '../src/gemini-agent-bridge/daemon.mjs';

for (const [name, create] of [['muse', createMuseAgentDaemon], ['gemini', createGeminiAgentDaemon]]) {
  const { version } = JSON.parse(await fs.readFile(new URL(`../src/${name}-agent-bridge/extension/manifest.json`, import.meta.url), 'utf8'));
  test(`${name}: worker reload refuses drafts and acknowledges before own runtime reload`, async () => {
    const source = await fs.readFile(new URL(`../src/${name}-agent-bridge/extension/background.js`, import.meta.url), 'utf8');
    const start = source.indexOf('async function reloadBoundExtension(');
    const end = source.indexOf('\n}', start) + 2;
    const url = name === 'muse' ? 'https://muse.ai/' : 'https://gemini.google.com/agent';
    const tab = { id: 12, url, status: 'complete', discarded: false, frozen: false };
    const sequence = [];
    let draft = true;
    const ctx = vm.createContext({
      Date, reloadScheduled: false, reloadAcked: false, reloadBinding: null, activeTurnTickers: new Map(), cachedApprovals: [], EXTENSION_VERSION: version, imageDiagnosisBusy: false,
      activeTabInfo: { tabId: tab.id, url }, RELOAD_BINDING_KEY: 'fixture-binding',
      nativeFocus: {releaseAll:async()=>{},state:()=>({owned:false})}, bounded:p=>p,
      isAgentUrl: candidate => candidate === url, isAppUrl: () => false, isMuseUrl: candidate => candidate === url,
      sendWs: msg => { sequence.push(msg.data); return true; },
      setTimeout: (fn, ms) => { if (ms !== 250) return setTimeout(fn, ms); sequence.push('scheduled'); fn(); }, clearTimeout,
      chrome: { tabs: { get: async () => tab, sendMessage: async () => ({ ok: true, protocol: 1, instance: 'old', ready: true, draft, busy: false, url, contentVersion: version }) },
        storage: { local: { set: async () => {}, remove: async () => {} } }, runtime: { reload: () => sequence.push('reload') } },
    });
    vm.runInContext(source.slice(start, end), ctx);
    await ctx.reloadBoundExtension('first');
    assert.equal(sequence[0].code, 'RELOAD_BUSY');
    assert.equal(sequence.includes('reload'), false);
    draft = false;
    await ctx.reloadBoundExtension('second');
    assert.equal(sequence[1].accepted, true);
    assert.deepEqual(sequence.slice(2), ['scheduled', 'reload']);
  });

  test(`${name}: manual refresh recovers only the original exact tab with a new idle content script`, async () => {
    const source = await fs.readFile(new URL(`../src/${name}-agent-bridge/extension/background.js`, import.meta.url), 'utf8');
    const start = source.indexOf('async function recoverReloadBinding(');
    const end = source.indexOf('\n}', start) + 2;
    const url = name === 'muse' ? 'https://muse.ai/' : 'https://gemini.google.com/agent';
    const bound = { tabId: 12, url, instance: 'old', expires: Date.now() - 1000 };
    const tab = { id: 12, url, status: 'complete', discarded: false, frozen: false };
    let instance = 'old';
    let draft = false;
    let cleared = 0;
    const ctx = vm.createContext({
      Date, setTimeout, clearTimeout, reloadScheduled: false, reloadBinding: bound, reloadReady: false, preferredReloadTab: null,
      reloadRecoveryInProgress:false,lastReloadRecoveryReport:null,socket:{},connected:true,activeTurnTickers:new Map(),cachedApprovals:[],imageDiagnosisBusy:false,sendWs(){return true;}, EXTENSION_VERSION: version, extensionVersion: version, contentVersion: null, observeContentVersion() {}, rememberTabLifecycle() {},
      activeTabInfo: {}, lastError: '', RELOAD_BINDING_KEY: 'fixture-binding', ensurePageKeepalive: async id => assert.equal(id, 12),
      isAgentUrl: candidate => candidate === url, isAppUrl: () => false, isMuseUrl: candidate => candidate === url,
      chrome: { tabs: { get: async id => { assert.equal(id, 12); return { ...tab }; }, sendMessage: async id => {
        assert.equal(id, 12); return { ok: true, protocol: 1, instance, ready: true, draft, busy: false, url, contentVersion: version };
      } }, storage: { local: { remove: async () => { cleared++; } } } },
    });
    vm.runInContext(source.slice(start, end), ctx);
    assert.equal(await ctx.recoverReloadBinding(), false, 'old script cannot clear lock');
    instance = 'fresh';
    tab.url = `${url}other`;
    assert.equal(await ctx.recoverReloadBinding(), false, 'different URL cannot clear lock');
    tab.url = url;
    draft = true;
    assert.equal(await ctx.recoverReloadBinding(), false, 'draft cannot clear lock');
    draft = false;
    assert.equal(await ctx.recoverReloadBinding(), true, 'manual refresh of original tab can recover after expiry');
    assert.equal(ctx.reloadBinding, null);
    assert.equal(ctx.preferredReloadTab, bound);
    assert.equal(ctx.reloadReady, true);
    assert.equal(cleared, 1);
  });

  test(`${name}: authenticated idle self-reload requires ACK then NEW ready socket`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-reload-'));
    const token = 'fixture-reload';
    const daemon = create({ host: '127.0.0.1', port: 0, token, attachmentsDir: dir, heartbeatIntervalMs: 0, logger: () => {} });
    const addr = await daemon.listen();
    const base = `http://127.0.0.1:${addr.port}`;
    const sockets = [];
    t.after(async () => {
      for (const socket of sockets) socket.close();
      await daemon.close();
      await fs.rm(dir, { recursive: true, force: true });
    });
    const health = async () => (await fetch(`${base}/health`)).json();
    const call = (body = '{}', auth = true) => fetch(`${base}/v1/bridge/reload-extension`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) }, body,
    });
    const connect = () => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, [`${name}-agent-bridge`, `auth.${Buffer.from(token).toString('hex')}`]);
      sockets.push(ws);
      ws.addEventListener('open', () => resolve(ws), { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const hello = (ws, ready = false) => ws.send(JSON.stringify({ type: 'HELLO', version, extensionVersion: version, contentVersion: version, authState: 'READY', reloadReady: ready }));
    const poll = async (fn) => {
      for (let i = 0; i < 30; i++) { if (await fn()) return; await delay(15); }
      assert.fail('condition was not reached');
    };
    assert.equal((await call('{}', false)).status, 401);
    assert.equal((await call('{"extensionId":"forbidden"}')).status, 400);
    assert.equal((await call('')).status, 400);
    assert.equal((await call()).status, 503);
    const old = await connect();
    hello(old);
    await poll(async () => (await health()).authState === 'READY');
    let accepted = false;
    let count = 0;
    old.addEventListener('message', evt => {
      const msg = JSON.parse(evt.data);
      if (msg.type !== 'RPC_REQUEST') return;
      assert.equal(msg.action, 'RELOAD_EXTENSION');
      assert.deepEqual(msg.payload, {});
      count++;
      old.send(JSON.stringify({ type: 'RPC_RESPONSE', reqId: msg.reqId, ok: true, data: accepted ? { accepted: true } : { accepted: false, code: 'RELOAD_BUSY' } }));
    });
    assert.equal((await call()).status, 409);
    accepted = true;
    const reply = await call();
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { ok: true, accepted: true });
    assert.equal((await health()).reloadCompleted, false);
    assert.equal((await health()).reloadPending, true);
    hello(old, true);
    await delay(20);
    assert.equal((await health()).reloadCompleted, false);
    assert.equal((await call()).status, 409);
    assert.equal(count, 2);
    old.close();
    const fresh = await connect();
    hello(fresh, true);
    await poll(async () => (await health()).reloadCompleted === true);
    assert.equal((await health()).reloadPending, false);
  });
}
