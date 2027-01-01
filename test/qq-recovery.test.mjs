import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { QqRecovery, probeNetwork } from '../src/qq-recovery.mjs';
import { quickLoginViaWebui } from '../src/llbot-docker.mjs';
import { normalizeConfig } from '../src/config-store.mjs';

function fixture(t) {
  let now = 0, network = 'online', busy = false;
  const config = { qq: { llbot_auto_recover: true, owner_qq: 11111 }, agents: { muse: { qq: 22222 }, gemini: { qq: 33333 } } };
  const state = { muse: { connected: true, qqOnline: true, selfId: 22222 }, gemini: { connected: true, qqOnline: true, selfId: 33333 } };
  const attempts = [];
  const docker = { state: 'running', quickLogin: async (key, qq, guard) => {
    assert.equal(guard(), true); attempts.push([key, qq]); return 'accepted';
  } };
  const onebot = { getStatus: () => state, checkAccount: async () => {} };
  const recovery = new QqRecovery({ config, onebot, docker, probe: async () => network, now: () => now, isBusy: () => busy });
  t.after(() => recovery.stop());
  const tick = async (ms = 15000) => { now += ms; await recovery.tick(); };
  return { config, state, docker, onebot, recovery, attempts, tick, web: v => { network = v; }, busy: v => { busy = v; },
    async outage() {
      await tick(); // Confirm both QQ accounts and network were online.
      this.web('offline');
      state.muse.qqOnline = state.gemini.qqOnline = false;
      await tick(); await tick();
      this.web('online'); await tick(); await tick();
    },
  };
}

test('network restoration waits for existing reconnect then attempts each eligible bot once and confirms online', async t => {
  const f = fixture(t);
  await f.outage();
  assert.equal(f.attempts.length, 0);
  await f.tick(45000);
  assert.equal(f.attempts.length, 0);
  assert.match(f.recovery.getStatus().muse, /等待 LLBot/);
  await f.tick(15000);
  assert.deepEqual(f.attempts, [['muse', '22222'], ['gemini', '33333']]);
  assert.match(f.recovery.getStatus().gemini, /在线确认/);
  await f.tick(); await f.tick();
  assert.equal(f.attempts.length, 2);
  f.state.muse.qqOnline = true;
  await f.tick();
  assert.equal(f.recovery.getStatus().muse, undefined);
  f.state.gemini.qqOnline = true;
  await f.tick();
  assert.deepEqual(f.recovery.getStatus(), {});
});

test('already reconnected, disconnected socket, unknown status and active bridge are not force-logged in', async t => {
  const f = fixture(t);
  await f.outage();
  f.state.muse.qqOnline = true;
  f.state.gemini.qqOnline = null;
  await f.tick(60000);
  assert.equal(f.attempts.length, 0);
  f.state.gemini.qqOnline = false;
  f.state.gemini.connected = false;
  await f.tick();
  assert.equal(f.attempts.length, 0);
  f.state.gemini.connected = true;
  f.busy(true);
  await f.tick();
  assert.equal(f.attempts.length, 0);
  f.busy(false);
  await f.tick();
  assert.deepEqual(f.attempts, [['gemini', '33333']]);
});

test('failed recovery or missing cache does not loop; restart while offline cannot arm login', async t => {
  const f = fixture(t);
  f.docker.quickLogin = async (key, qq) => { f.attempts.push(key); return key === 'muse' ? 'no_cache' : 'auth_required'; };
  await f.outage();
  await f.tick(60000);
  assert.match(f.recovery.getStatus().muse, /无可用快速登录/);
  assert.match(f.recovery.getStatus().gemini, /未授权/);
  for (let i = 0; i < 4; i++) await f.tick(90000);
  assert.deepEqual(f.attempts, ['muse', 'gemini']);
  const restarted = new QqRecovery({ config: f.config, onebot: f.onebot, docker: f.docker, probe: async () => 'online' });
  t.after(() => restarted.stop());
  await restarted.tick(); await restarted.tick();
  assert.equal(f.attempts.length, 2);
});

test('degraded single service, disabled feature, and account config changes do not trigger login', async t => {
  const f = fixture(t);
  await f.tick(); f.web('degraded'); f.state.muse.qqOnline = f.state.gemini.qqOnline = false;
  await f.tick(); f.web('online'); await f.tick(120000);
  assert.equal(f.attempts.length, 0);
  f.state.muse.qqOnline = f.state.gemini.qqOnline = true;
  await f.outage();
  f.config.agents.muse.qq = 44444;
  f.config.qq.llbot_auto_recover = false;
  await f.tick(60000);
  assert.equal(f.attempts.length, 0);
  assert.equal(normalizeConfig({}).qq.llbot_auto_recover, false);
  assert.equal(normalizeConfig({ qq: { llbot_auto_recover: 'true' } }).qq.llbot_auto_recover, false);
});

