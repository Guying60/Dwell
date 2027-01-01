import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { OneBotManager } from '../src/onebot.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';

async function fixture(t) {
  const config = JSON.parse(await readFile(new URL('../config.example.json', import.meta.url)));
  const onebot = new OneBotManager(config);
  const bridges = {};
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges });
  const server = createHubServer({ config, onebot, bridges, orchestrator });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
    orchestrator.stop();
    onebot.stop();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, orchestrator };
}

test('dashboard assets revalidate with ETag and public APIs stay uncached', async (t) => {
  const { url } = await fixture(t);
  for (const asset of ['/', '/app.js', '/markdown.js', '/styles.css', '/favicon.svg']) {
    const first = await fetch(url + asset);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    assert.ok((await first.text()).length);
    const cached = await fetch(url + asset, { headers: { 'If-None-Match': etag } });
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), '');
    const stale = await fetch(url + asset, { headers: { 'If-None-Match': '"outdated"' } });
    assert.equal(stale.status, 200);
    await stale.body.cancel();
  }
  const state = await fetch(url + '/api/state');
  assert.equal(state.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await state.json()).transcript, []);
});

async function subscribe(t, url) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(url, { signal: controller.signal });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return async () => {
    // Diagnostic log events may interleave with compact state and message events.
    for (let i = 0; i < 50; i++) {
      while (!buffer.includes('\n\n')) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        buffer += value;
      }
      const index = buffer.indexOf('\n\n');
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const event = JSON.parse(frame.slice('data: '.length));
      if (event.type !== 'log') return event;
    }
    assert.fail('SSE log traffic starved state or message events');
  };
}

test('compact SSE sends history on connect, streams messages once and propagates clears', { timeout: 5000 }, async (t) => {
  const { url, orchestrator } = await fixture(t);
  const history = Array.from({ length: 80 }, (_, i) => ({ role: 'owner', text: '内容'.repeat(100) + i }));
  orchestrator.transcript = [...history];
  const compact = await subscribe(t, url + '/api/events?compact=1');
  const full = await subscribe(t, url + '/api/events');
  assert.deepEqual((await compact()).payload.transcript, history);
  assert.deepEqual((await full()).payload.transcript, history);

  orchestrator.updateRouting({ paused: true });
  const update = await compact();
  assert.equal(update.type, 'state');
  assert.equal(update.payload.routing.paused, true);
  assert.ok(update.payload.setup);
  assert.ok(!('transcript' in update.payload));
  assert.deepEqual((await full()).payload.transcript, history);

  const message = { role: 'gemini', text: '新消息' };
  orchestrator._recordTranscript(message);
  assert.deepEqual(await compact(), { type: 'message', payload: message });
  const reconnect = await subscribe(t, url + '/api/events?compact=1');
  assert.deepEqual((await reconnect()).payload.transcript, [...history.slice(1), message]);

  orchestrator.clearTranscript();
  assert.deepEqual((await compact()).payload.transcript, []);
  assert.deepEqual((await reconnect()).payload.transcript, []);
});
