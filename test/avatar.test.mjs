import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AvatarStore, isValidQqNumber } from '../src/avatar-store.mjs';
import { OneBotManager } from '../src/onebot.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const TINY_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

function startMockQqAvatarServer(handler) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    handler(req, res, hits.length);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        hits,
        close: () => {
          srv.closeAllConnections?.();
          return new Promise((r) => srv.close(r));
        },
      });
    });
  });
}

test('AvatarStore: validates QQ numbers, fetches with fallback & disk cache, and persists custom uploads', async (t) => {
  assert.equal(isValidQqNumber(1902068612, 'owner'), true);
  assert.equal(isValidQqNumber(100000001, 'owner'), false); // example placeholder
  assert.equal(isValidQqNumber(200000001, 'muse'), false);
  assert.equal(isValidQqNumber(200000002, 'gemini'), false);
  assert.equal(isValidQqNumber(123, 'owner'), false);
  assert.equal(isValidQqNumber('not-a-qq', 'owner'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-avatar-store-'));
  let failPrimary = true;
  let serveOffline = false;
  let imgBody = TINY_PNG;

  const mockQq = await startMockQqAvatarServer((req, res) => {
    if (serveOffline) {
      res.writeHead(503);
      res.end('offline');
      return;
    }
    if (req.url.startsWith('/primary/') && failPrimary) {
      res.writeHead(502);
      res.end('primary down');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(imgBody);
  });

  t.after(async () => {
    await mockQq.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeStore = (qqCacheTtlMs = 60_000) =>
    new AvatarStore(tmpDir, {
      qqCacheTtlMs,
      qqAvatarUrls: [
        (uin) => `${mockQq.baseUrl}/primary/${uin}`,
        (uin) => `${mockQq.baseUrl}/fallback/${uin}`,
      ],
    });

  const store = makeStore();

  // 1. Primary fails -> automatically falls back to secondary QQ avatar endpoint
  const first = await store.fetchQqAvatar(1902068612);
  assert.ok(first);
  assert.equal(first.mime, 'image/png');
  assert.equal(first.buf.equals(TINY_PNG), true);
  assert.equal(mockQq.hits.length, 2);

  // 2. Subsequent fetch uses memory cache (no extra network call)
  const second = await store.fetchQqAvatar(1902068612);
  assert.ok(second);
  assert.equal(mockQq.hits.length, 2);

  // 3. New AvatarStore instance reads disk cache without hitting network
  const storeReloaded = makeStore();
  const fromDisk = await storeReloaded.fetchQqAvatar(1902068612);
  assert.ok(fromDisk);
  assert.equal(fromDisk.buf.equals(TINY_PNG), true);
  assert.equal(mockQq.hits.length, 2);

  // 4. forceRefresh fetches fresh image from primary once recovered
  failPrimary = false;
  imgBody = TINY_GIF;
  const refreshed = await storeReloaded.fetchQqAvatar(1902068612, { forceRefresh: true });
  assert.ok(refreshed);
  assert.equal(refreshed.mime, 'image/gif');
  assert.equal(mockQq.hits.length, 3);

  // 5. Offline with expired TTL gracefully falls back to stale disk cache
  serveOffline = true;
  const staleStore = makeStore(0);
  const offlineFallback = await staleStore.fetchQqAvatar(1902068612);
  assert.ok(offlineFallback);
  assert.equal(offlineFallback.buf.equals(TINY_GIF), true);

  // 6. Custom upload validates magic bytes, persists across restarts, and cleans up replaced files
  assert.throws(() => store.setCustomAvatar('owner', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), /仅支持 PNG/);
  store.setCustomAvatar('owner', `data:image/png;base64,${TINY_PNG.toString('base64')}`);
  const customDir = path.join(tmpDir, 'custom');
  assert.equal(fs.readdirSync(customDir).length, 1);

  store.setCustomAvatar('owner', `data:image/gif;base64,${TINY_GIF.toString('base64')}`);
  assert.equal(fs.readdirSync(customDir).length, 1); // old file pruned

  const persisted = makeStore();
  const view = persisted.getRoleView('owner', 1902068612);
  assert.equal(view.mode, 'custom');
  assert.equal(view.hasCustom, true);
  assert.match(view.url, /^\/api\/avatar\/owner\?v=/);

  const resolvedCustom = await persisted.resolveRoleAvatar('owner', 1902068612);
  assert.equal(resolvedCustom.mime, 'image/gif');
  assert.equal(resolvedCustom.buf.equals(TINY_GIF), true);

  // 7. Switching to default suppresses avatar; clearing custom removes disk file
  persisted.setMode('owner', 'default');
  assert.equal(persisted.getRoleView('owner', 1902068612).url, null);
  assert.equal(await persisted.resolveRoleAvatar('owner', 1902068612), null);

  persisted.clearCustom('owner');
  assert.equal(persisted.getRoleView('owner', 1902068612).mode, 'qq');
  assert.equal(persisted.getRoleView('owner', 1902068612).hasCustom, false);
  assert.equal(fs.readdirSync(customDir).length, 0);
});

test('Hub HTTP + SSE avatar endpoints: QQ fetch, ETag 304, custom upload, mode switch, delete & security guards', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hub-avatar-http-'));
  let upstreamOk = true;

  const mockQq = await startMockQqAvatarServer((req, res) => {
    if (!upstreamOk) {
      res.writeHead(500);
      res.end('err');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(TINY_PNG);
  });

  const config = {
    server: { host: '127.0.0.1', port: 0 },
    qq: { group_id: 999888, owner_qq: 1902068612, owner_name: '玛', onebot_access_token: '', napcat_mode: 'reverse_ws', forward_ws_urls: {} },
    agents: {
      muse: { display_name: '八千代', qq: 200000001, aliases: ['八千代'], openai_base_url: 'http://127.0.0.1:8787/v1' },
      gemini: { display_name: 'Gemini', qq: 333444555, aliases: ['gemini'], openai_base_url: 'http://127.0.0.1:8765/v1' },
    },
    routing: { paused: false },
  };

  const onebot = new OneBotManager(config);
  const bridges = {};
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges });
  const avatarStore = new AvatarStore(tmpDir, {
    qqAvatarUrls: [(uin) => `${mockQq.baseUrl}/qq/${uin}`],
  });
  const server = createHubServer({ config, onebot, bridges, orchestrator, avatarStore });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  t.after(async () => {
    server.dispose();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    orchestrator.stop();
    onebot.stop();
    await mockQq.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Initial /api/state exposes QQ avatars for real QQ numbers, null for example placeholder (muse=200000001)
  const st0 = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(st0.avatars.owner.mode, 'qq');
  assert.equal(st0.avatars.owner.qq, 1902068612);
  assert.match(st0.avatars.owner.url, /^\/api\/avatar\/owner\?v=qq-1902068612-/);
  assert.equal(st0.avatars.muse.qq, 0);
  assert.equal(st0.avatars.muse.url, null);
  assert.equal(st0.avatars.gemini.qq, 333444555);
  assert.match(st0.avatars.gemini.url, /^\/api\/avatar\/gemini\?v=qq-333444555-/);

  // 2. GET /api/avatar/owner fetches QQ avatar with nosniff & ETag 304
  const av1 = await fetch(`${base}/api/avatar/owner`);
  assert.equal(av1.status, 200);
  assert.equal(av1.headers.get('content-type'), 'image/png');
  assert.equal(av1.headers.get('x-content-type-options'), 'nosniff');
  const etag = av1.headers.get('etag');
  assert.ok(etag);
  assert.equal(Buffer.from(await av1.arrayBuffer()).equals(TINY_PNG), true);

  const av304 = await fetch(`${base}/api/avatar/owner`, { headers: { 'If-None-Match': etag } });
  assert.equal(av304.status, 304);

  // 3. Unconfigured example QQ returns 404, invalid roles & prototype keys return 404, invalid UIN returns 400
  assert.equal((await fetch(`${base}/api/avatar/muse`)).status, 404);
  assert.equal((await fetch(`${base}/api/avatar/unknown`)).status, 404);
  assert.equal((await fetch(`${base}/api/avatar/__proto__`)).status, 404);
  assert.equal((await fetch(`${base}/api/avatar/qq/abc`)).status, 400);
  assert.equal((await fetch(`${base}/api/avatar/qq/123`)).status, 400);
  assert.equal((await fetch(`${base}/api/avatar/qq/1902068612`)).status, 200);

  // 4. Upload custom avatar via POST /api/avatar/muse
  const upRes = await fetch(`${base}/api/avatar/muse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataUrl: `data:image/gif;base64,${TINY_GIF.toString('base64')}` }),
  }).then((r) => r.json());
  assert.equal(upRes.ok, true);
  assert.equal(upRes.avatar.mode, 'custom');
  assert.equal(upRes.avatar.hasCustom, true);

  const museImg = await fetch(`${base}${upRes.avatar.url}`);
  assert.equal(museImg.status, 200);
  assert.equal(museImg.headers.get('content-type'), 'image/gif');
  assert.match(museImg.headers.get('cache-control') || '', /immutable/);
  assert.equal(Buffer.from(await museImg.arrayBuffer()).equals(TINY_GIF), true);

  // 5. Switch owner to default -> 404, then refresh QQ while upstream fails -> qqAvailable: false
  const defRes = await fetch(`${base}/api/avatar/owner`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'default' }),
  }).then((r) => r.json());
  assert.equal(defRes.ok, true);
  assert.equal(defRes.avatar.mode, 'default');
  assert.equal(defRes.avatar.url, null);
  assert.equal((await fetch(`${base}/api/avatar/owner`)).status, 404);

  upstreamOk = false;
  const refreshFail = await fetch(`${base}/api/avatar/owner`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'qq', refresh: true }),
  }).then((r) => r.json());
  assert.equal(refreshFail.ok, true);
  assert.equal(refreshFail.qqAvailable, false);

  upstreamOk = true;
  const refreshOk = await fetch(`${base}/api/avatar/owner`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'qq', refresh: true }),
  }).then((r) => r.json());
  assert.equal(refreshOk.ok, true);
  assert.equal(refreshOk.qqAvailable, true);

  // 6. DELETE /api/avatar/muse removes custom upload and falls back to qq mode
  const delRes = await fetch(`${base}/api/avatar/muse`, { method: 'DELETE' }).then((r) => r.json());
  assert.equal(delRes.ok, true);
  assert.equal(delRes.avatar.mode, 'qq');
  assert.equal(delRes.avatar.hasCustom, false);
  assert.equal((await fetch(`${base}/api/avatar/muse`)).status, 404);

  // 7. Updating config via POST /api/config refreshes effective QQ in state.avatars
  const cfgRes = await fetch(`${base}/api/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agents: { muse: { qq: 444555666 } } }),
  }).then((r) => r.json());
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.state.avatars.muse.qq, 444555666);
  assert.match(cfgRes.state.avatars.muse.url, /^\/api\/avatar\/muse\?v=qq-444555666-/);
});
