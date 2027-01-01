import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BridgeManager } from '../src/bridge-manager.mjs';
import { ConfigStore } from '../src/config-store.mjs';
import { ensureLlbotDataFiles, extractDockerError } from '../src/llbot-docker.mjs';
import { MediaStore } from '../src/media-store.mjs';
import { OneBotManager, parseOneBotMessage } from '../src/onebot.mjs';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { GroupOrchestrator, cleanAgentReply, isPassReply, splitMessage } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';
import { SimpleWsConnection } from '../src/ws-server.mjs';

function makeMockOpenAIServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/muse/chat') {
      const data = handler({ type: 'poll', req });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        requests.push({ headers: req.headers, body });
        const prompt = body.messages?.[0]?.content || '';
        const reply = handler({ type: 'chat', prompt, count: requests.length, headers: req.headers });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl_${requests.length}`,
            choices: [{ message: { role: 'assistant', content: reply } }],
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        port: addr.port,
        requests,
        close: () => {
          server.closeAllConnections?.();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}

function connectMockNapCat(wsUrl, selfId) {
  return new Promise((resolve, reject) => {
    const sentGroupMsgs = [];
    const ws = new WebSocket(wsUrl);
    ws.addEventListener('open', () => {
      resolve({
        ws,
        sentGroupMsgs,
        sendGroupEvent: (payload) => ws.send(JSON.stringify({ self_id: selfId, ...payload })),
        close: () => ws.close(),
      });
    });
    ws.addEventListener('message', (evt) => {
      const data = JSON.parse(String(evt.data));
      if (data.action === 'get_status') {
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true, good: true }, echo: data.echo }));
      }
      if (data.action === 'send_group_msg') {
        const text = Array.isArray(data.params?.message)
          ? data.params.message.map((s) => (s.type === 'text' ? s.data.text : '')).join('')
          : String(data.params?.message || '');
        sentGroupMsgs.push({ group_id: data.params.group_id, text });
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: Date.now() }, echo: data.echo }));
      }
    });
    ws.addEventListener('error', reject);
  });
}

function waitUntil(fn, label = 'condition', timeoutMs = 4000, stepMs = 25) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fn()) return resolve();
      if (Date.now() - start > timeoutMs) {
        const msg = typeof label === 'function' ? label() : label;
        return reject(new Error(`waitUntil timeout: ${msg}`));
      }
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

test('unit helpers: parseOneBotMessage, isPassReply, cleanAgentReply, splitMessage', () => {
  // Segment array format
  const p1 = parseOneBotMessage({
    message: [
      { type: 'at', data: { qq: '200000001' } },
      { type: 'text', data: { text: ' 你好 ' } },
      { type: 'image', data: { file: 'a.jpg' } },
    ],
  });
  assert.equal(p1.text, '你好 [图片]');
  assert.deepEqual(p1.atTargets, ['200000001']);
  assert.equal(p1.hasMedia, true);

  // CQ string format
  const p2 = parseOneBotMessage({
    message: '[CQ:at,qq=200000002] 看看这个 [CQ:image,file=1.png]',
  });
  assert.equal(p2.text, '看看这个 [图片]');
  assert.deepEqual(p2.atTargets, ['200000002']);

  // Pass detection
  assert.equal(isPassReply('[PASS]'), true);
  assert.equal(isPassReply('  【PASS】。 '), true);
  assert.equal(isPassReply('暂不回复'), true);
  assert.equal(isPassReply('我觉得可以去吃火锅'), false);

  // Speaker prefix & mixed stray [PASS] cleanup
  assert.equal(cleanAgentReply('八千代：今晚吃火锅！', '八千代'), '今晚吃火锅！');
  assert.equal(cleanAgentReply('直接回复内容', '八千代'), '直接回复内容');
  assert.equal(cleanAgentReply('[PASS]', '八千代'), '[PASS]');
  assert.equal(isPassReply(cleanAgentReply('[PASS]', '八千代')), true);
  assert.equal(cleanAgentReply('[PASS]\n\n认栽了，玛，Gemini 你赢了 😂', '八千代'), '认栽了，玛，Gemini 你赢了 😂');
  assert.equal(cleanAgentReply('[PASS] 认栽了，玛', '八千代'), '认栽了，玛');
  assert.equal(cleanAgentReply('八千代：[PASS]\n\n认栽了，玛\n[PASS]', '八千代'), '认栽了，玛');
  assert.equal(cleanAgentReply('第一步：打开设置\n跳过\n第二步：保存', '八千代'), '第一步：打开设置\n跳过\n第二步：保存');

  // 1x1 red PNG
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const p3 = parseOneBotMessage({
    message: [{ type: 'image', data: { url: 'https://img.example/a.png' } }],
  });
  assert.deepEqual(p3.images, ['https://img.example/a.png']);

  // Chunk splitting
  const chunks = splitMessage('第一段很长'.repeat(20) + '\n\n' + '第二段也很长'.repeat(20), 120);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 120));
  assert.ok(TINY_PNG.length > 12);
});

test('end-to-end: dual NapCat dedup, 3-way banter, anti-loop circuit breaker, [PASS], large WS frame & slash cmds', async (t) => {
  let musePollMessages = [{ role: 'assistant', content: '旧的历史消息不应被重复广播' }];
  let museMode = 'banter';
  let geminiMode = 'banter';

  const mockMuse = await makeMockOpenAIServer((ctx) => {
    if (ctx.type === 'poll') return { messages: musePollMessages };
    if (museMode === 'pass') return '[PASS]';
    return `八千代第${ctx.count}句：我投票潮汕牛肉火锅！`;
  });

  const mockGemini = await makeMockOpenAIServer((ctx) => {
    if (geminiMode === 'pass') return '[PASS]';
    return `Gemini第${ctx.count}句：火锅不错，记得提前排队。`;
  });

  const config = {
    server: { host: '127.0.0.1', port: 0 },
    qq: {
      group_id: 999888,
      owner_qq: 10001,
      owner_name: '玛',
      onebot_access_token: 'secret-token',
      napcat_mode: 'reverse_ws',
      forward_ws_urls: {},
    },
    agents: {
      muse: {
        display_name: '八千代',
        qq: 20001,
        aliases: ['八千代', 'muse'],
        openai_base_url: mockMuse.url,
        api_key: 'muse-local',
        model: 'muse',
        timeout_ms: 5000,
        extra_headers: { 'x-muse-chat': 'QQ小群' },
        proactive_poll: {
          enabled: true,
          endpoint: `http://127.0.0.1:${mockMuse.port}/v1/muse/chat`,
          interval_ms: 5000,
        },
      },
      gemini: {
        display_name: 'Gemini',
        qq: 20002,
        aliases: ['gemini', '双子'],
        openai_base_url: mockGemini.url,
        api_key: 'gemini-bridge',
        model: 'gemini-web',
        timeout_ms: 5000,
        extra_headers: {},
        proactive_poll: { enabled: false, endpoint: '', interval_ms: 5000 },
      },
    },
    routing: {
      paused: false,
      default_first_responder: 'muse',
      proactive_bot_to_bot: true,
      max_bot_hops: 2,
      debounce_ms: 0,
      send_delay_min_ms: 0,
      send_delay_max_ms: 0,
      max_chunk_chars: 800,
      max_unread_context: 12,
    },
  };

  const onebot = new OneBotManager(config);
  const bridges = {
    muse: new OpenAIBridgeClient('muse', config.agents.muse),
    gemini: new OpenAIBridgeClient('gemini', config.agents.gemini),
  };
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges });
  let shutdownCalled = false;
  const server = createHubServer({
    config,
    onebot,
    bridges,
    orchestrator,
    onShutdown: () => { shutdownCalled = true; },
  });

  let ncMuse = null;
  let ncGemini = null;

  t.after(async () => {
    ncMuse?.close();
    ncGemini?.close();
    orchestrator.stop();
    onebot.stop();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await mockMuse.close();
    await mockGemini.close();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const hubPort = server.address().port;

  // 1. Verify unauthorized WS connection is rejected
  await assert.rejects(
    () => connectMockNapCat(`ws://127.0.0.1:${hubPort}/onebot/muse?access_token=wrong`, 20001),
  );

  // 2. Connect both NapCat instances with valid access_token
  ncMuse = await connectMockNapCat(`ws://127.0.0.1:${hubPort}/onebot/muse?access_token=secret-token`, 20001);
  ncGemini = await connectMockNapCat(`ws://127.0.0.1:${hubPort}/onebot/gemini?access_token=secret-token`, 20002);

  await waitUntil(() => onebot.isConnected('muse') && onebot.isConnected('gemini'), 'napcat connected');

  // 3. Health check API & static web UI serving
  const healthRes = await fetch(`http://127.0.0.1:${hubPort}/api/health`).then((r) => r.json());
  assert.equal(healthRes.bridges.muse.ok, true);
  assert.equal(healthRes.bridges.gemini.ok, true);

  const indexRes = await fetch(`http://127.0.0.1:${hubPort}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
  assert.match(await indexRes.text(), /Agent Hub/);

  const cssRes = await fetch(`http://127.0.0.1:${hubPort}/styles.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

  const jsRes = await fetch(`http://127.0.0.1:${hubPort}/app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /text\/javascript/);

  const traversalRes = await fetch(`http://127.0.0.1:${hubPort}/%2e%2e/server.mjs`);
  assert.equal(traversalRes.status, 404);

  // Config GET/POST API updates live runtime config
  const cfgBefore = await fetch(`http://127.0.0.1:${hubPort}/api/config`).then((r) => r.json());
  assert.equal(cfgBefore.qq.group_id, 999888);
  const cfgSave = await fetch(`http://127.0.0.1:${hubPort}/api/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ qq: { owner_name: '玛' }, agents: { muse: { display_name: '八千代' } } }),
  }).then((r) => r.json());
  assert.equal(cfgSave.ok, true);

  // Logs API & download endpoint
  const logsRes = await fetch(`http://127.0.0.1:${hubPort}/api/logs`).then((r) => r.json());
  assert.equal(logsRes.ok, true);
  assert.ok(Array.isArray(logsRes.logs) && logsRes.logs.length > 0);
  const logDl = await fetch(`http://127.0.0.1:${hubPort}/api/logs/download`);
  assert.equal(logDl.status, 200);
  assert.match(await logDl.text(), /CONFIG_SAVE.*"result":"ok"/);

  // Setup status API reflects live config, bridges & NapCat state
  const setupRes = await fetch(`http://127.0.0.1:${hubPort}/api/setup`).then((r) => r.json());
  assert.equal(setupRes.total, 5);
  assert.equal(setupRes.steps.find((s) => s.id === 'config').done, true);
  assert.equal(setupRes.steps.find((s) => s.id === 'bridges').done, true);
  assert.equal(setupRes.steps.find((s) => s.id === 'llbot').done, true);

  // 4. Both NapCats push the SAME owner message (message_id: 5001) -> must deduplicate!
  const ownerEvent = {
    post_type: 'message',
    message_type: 'group',
    group_id: 999888,
    user_id: 10001,
    message_id: 5001,
    sender: { nickname: '玛' },
    message: [{ type: 'text', data: { text: '今晚吃火锅还是烧烤？' } }],
    time: Math.floor(Date.now() / 1000),
  };
  ncMuse.sendGroupEvent(ownerEvent);
  ncGemini.sendGroupEvent(ownerEvent);

  await waitUntil(
    () => ncMuse.sentGroupMsgs.length === 2 && ncGemini.sentGroupMsgs.length === 1,
    () =>
      `step4 banter (muse=${ncMuse.sentGroupMsgs.length}, gemini=${ncGemini.sentGroupMsgs.length}, hops=${orchestrator.botHops}, log=${JSON.stringify(orchestrator.transcript.map((m) => [m.role, m.text]))})`,
  );

  assert.equal(orchestrator.botHops, 2);
  assert.equal(mockMuse.requests.length, 2);
  assert.equal(mockGemini.requests.length, 1);
  assert.equal(mockMuse.requests[0].body.chat, 'QQ小群');
  assert.match(mockGemini.requests[0].body.messages[0].content, /玛：今晚吃火锅还是烧烤？/);
  assert.match(mockGemini.requests[0].body.messages[0].content, /八千代：八千代第1句/);

  // 5. Simulate NapCat cross-echo of Muse's own reply -> must NOT trigger Gemini again!
  ncGemini.sendGroupEvent({
    post_type: 'message',
    message_type: 'group',
    group_id: 999888,
    user_id: 20001,
    message_id: 5099,
    sender: { nickname: '八千代' },
    message: [{ type: 'text', data: { text: ncMuse.sentGroupMsgs[1].text } }],
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(mockGemini.requests.length, 1);

  // 6. Test [PASS] suppression & large >300 byte Chinese WS frame
  geminiMode = 'pass';
  const longText = '测试超长消息帧：' + '今天看了浪客行柳生石舟斋那一话太精彩了！'.repeat(15);
  ncMuse.sendGroupEvent({
    post_type: 'message',
    message_type: 'group',
    group_id: 999888,
    user_id: 10001,
    message_id: 5002,
    sender: { nickname: '玛' },
    message: [{ type: 'text', data: { text: longText } }],
  });
  await waitUntil(() => mockMuse.requests.length === 3 && mockGemini.requests.length === 2, 'step6 pass');
  assert.equal(ncGemini.sentGroupMsgs.length, 1);
  assert.equal(orchestrator.botHops, 0);

  // 7. Test owner slash commands (/hops 1)
  ncMuse.sendGroupEvent({
    post_type: 'message',
    message_type: 'group',
    group_id: 999888,
    user_id: 10001,
    message_id: 5003,
    sender: { nickname: '玛' },
    message: [{ type: 'text', data: { text: '/hops 1' } }],
  });
  await waitUntil(() => config.routing.max_bot_hops === 1, 'step7 hops');

  // 8. Test proactive polling: reset baseline as on startup, ignore old msg, then broadcast new msg!
  orchestrator.lastSeenPolledText.muse = null;
  await orchestrator._pollAgentProactive('muse'); // captures baseline
  const museCountBeforePoll = ncMuse.sentGroupMsgs.length;
  musePollMessages = [
    ...musePollMessages,
    { role: 'assistant', content: '玛，提醒你该喝水啦！' },
  ];
  geminiMode = 'banter';
  await orchestrator._pollAgentProactive('muse');
  await waitUntil(() => ncMuse.sentGroupMsgs.length === museCountBeforePoll + 1, 'step8 proactive muse');
  assert.equal(ncMuse.sentGroupMsgs.at(-1).text, '玛，提醒你该喝水啦！');
  await waitUntil(() => ncGemini.sentGroupMsgs.length === 2, 'step8 proactive gemini chime-in');

  // 9. Explicit local confirmation permits one clean shutdown after the round finishes.
  await waitUntil(() => !orchestrator.extensionReloadBlocker(), 'step9 idle');
  const controlBase = 'http://127.0.0.1:' + hubPort;
  const confirmed = await fetch(controlBase + '/api/control/confirm', {
    method: 'POST', headers: {'Content-Type':'application/json', 'X-Qunxi-Action':'control-confirm', Origin:controlBase},
    body: JSON.stringify({action:'shutdown',scope:{ownerQq:config.qq.owner_qq,groupId:config.qq.group_id}})
  });
  assert.equal(confirmed.status, 200);
  const {challenge} = await confirmed.json();
  const sdRes = await fetch(controlBase + '/api/shutdown', {
    method: 'POST', headers: {'Content-Type':'application/json', 'X-Qunxi-Action':'control-shutdown', Origin:controlBase},
    body: JSON.stringify({challenge})
  }).then(r=>r.json());
  assert.equal(sdRes.ok, true);
  await waitUntil(() => shutdownCalled, 'step9 shutdown callback');
});

test('BridgeManager: detects external/unmanaged ports, spawns managed child bridge, and shuts down cleanly', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const net = await import('node:net');

  // Pick a free ephemeral port for a fake local managed bridge
  const freePort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-bridge-test-'));
  const fakeDir = path.join(tmpRoot, 'vendor', 'fake-bridge');
  fs.mkdirSync(path.join(fakeDir, 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeDir, 'fake.mjs'),
    `import http from 'node:http';
     http.createServer((req, res) => {
       res.writeHead(200, { 'Content-Type': 'application/json' });
       res.end(JSON.stringify({ data: [{ id: 'fake-ok' }] }));
     }).listen(${freePort}, '127.0.0.1');`,
  );

  const mockMuse = await makeMockOpenAIServer(() => 'ok');
  const config = {
    agents: {
      muse: { openai_base_url: mockMuse.url }, // custom port -> unmanaged/external
      gemini: { openai_base_url: `http://127.0.0.1:${freePort}/v1` },
    },
  };
  const bridges = {
    muse: new OpenAIBridgeClient('muse', config.agents.muse),
    gemini: new OpenAIBridgeClient('gemini', config.agents.gemini),
  };
  const mgr = new BridgeManager({
    rootDir: tmpRoot,
    config,
    bridges,
    specs: {
      muse: { label: 'Muse', dirName: 'Muse-Chat-MCP', repo: '', entry: 'muse-server.mjs', args: [], defaultPort: 8787 },
      gemini: { label: 'FakeGemini', dirName: 'fake-bridge', repo: '', entry: 'fake.mjs', args: ['fake.mjs'], defaultPort: freePort },
    },
  });

  t.after(async () => {
    mgr.stopAll();
    await mockMuse.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const before = mgr.getStatus();
  assert.equal(before.muse.managed, false);
  assert.equal(before.muse.state, 'external');
  assert.equal(before.gemini.managed, true);
  assert.equal(before.gemini.state, 'stopped');

  await mgr.ensureAll();
  assert.ok(mgr.getStatus().gemini.pid > 0);

  await waitUntil(() => mgr.getStatus().gemini.state === 'running', 'managed bridge becomes healthy', 4000);
  assert.equal(bridges.gemini.lastHealth.ok, true);

  mgr.stopAll();
  assert.equal(mgr.getStatus().gemini.pid, null);
});

test('multimodal images: OpenAI image_url for Muse, /v1/uploads + attachment reply for Gemini Agent bridge, and /api/ping', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const dataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-media-test-'));
  const mediaStore = new MediaStore(path.join(tmpDir, 'media'));

  const museReqs = [];
  const geminiUploads = [];
  const geminiReqs = [];

  const museSrv = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'muse' }] }));
    }
    if (req.method !== 'POST') {
      res.writeHead(404);
      return res.end();
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      museReqs.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '八千代看到图啦！' } }] }));
    });
  });

  const gemSrv = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'gemini-web' }] }));
    }
    if (req.url.endsWith('/bridge/status')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ extensionConnected: true }));
    }
    if (req.url.endsWith('/uploads')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        geminiUploads.push({ filename: req.headers['x-filename'], mime: req.headers['x-mime-type'], size: Buffer.concat(chunks).length });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ upload_id: 'upl_0123456789abcdef' }));
      });
      return;
    }
    if (req.url === '/dl/gen.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(TINY_PNG);
    }
    if (req.method !== 'POST') {
      res.writeHead(404);
      return res.end();
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      geminiReqs.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Gemini 画好了一张图给你！',
                attachments: [{ kind: 'image', filename: 'gen.png', mimeType: 'image/png', downloadPath: '/dl/gen.png' }],
              },
            },
          ],
        }),
      );
    });
  });

  await new Promise((r) => museSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => gemSrv.listen(0, '127.0.0.1', r));
  const mPort = museSrv.address().port;
  const gPort = gemSrv.address().port;

  const config = {
    server: { host: '127.0.0.1', port: 0 },
    qq: { group_id: 777666, owner_qq: 10001, owner_name: '玛', onebot_access_token: '', napcat_mode: 'reverse_ws', forward_ws_urls: {} },
    agents: {
      muse: { display_name: '八千代', qq: 20001, aliases: ['八千代'], openai_base_url: `http://127.0.0.1:${mPort}/v1`, api_key: 'm', model: 'muse', timeout_ms: 5000 },
      gemini: { display_name: 'Gemini', qq: 20002, aliases: ['gemini'], openai_base_url: `http://127.0.0.1:${gPort}/v1`, api_key: 'g', model: 'gemini-web', timeout_ms: 5000 },
    },
    routing: { paused: false, default_first_responder: 'muse', proactive_bot_to_bot: true, max_bot_hops: 1, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0, max_chunk_chars: 800, max_unread_context: 12 },
  };
  const onebot = new OneBotManager(config);
  const bridges = {
    muse: new OpenAIBridgeClient('muse', config.agents.muse, { mediaStore }),
    gemini: new OpenAIBridgeClient('gemini', config.agents.gemini, { mediaStore }),
  };
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges, mediaStore });
  const server = createHubServer({ config, onebot, bridges, orchestrator, mediaStore });

  t.after(async () => {
    orchestrator.stop();
    onebot.stop();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    museSrv.closeAllConnections?.();
    gemSrv.closeAllConnections?.();
    await new Promise((r) => museSrv.close(r));
    await new Promise((r) => gemSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const hubPort = server.address().port;

  // Check health probes gemini extension status
  const h = await fetch(`http://127.0.0.1:${hubPort}/api/health`).then((r) => r.json());
  assert.equal(h.bridges.gemini.extensionConnected, true);

  // Send image from Web UI simulator
  const sim = await fetch(`http://127.0.0.1:${hubPort}/api/simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '看看这张图', images: [{ dataUrl, filename: 'cat.png' }] }),
  }).then((r) => r.json());
  assert.equal(sim.ok, true);
  assert.equal(sim.images.length, 1);

  await waitUntil(() => museReqs.length === 1 && geminiReqs.length === 1, 'both agents received image turn', 4000);

  // Muse received standard OpenAI multimodal content array with image_url
  assert.ok(Array.isArray(museReqs[0].messages[0].content));
  assert.equal(museReqs[0].messages[0].content[1].type, 'image_url');
  assert.match(museReqs[0].messages[0].content[1].image_url.url, /^data:image\/png;base64,/);

  // Gemini uploaded via /v1/uploads + file_ids, and its reply image attachment was cached and served via /api/media/:id
  assert.equal(geminiUploads.length, 1);
  assert.equal(geminiUploads[0].mime, 'image/png');
  assert.deepEqual(geminiReqs[0].file_ids, ['upl_0123456789abcdef']);

  const gemMsg = orchestrator.transcript.find((m) => m.role === 'gemini');
  assert.equal(gemMsg.images.length, 1);
  const mediaRes = await fetch(`http://127.0.0.1:${hubPort}${gemMsg.images[0].url}`);
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.headers.get('content-type'), 'image/png');

  // Test live ping API
  const ping = await fetch(`http://127.0.0.1:${hubPort}/api/ping`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent: 'muse' }),
  }).then((r) => r.json());
  assert.equal(ping.ok, true);
  assert.match(ping.reply, /八千代/);

  // Test autostart read endpoint
  const auto = await fetch(`http://127.0.0.1:${hubPort}/api/autostart`).then((r) => r.json());
  assert.equal(auto.ok, true);
});

