import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { BridgeManager, prepareGeminiExtension, prepareMuseExtension } from '../src/bridge-manager.mjs';
import { createGeminiAgentDaemon } from '../src/gemini-agent-bridge/daemon.mjs';
import { MediaStore } from '../src/media-store.mjs';
import { createMuseAgentDaemon } from '../src/muse-agent-bridge/daemon.mjs';
import { createTurnSnapshot, resolveAnchoredTurn } from '../src/muse-agent-bridge/turn-matcher.mjs';
import { OneBotManager } from '../src/onebot.mjs';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';
import { SetupService } from '../src/setup-service.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function encodeTokenHex(token) {
  return Buffer.from(String(token), 'utf8').toString('hex');
}

function waitUntil(fn, label = 'condition', timeoutMs = 4000, stepMs = 20) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fn()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`waitUntil timeout: ${label}`));
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

test('extension static CSP/Trusted-Types safety gate: zero innerHTML/outerHTML/eval', () => {
  const extDir = path.join(ROOT_DIR, 'src', 'gemini-agent-bridge', 'extension');
  const files = fs.readdirSync(extDir).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 4);
  for (const f of files) {
    const src = fs.readFileSync(path.join(extDir, f), 'utf8');
    assert.doesNotMatch(src, /\.innerHTML\b/, `${f} must not use innerHTML`);
    assert.doesNotMatch(src, /\.outerHTML\b/, `${f} must not use outerHTML`);
    assert.doesNotMatch(src, /\.insertAdjacentHTML\b/, `${f} must not use insertAdjacentHTML`);
    assert.doesNotMatch(src, /\beval\s*\(/, `${f} must not use eval()`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, undefined);
  assert.deepEqual(manifest.host_permissions, ['https://gemini.google.com/*', 'https://lh3.google.com/*', 'https://lh3.googleusercontent.com/*']);
  assert.equal(manifest.permissions.includes('cookies'), false);
  assert.equal(manifest.permissions.includes('webRequestBlocking'), false);
  assert.equal(manifest.permissions.includes('downloads'), false);

  // Anti-background-throttling contract: Service Worker TURN_TICK + content script wakeup + Web Lock + MAIN-world rAF shim
  const bg = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');
  const cs = fs.readFileSync(path.join(extDir, 'content-agent.js'), 'utf8');
  assert.match(bg, /type:\s*'TURN_TICK'/);
  assert.match(cs, /msg\.type\s*===\s*'TURN_TICK'/);
  assert.match(cs, /navigator\.locks/);
  assert.match(cs, /aria-pressed/);
  assert.match(cs, /mic_off/);
  assert.ok(
    manifest.content_scripts.some((s) => s.world === 'MAIN' && s.run_at === 'document_start' && s.js.includes('page-keepalive.js')),
    'manifest must register MAIN-world page-keepalive.js at document_start',
  );
});

test('GeminiAgentDaemon: subprotocol auth, uploads security, non-blocking mid-turn approval, attachments & dom-dump', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-gem-daemon-'));
  const token = 'test-gem-secret';
  const diagnostics = [];
  const daemon = createGeminiAgentDaemon({
    host: '127.0.0.1',
    port: 0,
    token,
    attachmentsDir: path.join(tmpDir, 'att'),
    heartbeatIntervalMs: 0,
    logger: (...args) => diagnostics.push(args.join(' ')),
  });

  t.after(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const addr = await daemon.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const authHeaders = { Authorization: `Bearer ${token}` };

  // 1. Unauthorized HTTP & WS rejected
  const unauthModels = await fetch(`${base}/v1/models`);
  assert.equal(unauthModels.status, 401);

  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, ['gemini-agent-bridge', `auth.${encodeTokenHex('wrong')}`]);
        ws.addEventListener('open', () => resolve());
        ws.addEventListener('error', () => reject(new Error('rejected')));
      }),
  );

  // Legacy gemini-web-bridge subprotocol must be rejected so it cannot hijack our daemon
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, ['gemini-bridge', `auth.${encodeTokenHex(token)}`]);
        ws.addEventListener('open', () => resolve());
        ws.addEventListener('error', () => reject(new Error('rejected')));
      }),
  );

  // 2. Connect simulated Chrome/Edge extension via subprotocol auth
  let pendingTurnTaskId = null;
  let approvalApproved = false;
  const activeApprovals = [];
  const receivedTurns = [];

  const extWs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, ['gemini-agent-bridge', `auth.${encodeTokenHex(token)}`]);
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', reject);
  });
  t.after(() => extWs.close());

  assert.equal(extWs.protocol, 'gemini-agent-bridge');

  extWs.addEventListener('message', (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.type === 'RUN_TURN') {
      receivedTurns.push(msg);
      pendingTurnTaskId = msg.taskId;
      // Simulate Gemini Agent pausing mid-turn and surfacing an approval card!
      activeApprovals.push({
        id: 'gem_tool_1',
        kind: 'tool_approval',
        title: '允许 Gemini Agent 发送邮件草稿？',
        description: '将向 team@example.com 创建一封草稿邮件',
        options: [
          { index: 0, label: 'Allow', role: 'approve' },
          { index: 1, label: 'Deny', role: 'deny' },
        ],
        url: 'https://gemini.google.com/agent',
      });
      extWs.send(
        JSON.stringify({
          type: 'APPROVALS_UPDATE',
          tabUrl: 'https://gemini.google.com/agent',
          pageMode: 'agent',
          authState: 'READY',
          approvals: activeApprovals,
        }),
      );
      return;
    }

    if (msg.type === 'RPC_REQUEST') {
      if (msg.action === 'GET_APPROVALS') {
        extWs.send(
          JSON.stringify({
            type: 'RPC_RESPONSE',
            reqId: msg.reqId,
            ok: true,
            data: {
              tabUrl: 'https://gemini.google.com/agent',
              pageMode: 'agent',
              authState: 'READY',
              approvals: activeApprovals,
            },
          }),
        );
        return;
      }
      if (msg.action === 'RESPOND_APPROVAL') {
        approvalApproved = true;
        activeApprovals.length = 0;
        extWs.send(
          JSON.stringify({
            type: 'RPC_RESPONSE',
            reqId: msg.reqId,
            ok: true,
            data: { clickedLabel: 'Allow', approvals: [] },
          }),
        );
        // Unblock the in-flight turn with reply + generated PNG attachment!
        setTimeout(() => {
          extWs.send(
            JSON.stringify({
              type: 'TASK_DONE',
              taskId: pendingTurnTaskId,
              text: '草稿已经帮你建好了！',
              attachments: [
                { filename: 'shot.png', mimeType: 'image/png', base64: TINY_PNG.toString('base64'), kind: 'image' },
              ],
              imageCapture: { candidates: 1, captured: 1, fetch: 0, url: 'private-signed-url', base64: 'private-image-bytes' },
              tabUrl: 'https://gemini.google.com/agent',
              pageMode: 'agent',
            }),
          );
        }, 30);
        return;
      }
      if (msg.action === 'DUMP_DOM') {
        extWs.send(
          JSON.stringify({
            type: 'RPC_RESPONSE',
            reqId: msg.reqId,
            ok: true,
            data: { url: 'https://gemini.google.com/agent', pageMode: 'agent', bubbleCount: 4 },
          }),
        );
        return;
      }
      if (msg.action === 'GET_MESSAGES') {
        extWs.send(
          JSON.stringify({
            type: 'RPC_RESPONSE',
            reqId: msg.reqId,
            ok: true,
            data: { messages: [{ role: 'assistant', content: '主动提醒消息' }] },
          }),
        );
      }
    }
  });

  extWs.send(
    JSON.stringify({
      type: 'HELLO',
      version: '1.0.0',
      tabUrl: 'https://gemini.google.com/agent',
      pageMode: 'agent',
      authState: 'READY',
    }),
  );

  await waitUntil(async () => true, 'noop', 50);
  const stRes = await fetch(`${base}/v1/bridge/status`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(stRes.extensionConnected, true);
  assert.equal(stRes.extension.pageMode, 'agent');

  // 3. Upload validation: reject PE executable, accept real PNG
  const badUpload = await fetch(`${base}/v1/uploads`, {
    method: 'POST',
    headers: { ...authHeaders, 'X-Filename': 'evil.exe', 'X-Mime-Type': 'application/octet-stream' },
    body: Buffer.from('MZfake-pe'),
  });
  assert.equal(badUpload.status, 400);

  const okUpload = await fetch(`${base}/v1/uploads`, {
    method: 'POST',
    headers: { ...authHeaders, 'X-Filename': 'ref.png', 'X-Mime-Type': 'image/png' },
    body: TINY_PNG,
  });
  assert.equal(okUpload.status, 201);
  const uploaded = await okUpload.json();
  assert.match(uploaded.upload_id, /^upl_/);

  // 4. Start chat turn -> while IN-FLIGHT, inspect and respond to approval without deadlocking!
  const chatPromise = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-agent',
      messages: [{ role: 'user', content: '帮我建一封邮件草稿' }],
      file_ids: [uploaded.upload_id],
    }),
  }).then((r) => r.json());

  await waitUntil(() => receivedTurns.length === 1 && activeApprovals.length === 1, 'turn entered approval wait');
  assert.equal(receivedTurns[0].files.length, 1);

  const apRes = await fetch(`${base}/v1/approvals`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(apRes.approvals.length, 1);
  assert.equal(apRes.approvals[0].title, '允许 Gemini Agent 发送邮件草稿？');

  const respRes = await fetch(`${base}/v1/approvals/respond`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'gem_tool_1', decision: 'approve' }),
  }).then((r) => r.json());
  assert.equal(respRes.ok, true);
  assert.equal(respRes.clickedLabel, 'Allow');
  assert.equal(approvalApproved, true);

  const chatData = await chatPromise;
  assert.equal(chatData.choices[0].message.content, '草稿已经帮你建好了！');
  assert.equal(chatData.attachments.length, 1);
  const captureLog = diagnostics.find(line => line.startsWith('IMAGE_CAPTURE '));
  assert.deepEqual(JSON.parse(captureLog.slice('IMAGE_CAPTURE '.length)), { candidates: 1, captured: 1, fetch: 0, stored: 1 });

  // 5. Attachment download requires auth and returns exact PNG
  const dlNoAuth = await fetch(`${base}${chatData.attachments[0].downloadPath}`);
  assert.equal(dlNoAuth.status, 401);
  const dlOk = await fetch(`${base}${chatData.attachments[0].downloadPath}`, { headers: authHeaders });
  assert.equal(dlOk.status, 200);
  assert.equal(Buffer.from(await dlOk.arrayBuffer()).equals(TINY_PNG), true);

  // 6. DOM dump & proactive messages
  const dom = await fetch(`${base}/v1/agent/dom-dump`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(dom.pageMode, 'agent');
  assert.equal(dom.bubbleCount, 4);

  const msgs = await fetch(`${base}/v1/agent/messages`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(msgs.messages[0].content, '主动提醒消息');
});

