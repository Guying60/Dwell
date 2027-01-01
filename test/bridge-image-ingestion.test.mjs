import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { MediaStore } from '../src/media-store.mjs';

const png = (size = 12, byte = 0) => {
  const value = Buffer.alloc(size, byte);
  value.writeUInt32BE(0x89504e47);
  return value;
};

test('bridge replies enforce attachment origin, redirects, identity and aggregate bounds', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-image-ingestion-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const local = path.join(dir, 'private.png');
  await fs.writeFile(local, png(12, 9));
  const hits = [];
  const listen = async (handler) => {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const external = await listen((req, res) => {
    hits.push({ url: `external${req.url}`, auth: req.headers.authorization });
    res.end(png(12, 8));
  });
  const origin = await listen((req, res) => {
    hits.push({ url: req.url, auth: req.headers.authorization });
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `${external}/leak` });
      return res.end();
    }
    if (req.url.startsWith('/dl/large')) return res.end(png(6 * 1024 * 1024, req.url.endsWith('1') ? 1 : 2));
    if (req.url.startsWith('/dl/unique')) return res.end(png(12, Number(req.url.at(-1))));
    return res.end(png());
  });
  const client = new OpenAIBridgeClient('gemini', { api_key: 'fixture-token' }, { mediaStore: new MediaStore(path.join(dir, 'saved')) });
  const attachment = (props) => ({ kind: 'image', ...props });
  const duplicate = attachment({ id: 'a', path: local, downloadPath: '/dl/gen.png' });
  const images = await client._extractReplyImages({
    choices: [{ message: { attachments: [duplicate, attachment({ path: local }), attachment({ downloadUrl: `${external}/direct` }), attachment({ downloadPath: '//127.0.0.1:1/no' }), attachment({ downloadPath: '/redirect' })] } }],
    attachments: [duplicate, attachment({ id: 'b', downloadUrl: `${origin}/dl/same.png` })],
  }, '', `${origin}/v1`);
  assert.equal(images.length, 1);
  assert.equal(images[0].size, png().length);
  assert.deepEqual(hits, ['/dl/gen.png', '/redirect', '/dl/same.png'].map((url) => ({ url, auth: 'Bearer fixture-token' })));
  // Markdown images keep their previous external/no-auth handling.
  const markdown = await client._extractReplyImages({}, `![img](${external}/public)`, `${origin}/v1`);
  assert.equal(markdown.length, 1);
  assert.deepEqual(hits.at(-1), { url: 'external/public', auth: undefined });
  const oversized = await client._extractReplyImages({ attachments: [1, 2].map((i) => attachment({ downloadPath: `/dl/large${i}` })) }, '', origin);
  assert.equal(oversized.length, 1);
  assert.equal(oversized[0].size, 6 * 1024 * 1024);
  const capped = await client._extractReplyImages({ attachments: [1, 2, 3, 4, 5].map((i) => attachment({ downloadPath: `/dl/unique${i}` })) }, '', origin);
  assert.equal(capped.length, 4);
  assert.equal(hits.some(({ url }) => url === '/dl/unique5'), false);
});
