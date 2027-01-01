import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { diagnostic, diagnosticError, logger } from '../src/logger.mjs';
import { createHubServer } from '../src/server.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';

test('diagnostic schema discards freeform or private fields and unsafe identifiers', () => {
  const requestId = randomUUID();
  const line = diagnostic('FIXTURE_TRACE', { requestId, agent: 'muse', stage: 'accepted', count: 2,
    details: 'secret', token: 'secret', userId: 987654321, content: 'secret', file: 'D:/private/a.png',
    url: 'https://example.invalid/?token=secret', reasonCode: 'https://example.invalid/private', messageId: '987654321',
    taskId: 'turn_abc_00abcdef', hasMore: true });
  assert.deepEqual(JSON.parse(line.slice('FIXTURE_TRACE '.length)), { requestId, agent: 'muse', stage: 'accepted', count: 2, taskId: 'turn_abc_00abcdef', hasMore: true });
  assert.equal(diagnosticError(Object.assign(Error('secret details'), { code: 'EACCES' })), 'EACCES');
  assert.equal(diagnosticError(Object.assign(Error('secret details'), { code: 'secret' })), 'UNCLASSIFIED_ERROR');
});

test('web request receipt, draft poll and confirmed-control diagnostics are correlated and private', async t => {
  const config = { qq: { group_id: 123456789, owner_qq: 987654321, owner_name: 'owner', napcat_mode: 'reverse_ws' },
    agents: { muse: { display_name: 'Muse', qq: 101 }, gemini: { display_name: 'Gemini', qq: 102 } },
    routing: { paused: true, default_first_responder: 'muse', proactive_bot_to_bot: false, debounce_ms: 0 } };
  const scope = { ownerQq: config.qq.owner_qq, groupId: config.qq.group_id };
  const onebot = Object.assign(new EventEmitter(), { getStatus: () => ({}), isConnected: () => false });
  const bridges = { muse: { isBusy: false }, gemini: { isBusy: false } };
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges });
  const server = createHubServer({ config, onebot, bridges, orchestrator, setupService: { getStatus: () => ({}), dispose() {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const lines = [], capture = entry => lines.push(entry.message + ' ' + entry.detail);
  logger.on('entry', capture);
  t.after(async () => { logger.off('entry', capture); server.dispose(); orchestrator.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const payload = { scope, clientMessageId: randomUUID(), clientCreatedAt: Date.now(), text: 'PRIVATE_FIXTURE_BODY_NEVER_LOG' };
  const post = (route, body, action, headers = {}) => fetch(base + route, { method: 'POST', body: JSON.stringify(body), headers: { Origin: base, 'Content-Type': 'application/json', 'X-Qunxi-Action': action, ...headers } });
  const accepted = await (await post('/api/simulate', payload, 'simulate-message')).json();
  assert.equal(accepted.accepted, true);
  assert.equal((await post('/api/simulate', payload, 'simulate-message')).status, 200);
  const url = '/api/simulate/status?' + new URLSearchParams({ ...scope, clientMessageId: payload.clientMessageId, clientCreatedAt: payload.clientCreatedAt, secret: 'PRIVATE_QUERY_NEVER_LOG' });
  for (let i = 0; i < 5; i++) assert.equal((await fetch(base + url, { headers: { 'X-Qunxi-Action': 'simulate-status' } })).status, 200);
  assert.equal((await post('/api/control/confirm', { action: 'reset', scope }, 'control-confirm', { Origin: 'https://example.invalid' })).status, 403);
  const confirmation = await (await post('/api/control/confirm', { action: 'reset', scope }, 'control-confirm')).json();
  assert.ok(confirmation.challenge);
  assert.equal((await post('/api/action', { action: 'reset', challenge: confirmation.challenge }, 'control-reset')).status, 200);
  assert.equal((await post('/api/action', { action: 'reset', challenge: confirmation.challenge }, 'control-reset')).status, 409);
  const http = lines.filter(line => /^(WEB_INGRESS|DRAFT_RECONCILE|CONTROL_ACTION|HTTP_REQUEST_FAILED) /.test(line));
  assert.ok(http.some(line => line.includes('WEB_INGRESS') && line.includes('"stage":"accepted"') && line.includes(accepted.id) && line.includes(payload.clientMessageId)));
  assert.ok(http.some(line => line.includes('"stage":"deduplicated"')));
  assert.equal(http.filter(line => line.startsWith('DRAFT_RECONCILE')).length, 1);
  assert.ok(http.some(line => line.includes('"stage":"challenge_issued"')));
  assert.ok(http.some(line => line.includes('"reasonCode":"CHALLENGE_STALE_OR_MISMATCH"')));
  for (const secret of [payload.text, 'PRIVATE_QUERY_NEVER_LOG', String(scope.ownerQq), String(scope.groupId), confirmation.challenge]) assert.ok(!http.join('\n').includes(secret), secret);
});
