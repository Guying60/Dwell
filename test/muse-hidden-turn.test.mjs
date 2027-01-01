import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const script = file => readFile(new URL(`../src/muse-agent-bridge/extension/${file}.js`, import.meta.url), 'utf8');
const content = await script('content-muse');
const shim = await script('page-keepalive');

// Replay the observed optimistic bubble, then "Still sending" at ~5s. Model a
// page that resumes its pending work on focus, without contacting a real chat.
async function replay({ hidden = true, pending = true, resume = true, transient = false, foregroundAt = Infinity } = {}) {
  let now = 0, clickedAt, replied = false;
  const events = [], focus = [], visibility = [], blur = [];
  const window = new EventTarget();
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  class Document extends EventTarget {
    get hidden() { return hidden; }
    get visibilityState() { return hidden ? 'hidden' : 'visible'; }
    hasFocus() { return !hidden; }
    querySelector() { return null; }
  }
  const page = new Document();
  const originalFocus = page.hasFocus;
  vm.runInNewContext(shim, { document: page, Document, window, Event, FocusEvent: Event, performance, setTimeout, clearTimeout });
  page.addEventListener('visibilitychange', event => {
    if (event.bubbles) visibility.push(page.visibilityState);
  });
  window.addEventListener('focus', () => {
    if (clickedAt == null || !page.hasFocus() || page.hidden) return;
    focus.push(now - clickedAt);
    if (resume && now - clickedAt >= 5000) replied = true;
  });
  window.addEventListener('blur', () => blur.push(page.hasFocus()));
  const input = { tagName: 'TEXTAREA', value: '' };
  const user = { role: 'user', id: 'u', text: 'fixture', el: {} };
  const reply = { role: 'assistant', id: 'a', text: 'answer', el: { querySelectorAll: () => [] } };
  let clicks = 0;
  const context = vm.createContext({
    window, document: new Document(), Event, AbortController, Date: { now: () => now },
    location: { href: 'https://muse.ai/' }, MutationObserver: class { disconnect() {} },
    chrome: { runtime: { sendMessage: async msg => { events.push(msg); } } },
    next(ms) {
      now += ms;
      if (hidden && clicks && now - clickedAt >= foregroundAt) {
        hidden = false;
        page.dispatchEvent(new Event('visibilitychange'));
        assert.equal(page.hasFocus, originalFocus);
      }
    },
    input, click() { clicks++; clickedAt = now; input.value = ''; },
    messages() {
      if (!clicks) return [];
      if (replied || (transient && now - clickedAt >= 5700)) return [{ ...user, sendState: 'sent' }, reply];
      return [{ ...user, sendState: pending && now - clickedAt >= 5000 ? 'pending' : 'unknown' }];
    },
  });
  // Keep runTurn, anchoring, delivery checks and both sides of the MAIN event bridge.
  vm.runInContext(content.slice(content.indexOf('  const CONTENT_VERSION'), content.indexOf('  function dumpDomDiagnostics')) + `
    waitForPageHydrated = async () => ({ input, authState: 'READY' });
    waitNextTick = async ms => next(ms);
    findComposerRoot = () => null;
    setInputValue = (el, value) => { el.value = value; };
    findSendButton = () => ({});
    reliableClick = click;
    collectMuseMessages = messages;
    isMuseGenerating = () => messages().length === 1;
    pushApprovalsIfChanged = () => [];
    detectAuthStateSync = () => 'READY';
  `, context);
  const result = await context.runTurn({ taskId: 'turn_test_01234567', prompt: 'fixture', timeoutMs: 45000 });
  assert.equal(clicks, 1);
  assert.equal(page.hasFocus, originalFocus);
  assert.equal(page.hasFocus(), !hidden);
  assert.equal(page.hidden, hidden);
  return { result, focus, events, visibility, blur };
}

test('hidden Muse resumes a pending send without a real tab switch or another click', async () => {
  const { result, focus, events, visibility, blur } = await replay();
  assert.ok(events.some(e => e.stage === 'native_send_state' && e.fields.nativePending));
  assert.equal(result.code || result.text, 'answer');
  assert.equal(result.deliveryState, 'anchored');
  assert.equal(focus.length, 1);
  assert.ok(focus[0] >= 6000 && focus[0] < 10000);
  assert.deepEqual(visibility, ['visible', 'visible', 'hidden']);
  assert.deepEqual(blur, [false]);
  assert.equal(events.filter(e => e.type === 'CONTENT_TURN_DELIVERY').length, 1);
});

test('switching to Muse during recovery restores native focus immediately and suppresses further wakes', async () => {
  const { focus, blur, result } = await replay({ resume: false, foregroundAt: 9000 });
  assert.equal(result.code, 'TIMEOUT');
  assert.equal(focus.length, 1);
  assert.deepEqual(blur, []);
});

test('persistent pending is bounded and a wake is never a delivery receipt', async () => {
  const { result, focus, events } = await replay({ resume: false });
  assert.equal(result.code, 'TIMEOUT');
  assert.equal(result.deliveryState, 'unknown');
  assert.equal(focus.length, 2);
  assert.ok(focus[1] - focus[0] >= 10000);
  assert.equal(events.filter(e => e.type === 'CONTENT_TURN_DELIVERY').length, 0);
});

test('foreground, transient pending and slow generation do not trigger recovery', async () => {
  for (const scenario of [{ hidden: false }, { transient: true }, { pending: false }]) {
    const { focus, events } = await replay(scenario);
    assert.deepEqual(focus, []);
    assert.ok(!events.some(e => e.stage === 'pending_wake'));
  }
});
