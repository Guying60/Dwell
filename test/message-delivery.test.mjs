import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { createHubServer } from '../src/server.mjs';
import { MediaStore } from '../src/media-store.mjs';

const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const receipt = (request_id, state, code) => ({ request_id, state, task_id: 'turn_abc_deadbeef', code });
const config = () => ({
  qq: { group_id: 123, owner_qq: 456, owner_name: '主人', napcat_mode: 'reverse_ws' },
  agents: { muse: { display_name: 'Muse', qq: 101, aliases: ['Muse'] }, gemini: { display_name: 'Gemini', qq: 102, aliases: ['Gemini'] } },
  routing: { paused: false, default_first_responder: 'muse', proactive_bot_to_bot: false, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
});
function fixture(t, send, { transcriptPath = null, mediaStore = null } = {}) {
  const calls = [];
  const onebot = Object.assign(new EventEmitter(), { getStatus: () => ({}), isConnected: () => false });
  const bridges = Object.fromEntries(['muse', 'gemini'].map(key => [key, { isBusy: false, async sendTurn(prompt, images, options) { calls.push({ key, prompt, images, ...options }); return send(key, prompt, images, options); } }]));
  const orch = new GroupOrchestrator({ config: config(), onebot, bridges, transcriptPath, mediaStore });
  t.after(() => orch.stop());
  return { orch, calls, onebot, bridges };
}
const fail = (status) => Object.assign(new Error('fixture failure'), { deliveryStatus: status });

test('redundant composer and simulated-owner labels are absent while delivery/QQ indicators remain', () => {
  const ui = fs.readFileSync(new URL('../src/web/app.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../src/web/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(ui + html + css, /deliveryHint|网页模拟发言|网页模拟'/);
  assert.match(ui, /送达未确认/);
  assert.match(ui, /data-retry-message/);
  assert.doesNotMatch(ui, /已发 QQ/);
  assert.match(ui, /class="delivery-retry"[^>]*aria-label=/);
  assert.match(ui, /d\.state === 'not_sent'/);
  assert.match(ui, /仅网页/);
  assert.match(ui, /QQ 状态待确认/);
  assert.match(html, /Enter 发送 · Shift \+ Enter 换行/);
});
async function idle(orch) {
  for (let i = 0; i < 100 && orch._activeTurnWork; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(orch._activeTurnWork, 0);
}

test('per-target retry is explicit, exact and idempotent; leaves other agent queued and preserves image', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qunxi-delivery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcript.json');
  const mediaStore = new MediaStore(path.join(dir, 'media'));
  const image = mediaStore.saveBuffer(tinyPng, 'fixture.png');
  let tries = 0, release;
  const f = fixture(t, async (key, prompt, images, opts) => {
    tries++;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).find(m => m.role === 'owner');
    assert.equal(saved.deliveries[key].state, 'sending', 'dispatch must be durable before native send');
    if (tries === 1) throw fail(receipt(opts.requestId, 'not_sent', 'TAB_FROZEN'));
    await new Promise(r => { release = r; });
    opts.onDeliveryStatus(receipt(opts.requestId, 'anchored'));
    return { text: 'ok', deliveryStatus: receipt(opts.requestId, 'anchored') };
  }, { transcriptPath: file, mediaStore });
  await f.orch.handleSimulatedOwnerMessage('带图原消息', [image]);
  const m = f.orch.transcript.find(e => e.role === 'owner');
  assert.equal(m.deliveries.muse.state, 'not_sent');
  assert.equal(m.deliveries.gemini.state, 'queued');
  assert.equal(f.orch.unread.muse.length, 0);
  assert.equal(f.orch.unread.gemini[0].deliveryId, m.id);
  const firstAttempt = m.deliveries.muse.attempt;
  f.orch.retryOwnerMessage(m.id, 'muse', firstAttempt);
  assert.throws(() => f.orch.retryOwnerMessage(m.id, 'muse', firstAttempt));
  while (!release) await new Promise(r => setImmediate(r));
  release(); await idle(f.orch);
  const completed = f.orch.transcriptStore.findById(m.id);
  assert.equal(completed.deliveries.muse.state, 'delivered');
  assert.equal(completed.deliveries.muse.reply, 'completed');
  assert.equal(completed.deliveries.muse.attempt, firstAttempt + 1);
  assert.equal(f.calls.length, 2);
  assert.notEqual(f.calls[0].requestId, f.calls[1].requestId);
  assert.equal(f.calls[0].prompt, f.calls[1].prompt);
  assert.deepEqual(f.calls[1].images, [image]);
  assert.equal(f.orch.transcript.filter(e => e.role === 'owner').length, 1);
  assert.throws(() => f.orch.retryOwnerMessage(m.id, 'muse', firstAttempt));
  assert.equal(JSON.parse(fs.readFileSync(file)).find(e => e.id === m.id).deliveries.muse.state, 'delivered');
  f.orch.stop();
});

test('overlapping turns preserve both agents’ receipts and release the shutdown blocker', async t => {
  const started = { muse: Promise.withResolvers(), gemini: Promise.withResolvers() };
  const finish = { muse: Promise.withResolvers(), gemini: Promise.withResolvers() };
  const { orch } = fixture(t, async (key, _prompt, _images, opts) => {
    started[key].resolve();
    await finish[key].promise;
    return { text: '[PASS]', deliveryStatus: receipt(opts.requestId, 'anchored') };
  });
  const first = orch.handleSimulatedOwnerMessage('第一条');
  await started.muse.promise;
  const second = orch.handleSimulatedOwnerMessage('@Gemini 第二条');
  await started.gemini.promise;
  finish.muse.resolve();
  await first;
  finish.gemini.resolve();
  await second;
  const { deliveries } = orch.transcript.find(e => e.text === '第一条');
  assert.equal(deliveries.muse.state, 'delivered');
  assert.equal(deliveries.muse.reply, 'skipped');
  assert.equal(deliveries.gemini.state, 'delivered');
  assert.equal(orch.controlActionBlocker('shutdown'), null);
});

test('ambiguous send is not replayed or retried; observed anchor is distinct from reply completion', async t => {
  let count = 0;
  const f = fixture(t, async (_key, _prompt, _images, opts) => {
    count++;
    if (count === 1) throw fail(receipt(opts.requestId, 'unknown', 'TIMEOUT'));
    opts.onDeliveryStatus(receipt(opts.requestId, 'anchored'));
    assert.equal(f.orch.transcript.find(e => e.text === 'second').deliveries.muse.state, 'delivered');
    assert.equal(f.orch.transcript.find(e => e.text === 'second').deliveries.muse.reply, 'pending');
    throw fail(receipt(opts.requestId, 'unknown', 'TIMEOUT'));
  });
  await f.orch.handleSimulatedOwnerMessage('first');
  const first = f.orch.transcript.find(m => m.text === 'first');
  assert.equal(first.deliveries.muse.state, 'unknown');
  assert.throws(() => f.orch.retryOwnerMessage(first.id, 'muse', first.deliveries.muse.attempt));
  await f.orch.handleSimulatedOwnerMessage('second');
  const second = f.orch.transcript.find(m => m.text === 'second');
  assert.doesNotMatch(f.calls[1].prompt, /first/);
  assert.equal(second.deliveries.muse.state, 'delivered');
  assert.equal(second.deliveries.muse.reply, 'failed');
  assert.throws(() => f.orch.retryOwnerMessage(second.id, 'muse', second.deliveries.muse.attempt));
});

test('restart conservatively distinguishes queued from potentially submitted, never auto-replays', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qunxi-delivery-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcript.json');
  const entry = { id: randomUUID(), role: 'owner', senderName: '主人', senderQq: 456, groupId: 123, text: 'fixture', timestamp: Date.now(), images: [], deliveries: { muse: {state: 'sending', attempt: 1}, gemini: {state: 'queued', attempt: 0} } };
  fs.writeFileSync(file, JSON.stringify([entry]));
  const f = fixture(t, async () => { throw new Error('unexpected send'); }, { transcriptPath: file });
  assert.equal(f.orch.transcript[0].deliveries.muse.state, 'unknown');
  assert.equal(f.orch.transcript[0].deliveries.gemini.state, 'not_sent');
  assert.equal(f.calls.length, 0);
  assert.throws(() => f.orch.retryOwnerMessage(entry.id, 'muse', 1));
  assert.equal(JSON.parse(fs.readFileSync(file))[0].deliveries.gemini.code, 'HUB_RESTARTED');
  f.orch.stop();
});

