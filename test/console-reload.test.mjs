import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import test from 'node:test';
import { ConfigStore } from '../src/config-store.mjs';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { OneBotManager } from '../src/onebot.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';

async function fixture(t) {
  const config = JSON.parse(await readFile(new URL('../config.example.json', import.meta.url)));
  config.qq.onebot_access_token = 'existing-onebot-fixture';
  config.qq.llbot_auth_token = 'existing-llbot-fixture';
  const store = new ConfigStore({ config });
  const onebot = new OneBotManager(store.config);
  const calls = [];
  const bridges = { muse: { isBusy: false, async reloadExtension(port) { calls.push(port); return { ok: true, accepted: true, reconnected: true }; }, async checkHealth() {} }, gemini: { isBusy: false, async checkHealth() {} } };
  const bridgeManager = new EventEmitter();
  Object.assign(bridgeManager, { getStatus: () => ({ muse: { managed: true, state: 'running', pid: 123, port: 8787 } }), refreshConfig() {} });
  const orchestrator = new GroupOrchestrator({ config: store.config, onebot, bridges });
  const server = createHubServer({ configStore: store, onebot, bridges, orchestrator, bridgeManager, setupService: { getStatus: () => ({}), dispose() {} } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.dispose(); server.close(); server.closeAllConnections(); orchestrator.stop(); onebot.stop(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body = { agent: 'muse' }, headers = {}, pathname = '/api/bridge/reload-extension') => fetch(base + pathname, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Qunxi-Action': 'reload-extension', Origin: base, ...headers }, body: JSON.stringify(body),
  });
  return { base, store, orchestrator, calls, post };
}

test('reload endpoint permits only explicit same-origin local UI action and idle managed named bridge', async t => {
  const f = await fixture(t);
  assert.equal((await f.post(undefined, { Origin: 'https://attacker.invalid' })).status, 403);
  assert.equal((await f.post(undefined, { 'X-Qunxi-Action': 'other' })).status, 403);
  assert.equal((await f.post(undefined, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await f.post({ agent: 'other' })).status, 400);
  assert.equal((await f.post({ agent: 'muse', target: 'https://other.invalid' })).status, 400);
  assert.equal(f.calls.length, 0);
  let finish;
  const active = f.orchestrator._withTurnWork(() => new Promise(r => { finish = r; }));
  assert.equal((await f.post()).status, 409);
  finish(); await active;
  const originalList = f.orchestrator.approvals.list.bind(f.orchestrator.approvals);
  f.orchestrator.approvals.list = () => [{ id: 'pending' }];
  assert.equal((await f.post()).status, 409);
  f.orchestrator.approvals.list = originalList;
  const res = await f.post();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).reconnected, true);
  assert.deepEqual(f.calls, [8787]);
});

test('settings hide old tokens without exposing or erasing configured values on ordinary save', async t => {
  const f = await fixture(t);
  const publicCfg = await fetch(f.base + '/api/config').then(r => r.json());
  assert.equal(Object.hasOwn(publicCfg.qq, 'onebot_access_token'), false);
  assert.equal(Object.hasOwn(publicCfg.qq, 'llbot_auth_token'), false);
  const res = await f.post({ qq: { owner_name: 'new display name', llbot_auto_recover: true } }, {}, '/api/config');
  assert.equal(res.status, 200);
  assert.equal(f.store.config.qq.onebot_access_token, 'existing-onebot-fixture');
  assert.equal(f.store.config.qq.llbot_auth_token, 'existing-llbot-fixture');
  const ui = await readFile(new URL('../src/web/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(ui, /name="(?:token|llbot_auth_token)"|fd\.get\('(?:token|llbot_auth_token)'\)|领取 Auth Token/);
  assert.match(ui, /data-reload-extension/);
});

test('client locks new turns during reload and waits for confirmed new connection', async t => {
  let reloads = 0, healthReads = 0, chats = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/bridge/reload-extension') {
      reloads++;
      assert.equal(req.headers.authorization, 'Bearer fixture-api');
      req.resume(); res.end(JSON.stringify({ ok: true, accepted: true }));
    } else if (req.url === '/health') {
      healthReads++;
      res.end(JSON.stringify({ extensionConnected: true, extensionHealthy: true, reloadPending: healthReads === 1, reloadCompleted: healthReads > 1,
        extensionVersion: '1.0.3', expectedExtensionVersion: '1.0.3', contentVersion: healthReads === 1 ? null : '1.0.3', authState: 'READY' }));
    } else { chats++; res.statusCode = 404; res.end('{}'); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const port = server.address().port;
  const bridge = new OpenAIBridgeClient('muse', { openai_base_url: `http://127.0.0.1:${port}/v1`, api_key: 'fixture-api' });
  const pending = bridge.reloadExtension(port);
  assert.equal(bridge.isReloadingExtension, true);
  await assert.rejects(bridge.sendTurn('must not send'), /重载/);
  const result = await pending;
  assert.equal(result.reconnected, true);
  assert.equal(result.refreshRequired, false);
  assert.equal(healthReads, 2);
  assert.equal(reloads, 1); assert.equal(chats, 0);
  assert.equal(bridge.isBusy, false);
  const foreign = new OpenAIBridgeClient('muse', { openai_base_url: 'https://example.invalid/v1', api_key: 'fixture-api' });
  await assert.rejects(foreign.reloadExtension(port), /仅支持本机/);
});