test('ApprovalManager + Hub + QQ: dual-agent approvals, screenshot relay, owner-only QQ auth, Web respond & follow-up', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-approval-e2e-'));
  const mediaStore = new MediaStore(path.join(tmpDir, 'media'));
  const shotDataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`;

  let museApprovals = [
    {
      id: 'muse_ap_1',
      agent: 'muse',
      kind: 'tool_approval',
      title: '运行命令 git status',
      description: 'Muse 请求在工作区执行只读 git status',
      options: [
        { index: 0, label: 'Allow', role: 'approve' },
        { index: 1, label: 'Always allow', role: 'approve_always' },
        { index: 2, label: 'Deny', role: 'deny' },
      ],
      screenshotDataUrl: shotDataUrl,
    },
  ];
  let geminiApprovals = [
    {
      id: 'gem_ap_2',
      agent: 'gemini',
      kind: 'tool_approval',
      title: '授权访问 Google Calendar',
      description: '创建明天上午 10:00 的日程提醒',
      options: [
        { index: 0, label: '允许', role: 'approve' },
        { index: 1, label: '拒绝', role: 'deny' },
      ],
    },
  ];

  const museActions = [];
  const geminiActions = [];

  const makeApprovalMockServer = (getList, onRespond) =>
    new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'GET' && url.pathname === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ data: [{ id: 'mock' }] }));
        }
        if (req.method === 'GET' && url.pathname === '/v1/approvals') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, approvals: getList() }));
        }
        if (req.method === 'POST' && url.pathname === '/v1/approvals/respond') {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const result = onRespond(body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(0, '127.0.0.1', () => {
        resolve({
          url: `http://127.0.0.1:${srv.address().port}/v1`,
          close: () => {
            srv.closeAllConnections?.();
            return new Promise((r) => srv.close(r));
          },
        });
      });
    });

  const museSrv = await makeApprovalMockServer(
    () => museApprovals,
    (body) => {
      museActions.push(body);
      museApprovals = [];
      return { ok: true, clickedLabel: 'Always allow', followUpReply: 'git status 已执行完成，工作区干净。' };
    },
  );
  const gemSrv = await makeApprovalMockServer(
    () => geminiApprovals,
    (body) => {
      geminiActions.push(body);
      geminiApprovals = [];
      return { ok: true, clickedLabel: '允许', followUpReply: '日程已经建好啦！' };
    },
  );

  const config = {
    server: { host: '127.0.0.1', port: 0 },
    qq: { group_id: 666888, owner_qq: 10001, owner_name: '玛', onebot_access_token: '', napcat_mode: 'reverse_ws', forward_ws_urls: {} },
    agents: {
      muse: { display_name: '八千代', qq: 20001, aliases: ['八千代'], openai_base_url: museSrv.url, api_key: 'm', model: 'muse', timeout_ms: 5000 },
      gemini: { display_name: 'Gemini', qq: 20002, aliases: ['gemini'], openai_base_url: gemSrv.url, api_key: 'g', model: 'gemini-agent', timeout_ms: 5000 },
    },
    routing: { paused: false, default_first_responder: 'muse', proactive_bot_to_bot: false, max_bot_hops: 0, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };

  const onebot = new OneBotManager(config);
  const bridges = {
    muse: new OpenAIBridgeClient('muse', config.agents.muse, { mediaStore }),
    gemini: new OpenAIBridgeClient('gemini', config.agents.gemini, { mediaStore }),
  };
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges, mediaStore });
  const server = createHubServer({ config, onebot, bridges, orchestrator, mediaStore });

  let qqMuse = null;
  const sentQq = [];

  t.after(async () => {
    qqMuse?.close();
    orchestrator.stop();
    onebot.stop();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await museSrv.close();
    await gemSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const hubPort = server.address().port;

  qqMuse = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/onebot/muse`);
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', reject);
    ws.addEventListener('message', (evt) => {
      const data = JSON.parse(String(evt.data));
      if (data.action === 'send_group_msg') {
        const segs = Array.isArray(data.params?.message) ? data.params.message : [];
        const text = segs.filter((s) => s.type === 'text').map((s) => s.data.text).join('');
        const hasImg = segs.some((s) => s.type === 'image');
        sentQq.push({ text, hasImg });
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 7000 + sentQq.length }, echo: data.echo }));
      }
    });
  });

  await waitUntil(() => onebot.isConnected('muse'), 'qq connected');

  // 1. Trigger refresh -> discovers both approvals, saves Muse screenshot, notifies QQ group!
  const refresh = await fetch(`http://127.0.0.1:${hubPort}/api/approvals/refresh`, { method: 'POST' }).then((r) => r.json());
  assert.equal(refresh.approvals.length, 2);
  const museAp = refresh.approvals.find((a) => a.agent === 'muse');
  const gemAp = refresh.approvals.find((a) => a.agent === 'gemini');
  assert.ok(museAp.screenshot?.url);

  await waitUntil(() => sentQq.length >= 2, 'QQ received both approval notifications');
  assert.ok(sentQq.some((m) => m.text.includes('运行命令 git status') && m.hasImg));
  assert.ok(sentQq.some((m) => m.text.includes('授权访问 Google Calendar')));

  // 2. Non-owner sending /ok in QQ MUST NOT trigger any approval!
  qqMuse.send(
    JSON.stringify({
      self_id: 20001,
      post_type: 'message',
      message_type: 'group',
      group_id: 666888,
      user_id: 99999, // stranger, NOT owner_qq
      message_id: 8001,
      sender: { nickname: '路人' },
      message: [{ type: 'text', data: { text: `/ok ${museAp.shortId}` } }],
    }),
  );
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(museActions.length, 0);
  assert.equal(geminiActions.length, 0);

  // 3. Owner responds to Muse approval via Web Console API (optionIndex: 1 -> Always allow)
  const webResp = await fetch(`http://127.0.0.1:${hubPort}/api/approvals/respond`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ shortId: museAp.shortId, optionIndex: 1 }),
  }).then((r) => r.json());
  assert.equal(webResp.ok, true);
  assert.equal(webResp.clickedLabel, 'Always allow');
  assert.equal(museActions.length, 1);
  assert.equal(museActions[0].optionIndex, 1);

  // Muse's post-approval follow-up reply is delivered to transcript & QQ!
  await waitUntil(
    () => orchestrator.transcript.some((m) => m.role === 'muse' && m.text.includes('git status 已执行完成')),
    'muse post-approval follow-up delivered',
  );

  // 4. Now only 1 approval remains (Gemini) -> owner sends bare `/ok` in QQ (without ID)!
  qqMuse.send(
    JSON.stringify({
      self_id: 20001,
      post_type: 'message',
      message_type: 'group',
      group_id: 666888,
      user_id: 10001, // owner_qq
      message_id: 8002,
      sender: { nickname: '玛' },
      message: [{ type: 'text', data: { text: '/ok' } }],
    }),
  );
  await waitUntil(() => geminiActions.length === 1, 'owner bare /ok approved sole remaining Gemini approval');
  assert.equal(geminiActions[0].decision, 'approve');
  await waitUntil(
    () => orchestrator.transcript.some((m) => m.role === 'gemini' && m.text.includes('日程已经建好啦')),
    'gemini post-approval follow-up delivered',
  );
  assert.equal(orchestrator.approvals.list().length, 0);
});