test('regressions: SSE survives host rebind, malformed media paths return 400/404, external image omits auth', async (t) => {
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-sec-test-'));
  const mediaStore = new MediaStore(path.join(tmpDir, 'media'));

  let externalImgAuthHeader = null;
  const externalImgSrv = http.createServer((req, res) => {
    externalImgAuthHeader = req.headers.authorization || null;
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(TINY_PNG);
  });
  await new Promise((r) => externalImgSrv.listen(0, '127.0.0.1', r));
  const extPort = externalImgSrv.address().port;

  const mockMuse = await makeMockOpenAIServer((ctx) => {
    if (ctx.type === 'chat') return `看图 ![pic](http://127.0.0.1:${extPort}/ext.png)`;
    return { messages: [] };
  });

  const config = {
    server: { host: '127.0.0.1', port: 0 },
    qq: { group_id: 555111, owner_qq: 10001, owner_name: '玛', onebot_access_token: '', napcat_mode: 'reverse_ws', forward_ws_urls: {} },
    agents: {
      muse: { display_name: '八千代', qq: 20001, aliases: ['八千代'], openai_base_url: mockMuse.url, api_key: 'top-secret-key', model: 'muse', timeout_ms: 5000 },
    },
    routing: { paused: false, default_first_responder: 'muse', proactive_bot_to_bot: false, max_bot_hops: 0, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };
  const onebot = new OneBotManager(config);
  const bridges = { muse: new OpenAIBridgeClient('muse', config.agents.muse, { mediaStore }) };
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges, mediaStore });
  const server = createHubServer({ config, onebot, bridges, orchestrator, mediaStore });

  t.after(async () => {
    server.dispose();
    orchestrator.stop();
    onebot.stop();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await mockMuse.close();
    externalImgSrv.closeAllConnections();
    await new Promise((r) => externalImgSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port1 = server.address().port;

  // 1. Path traversal / malformed percent encoding on /api/media/ must return 404/400 without crashing
  const dotdot = await fetch(`http://127.0.0.1:${port1}/api/media/%2e%2e`);
  assert.equal(dotdot.status, 404);
  const badUri = await fetch(`http://127.0.0.1:${port1}/api/media/%GG`);
  assert.equal(badUri.status, 400);

  // 2. External Markdown image download must NOT leak bridge API key
  const turn = await bridges.muse.sendTurn('画张图');
  assert.equal(turn.images.length, 1);
  assert.equal(externalImgAuthHeader, null);
  assert.equal(bridges.muse.lastHealth.museLoggedIn, true);

  // 3. Rebinding server (close -> listen) must keep SSE live broadcasts alive
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port2 = server.address().port;

  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const sseRes = await fetch(`http://127.0.0.1:${port2}/api/events?compact=1`, { signal: ctrl.signal });
  const reader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  const nextEvent = async () => {
    while (!buf.includes('\n\n')) {
      const { value } = await reader.read();
      buf += value;
    }
    const i = buf.indexOf('\n\n');
    const frame = buf.slice(0, i);
    buf = buf.slice(i + 2);
    return JSON.parse(frame.slice('data: '.length));
  };

  assert.equal((await nextEvent()).type, 'state');
  const connectedEvt = await nextEvent();
  assert.equal(connectedEvt.type, 'log');
  assert.match(connectedEvt.payload.message, /SSE_CONNECTION.*"stage":"connected"/);
  orchestrator.recordSystemNotice('重绑后实时广播正常', 'info');
  const logEvt = await nextEvent();
  assert.equal(logEvt.type, 'log');
  let msgEvt = await nextEvent();
  for (let i = 0; i < 10 && msgEvt.type === 'log'; i++) msgEvt = await nextEvent();
  assert.equal(msgEvt.type, 'message');
  assert.equal(msgEvt.payload.text, '重绑后实时广播正常');
});

test('regressions: WS socket error cleanup, pending call rejection on disconnect, heartbeat & frame guards', async (t) => {
  // 1. Socket error on SimpleWsConnection must clean up cleanly without unhandled error throw
  const fakeSocket = new EventEmitter();
  fakeSocket.setNoDelay = () => {};
  fakeSocket.write = () => true;
  fakeSocket.end = () => {};
  fakeSocket.destroyed = false;

  const config = {
    qq: { group_id: 1, owner_qq: 2, owner_name: '玛', onebot_access_token: '', napcat_mode: 'reverse_ws', forward_ws_urls: {} },
    agents: { muse: { display_name: '八千代', qq: 20001 } },
  };
  const onebot = new OneBotManager(config, { heartbeatIntervalMs: 0 });
  const conn = new SimpleWsConnection(fakeSocket, { headers: {} });
  onebot.attachReverseSocket('muse', conn, '20001');
  assert.equal(onebot.isConnected('muse'), true);

  const pendingCall = onebot.callApi('muse', 'send_group_msg', {}, 5000);
  fakeSocket.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));

  assert.equal(onebot.isConnected('muse'), false);
  await assert.rejects(pendingCall, /连接已断开/);

  // 2. Coalesced frames after a Close frame must NOT be emitted
  const fakeSocket2 = new EventEmitter();
  fakeSocket2.setNoDelay = () => {};
  fakeSocket2.write = () => true;
  fakeSocket2.end = () => {};
  fakeSocket2.destroyed = false;
  const conn2 = new SimpleWsConnection(fakeSocket2, { headers: {} });
  const received = [];
  conn2.on('message', (m) => received.push(m));
  // Unmasked close frame (0x88, 0x00) followed by text frame "hi" (0x81, 0x02, 'h', 'i')
  fakeSocket2.emit('data', Buffer.from([0x88, 0x00, 0x81, 0x02, 0x68, 0x69]));
  assert.equal(conn2.readyState, 'CLOSED');
  assert.deepEqual(received, []);

  // 3. Reverse WS heartbeat closes silent dead connections
  const hbOnebot = new OneBotManager(config, { heartbeatIntervalMs: 30 });
  t.after(() => hbOnebot.stop());
  const silentSock = new EventEmitter();
  silentSock.setNoDelay = () => {};
  silentSock.write = () => true;
  silentSock.end = () => {};
  silentSock.destroyed = false;
  const silentConn = new SimpleWsConnection(silentSock, { headers: {} });
  hbOnebot.attachReverseSocket('muse', silentConn, '20001');
  assert.equal(hbOnebot.isConnected('muse'), true);
  await waitUntil(() => !hbOnebot.isConnected('muse'), 'silent ws evicted by heartbeat', 1000);
});

