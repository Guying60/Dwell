import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { formatTurnDiagnostic } from '../src/muse-agent-bridge/daemon.mjs';

test('Muse pending detection uses status metadata rather than ordinary user text', async () => {
  const source = await fs.readFile(new URL('../src/muse-agent-bridge/extension/content-muse.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function readNativeSendState(');
  const end = source.indexOf('\n  }', start) + 4;
  const ctx = vm.createContext({ SELECTORS: { message: '[data-message-item]' } });
  vm.runInContext(source.slice(start, end), ctx);
  const node = ({ attrs = {}, status = false, text = '', children = [] } = {}) => ({
    getAttribute: key => attrs[key] ?? null, matches: () => status,
    querySelectorAll: () => children, textContent: text, children, parentElement: null,
  });
  const spoken = node({ text: '仍在发送中' });
  assert.equal(ctx.readNativeSendState(spoken), 'unknown');
  assert.equal(ctx.readNativeSendState(node({ children: [node({ status: true, text: '仍在发送中' })] })), 'pending');
  assert.equal(ctx.readNativeSendState(node({ children: [node({ attrs: { 'aria-label': 'Still sending…' } })] })), 'pending');
  assert.equal(ctx.readNativeSendState(node({ attrs: { 'data-message-status': 'sent' } })), 'sent');
  assert.equal(ctx.readNativeSendState(node({ attrs: { 'data-message-status': 'sent' }, children: [node({ attrs: { 'data-send-status': 'pending' } })] })), 'pending');
});

test('Muse send diagnostics expose bounded state, never message text or request addresses', () => {
  const line = formatTurnDiagnostic({ taskId: 'turn_abc_12345678', stage: 'native_send_state', nativePending: true, nativeConfirmed: false, hidden: true, text: 'private', url: 'https://private.invalid' });
  const output = JSON.parse(line.slice('TURN_DIAG '.length));
  assert.deepEqual(output, { taskId: 'turn_abc_12345678', stage: 'native_send_state', hidden: true, nativePending: true, nativeConfirmed: false });
});
