import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BridgeManager, prepareGeminiExtension } from '../src/bridge-manager.mjs';
import { createGeminiAgentDaemon } from '../src/gemini-agent-bridge/daemon.mjs';
import { MediaStore } from '../src/media-store.mjs';
import { OneBotManager } from '../src/onebot.mjs';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';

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
  assert.deepEqual(manifest.host_permissions, ['https://gemini.google.com/*']);
  assert.equal(manifest.permissions.includes('cookies'), false);
});

test('GeminiAgentDaemon: subprotocol auth, uploads security, non-blocking mid-turn approval, attachments & dom-dump', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-gem-daemon-'));
  const token = 'test-gem-secret';
  const daemon = createGeminiAgentDaemon({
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

test('BridgeManager builtin Gemini Agent bridge boots with zero vendor dir and prepareGeminiExtension writes config.js', async (t) => {
  const tmpExt = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-ext-prep-'));
  t.after(() => fs.rmSync(tmpExt, { recursive: true, force: true }));

  fs.writeFileSync(path.join(tmpExt, 'config.js'), 'export const DEFAULT_BRIDGE_CONFIG = {};\n');
  assert.equal(prepareGeminiExtension(tmpExt, 18999, 'tok-xyz'), true);
  const written = fs.readFileSync(path.join(tmpExt, 'config.js'), 'utf8');
  assert.match(written, /ws:\/\/127\.0\.0\.1:18999\/ws/);
  assert.match(written, /"token": "tok-xyz"/);
  assert.match(written, /"preferMode": "agent"/);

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
  const mgr = new BridgeManager({ rootDir: ROOT_DIR, config: cfg, bridges });
  t.after(() => {
    mgr.stopAll();
    // Restore default config.js port back to 8765
    prepareGeminiExtension(path.join(ROOT_DIR, 'src', 'gemini-agent-bridge', 'extension'), 8765, 'gemini-bridge');
  });

  await mgr.ensureAll();
  await waitUntil(() => mgr.getStatus().gemini.state === 'running', 'builtin gemini bridge became ready', 6000);
  const h = await bridges.gemini.checkHealth();
  assert.equal(h.ok, true);
  assert.equal(h.extensionConnected, false);
});