test('regressions: dedup consecutive identical msgs, text+image self-echo, epoch unread preservation, max_bot_hops=0 & dynamic slash cmds', async (t) => {
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-orch-test-'));
  const mediaStore = new MediaStore(path.join(tmpDir, 'media'));
  const storedImg = mediaStore.saveBuffer(TINY_PNG, 'pic.png');

  let releaseFirstTurn = null;
  let museCallCount = 0;
  const musePrompts = [];
  const geminiPrompts = [];

  const mockOnebot = Object.assign(new EventEmitter(), {
    sent: [],
    isConnected: () => true,
    getStatus: () => ({ muse: { connected: true }, gemini: { connected: true } }),
    async sendGroupMessage(botKey, groupId, text, atQq, images) {
      this.sent.push({ botKey, groupId, text, images });
      return { message_id: 9000 + this.sent.length };
    },
    stop() {},
  });

  const bridges = {
    muse: {
      isBusy: false,
      lastHealth: { ok: true },
      async sendTurn(prompt) {
        museCallCount += 1;
        musePrompts.push(prompt);
        if (museCallCount === 1) {
          await new Promise((resolve) => { releaseFirstTurn = resolve; });
          return { text: '第一句过时回复', images: [] };
        }
        return { text: '画好啦', images: [storedImg] };
      },
    },
    gemini: {
      isBusy: false,
      lastHealth: { ok: true },
      async sendTurn(prompt) {
        geminiPrompts.push(prompt);
        return { text: '收到', images: [] };
      },
    },
  };

  const config = {
    qq: { group_id: 888, owner_qq: 10001, owner_name: '玛', onebot_access_token: '', napcat_mode: 'reverse_ws', forward_ws_urls: {} },
    agents: {
      muse: { display_name: '小八', qq: 20001, aliases: ['小八', '阿八'], openai_base_url: 'http://127.0.0.1:8787/v1' },
      gemini: { display_name: '小双', qq: 20002, aliases: ['小双'], openai_base_url: 'http://127.0.0.1:8765/v1' },
    },
    routing: {
      paused: false,
      default_first_responder: 'muse',
      proactive_bot_to_bot: true,
      max_bot_hops: 0,
      debounce_ms: 0,
      send_delay_min_ms: 0,
      send_delay_max_ms: 0,
    },
  };

  const orchestrator = new GroupOrchestrator({ config, onebot: mockOnebot, bridges, mediaStore });
  t.after(() => {
    orchestrator.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. A first reply was superseded by B. A remains in history, but without a native receipt
  // its possible submission must not be automatically replayed into Muse with B.
  const p1 = orchestrator.handleSimulatedOwnerMessage('第一条消息A');
  await waitUntil(() => releaseFirstTurn !== null, 'first turn in flight');
  const p2 = orchestrator.handleSimulatedOwnerMessage('第二条消息B');
  releaseFirstTurn();
  await Promise.all([p1, p2]);

  assert.equal(musePrompts.length, 2);
  assert.doesNotMatch(musePrompts[1], /第一条消息A/);
  assert.equal(orchestrator.transcript.find(m => m.text === '第一条消息A').deliveries.muse.state, 'unknown');
  assert.match(musePrompts[1], /第二条消息B/);

  // 2. max_bot_hops === 0 must NOT emit any warn circuit-breaker system notice
  assert.equal(orchestrator.transcript.some((m) => m.role === 'system' && m.level === 'warn'), false);

  // 3. Text+image reply echo ("画好啦[图片]") from the other NapCat must be suppressed
  const transcriptBeforeEcho = orchestrator.transcript.length;
  await orchestrator.handleIncomingGroupMessage({
    viaBot: 'gemini',
    groupId: 888,
    userId: 20001,
    messageId: 'different_local_id_999',
    senderName: '小八',
    text: '画好啦[图片]',
    atTargets: [],
    hasMedia: true,
    images: [],
    timestamp: Date.now(),
  });
  assert.equal(orchestrator.transcript.length, transcriptBeforeEcho);
  assert.equal(geminiPrompts.length, 0);

  // 4. Consecutive identical image messages within 5s (simulated AND QQ) must NOT be dropped
  await orchestrator.handleSimulatedOwnerMessage('', [storedImg]);
  await orchestrator.handleSimulatedOwnerMessage('', [storedImg]);
  const ownerImgs = orchestrator.transcript.filter((m) => m.role === 'owner' && m.text === '[图片]');
  assert.equal(ownerImgs.length, 2);

  // QQ cross-bot dedup with distinct local messageIds STILL deduplicates pair, while accepting 2nd send
  const baseCount = orchestrator.transcript.filter((m) => m.role === 'owner' && m.text === '哈哈').length;
  await orchestrator.handleIncomingGroupMessage({
    viaBot: 'muse', groupId: 888, userId: 10001, messageId: 'm1', senderName: '玛', text: '哈哈', atTargets: [], images: [], timestamp: Date.now(),
  });
  await orchestrator.handleIncomingGroupMessage({
    viaBot: 'gemini', groupId: 888, userId: 10001, messageId: 'g1', senderName: '玛', text: '哈哈', atTargets: [], images: [], timestamp: Date.now(),
  });
  await orchestrator.handleIncomingGroupMessage({
    viaBot: 'muse', groupId: 888, userId: 10001, messageId: 'm2', senderName: '玛', text: '哈哈', atTargets: [], images: [], timestamp: Date.now(),
  });
  await orchestrator.handleIncomingGroupMessage({
    viaBot: 'gemini', groupId: 888, userId: 10001, messageId: 'g2', senderName: '玛', text: '哈哈', atTargets: [], images: [], timestamp: Date.now(),
  });
  assert.equal(orchestrator.transcript.filter((m) => m.role === 'owner' && m.text === '哈哈').length, baseCount + 2);

  // 5. Dynamic /status and /call with renamed display_name & aliases
  await orchestrator.handleSimulatedOwnerMessage('/status');
  const statusMsg = orchestrator.transcript.findLast((m) => m.role === 'system');
  assert.match(statusMsg.text, /小八\(QQ 状态待确认\)/);
  assert.match(statusMsg.text, /小双\(QQ 状态待确认\)/);

  await orchestrator.handleSimulatedOwnerMessage('/call 小双');
  await waitUntil(() => geminiPrompts.length === 1, '/call dynamic display_name triggers gemini');
});

test('regressions: ConfigStore validates atomically & BridgeManager stops managed child when switched to remote URL', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-cfg-test-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  const store = new ConfigStore({
    configPath: cfgPath,
    config: {
      qq: { group_id: 123, owner_qq: 456, owner_name: '玛' },
      agents: { gemini: { display_name: 'Gemini', qq: 20002, openai_base_url: 'http://127.0.0.1:8765/v1' } },
    },
  });

  // Invalid URL must throw without mutating existing config
  assert.throws(() => store.applyPatch({ agents: { gemini: { openai_base_url: 'not-a-url' } } }), /不是合法的 URL/);
  assert.equal(store.config.agents.gemini.openai_base_url, 'http://127.0.0.1:8765/v1');
  store.save();
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).qq.group_id, 123);

  // BridgeManager stops running local child when switched to a remote HTTPS endpoint
  const freePort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  const fakeDir = path.join(tmpDir, 'vendor', 'fake-bridge');
  fs.mkdirSync(path.join(fakeDir, 'node_modules'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeDir, 'fake.mjs'),
    `import http from 'node:http';
     http.createServer((req, res) => {
       res.writeHead(200, { 'Content-Type': 'application/json' });
       res.end(JSON.stringify({ data: [{ id: 'fake-ok' }] }));
     }).listen(${freePort}, '127.0.0.1');`,
  );

  const mgrConfig = { agents: { gemini: { openai_base_url: `http://127.0.0.1:${freePort}/v1` } } };
  const bridges = { gemini: new OpenAIBridgeClient('gemini', mgrConfig.agents.gemini) };
  const mgr = new BridgeManager({
    rootDir: tmpDir,
    config: mgrConfig,
    bridges,
    specs: {
      gemini: { label: 'FakeGemini', dirName: 'fake-bridge', repo: '', entry: 'fake.mjs', args: ['fake.mjs'], defaultPort: freePort, allowAnyLocalPort: true },
    },
  });

  t.after(() => {
    mgr.stopAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await mgr.ensureAll();
  await waitUntil(() => mgr.getStatus().gemini.state === 'running', 'child running', 4000);
  assert.ok(mgr.getStatus().gemini.pid > 0);

  mgrConfig.agents.gemini.openai_base_url = 'https://api.example.com/v1';
  mgr.refreshConfig(mgrConfig);
  assert.equal(mgr.getStatus().gemini.managed, false);
  assert.equal(mgr.getStatus().gemini.state, 'external');
  assert.equal(mgr.getStatus().gemini.pid, null);
});

test('LuckyLilliaBot Docker helper: writes webui/auth tokens and surfaces real pull error', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-llbot-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const first = ensureLlbotDataFiles(tmpDir, { qq: { llbot_auth_token: 'tok-abc-123' } });
  assert.equal(first.webUrls.muse, 'http://127.0.0.1:3081');
  assert.equal(first.webUrls.gemini, 'http://127.0.0.1:3082');
  assert.match(first.webuiPassword, /^[0-9a-f]{12}$/);
  assert.equal(first.hasAuthToken, true);
  assert.equal(fs.readFileSync(path.join(tmpDir, 'data', 'muse', 'webui_token.txt'), 'utf8').trim(), first.webuiPassword);
  assert.equal(fs.readFileSync(path.join(tmpDir, 'data', 'gemini', 'auth_token.txt'), 'utf8').trim(), 'tok-abc-123');

  // Re-running without llbot_auth_token preserves existing password and stored auth_token.txt
  const second = ensureLlbotDataFiles(tmpDir, { qq: { llbot_auth_token: '' } });
  assert.equal(second.webuiPassword, first.webuiPassword);
  assert.equal(second.hasAuthToken, true);
  assert.equal(fs.readFileSync(path.join(tmpDir, 'data', 'muse', 'auth_token.txt'), 'utf8').trim(), 'tok-abc-123');

  // Docker error extraction prioritizes specific root cause over trailing generic "No such image"
  const stderr = [
    'Image foo:latest Pulling',
    'Error response from daemon: pull access denied for foo, repository does not exist',
    'Error response from daemon: No such image: foo:latest',
  ].join('\n');
  assert.match(extractDockerError(stderr, 1), /pull access denied/);
});