test('in-flight tick and a later timeout cannot repeat the recovery request', async t => {
  const f = fixture(t);
  let resolve;
  f.docker.quickLogin = async key => {
    f.attempts.push(key);
    return await new Promise(r => { if (key === 'muse') resolve = r; else r('failed'); });
  };
  await f.outage();
  const p = f.tick(60000);
  await new Promise(r => setImmediate(r));
  await f.recovery.tick();
  assert.deepEqual(f.attempts, ['muse', 'gemini']);
  resolve('failed'); await p; await f.tick(120000);
  assert.equal(f.attempts.length, 2);
});

test('does not poll public hosts during normal online operation or arm startup-offline accounts', async t => {
  const f = fixture(t);
  let probes = 0;
  f.recovery.probe = async () => { probes++; return 'online'; };
  await f.tick(); await f.tick(60000);
  assert.equal(probes, 0);
  f.config.agents.muse.qq = 44444;
  // Configuration no longer matches Muse's previously observed authenticated QQ.
  await f.tick();
  assert.equal(f.attempts.length, 0);
  f.state.muse.qqOnline = f.state.gemini.qqOnline = false;
  const fresh = new QqRecovery({ config: f.config, onebot: f.onebot, docker: f.docker, probe: async () => { probes++; return 'offline'; } });
  t.after(() => fresh.stop());
  const before = probes;
  await fresh.tick(); await fresh.tick();
  assert.equal(probes, before);
});

const login = (online = false, overrides = {}) => ({ success: true, data: { mode: 'direct', ntProtocol: true, loginMethod: 'qr', online, uin: '22222', ...overrides } });
const cache = (ids = ['22222']) => ({ success: true, data: { ready: true, LocalLoginInfoList: ids.map(uin => ({ uin })) } });
const accepted = { success: true, data: { result: '0' } };
function webFixture(responses, guard = () => true) {
  const calls = [];
  const secret = 'fixture-web-ui-password';
  const run = () => quickLoginViaWebui({ webPort: 3081, password: secret, qq: '22222', canLogin: guard, fetcher: async (url, options) => {
    const { headers, body, method, redirect } = options;
    assert.equal(headers['X-Webui-Token'], createHash('sha256').update(secret).digest('hex'));
    assert.equal(redirect, 'error');
    assert.ok(url.startsWith('http://127.0.0.1:3081/api/'));
    assert.ok(!JSON.stringify({ url, body, headers }).includes(secret));
    calls.push({ route: url.split('/').at(-1), body: body && JSON.parse(body), method });
    const response = responses.shift();
    if (response === 'timeout') throw new Error('fixture timeout');
    if (response === 403) return new Response('{}', { status: 403 });
    return new Response(JSON.stringify(response), { status: 200 });
  } });
  return { run, calls };
}

test('native WebUI quick login uses existing auth and exactly one POST for the configured account', async () => {
  const f = webFixture([login(), cache(), login(), accepted]);
  assert.equal(await f.run(), 'accepted');
  assert.deepEqual(f.calls.map(c => c.route), ['login-info', 'quick-login-list', 'login-info', 'quick-login']);
  assert.deepEqual(f.calls.at(-1).body, { uin: '22222' });
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
});

test('native WebUI states: no cache, wrong account, unknown state, user login, password workflow, auth denied, timeout', async () => {
  for (const [responses, expected, posts] of [
    [[login(), cache(['33333'])], 'no_cache', 0],
    [[login(false, { uin: '33333' })], 'failed', 0],
    [[login(null)], 'failed', 0],
    [[login(), cache(), login(true)], 'already_online', 0],
    [[login(false, { loginMethod: 'password' })], 'failed', 0],
    [[403], 'auth_required', 0],
    [[login(), cache(), login(), { success: false, message: 'fixture verification required' }], 'failed', 1],
    [[login(), cache(), login(), 'timeout'], 'failed', 1],
  ]) {
    const f = webFixture(responses);
    assert.equal(await f.run(), expected);
    assert.equal(f.calls.filter(c => c.method === 'POST').length, posts);
  }
  let count = 0;
  // Disable the feature or sign in before the final POST.
  const f = webFixture([login(), cache(), login()], () => count++ === 0);
  assert.equal(await f.run(), 'cancelled');
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 0);
});

test('public reachability probes send no credentials or content and classify failures conservatively', async () => {
  const fetcher = statuses => async (url, opt) => {
    assert.equal(new URL(url).search, '');
    assert.equal(opt.method, 'HEAD');
    assert.equal(opt.headers, undefined);
    assert.equal(opt.body, undefined);
    const status = statuses.shift();
    if (status === null) throw new Error('offline');
    return { status };
  };
  assert.equal(await probeNetwork(fetcher([200, 404])), 'online');
  assert.equal(await probeNetwork(fetcher([null, null])), 'offline');
  assert.equal(await probeNetwork(fetcher([200, null])), 'degraded');
  assert.equal(await probeNetwork(fetcher([200, 503])), 'degraded');
});
