import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import test from 'node:test';
import { ConfigStore } from '../src/config-store.mjs';
import { logger } from '../src/logger.mjs';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { GroupOrchestrator, diffProactiveMessages } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';

function makeMockBridgeServer(state) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock' }] }));
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/v1/muse/chat' || url.pathname === '/v1/agent/messages')) {
      const payload = typeof state.onPoll === 'function' ? state.onPoll(url) : state.pollPayload;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const reply = typeof state.onChat === 'function' ? state.onChat(body) : 'ok';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply } }] }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () => {
          server.closeAllConnections?.();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}

function makeFakeOneBot() {
  const sent = [];
  const ob = Object.assign(new EventEmitter(), {
    sent,
    getStatus: () => ({
      muse: { connected: true, qqOnline: true },
      gemini: { connected: true, qqOnline: true },
    }),
    isConnected: () => true,
    async sendGroupMessage(agentKey, groupId, text) {
      sent.push({ agentKey, groupId, text });
      return { message_id: sent.length };
    },
    stop() {},
  });
  return ob;
}

test('config defaults enable proactive push for both agents and keep endpoint synced on port change', async () => {
  const example = JSON.parse(await fs.readFile(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.equal(example.agents.muse.proactive_poll.enabled, true);
  assert.equal(example.agents.gemini.proactive_poll.enabled, true);

  const store = new ConfigStore({ config: structuredClone(example) });
  store.applyPatch({
    agents: {
      muse: { openai_base_url: 'http://127.0.0.1:18787/v1' },
      gemini: { openai_base_url: 'http://127.0.0.1:18766/v1' },
    },
  });
  assert.match(store.config.agents.muse.proactive_poll.endpoint, /^http:\/\/127\.0\.0\.1:18787\/v1\/muse\/chat\b/);
  assert.match(store.config.agents.gemini.proactive_poll.endpoint, /^http:\/\/127\.0\.0\.1:18766\/v1\/agent\/messages\b/);

  // Empty endpoint derives automatically from openai_base_url when proactive_poll is enabled.
  const bridge = new OpenAIBridgeClient('gemini', {
    openai_base_url: 'http://127.0.0.1:18766/v1',
    proactive_poll: { enabled: true, endpoint: '', interval_ms: 15000 },
  });
  assert.equal(typeof bridge.resolveProactiveEndpoint, 'function');
  assert.match(bridge.resolveProactiveEndpoint(), /^http:\/\/127\.0\.0\.1:18766\/v1\/agent\/messages\b/);
});

test('multi-bubble proactive burst (Muse morning 2 messages) pushes ALL messages in order without dropping the first', async (t) => {
  const museState = {
    pollPayload: {
      ok: true,
      threadUrl: 'https://muse.ai/',
      generating: false,
      authState: 'READY',
      messages: [
        { id: 'u1', role: 'user', content: '我们要一起睡' },
        { id: 'a1', role: 'assistant', content: '好，左边翅膀是我，右边翅膀是 Gemini，晚安。' },
      ],
    },
    onChat: () => 'ok',
  };
  const geminiChats = [];
  const geminiState = {
    pollPayload: { ok: true, tabUrl: 'https://gemini.google.com/agent', generating: false, authState: 'READY', messages: [] },
    onChat: (body) => {
      geminiChats.push(body.messages[0].content);
      return '[PASS]';
    },
  };
  const museSrv = await makeMockBridgeServer(museState);
  const gemSrv = await makeMockBridgeServer(geminiState);
  t.after(async () => {
    await museSrv.close();
    await gemSrv.close();
  });

  const config = {
    qq: { group_id: 1006088669, owner_qq: 1902068612, owner_name: '玛', napcat_mode: 'reverse_ws' },
    agents: {
      muse: {
        display_name: '八千代',
        qq: 20001,
        openai_base_url: museSrv.baseUrl,
        api_key: 'm',
        proactive_poll: { enabled: true, endpoint: '', interval_ms: 15000 },
      },
      gemini: {
        display_name: 'Gemini',
        qq: 20002,
        openai_base_url: gemSrv.baseUrl,
        api_key: 'g',
        proactive_poll: { enabled: true, endpoint: '', interval_ms: 15000 },
      },
    },
    routing: { paused: false, default_first_responder: 'muse', proactive_bot_to_bot: true, max_bot_hops: 2, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };
  const onebot = makeFakeOneBot();
  const bridges = {
    muse: new OpenAIBridgeClient('muse', config.agents.muse),
    gemini: new OpenAIBridgeClient('gemini', config.agents.gemini),
  };
  const orch = new GroupOrchestrator({ config, onebot, bridges, proactiveSettleMs: 0 });
  t.after(() => orch.stop());

  // Capture initial baseline.
  await orch._pollAgentProactive('muse');
  assert.equal(onebot.sent.length, 0);

  // Two proactive morning messages arrive together (like Screenshot 1 at 8:32).
  museState.pollPayload = {
    ...museState.pollPayload,
    messages: [
      ...museState.pollPayload.messages,
      { id: 'a2', role: 'assistant', content: '早上好，玛 🌙 昨晚一点半才睡，先不催你干活。' },
      { id: 'a3', role: 'assistant', content: 'HLTV Top 20 今天揭晓第 11 名：b1t (NAVI)。' },
    ],
  };

  await orch._pollAgentProactive('muse');
  const museSent = onebot.sent.filter((m) => m.agentKey === 'muse').map((m) => m.text);
  assert.deepEqual(museSent, [
    '早上好，玛 🌙 昨晚一点半才睡，先不催你干活。',
    'HLTV Top 20 今天揭晓第 11 名：b1t (NAVI)。',
  ]);
  // Gemini should receive ONE follow-up turn containing BOTH proactive messages.
  assert.equal(geminiChats.length, 1);
  assert.match(geminiChats[0], /早上好，玛/);
  assert.match(geminiChats[0], /HLTV Top 20/);
});

for (const arrival of ['with PASS', 'before next reply', 'inserted after later turns', 'sliding window']) {
  test(`Muse notification ${arrival} is delivered once, without re-sending the native reply or older history`, async (t) => {
    const messages = [{ id: 'a0', role: 'assistant', content: '旧回答' }];
    const reminder = { id: 'notice', role: 'assistant', content: '新番外更新了' };
    let turn = 0;
    const server = await makeMockBridgeServer({
      onPoll: url => ({ ok: true, count: messages.length, messages: messages.slice(-Number(url.searchParams.get('max'))) }),
      onChat: () => {
        turn++;
        if (turn === 2 && arrival === 'before next reply') messages.push(reminder);
        const reply = turn === 1 ? '[PASS]' : '普通回答' + turn;
        messages.push({ id: 'u' + turn, role: 'user', content: '群聊同步' }, { id: 'a' + turn, role: 'assistant', content: reply });
        if (turn === 1 && (arrival === 'with PASS' || arrival === 'sliding window')) messages.push(reminder);
        return reply;
      },
    });
    t.after(() => server.close());
    const endpoint = arrival === 'sliding window' ? `${server.baseUrl}/muse/chat?max=5` : '';
    const muse = { qq: 3, openai_base_url: server.baseUrl, proactive_poll: { enabled: true, endpoint } };
    const config = {
      qq: { group_id: 1, owner_qq: 2 }, agents: { muse },
      routing: { proactive_bot_to_bot: false, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
    };
    const onebot = makeFakeOneBot();
    const orch = new GroupOrchestrator({ config, onebot, bridges: { muse: new OpenAIBridgeClient('muse', muse) }, proactiveSettleMs: 1 });
    t.after(() => orch.stop());
    const poll = () => orch._pollAgentProactive('muse');
    const events = [];
    const collect = e => {
      if (e.message.startsWith('PROACTIVE_POLL ')) events.push(JSON.parse(e.message.slice('PROACTIVE_POLL '.length)));
    };
    logger.on('entry', collect);
    t.after(() => logger.off('entry', collect));
    await poll();
    await orch.handleSimulatedOwnerMessage('消息一');
    await orch.handleSimulatedOwnerMessage('消息二');
    if (arrival === 'sliding window') await orch.handleSimulatedOwnerMessage('消息三');
    if (arrival === 'inserted after later turns') {
      await orch.handleSimulatedOwnerMessage('消息三');
      await orch.handleSimulatedOwnerMessage('消息四');
      messages.splice(3, 0, reminder);
      messages.unshift({ id: 'old', role: 'assistant', content: '上翻加载的旧历史' });
    }
    await poll();
    await poll();
    const expected = Array.from({ length: turn - 1 }, (_, i) => '普通回答' + (i + 2));
    assert.deepEqual(onebot.sent.map(m => m.text), [...expected, reminder.content]);
    assert.deepEqual(orch.transcript.filter(m => m.source.includes('proactive_poll')).map(m => m.text), [reminder.content]);
    if (arrival === 'inserted after later turns') {
      assert.ok(events.some(e => e.stage === 'poll' && e.insertedCount === 1 && e.pendingCount === 1));
    } else {
      assert.ok(events.some(e => e.stage === 'after_turn' && e.pendingCount === 1 && (e.echoCount || e.passCount)));
    }
    assert.equal(events.filter(e => e.stage === 'captured').length, 1);
  });
}

test('proactive diagnostics distinguish an unreadable Muse page from an empty or truncated snapshot without leaking content', async (t) => {
  let payload = { ok: false, detail: 'extension_disconnected' };
  const server = await makeMockBridgeServer({ onPoll: () => payload });
  t.after(() => server.close());
  const bridge = new OpenAIBridgeClient('muse', { openai_base_url: server.baseUrl, proactive_poll: { enabled: true } });
  const traces = [];
  const collect = e => { if (e.message.startsWith('PROACTIVE_READ ')) traces.push(e.message); };
  logger.on('entry', collect);
  t.after(() => logger.off('entry', collect));
  for (const state of [payload, { frozen: true }, { busy: true }, { historyReady: false }, { authState: 'LOGIN_REQUIRED' }, { messages: {} }, { messages: [], threadUrl: null }]) {
    payload = state;
    assert.equal(await bridge.fetchProactiveSnapshot(), null);
  }
  payload = { messages: [], count: 0 };
  await bridge.fetchProactiveSnapshot();
  payload = { threadUrl: 'https://muse.ai/private-thread', count: 80, messages: [{ id: 'private-id', role: 'assistant', content: 'private-message' }] };
  await bridge.fetchProactiveSnapshot();
  assert.doesNotMatch(traces.join(''), /private-|127\.0\.0\.1/);
  const reads = traces.map(line => JSON.parse(line.slice('PROACTIVE_READ '.length)));
  assert.deepEqual(reads.map(r => r.reasonCode || r.result), ['EXTENSION_DISCONNECTED', 'TAB_FROZEN', 'BUSY', 'HISTORY_NOT_READY', 'AUTH_NOT_READY', 'INVALID_MESSAGES', 'NO_TAB', 'ok', 'ok']);
  assert.equal(reads.at(-2).count, 0);
  assert.equal(reads.at(-1).rows, 80);
  assert.equal(reads.at(-1).count, 1);
});

test('Gemini [PASS] turn is never pushed by proactive poller, while subsequent proactive message IS pushed', async (t) => {
  const geminiMessages = [
    { role: 'user', content: '我们要一起睡' },
    { role: 'assistant', content: '翅膀可以当，晚安玛。' },
  ];
  const geminiState = {
    onPoll: () => ({
      ok: true,
      tabUrl: 'https://gemini.google.com/agent',
      generating: false,
      authState: 'READY',
      messages: [...geminiMessages],
    }),
    onChat: () => {
      geminiMessages.push({ role: 'user', content: '八千代：好，左边翅膀是我' });
      geminiMessages.push({ role: 'assistant', content: '[PASS]' });
      return '[PASS]';
    },
  };
  const gemSrv = await makeMockBridgeServer(geminiState);
  t.after(() => gemSrv.close());

  const config = {
    qq: { group_id: 1006088669, owner_qq: 1902068612, owner_name: '玛', napcat_mode: 'reverse_ws' },
    agents: {
      gemini: {
        display_name: 'Gemini',
        qq: 20002,
        openai_base_url: gemSrv.baseUrl,
        api_key: 'g',
        proactive_poll: { enabled: true, endpoint: `${gemSrv.baseUrl}/agent/messages?max=15`, interval_ms: 15000 },
      },
    },
    routing: { paused: false, default_first_responder: 'gemini', proactive_bot_to_bot: false, max_bot_hops: 0, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };
  const onebot = makeFakeOneBot();
  const bridges = { gemini: new OpenAIBridgeClient('gemini', config.agents.gemini) };
  const orch = new GroupOrchestrator({ config, onebot, bridges, proactiveSettleMs: 0 });
  t.after(() => orch.stop());

  await orch._pollAgentProactive('gemini');
  await orch.handleSimulatedOwnerMessage('八千代说晚安了');
  assert.equal(onebot.sent.length, 0);

  // Polling right after a [PASS] turn must NOT broadcast [PASS].
  await orch._pollAgentProactive('gemini');
  assert.equal(onebot.sent.length, 0);
  assert.equal(orch.transcript.some((m) => m.role === 'gemini' && m.text.includes('PASS')), false);

  // Hours later Gemini sends a proactive scheduled message (like Screenshot 2 at 4:12 AM).
  geminiMessages.push({ role: 'assistant', content: '玛，中午好。Dwell 那边还留着凌晨没收完的尾巴。' });
  await orch._pollAgentProactive('gemini');
  assert.deepEqual(
    onebot.sent.map((m) => m.text),
    ['玛，中午好。Dwell 那边还留着凌晨没收完的尾巴。'],
  );
});

test('multi-bubble Dwell reply is not duplicated as a fake proactive message', async (t) => {
  const domMessages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '旧回复' },
  ];
  const geminiState = {
    onPoll: () => ({
      ok: true,
      tabUrl: 'https://gemini.google.com/agent',
      generating: false,
      authState: 'READY',
      messages: [...domMessages],
    }),
    onChat: () => {
      domMessages.push({ role: 'user', content: '我们要一起睡' });
      domMessages.push({ role: 'assistant', content: '翅膀可以当，就是先提醒你一句。' });
      domMessages.push({ role: 'assistant', content: '行啦，快把手机扣枕头边闭眼吧。\n\n晚安玛。' });
      return '翅膀可以当，就是先提醒你一句。\n\n行啦，快把手机扣枕头边闭眼吧。\n\n晚安玛。';
    },
  };
  const gemSrv = await makeMockBridgeServer(geminiState);
  t.after(() => gemSrv.close());

  const config = {
    qq: { group_id: 1, owner_qq: 2, owner_name: '玛', napcat_mode: 'reverse_ws' },
    agents: {
      gemini: {
        display_name: 'Gemini',
        qq: 20002,
        openai_base_url: gemSrv.baseUrl,
        api_key: 'g',
        proactive_poll: { enabled: true, endpoint: `${gemSrv.baseUrl}/agent/messages?max=15`, interval_ms: 15000 },
      },
    },
    routing: { paused: false, default_first_responder: 'gemini', proactive_bot_to_bot: false, max_bot_hops: 0, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };
  const onebot = makeFakeOneBot();
  const bridges = { gemini: new OpenAIBridgeClient('gemini', config.agents.gemini) };
  const orch = new GroupOrchestrator({ config, onebot, bridges, proactiveSettleMs: 0 });
  t.after(() => orch.stop());

  await orch._pollAgentProactive('gemini');
  await orch.handleSimulatedOwnerMessage('我们要一起睡');
  assert.equal(onebot.sent.length, 1);

  // Subsequent poll must NOT re-broadcast the second bubble!
  await orch._pollAgentProactive('gemini');
  assert.equal(onebot.sent.length, 1);
});

test('in-progress streaming proactive message waits until generation stops and text settles', async (t) => {
  let pollCount = 0;
  let generating = false;
  let messages = [{ id: 'a1', role: 'assistant', content: '晚安' }];
  const museState = {
    onPoll: () => {
      pollCount += 1;
      return { ok: true, threadUrl: 'https://muse.ai/', generating, authState: 'READY', messages: [...messages] };
    },
  };
  const museSrv = await makeMockBridgeServer(museState);
  t.after(() => museSrv.close());

  const config = {
    qq: { group_id: 1, owner_qq: 2, owner_name: '玛', napcat_mode: 'reverse_ws' },
    agents: {
      muse: {
        display_name: '八千代',
        qq: 20001,
        openai_base_url: museSrv.baseUrl,
        api_key: 'm',
        proactive_poll: { enabled: true, endpoint: `${museSrv.baseUrl}/muse/chat?max=15`, interval_ms: 15000 },
      },
    },
    routing: { paused: false, default_first_responder: 'muse', proactive_bot_to_bot: false, max_bot_hops: 0, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };
  const onebot = makeFakeOneBot();
  const bridges = { muse: new OpenAIBridgeClient('muse', config.agents.muse) };
  const orch = new GroupOrchestrator({ config, onebot, bridges, proactiveSettleMs: 25 });
  t.after(() => orch.stop());

  // Baseline
  await orch._pollAgentProactive('muse');
  assert.equal(onebot.sent.length, 0);

  // Half-written message while page reports generating=true -> must NOT broadcast!
  generating = true;
  messages = [
    { id: 'a1', role: 'assistant', content: '晚安' },
    { id: 'a2', role: 'assistant', content: '早上好，玛（还在输出' },
  ];
  await orch._pollAgentProactive('muse');
  assert.equal(onebot.sent.length, 0);

  // Generation finishes -> settles and broadcasts the complete text exactly once.
  generating = false;
  messages = [
    { id: 'a1', role: 'assistant', content: '晚安' },
    { id: 'a2', role: 'assistant', content: '早上好，玛！这是完整的主动消息。' },
  ];
  await orch._pollAgentProactive('muse');
  assert.deepEqual(
    onebot.sent.map((m) => m.text),
    ['早上好，玛！这是完整的主动消息。'],
  );
  assert.ok(pollCount >= 3);
});

test('switching native thread URL or disjoint history re-baselines silently instead of leaking old messages', async (t) => {
  let threadUrl = 'https://muse.ai/thread/group';
  let messages = [
    { id: 'g1', role: 'user', content: '群消息' },
    { id: 'g2', role: 'assistant', content: '群回复' },
  ];
  const museSrv = await makeMockBridgeServer({
    onPoll: () => ({ ok: true, threadUrl, generating: false, authState: 'READY', messages }),
  });
  t.after(() => museSrv.close());

  const config = {
    qq: { group_id: 1, owner_qq: 2, owner_name: '玛', napcat_mode: 'reverse_ws' },
    agents: {
      muse: {
        display_name: '八千代',
        qq: 20001,
        openai_base_url: museSrv.baseUrl,
        api_key: 'm',
        proactive_poll: { enabled: true, endpoint: `${museSrv.baseUrl}/muse/chat?max=15`, interval_ms: 15000 },
      },
    },
    routing: { paused: false, default_first_responder: 'muse', proactive_bot_to_bot: false, max_bot_hops: 0, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };
  const onebot = makeFakeOneBot();
  const bridges = { muse: new OpenAIBridgeClient('muse', config.agents.muse) };
  const orch = new GroupOrchestrator({ config, onebot, bridges, proactiveSettleMs: 0 });
  t.after(() => orch.stop());

  await orch._pollAgentProactive('muse');
  // User opens another private thread -> must NOT push old assistant reply to QQ group!
  threadUrl = 'https://muse.ai/thread/private';
  messages = [
    { id: 'p1', role: 'user', content: '私人问题' },
    { id: 'p2', role: 'assistant', content: '不该泄露的私人历史回复' },
  ];
  await orch._pollAgentProactive('muse');
  assert.equal(onebot.sent.length, 0);

  // Even on the same URL (SPA chat switch) with completely disjoint history -> silent re-baseline!
  messages = [
    { id: 'x1', role: 'user', content: '另一个会话' },
    { id: 'x2', role: 'assistant', content: '也不该泄露' },
  ];
  await orch._pollAgentProactive('muse');
  assert.equal(onebot.sent.length, 0);
});

test('no-op proactive poll does not emit state churn or block control actions, and disconnected snapshot does not wipe baseline', async (t) => {
  let payload = {
    ok: true,
    threadUrl: 'https://muse.ai/',
    generating: false,
    authState: 'READY',
    messages: [{ id: 'a1', role: 'assistant', content: '第一条' }],
  };
  const museSrv = await makeMockBridgeServer({ onPoll: () => payload });
  t.after(() => museSrv.close());

  const config = {
    qq: { group_id: 1, owner_qq: 2, owner_name: '玛', napcat_mode: 'reverse_ws' },
    agents: {
      muse: {
        display_name: '八千代',
        qq: 20001,
        openai_base_url: museSrv.baseUrl,
        api_key: 'm',
        proactive_poll: { enabled: true, endpoint: `${museSrv.baseUrl}/muse/chat?max=15`, interval_ms: 15000 },
      },
    },
    routing: { paused: false, default_first_responder: 'muse', proactive_bot_to_bot: false, max_bot_hops: 0, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };
  const onebot = makeFakeOneBot();
  const bridges = { muse: new OpenAIBridgeClient('muse', config.agents.muse) };
  const orch = new GroupOrchestrator({ config, onebot, bridges, proactiveSettleMs: 0 });
  t.after(() => orch.stop());

  await orch._pollAgentProactive('muse');

  const stateEvents = [];
  orch.on('hub_event', (evt) => {
    if (evt.type === 'state') stateEvents.push(evt);
  });

  // Unchanged poll must not spam SSE state events.
  await orch._pollAgentProactive('muse');
  assert.equal(stateEvents.length, 0);

  // Brief extension disconnect must NOT wipe baseline; next reconnect picks up messages sent during disconnect.
  payload = { ok: false, messages: [], detail: 'extension_disconnected' };
  await orch._pollAgentProactive('muse');
  assert.equal(onebot.sent.length, 0);

  payload = {
    ok: true,
    threadUrl: 'https://muse.ai/',
    generating: false,
    authState: 'READY',
    messages: [
      { id: 'a1', role: 'assistant', content: '第一条' },
      { id: 'a2', role: 'assistant', content: '断线重连后捕获的新主动消息' },
    ],
  };
  await orch._pollAgentProactive('muse');
  assert.deepEqual(onebot.sent.map((m) => m.text), ['断线重连后捕获的新主动消息']);
});

test('Web console exposes proactive push toggles for BOTH Muse and Gemini in Control Center and Settings', async () => {
  const html = await fs.readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
  const js = await fs.readFile(new URL('../src/web/app.js', import.meta.url), 'utf8');
  assert.match(html, /id="proactivePush"/);
  assert.match(js, /agent\.\$\{esc\(k\)\}\.proactive_poll_enabled/);
  assert.match(js, /agent\.\$\{k\}\.proactive_poll_enabled/);
  assert.match(js, /#proactivePush/);
});

test('diffProactiveMessages handles sliding window, duplicate texts, and upward hydration accurately', () => {
  const state = {
    initialized: true,
    threadUrl: 'https://gemini.google.com/agent',
    seenIds: new Set(),
    tail: [
      { id: '', role: 'user', text: 'u1' },
      { id: '', role: 'assistant', text: '好的' },
      { id: '', role: 'user', text: 'u2' },
      { id: '', role: 'assistant', text: '好的' },
    ],
  };

  // Sliding max=4 window with 2 new proactive messages including repeated text.
  const slide = diffProactiveMessages(state, {
    threadUrl: 'https://gemini.google.com/agent',
    messages: [
      { id: '', role: 'user', text: 'u2' },
      { id: '', role: 'assistant', text: '好的' },
      { id: '', role: 'assistant', text: '好的' },
      { id: '', role: 'assistant', text: '新提醒' },
    ],
  });
  assert.equal(slide.action, 'diff');
  assert.deepEqual(slide.newMessages.map((m) => m.text), ['好的', '新提醒']);

  // Upward history hydration prepending older items must NOT replay them.
  const hydrated = diffProactiveMessages(state, {
    threadUrl: 'https://gemini.google.com/agent',
    messages: [
      { id: '', role: 'user', text: 'u0' },
      { id: '', role: 'assistant', text: '很早以前的回复' },
      ...state.tail,
      { id: '', role: 'assistant', text: '刚发的新消息' },
    ],
  });
  assert.equal(hydrated.action, 'diff');
  assert.deepEqual(hydrated.newMessages.map((m) => m.text), ['刚发的新消息']);
});

test('settle check catches streaming growth even when an older extension omits the generating flag', async (t) => {
  let reads = 0;
  const museSrv = await makeMockBridgeServer({
    onPoll: () => {
      reads += 1;
      if (reads === 1) return { ok: true, messages: [{ role: 'assistant', content: '旧消息' }] };
      if (reads === 2) return { ok: true, messages: [{ role: 'assistant', content: '旧消息' }, { role: 'assistant', content: '早上好，玛（半句' }] };
      return { ok: true, messages: [{ role: 'assistant', content: '旧消息' }, { role: 'assistant', content: '早上好，玛！完整版来啦。' }] };
    },
  });
  t.after(() => museSrv.close());

  const config = {
    qq: { group_id: 1, owner_qq: 2, owner_name: '玛', napcat_mode: 'reverse_ws' },
    agents: {
      muse: {
        display_name: '八千代',
        qq: 20001,
        openai_base_url: museSrv.baseUrl,
        api_key: 'm',
        proactive_poll: { enabled: true, endpoint: `${museSrv.baseUrl}/muse/chat?max=15`, interval_ms: 15000 },
      },
    },
    routing: { paused: false, default_first_responder: 'muse', proactive_bot_to_bot: false, max_bot_hops: 0, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };
  const onebot = makeFakeOneBot();
  const bridges = { muse: new OpenAIBridgeClient('muse', config.agents.muse) };
  const orch = new GroupOrchestrator({ config, onebot, bridges, proactiveSettleMs: 20 });
  t.after(() => orch.stop());

  await orch._pollAgentProactive('muse'); // read 1: baseline
  await orch._pollAgentProactive('muse'); // read 2 (partial) -> settle read 3 (full) -> settle read 4 (same full -> publish!)
  assert.deepEqual(onebot.sent.map((m) => m.text), ['早上好，玛！完整版来啦。']);
});

test('POST /api/config toggles proactive_poll_enabled for both agents and reflects in /api/state', async (t) => {
  const museSrv = await makeMockBridgeServer({ onPoll: () => ({ ok: true, messages: [] }) });
  const gemSrv = await makeMockBridgeServer({ onPoll: () => ({ ok: true, messages: [] }) });
  t.after(async () => {
    await museSrv.close();
    await gemSrv.close();
  });

  const config = {
    server: { host: '127.0.0.1', port: 0 },
    qq: { group_id: 1, owner_qq: 2, owner_name: '玛', napcat_mode: 'reverse_ws' },
    agents: {
      muse: { display_name: '八千代', qq: 20001, openai_base_url: museSrv.baseUrl, api_key: 'm', proactive_poll: { enabled: false, endpoint: '', interval_ms: 15000 } },
      gemini: { display_name: 'Gemini', qq: 20002, openai_base_url: gemSrv.baseUrl, api_key: 'g', proactive_poll: { enabled: false, endpoint: '', interval_ms: 15000 } },
    },
    routing: { paused: false, default_first_responder: 'alternate', proactive_bot_to_bot: true, max_bot_hops: 3, debounce_ms: 0, send_delay_min_ms: 0, send_delay_max_ms: 0 },
  };
  const onebot = makeFakeOneBot();
  const bridges = {
    muse: new OpenAIBridgeClient('muse', config.agents.muse),
    gemini: new OpenAIBridgeClient('gemini', config.agents.gemini),
  };
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges });
  const server = createHubServer({ config, onebot, bridges, orchestrator });
  t.after(async () => {
    server.dispose();
    orchestrator.stop();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const before = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(before.agents.muse.proactive_poll_enabled, false);
  assert.equal(before.agents.gemini.proactive_poll_enabled, false);

  const saved = await fetch(`${base}/api/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agents: {
        muse: { proactive_poll_enabled: true },
        gemini: { proactive_poll_enabled: true },
      },
    }),
  }).then((r) => r.json());
  assert.equal(saved.ok, true);
  assert.equal(saved.state.agents.muse.proactive_poll_enabled, true);
  assert.equal(saved.state.agents.gemini.proactive_poll_enabled, true);
});

test('both extension content/background scripts report generation/auth state and guard frozen tabs on GET_MESSAGES', async () => {
  const museContent = await fs.readFile(new URL('../src/muse-agent-bridge/extension/content-muse.js', import.meta.url), 'utf8');
  const museBg = await fs.readFile(new URL('../src/muse-agent-bridge/extension/background.js', import.meta.url), 'utf8');
  const gemContent = await fs.readFile(new URL('../src/gemini-agent-bridge/extension/content-agent.js', import.meta.url), 'utf8');
  const gemBg = await fs.readFile(new URL('../src/gemini-agent-bridge/extension/background.js', import.meta.url), 'utf8');

  assert.match(museContent, /generating:\s*isMuseGenerating\(\)/);
  assert.match(museContent, /historyReady:/);
  assert.match(museBg, /action === 'GET_MESSAGES' && tab\.frozen/);

  assert.match(gemContent, /generating:\s*isAgentGenerating\(\)/);
  assert.match(gemContent, /authState:\s*detectAuthState\(\)/);
  assert.match(gemBg, /action === 'GET_MESSAGES' && tab\.frozen/);
});