function isolatedBridgeRoot() {
  // These tests reconfigure extension config.js; never point them at the user's live checkout.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-bridge-root-'));
  const src = path.join(root, 'src');
  fs.mkdirSync(src);
  fs.copyFileSync(path.join(ROOT_DIR, 'src', 'ws-server.mjs'), path.join(src, 'ws-server.mjs'));
  fs.copyFileSync(path.join(ROOT_DIR, 'src', 'delivery-receipts.mjs'), path.join(src, 'delivery-receipts.mjs'));
  fs.copyFileSync(path.join(ROOT_DIR, 'src', 'reload-diagnostics.mjs'), path.join(src, 'reload-diagnostics.mjs'));
  fs.copyFileSync(path.join(ROOT_DIR, 'src', 'logger.mjs'), path.join(src, 'logger.mjs'));
  for (const agent of ['gemini-agent-bridge', 'muse-agent-bridge']) {
    const dir = path.join(src, agent);
    fs.cpSync(path.join(ROOT_DIR, 'src', agent), dir, { recursive: true, filter: file => path.basename(file) !== 'config.js' });
    fs.writeFileSync(path.join(dir, 'extension', 'config.js'), 'export const DEFAULT_BRIDGE_CONFIG = {};\n');
  }
  return root;
}

test('BridgeManager builtin Gemini Agent bridge boots with zero vendor dir and prepareGeminiExtension writes config.local.json without mutating config.js', async (t) => {
  const tmpExt = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-ext-prep-'));
  t.after(() => fs.rmSync(tmpExt, { recursive: true, force: true }));

  const defaultConfigJs = 'export const DEFAULT_BRIDGE_CONFIG = {};\n';
  fs.writeFileSync(path.join(tmpExt, 'config.js'), defaultConfigJs);
  assert.equal(prepareGeminiExtension(tmpExt, 18999, 'tok-xyz'), true);
  assert.equal(fs.readFileSync(path.join(tmpExt, 'config.js'), 'utf8'), defaultConfigJs);
  const written = JSON.parse(fs.readFileSync(path.join(tmpExt, 'config.local.json'), 'utf8'));
  assert.equal(written.wsUrl, 'ws://127.0.0.1:18999/ws');
  assert.equal(written.token, 'tok-xyz');
  assert.equal(written.preferMode, 'agent');

  // Boot the actual built-in daemon through BridgeManager on an ephemeral port
  const freePort = await new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  const cfg = {
    agents: {
      gemini: { openai_base_url: `http://127.0.0.1:${freePort}/v1`, api_key: 'gemini-bridge' },
    },
  };
  const bridges = { gemini: new OpenAIBridgeClient('gemini', cfg.agents.gemini) };
  const bridgeRoot = isolatedBridgeRoot();
  const mgr = new BridgeManager({ rootDir: bridgeRoot, config: cfg, bridges });
  t.after(() => {
    mgr.stopAll();
    fs.rmSync(bridgeRoot, { recursive: true, force: true });
  });

  await mgr.ensureAll();
  await waitUntil(() => mgr.getStatus().gemini.state === 'running', 'builtin gemini bridge became ready', 6000);
  const h = await bridges.gemini.checkHealth();
  assert.equal(h.ok, true);
  assert.equal(h.extensionConnected, false);
});

