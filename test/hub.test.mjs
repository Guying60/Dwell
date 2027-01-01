import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { OneBotManager, parseOneBotMessage } from '../src/onebot.mjs';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { GroupOrchestrator, cleanAgentReply, isPassReply, splitMessage } from '../src/orchestrator.mjs';
import { BridgeManager } from '../src/bridge-manager.mjs';
import { MediaStore } from '../src/media-store.mjs';
import { createHubServer } from '../src/server.mjs';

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

  // Speaker prefix cleanup
  assert.equal(cleanAgentReply('八千代：今晚吃火锅！', '八千代'), '今晚吃火锅！');
  assert.equal(cleanAgentReply('直接回复内容', '八千代'), '直接回复内容');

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
  assert.match(await logDl.text(), /前端保存配置并生效/);

  // Setup status API reflects live config, bridges & NapCat state
  const setupRes = await fetch(`http://127.0.0.1:${hubPort}/api/setup`).then((r) => r.json());
  assert.equal(setupRes.total, 5);
  assert.equal(setupRes.steps.find((s) => s.id === 'config').done, true);
  assert.equal(setupRes.steps.find((s) => s.id === 'bridges').done, true);
  assert.equal(setupRes.steps.find((s) => s.id === 'napcat').done, true);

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

  // 9. Shutdown endpoint triggers onShutdown callback cleanly
  const sdRes = await fetch(`http://127.0.0.1:${hubPort}/api/shutdown`, { method: 'POST' }).then((r) => r.json());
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

test('multimodal images: OpenAI image_url for Muse, /v1/uploads + attachment reply for gemini-web-bridge, and /api/ping', async (t) => {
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
