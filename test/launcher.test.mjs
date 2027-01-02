import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildAutoStartCommand } from '../src/autostart.mjs';
import { OneBotManager } from '../src/onebot.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('buildAutoStartCommand prefers Dwell.exe --silent and falls back to start.vbs', () => {
  const withExe = fs.mkdtempSync(path.join(os.tmpdir(), 'dwell-auto-exe-'));
  const withoutExe = fs.mkdtempSync(path.join(os.tmpdir(), 'dwell-auto-vbs-'));
  try {
    fs.writeFileSync(path.join(withExe, 'Dwell.exe'), 'stub');
    assert.equal(buildAutoStartCommand(withExe), `"${path.join(withExe, 'Dwell.exe')}" --silent`);
    assert.equal(buildAutoStartCommand(withoutExe), `wscript.exe "${path.join(withoutExe, 'start.vbs')}"`);
  } finally {
    fs.rmSync(withExe, { recursive: true, force: true });
    fs.rmSync(withoutExe, { recursive: true, force: true });
  }
});

test('start.vbs delegates to Dwell.exe and removes legacy QQ hub branding', async () => {
  const raw = await readFile(path.join(ROOT_DIR, 'start.vbs'));
  const isUtf16Le = raw[0] === 0xff && raw[1] === 0xfe;
  const vbs = isUtf16Le ? raw.subarray(2).toString('utf16le') : raw.toString('utf8');
  assert.match(vbs, /Dwell\.exe/);
  assert.match(vbs, /"Dwell"/);
  assert.doesNotMatch(vbs, /QQ 三人 Agent 小群中枢/);
});

test('src/dwell.ico ships full Windows multi-resolution icon set including 128 and 256', async () => {
  const buf = await readFile(path.join(ROOT_DIR, 'src', 'dwell.ico'));
  assert.equal(buf.readUInt16LE(0), 0);
  assert.equal(buf.readUInt16LE(2), 1);
  const count = buf.readUInt16LE(4);
  const dims = [];
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    dims.push(buf[off] || 256);
  }
  for (const expected of [16, 24, 32, 48, 64, 128, 256]) {
    assert.ok(dims.includes(expected), `src/dwell.ico missing ${expected}px frame (got ${dims.join(',')})`);
  }
});

test('Dwell.exe shortcut management works in isolated temp dirs and /api/shortcuts enforces local-origin guard', async (t) => {
  const exe = path.join(ROOT_DIR, 'Dwell.exe');
  if (process.platform !== 'win32' || !fs.existsSync(exe)) {
    t.skip('Windows Dwell.exe not built in this environment');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwell-shortcuts-test-'));
  const desktopDir = path.join(tmp, 'Desktop');
  const startMenuDir = path.join(tmp, 'StartMenu');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const run = async (args) => {
    const { stdout } = await execFileAsync(exe, [
      ...args,
      '--root', ROOT_DIR,
      '--desktop-dir', desktopDir,
      '--start-menu-dir', startMenuDir,
      '--json',
    ], { windowsHide: true, timeout: 10000 });
    return JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).pop());
  };

  const before = await run(['--shortcut-status']);
  assert.equal(before.ok, true);
  assert.equal(before.desktop.exists, false);
  assert.equal(before.startMenu.exists, false);

  const installed = await run(['--install-shortcuts']);
  assert.equal(installed.ok, true);
  assert.equal(installed.desktop.exists, true);
  assert.equal(installed.desktop.valid, true);
  assert.equal(installed.startMenu.exists, true);
  assert.equal(installed.startMenu.valid, true);
  assert.ok(fs.existsSync(path.join(desktopDir, 'Dwell.lnk')));
  assert.ok(fs.existsSync(path.join(startMenuDir, 'Dwell.lnk')));

  const removed = await run(['--uninstall-shortcuts']);
  assert.equal(removed.ok, true);
  assert.equal(removed.desktop.exists, false);
  assert.equal(removed.startMenu.exists, false);
  assert.equal(fs.existsSync(path.join(desktopDir, 'Dwell.lnk')), false);
  assert.equal(fs.existsSync(path.join(startMenuDir, 'Dwell.lnk')), false);

  // Verify /api/shortcuts endpoint security guard on Hub server
  const config = JSON.parse(await readFile(path.join(ROOT_DIR, 'config.example.json'), 'utf8'));
  const onebot = new OneBotManager(config);
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges: {} });
  const server = createHubServer({ rootDir: ROOT_DIR, config, onebot, bridges: {}, orchestrator });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.dispose();
    server.closeAllConnections();
    server.close();
    orchestrator.stop();
    onebot.stop();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const statusRes = await fetch(`${base}/api/shortcuts`);
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.supported, true);

  // Cross-origin / missing action header POST must be rejected with 403
  const forbidden = await fetch(`${base}/api/shortcuts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ action: 'install' }),
  });
  assert.equal(forbidden.status, 403);
});
