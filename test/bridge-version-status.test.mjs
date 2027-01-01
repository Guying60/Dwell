import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { sanitizeBridgeChildLine } from '../src/bridge-manager.mjs';

test('Hub reports stale worker/content versions separately from bridge connectivity', async t => {
  let version = '1.0.0', content = '1.0.0';
  const status = () => ({ extensionConnected: true, connected: true, authState: 'READY', pageMode: 'agent',
    extensionVersion: version, contentVersion: content, expectedExtensionVersion: '1.0.1', extensionOutdated: version !== '1.0.1' || content !== '1.0.1' });
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'fixture' }] } : req.url === '/v1/bridge/status' ? { extension: status() } : status()));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const openai_base_url = `http://127.0.0.1:${server.address().port}/v1`;
  for (const agent of ['muse', 'gemini']) {
    version = '1.0.0'; content = '1.0.0';
    const client = new OpenAIBridgeClient(agent, { openai_base_url });
    let h = await client.checkHealth();
    assert.equal(h.ok, true); assert.equal(h.extensionConnected, true); assert.equal(h.extensionOutdated, true);
    assert.match(h.detail, /重载扩展/);
    assert.doesNotMatch(h.detail, /刷新原网页/);
    version = '1.0.1';
    h = await client.checkHealth(); assert.equal(h.extensionOutdated, true); assert.equal(h.contentVersion, '1.0.0');
    assert.match(h.detail, /刷新原网页/);
    assert.doesNotMatch(h.detail, /重载扩展/);
    content = '1.0.1';
    h = await client.checkHealth(); assert.equal(h.extensionOutdated, false); assert.doesNotMatch(h.detail, /版本过旧/);
  }
});

test('new image failure classifications and only valid version metadata reach diagnostic files', () => {
  const taskId = 'turn_abc_00abcdef';
  const line = sanitizeBridgeChildLine(`TURN_DIAG ${JSON.stringify({ taskId, stage: 'image_fetch', code: 'FETCH_HTTP_403', version: '1.0.1', contentVersion: '1.0.0', url: 'https://private.invalid/token', extensionOutdated: true })}`, 'gemini');
  assert.match(line, /FETCH_HTTP_403/); assert.match(line, /"contentVersion":"1.0.0"/); assert.doesNotMatch(line, /private\.invalid/);
  const malicious = sanitizeBridgeChildLine(`TURN_DIAG ${JSON.stringify({ taskId, stage: 'image_fetch', code: 'PRIVATE_SECRET', version: 'secret' })}`, 'gemini');
  assert.doesNotMatch(malicious, /PRIVATE_SECRET|secret/);
});