test('Muse extension static CSP/Trusted-Types safety gate: zero innerHTML/outerHTML/eval', () => {
  const extDir = path.join(ROOT_DIR, 'src', 'muse-agent-bridge', 'extension');
  const files = fs.readdirSync(extDir).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 4);
  for (const f of files) {
    const src = fs.readFileSync(path.join(extDir, f), 'utf8');
    assert.doesNotMatch(src, /\.innerHTML\b/, `${f} must not use innerHTML`);
    assert.doesNotMatch(src, /\.outerHTML\b/, `${f} must not use outerHTML`);
    assert.doesNotMatch(src, /\.insertAdjacentHTML\b/, `${f} must not use insertAdjacentHTML`);
    assert.doesNotMatch(src, /\beval\s*\(/, `${f} must not use eval()`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, undefined);
  assert.deepEqual(manifest.host_permissions, ['https://muse.ai/*']);
  assert.equal(manifest.permissions.includes('cookies'), false);

  // Anti-background-throttling contract: Service Worker TURN_TICK + content script wakeup + Web Lock + MAIN-world rAF shim
  const bg = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');
  const cs = fs.readFileSync(path.join(extDir, 'content-muse.js'), 'utf8');
  assert.match(bg, /type:\s*'TURN_TICK'/);
  assert.match(cs, /msg\.type\s*===\s*'TURN_TICK'/);
  assert.match(cs, /navigator\.locks/);
  assert.ok(
    manifest.content_scripts.some((s) => s.world === 'MAIN' && s.run_at === 'document_start' && s.js.includes('page-keepalive.js')),
    'manifest must register MAIN-world page-keepalive.js at document_start',
  );
});

test('MAIN-world page-keepalive shim flushes paused rAF and spoofs visibility only during active hidden turns', () => {
  for (const rel of [
    'src/gemini-agent-bridge/extension/page-keepalive.js',
    'src/muse-agent-bridge/extension/page-keepalive.js',
  ]) {
    const src = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    let realHidden = true;
    const winListeners = new Map();
    const docListeners = new Map();
    let visChangeEvents = 0;

    function FakeDocument() {}
    Object.defineProperty(FakeDocument.prototype, 'hidden', {
      configurable: true,
      get() { return realHidden; },
    });
    Object.defineProperty(FakeDocument.prototype, 'visibilityState', {
      configurable: true,
      get() { return realHidden ? 'hidden' : 'visible'; },
    });

    const doc = new FakeDocument();
    doc.addEventListener = (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    };
    doc.dispatchEvent = (evt) => {
      if (evt.type === 'visibilitychange') visChangeEvents += 1;
      for (const fn of docListeners.get(evt.type) || []) fn(evt);
    };

    const nativeRafCalls = [];
    const win = {
      requestAnimationFrame: (cb) => {
        nativeRafCalls.push(cb);
        return nativeRafCalls.length;
      },
      cancelAnimationFrame: () => {},
      addEventListener: (type, fn) => {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      dispatchEvent: (evt) => {
        for (const fn of winListeners.get(evt.type) || []) fn(evt);
      },
    };

    const sandbox = {
      window: win,
      document: doc,
      Document: FakeDocument,
      Event: class FakeEvent { constructor(type) { this.type = type; } },
      performance: { now: () => 1234.5 },
      setTimeout,
      clearTimeout,
      globalThis: {},
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(src, sandbox);

    // Idle hidden tab: real hidden state preserved
    assert.equal(doc.hidden, true);
    assert.equal(doc.visibilityState, 'hidden');

    // Queue rAF while hidden (native rAF would be paused at 0 FPS by Chromium)
    let flushedTs = 0;
    win.requestAnimationFrame((ts) => { flushedTs = ts; });
    assert.equal(flushedTs, 0);

    // Turn starts -> document appears visible & queued rAF flushes immediately
    win.dispatchEvent(new sandbox.Event('__qq_hub_turn_start__'));
    assert.equal(doc.hidden, false);
    assert.equal(doc.visibilityState, 'visible');
    assert.equal(flushedTs, 1234.5);
    assert.equal(visChangeEvents, 1);

    // Subsequent rAF queued mid-turn flushes on Service Worker TURN_TICK -> __qq_hub_flush_raf__
    let secondFlushed = false;
    win.requestAnimationFrame(() => { secondFlushed = true; });
    assert.equal(secondFlushed, false);
    win.dispatchEvent(new sandbox.Event('__qq_hub_flush_raf__'));
    assert.equal(secondFlushed, true);

    // Turn ends -> real hidden state restored
    win.dispatchEvent(new sandbox.Event('__qq_hub_turn_end__'));
    assert.equal(doc.hidden, true);
    assert.equal(doc.visibilityState, 'hidden');
  }
});

test('Muse anchored turn capture regression: ignores late-hydrated stale history & isolates reply after new user message', () => {
  const prompt =
    '【QQ三人小群消息同步（群成员：玛、你、Gemini）】\n玛：hi\n\n（上面是群里最新对话，直接用你平时的自然口吻回复群里即可，不需要加名字前缀。）';
  const staleReply = '玛，这个要先去红包站登录一次，帖子里才能领。提醒一句：1500 LDC 是红包总额，不是每人 1500。';
  const realReply = 'hi 玛 🌙 元旦快乐呀，今天过得怎么样？';

  // 1. Cold-start race: snapshot taken while DOM still had 0 messages before history hydrated
  const coldSnap = createTurnSnapshot([]);
  const hydratedHistory = [
    { id: 'u-old-1', role: 'user', text: '你：\n\n这个咋操作啊' },
    { id: 'a-old-1', role: 'assistant', text: staleReply },
  ];
  const rBeforeUser = resolveAnchoredTurn(hydratedHistory, coldSnap, { prompt });
  assert.equal(rBeforeUser.anchored, false);
  assert.equal(rBeforeUser.combinedText, '');

  // 2. Our newly sent user message appears, but assistant has not started replying yet
  const withUser = [
    ...hydratedHistory,
    { id: 'u-new-1', role: 'user', text: `你：\n\n${prompt}` },
  ];
  const rUserOnly = resolveAnchoredTurn(withUser, coldSnap, { prompt });
  assert.equal(rUserOnly.anchored, true);
  assert.equal(rUserOnly.anchorUserId, 'u-new-1');
  assert.equal(rUserOnly.assistantMessages.length, 0);
  assert.equal(rUserOnly.combinedText, '');

  // 3. New multi-bubble assistant reply arrives; older history also prepends via scroll pagination
  const withReplyAndPagination = [
    { id: 'u-older-0', role: 'user', text: '更早的历史提问' },
    { id: 'a-older-0', role: 'assistant', text: '更早的历史回答' },
    ...withUser,
    { id: 'a-new-1', role: 'assistant', text: realReply },
    { id: 'a-new-2', role: 'assistant', text: '顺便发张图给你看看！', hasMedia: true },
    { id: 'u-later', role: 'user', text: '下一轮用户消息' },
    { id: 'a-later', role: 'assistant', text: '下一轮回复不应混入本轮' },
  ];
  const rDone = resolveAnchoredTurn(withReplyAndPagination, coldSnap, { prompt });
  assert.equal(rDone.anchored, true);
  assert.equal(rDone.assistantMessages.length, 2);
  assert.equal(rDone.combinedText, `${realReply}\n\n顺便发张图给你看看！`);
  assert.equal(rDone.hasMedia, true);

  // 4. Sending the exact same prompt again skips the earlier identical user & assistant IDs
  const warmSnap = createTurnSnapshot([
    { id: 'u-new-1', role: 'user', text: `你：\n\n${prompt}` },
    { id: 'a-new-1', role: 'assistant', text: realReply },
  ]);
  assert.equal(
    resolveAnchoredTurn(
      [
        { id: 'u-new-1', role: 'user', text: `你：\n\n${prompt}` },
        { id: 'a-new-1', role: 'assistant', text: realReply },
      ],
      warmSnap,
      { prompt },
    ).anchored,
    false,
  );
  const rSecond = resolveAnchoredTurn(
    [
      { id: 'u-new-1', role: 'user', text: `你：\n\n${prompt}` },
      { id: 'a-new-1', role: 'assistant', text: realReply },
      { id: 'u-new-2', role: 'user', text: `你：\n\n${prompt}` },
      { id: 'a-new-2', role: 'assistant', text: '第二次回复内容' },
    ],
    warmSnap,
    { prompt },
  );
  assert.equal(rSecond.anchored, true);
  assert.equal(rSecond.combinedText, '第二次回复内容');

  // 5. Async task follow-up bubble after an initial [PASS] bubble drops the stray [PASS]
  const asyncSnap = createTurnSnapshot([]);
  const rAsyncMixed = resolveAnchoredTurn(
    [
      { id: 'u-async', role: 'user', text: `你：\n\n${prompt}` },
      { id: 'a-pass', role: 'assistant', text: '[PASS]' },
      { id: 'a-real', role: 'assistant', text: '认栽了，玛，Gemini 你赢了 😂' },
    ],
    asyncSnap,
    { prompt },
  );
  assert.equal(rAsyncMixed.anchored, true);
  assert.equal(rAsyncMixed.combinedText, '认栽了，玛，Gemini 你赢了 😂');

  // Pure [PASS] turn (no real bubble) still returns [PASS] for silence suppression
  const passOnlySnap = createTurnSnapshot([]);
  const rPassOnly = resolveAnchoredTurn(
    [
      { id: 'u-pass', role: 'user', text: `你：\n\n${prompt}` },
      { id: 'a-only-pass', role: 'assistant', text: '[PASS]' },
    ],
    passOnlySnap,
    { prompt },
  );
  assert.equal(rPassOnly.combinedText, '[PASS]');
});

test('MuseAgentDaemon: subprotocol auth, inline image_url, chat targeting, mid-turn approval, attachments & /v1/muse/* routes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-muse-daemon-'));
  const token = 'test-muse-secret';
  const daemon = createMuseAgentDaemon({
    host: '127.0.0.1',
    port: 0,
    token,
    attachmentsDir: path.join(tmpDir, 'att'),
    heartbeatIntervalMs: 0,
    logger: () => {},
  });

  t.after(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const addr = await daemon.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const authHeaders = { Authorization: `Bearer ${token}` };

  // 1. Unauthorized HTTP & incompatible WS subprotocol rejected
  assert.equal((await fetch(`${base}/v1/models`)).status, 401);
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, ['gemini-agent-bridge', `auth.${encodeTokenHex(token)}`]);
        ws.addEventListener('open', () => resolve());
        ws.addEventListener('error', () => reject(new Error('rejected')));
      }),
  );

  // 2. Connect simulated Muse MV3 extension
  let pendingTaskId = null;
  const activeApprovals = [];
  const receivedTurns = [];

  const extWs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, ['muse-agent-bridge', `auth.${encodeTokenHex(token)}`]);
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', reject);
  });
  t.after(() => extWs.close());
  assert.equal(extWs.protocol, 'muse-agent-bridge');

  extWs.addEventListener('message', (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.type === 'RUN_TURN') {
      receivedTurns.push(msg);
      pendingTaskId = msg.taskId;
      activeApprovals.push({
        id: 'muse_ap_live',
        kind: 'tool_approval',
        title: '允许八千代访问网页？',
        description: 'https://muse.ai 请求确认操作',
        options: [
          { index: 0, label: 'Allow', role: 'approve' },
          { index: 1, label: 'Deny', role: 'deny' },
        ],
        url: 'https://muse.ai/',
      });
      extWs.send(
        JSON.stringify({
          type: 'APPROVALS_UPDATE',
          tabUrl: 'https://muse.ai/',
          authState: 'READY',
          approvals: activeApprovals,
        }),
      );
      return;
    }

    if (msg.type === 'RPC_REQUEST') {
      if (msg.action === 'GET_APPROVALS') {
        extWs.send(
          JSON.stringify({
            type: 'RPC_RESPONSE',
            reqId: msg.reqId,
            ok: true,
            data: { tabUrl: 'https://muse.ai/', authState: 'READY', approvals: activeApprovals },
          }),
        );
        return;
      }
      if (msg.action === 'RESPOND_APPROVAL') {
        activeApprovals.length = 0;
        extWs.send(
          JSON.stringify({
            type: 'RPC_RESPONSE',
            reqId: msg.reqId,
            ok: true,
            data: { clickedLabel: 'Allow', approvals: [] },
          }),
        );
        setTimeout(() => {
          extWs.send(
            JSON.stringify({
              type: 'TASK_DONE',
              taskId: pendingTaskId,
              text: 'hi 玛 🌙 元旦快乐呀！',
              attachments: [{ filename: 'card.png', mimeType: 'image/png', base64: TINY_PNG.toString('base64'), kind: 'image' }],
              tabUrl: 'https://muse.ai/',
              authState: 'READY',
            }),
          );
        }, 30);
        return;
      }
      if (msg.action === 'LIST_CHATS') {
        extWs.send(
          JSON.stringify({
            type: 'RPC_RESPONSE',
            reqId: msg.reqId,
            ok: true,
            data: { chats: [{ title: 'QQ小群', active: true }], threadUrl: 'https://muse.ai/' },
          }),
        );
        return;
      }
      if (msg.action === 'GET_MESSAGES') {
        extWs.send(
          JSON.stringify({
            type: 'RPC_RESPONSE',
            reqId: msg.reqId,
            ok: true,
            data: { messages: [{ role: 'assistant', content: '主动同步内容', text: '主动同步内容' }], count: 1, threadUrl: 'https://muse.ai/' },
          }),
        );
        return;
      }
      if (msg.action === 'DUMP_DOM') {
        extWs.send(
          JSON.stringify({
            type: 'RPC_RESPONSE',
            reqId: msg.reqId,
            ok: true,
            data: { url: 'https://muse.ai/', authState: 'READY', counts: { messages: 2, assistant: 1, user: 1 } },
          }),
        );
      }
    }
  });

  extWs.send(JSON.stringify({ type: 'HELLO', version: '1.0.0', tabUrl: 'https://muse.ai/', authState: 'READY' }));
  await waitUntil(async () => true, 'noop', 40);

  const health = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(health.bridge, 'muse-agent-bridge');
  assert.equal(health.extensionConnected, true);
  assert.equal(health.loggedIn, true);

  // 3. Send OpenAI multimodal request with inline image_url + UTF-8 x-muse-chat header
  const chatPromise = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
      'x-muse-chat': encodeURIComponent('QQ小群'),
    },
    body: JSON.stringify({
      model: 'muse',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hi' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG.toString('base64')}` } },
          ],
        },
      ],
    }),
  }).then((r) => r.json());

  await waitUntil(() => receivedTurns.length === 1 && activeApprovals.length === 1, 'muse turn awaiting approval');
  assert.equal(receivedTurns[0].chat, 'QQ小群');
  assert.equal(receivedTurns[0].files.length, 1);

  const respRes = await fetch(`${base}/v1/approvals/respond`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'muse_ap_live', decision: 'approve' }),
  }).then((r) => r.json());
  assert.equal(respRes.ok, true);

  const chatData = await chatPromise;
  assert.equal(chatData.choices[0].message.content, 'hi 玛 🌙 元旦快乐呀！');
  assert.equal(chatData.attachments.length, 1);
  const dlOk = await fetch(`${base}${chatData.attachments[0].downloadPath}`, { headers: authHeaders });
  assert.equal(dlOk.status, 200);
  assert.equal(Buffer.from(await dlOk.arrayBuffer()).equals(TINY_PNG), true);

  const chats = await fetch(`${base}/v1/muse/chats`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(chats.chats[0].title, 'QQ小群');
  const history = await fetch(`${base}/v1/muse/chat?max=5`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(history.messages[0].content, '主动同步内容');
  const dom = await fetch(`${base}/v1/muse/dom-dump`, { headers: authHeaders }).then((r) => r.json());
  assert.equal(dom.counts.messages, 2);
});

