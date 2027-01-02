import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMuseAgentDaemon, formatTurnDiagnostic } from '../src/muse-agent-bridge/daemon.mjs';
import { createGeminiAgentDaemon, formatGeminiTurnDiagnostic } from '../src/gemini-agent-bridge/daemon.mjs';

for (const [agent, create, format] of [['muse', createMuseAgentDaemon, formatTurnDiagnostic], ['gemini', createGeminiAgentDaemon, formatGeminiTurnDiagnostic]]) {
  test(`${agent} diagnostic projection and lifecycle/RPC logs exclude private URL, error body and content`, async t => {
    const projected = JSON.parse(format({ taskId: 'turn_abc_12345678', stage: 'daemon_done', queueWaitMs: 120, queuedTurns: 2, inputChars: 17, replyChars: 30, attachmentCount: 2, approvalCount: 0, anchored: true, prompt: 'private-prompt', url: 'https://private.invalid/secret' }).slice('TURN_DIAG '.length));
    assert.deepEqual(projected, { taskId: 'turn_abc_12345678', stage: 'daemon_done', queueWaitMs: 120, queuedTurns: 2, inputChars: 17, replyChars: 30, attachmentCount: 2, approvalCount: 0, anchored: true });
    assert.ok(!format({ taskId: 'turn_abc_12345678', stage: 'daemon_error', code: 'SECRET_UPPERCASE_TOKEN' }).includes('SECRET_UPPERCASE_TOKEN'));
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-diag-'));
    const lines = [];
    const token = 'fixture-token-diagnostic-secret';
    const daemon = create({ host: '127.0.0.1', port: 0, token, attachmentsDir: dir, heartbeatIntervalMs: 0, logger: (...args) => lines.push(args.join(' ')) });
    const address = await daemon.listen();
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, [`${agent}-agent-bridge`, `auth.${Buffer.from(token).toString('hex')}`]);
    t.after(async () => { socket.close(); await daemon.close(); await fs.rm(dir, { recursive: true, force: true }); });
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
    socket.send(JSON.stringify({ type: 'HELLO', version: '1.2.3', authState: 'READY', tabUrl: 'https://private.invalid/conversation-secret' }));
    socket.send(JSON.stringify({ type: 'BRIDGE_DIAGNOSTIC', stage: 'tab_lifecycle', tabId: 761, frozen: true, discarded: false, url: 'https://private.invalid/secret' }));
    if(agent==='gemini')socket.send(JSON.stringify({type:'BRIDGE_DIAGNOSTIC',stage:'reload_recovery',reasonCode:'RELOAD_RECOVERY_INJECTED',url:'https://private.invalid/secret',token:'secret-body'}));
    socket.send(JSON.stringify({ type: 'PONG', authState: 'READY', approvals: [] }));
    socket.send(JSON.stringify({ type: 'PONG', authState: 'READY', approvals: [] }));
    socket.addEventListener('message', evt => {
      const msg = JSON.parse(evt.data);
      if (msg.type === 'RPC_REQUEST') socket.send(JSON.stringify({ type: 'RPC_RESPONSE', reqId: msg.reqId, ok: true, data: { accepted: false, code: 'RELOAD_BUSY', reasonCode:'RELOAD_DRAFT', diagnostic:{checkStage:'first',draftText:true,draftFiles:0,editorCount:1,url:'https://private.invalid/secret',text:'private-prompt'}, private: 'secret-body' } }));
    });
    for (let i = 0; i < 30 && !lines.some(line => line.includes('tab_lifecycle')); i++) await delay(10);
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/bridge/reload-extension`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 409);
    const rejection=(await res.json()).error;
    assert.equal(rejection.reasonCode,'RELOAD_DRAFT');
    assert.deepEqual(rejection.diagnostic,{checkStage:'first',draftText:true,draftFiles:0,editorCount:1});
    assert.ok(lines.some(line=>line.includes('"draftText":true')&&line.includes('"reasonCode":"RELOAD_DRAFT"')));
    assert.ok(lines.some(line => line.includes('"stage":"hello"') && line.includes('"tabBound":true')));
    if(agent==='gemini')assert.ok(lines.some(line=>line.includes('"stage":"reload_recovery"')&&line.includes('RELOAD_RECOVERY_INJECTED')));
    assert.ok(lines.some(line => line.includes('"stage":"tab_lifecycle"') && line.includes('"frozen":true')));
    assert.ok(lines.some(line => line.includes('RPC_DIAG ') && line.includes('"stage":"ack"') && line.includes('"accepted":false')));
    assert.equal(lines.filter(line => line.includes('"stage":"status_changed"')).length, 0);
    const combined = lines.join('\n');
    for (const privateValue of ['private.invalid', 'conversation-secret', 'private-prompt', 'secret-body', token]) assert.ok(!combined.includes(privateValue));
  });
}
