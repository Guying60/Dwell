import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { OneBotManager } from '../src/onebot.mjs';
import { SetupService } from '../src/setup-service.mjs';

const config = { qq: { group_id: 7, owner_qq: 42 }, agents: { muse: {}, gemini: {} } };
function fixture(t) {
  const bot = new OneBotManager(config, { heartbeatIntervalMs: 0 });
  t.after(() => bot.stop());
  const attach = key => {
    const ws = Object.assign(new EventEmitter(), { calls: [], close() {}, send(str) { this.calls.push(JSON.parse(str)); return true; } });
    bot.attachReverseSocket(key, ws);
    ws.packet = obj => ws.emit('message', JSON.stringify(obj));
    ws.reply = (call, data) => ws.packet({ echo: call.echo, status: 'ok', retcode: 0, data });
    ws.heartbeat = online => ws.packet({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { good: true, online } });
    return ws;
  };
  const setup = Object.assign(Object.create(SetupService.prototype), {
    config, onebot: bot, paths: { museExtDir: '.', geminiExtDir: '.' },
    bridges: { muse: { lastHealth: { ok: true } }, gemini: { lastHealth: { ok: true } } },
    llbotDocker: { getStatus: () => ({ state: 'running' }) },
  });
  const steps = () => setup.getStatus({ muse: { managed: false }, gemini: { managed: false } });
  return { bot, attach, status: key => bot.getStatus()[key], steps };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('connected LLBot is not a logged-in QQ account: health checks, hearts and setup count are per bot', async t => {
  const { bot, attach, status, steps } = fixture(t);
  const a = attach('muse'), b = attach('gemini');
  assert.equal(status('muse').connected, true);
  assert.equal(status('muse').qqOnline, null);
  assert.equal(steps().completed, 4);
  assert.deepEqual(a.calls.map(x => x.action), ['get_status']);
  const concurrent = bot.checkAccount('muse');
  a.reply(a.calls[0], { good: true, online: false });
  b.reply(b.calls[0], { good: true, online: true });
  await concurrent; await flush();
  assert.equal(status('muse').qqOnline, false);
  assert.equal(status('gemini').qqOnline, true);
  assert.equal(steps().completed, 4);
  await bot.checkAccount('muse'); // rate-limited
  assert.equal(a.calls.length, 1);
  a.heartbeat(true);
  assert.equal(steps().completed, 5);
  a.packet({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect' });
  b.heartbeat(false);
  assert.equal(steps().completed, 4);
  assert.equal(status('muse').qqOnline, true);
});

test('explicit login failure wins over a late positive probe; generic 1200 is not logout', async t => {
  const { bot, attach, status } = fixture(t);
  const a = attach('muse'), b = attach('gemini');
  const fail = (ws, wording) => ws.packet({ echo: ws.calls.at(-1).echo, retcode: 1200, status: 'failed', wording });
  b.heartbeat(true);
  const badData = bot.callApi('gemini', 'send_group_msg');
  fail(b, 'bad message segment'); await assert.rejects(badData);
  assert.equal(status('gemini').qqOnline, true);
  const send = bot.callApi('muse', 'send_group_msg');
  fail(a, 'Direct client not logged in'); await assert.rejects(send);
  a.reply(a.calls[0], { online: true }); await flush();
  assert.equal(status('muse').qqOnline, false);
  assert.equal(status('gemini').qqOnline, true);
  const newer = attach('muse');
  a.heartbeat(true); // replaced socket must not revive the account
  assert.equal(status('muse').qqOnline, null);
  newer.reply(newer.calls[0], { good: true }); await flush();
  assert.equal(status('muse').qqOnline, null);
  newer.heartbeat(true);
  assert.equal(status('muse').qqOnline, true);
  newer.emit('close');
  assert.equal(status('muse').connected, false);
  assert.equal(status('muse').qqOnline, null);
});

test('loss of account telemetry and unsupported probes are unknown, not green or logged out', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: new Date('2026-01-01') });
  const { attach, status, steps } = fixture(t);
  const a = attach('muse'), b = attach('gemini');
  a.reply(a.calls[0], { online: true }); b.heartbeat(true); await flush();
  assert.equal(steps().completed, 5);
  t.mock.timers.tick(30001);
  await flush();
  assert.equal(a.calls.at(-1).action, 'get_status');
  t.mock.timers.tick(4001); await flush();
  assert.equal(status('muse').connected, true);
  assert.equal(status('muse').qqOnline, null);
  assert.equal(steps().completed, 4);
  a.heartbeat(true);
  assert.equal(status('muse').qqOnline, true);
});