test('BridgeManager + SetupService builtin Muse bridge boots with zero vendor dir and syncs extension health', async (t) => {
  const tmpExt = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-muse-ext-prep-'));
  t.after(() => fs.rmSync(tmpExt, { recursive: true, force: true }));

  const defaultConfigJs = 'export const DEFAULT_BRIDGE_CONFIG = {};\n';
  fs.writeFileSync(path.join(tmpExt, 'config.js'), defaultConfigJs);
  assert.equal(prepareMuseExtension(tmpExt, 18998, 'muse-tok'), true);
  assert.equal(fs.readFileSync(path.join(tmpExt, 'config.js'), 'utf8'), defaultConfigJs);
  const written = JSON.parse(fs.readFileSync(path.join(tmpExt, 'config.local.json'), 'utf8'));
  assert.equal(written.wsUrl, 'ws://127.0.0.1:18998/ws');
  assert.equal(written.token, 'muse-tok');

  const freePort = await new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });

  const cfg = {
    qq: { group_id: 1006088669, owner_qq: 1902068612, owner_name: '玛' },
    agents: {
      muse: { openai_base_url: `http://127.0.0.1:${freePort}/v1`, api_key: 'muse-local' },
    },
  };
  const bridges = { muse: new OpenAIBridgeClient('muse', cfg.agents.muse) };
  const onebot = new OneBotManager({ qq: cfg.qq, agents: cfg.agents });
  const bridgeRoot = isolatedBridgeRoot();
  const mgr = new BridgeManager({ rootDir: bridgeRoot, config: cfg, bridges });
  const setup = new SetupService({ rootDir: bridgeRoot, config: cfg, onebot, bridges, bridgeManager: mgr });

  let extWs = null;
  t.after(() => {
    extWs?.close();
    setup.dispose();
    mgr.stopAll();
    onebot.stop();
    fs.rmSync(bridgeRoot, { recursive: true, force: true });
  });

  await mgr.ensureAll();
  await waitUntil(() => mgr.getStatus().muse.state === 'running', 'builtin muse bridge became ready', 6000);
  const beforeHealth = await bridges.muse.checkHealth();
  assert.equal(beforeHealth.ok, true);
  assert.equal(beforeHealth.extensionConnected, false);
  assert.equal(setup.getStatus().steps.find((s) => s.id === 'muse_login').done, false);

  const mainRes = await setup.runAction('muse_main_setup');
  assert.equal(mainRes.ok, true);
  assert.match(mainRes.extPath, /muse-agent-bridge[\\/]extension$/);

  extWs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${freePort}/ws`, ['muse-agent-bridge', `auth.${encodeTokenHex('muse-local')}`]);
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', reject);
  });
  extWs.send(JSON.stringify({ type: 'HELLO', version: '1.0.0', tabUrl: 'https://muse.ai/', authState: 'READY' }));
  await new Promise((r) => setTimeout(r, 80));

  const afterHealth = await bridges.muse.checkHealth();
  assert.equal(afterHealth.ok, true);
  assert.equal(afterHealth.extensionConnected, true);
  assert.equal(afterHealth.museLoggedIn, true);
  assert.equal(afterHealth.extensionOutdated, true);
  assert.equal(setup.getStatus().steps.find((s) => s.id === 'muse_login').done, false);
  const { version } = JSON.parse(fs.readFileSync(path.join(mainRes.extPath, 'manifest.json'), 'utf8'));
  extWs.send(JSON.stringify({ type: 'HELLO', version, contentVersion: version, tabUrl: 'https://muse.ai/', authState: 'READY' }));
  for (let i = 0; i < 20 && (await bridges.muse.checkHealth()).extensionOutdated; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(bridges.muse.lastHealth.extensionOutdated, false);
  assert.equal(setup.getStatus().steps.find((s) => s.id === 'muse_login').done, true);
});
