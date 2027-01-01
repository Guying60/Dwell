import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMuseAgentDaemon, formatTurnDiagnostic } from '../src/muse-agent-bridge/daemon.mjs';

const { version } = JSON.parse(await fs.readFile(new URL('../src/muse-agent-bridge/extension/manifest.json', import.meta.url), 'utf8'));

test('Muse version handshake distinguishes stale worker/content, missing versions and current build', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-version-'));
  const token = 'fixture-token';
  const daemon = createMuseAgentDaemon({ host: '127.0.0.1', port: 0, token, attachmentsDir: dir, heartbeatIntervalMs: 0, logger: () => {} });
  const addr = await daemon.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const sockets = [];
  t.after(async () => { for (const socket of sockets) socket.close(); await daemon.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const health = async () => (await fetch(`${base}/health`)).json();
  const poll = async (fn) => { for (let i = 0; i < 30; i++) { const h = await health(); if (fn(h)) return h; await delay(10); } assert.fail('expected version status not reached'); };
  const connect = async () => await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, ['muse-agent-bridge', `auth.${Buffer.from(token).toString('hex')}`]);
    sockets.push(socket);
    socket.addEventListener('open', () => resolve(socket), { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const old = await connect();
  old.send(JSON.stringify({ type: 'HELLO', version: '1.0.0', authState: 'READY', tabUrl: 'https://muse.ai/' }));
  let h = await poll(h => h.extensionVersion === '1.0.0');
  assert.equal(h.expectedExtensionVersion, version);
  assert.equal(h.contentVersion, null);
  assert.equal(h.extensionOutdated, true);
  assert.equal(h.loggedIn, true, 'report stale without refusing normal usage');
  const fresh = await connect();
  fresh.send(JSON.stringify({ type: 'HELLO', version, extensionVersion: version, contentVersion: null, authState: 'READY', tabUrl: 'https://muse.ai/' }));
  h = await poll(h => h.extensionVersion === version);
  assert.equal(h.contentVersion, null);
  assert.equal(h.extensionOutdated, true);
  fresh.send(JSON.stringify({ type: 'STATUS', extensionVersion: version, contentVersion: '1.0.1' }));
  h = await poll(h => h.contentVersion === '1.0.1');
  assert.equal(h.extensionOutdated, true);
  fresh.send(JSON.stringify({ type: 'PONG', extensionVersion: version, contentVersion: version }));
  h = await poll(h => h.contentVersion === version);
  assert.equal(h.extensionOutdated, false);
  fresh.send(JSON.stringify({ type: 'STATUS', extensionVersion: version, contentVersion: null }));
  h = await poll(h => h.contentVersion === null);
  assert.equal(h.extensionOutdated, true, 'failed probe clears stale prior content proof');
  fresh.send(JSON.stringify({ type: 'STATUS', extensionVersion: version, contentVersion: null, tabUrl: null }));
  h = await poll(h => h.activeTabUrl === null);
  assert.equal(h.extensionOutdated, false, 'no bound tab alone is not outdated');
  const unversioned = await connect();
  unversioned.send(JSON.stringify({ type: 'HELLO', authState: 'READY', tabUrl: 'https://muse.ai/' }));
  h = await poll(h => h.extensionVersion === null);
  assert.equal(h.contentVersion, null);
  assert.equal(h.extensionOutdated, true);
});

test('Muse manifest and content build use the expected version; diagnostic output is bounded', async () => {
  const content = await fs.readFile(new URL('../src/muse-agent-bridge/extension/content-muse.js', import.meta.url), 'utf8');
  const page = await fs.readFile(new URL('../src/muse-agent-bridge/extension/page-keepalive.js', import.meta.url), 'utf8');
  assert.ok(content.includes(`const CONTENT_VERSION = '${version}'`));
  assert.ok(page.includes(`__QQ_HUB_PAGE_KEEPALIVE_LOADED__ = '${version}'`));
  const diag = formatTurnDiagnostic({ taskId: 'turn_abc_12345678', stage: 'pending_wake', extensionVersion: version, contentVersion: version, tabUrl: 'https://private.invalid' });
  assert.ok(diag.includes(`"extensionVersion":"${version}","contentVersion":"${version}"`));
  assert.ok(!diag.includes('private.invalid'));
});