test('GroupOrchestrator prompt tiers: general owner follow-up omits [PASS], single-mention follow-up & pure bot-to-bot keep [PASS]', async (t) => {
  const captured = [];
  const onebot = Object.assign(new EventEmitter(), {
    getStatus: () => ({}),
    isConnected: () => false,
    async sendGroupMessage() {
      return { message_id: Date.now() };
    },
  });
  const makeBridge = (agentKey, replies) => ({
    isBusy: false,
    lastHealth: { ok: true, detail: 'ok' },
    async sendTurn(prompt) {
      captured.push({ agentKey, prompt });
      const text = replies.shift() ?? '[PASS]';
      return { text, images: [], needsApproval: false };
    },
  });

  const museReplies = [
    '好，不急，玛你慢慢修。',
    '[PASS]',
    '我这就去查。',
    '[PASS]',
  ];
  const geminiReplies = [
    '行，你慢慢弄，我这边等着。',
    '顺便提醒下可以先看日志。',
  ];

  const orchestrator = new GroupOrchestrator({
    config: {
      qq: { group_id: 999, owner_qq: 1001, owner_name: '玛' },
      agents: {
        muse: { display_name: '八千代', qq: 2001, aliases: ['八千代', 'muse'] },
        gemini: { display_name: 'Gemini', qq: 2002, aliases: ['gemini'] },
      },
      routing: {
        paused: false,
        default_first_responder: 'muse',
        proactive_bot_to_bot: true,
        max_bot_hops: 3,
        debounce_ms: 0,
        send_delay_min_ms: 0,
        send_delay_max_ms: 0,
      },
    },
    onebot,
    bridges: {
      muse: makeBridge('muse', museReplies),
      gemini: makeBridge('gemini', geminiReplies),
    },
  });
  t.after(() => orchestrator.stop());

  // 1. General owner message (no @mention): Muse answers first, Gemini follows without [PASS], then Muse gets pure bot-to-bot with [PASS]
  await orchestrator.handleSimulatedOwnerMessage('别急 等我修');
  assert.equal(captured.length, 3);
  assert.equal(captured[0].agentKey, 'muse');
  assert.doesNotMatch(captured[0].prompt, /\[PASS\]/);

  assert.equal(captured[1].agentKey, 'gemini');
  assert.match(captured[1].prompt, /玛 刚在群里发的新消息，八千代 先回了一句，这一轮你还没说过话/);
  assert.doesNotMatch(captured[1].prompt, /\[PASS\]/);

  assert.equal(captured[2].agentKey, 'muse');
  assert.match(captured[2].prompt, /上面是 Gemini 在群里刚发的新消息/);
  assert.match(captured[2].prompt, /\[PASS\]/);

  // 2. Single-agent mention: Muse answers first, Gemini follow-up keeps [PASS] because owner directed to Muse, then Muse gets pure bot-to-bot
  captured.length = 0;
  await orchestrator.handleSimulatedOwnerMessage('八千代 帮我查一下这个');
  assert.equal(captured.length, 3);
  assert.equal(captured[0].agentKey, 'muse');
  assert.doesNotMatch(captured[0].prompt, /\[PASS\]/);

  assert.equal(captured[1].agentKey, 'gemini');
  assert.match(captured[1].prompt, /玛 在群里点名和 八千代 的对话，八千代 已先回复/);
  assert.match(captured[1].prompt, /\[PASS\]/);

  assert.equal(captured[2].agentKey, 'muse');
  assert.match(captured[2].prompt, /上面是 Gemini 在群里刚发的新消息/);
  assert.match(captured[2].prompt, /\[PASS\]/);
});