test('retry endpoint rejects foreign origin, arbitrary payload and stale attempt', async t => {
  const f = fixture(t, async (_k, _p, _i, opts) => { throw fail(receipt(opts.requestId, 'not_sent', 'TAB_FROZEN')); });
  await f.orch.handleSimulatedOwnerMessage('failed');
  const m = f.orch.transcript.find(x => x.role === 'owner');
  const server = createHubServer({ config: config(), onebot: f.onebot, bridges: f.bridges, orchestrator: f.orch, setupService: {getStatus:()=>({}),dispose(){}} });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.dispose(); server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, headers = {}) => fetch(base + '/api/messages/retry', {method:'POST', headers:{'Content-Type':'application/json','X-Dwell-Action':'retry-message',Origin:base,...headers},body:JSON.stringify(body)});
  const data = { id:m.id, agent:'muse', attempt:m.deliveries.muse.attempt };
  assert.equal((await post(data, {Origin:'https://attacker.invalid'})).status, 403);
  assert.equal((await post({...data,text:'different content'})).status, 400);
  assert.equal((await post({...data,agent:'gemini'})).status, 409);
  assert.equal((await post(data)).status, 200);
  await idle(f.orch);
  assert.equal((await post(data)).status, 409);
  assert.equal(f.calls.length, 2);
});

test('HTTP client reports native receipt before eventual model timeout, does not treat dispatch as delivery', async t => {
  const id = randomUUID();
  let polls = 0, posts = 0;
  const server = http.createServer((req,res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture');
    if (req.method === 'GET') {
      assert.equal(new URL(req.url,'http://127.0.0.1').searchParams.get('request_id'), id);
      polls++;
      return res.end(JSON.stringify(receipt(id, polls === 1 ? 'dispatching' : 'anchored')));
    }
    posts++;
    let s = ''; req.on('data', c => s+=c); req.on('end', () => { assert.equal(JSON.parse(s).delivery_request_id,id); });
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(() => {server.close();server.closeAllConnections();});
  const client = new OpenAIBridgeClient('muse', {api_key:'fixture', openai_base_url:`http://127.0.0.1:${server.address().port}/v1`,timeout_ms:1600});
  const statuses = [];
  await assert.rejects(client.sendTurn('fixture',[],{requestId:id,onDeliveryStatus:r=>statuses.push(r.state)}), e=>e.deliveryStatus.state==='anchored');
  assert.equal(posts,1);
  assert.deepEqual(statuses,['dispatching','anchored']);
});
