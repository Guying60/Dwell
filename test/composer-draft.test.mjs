import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { ComposerDraft, claimDraftTab, composerScope, DRAFT_TTL } from '../src/web/composer-draft.js';

const scope = { ownerQq: 456, groupId: 123 };
function fixture() {
  const meta = new Map(), data = new Map();
  let now = 1700000000000;
  const storage = { getItem: key => meta.get(key) ?? null, setItem: (key,value) => meta.set(key,value) };
  const images = {
    async get(key) { return structuredClone(data.get(key)?.files || []); },
    async put(key, files, updatedAt) { data.set(key, { files: structuredClone(files), updatedAt }); },
    async delete(key) { data.delete(key); },
    async prune(cutoff) { for (const [k,v] of data) if (v.updatedAt < cutoff) data.delete(k); },
  };
  return { meta, data, storage, images, setTime: t => { now = t; }, create: (tab = 'tab-A', group = scope) => new ComposerDraft({ storage, images, tab, scope: group, now: () => now }).load() };
}
const file = text => ({ filename: 'fixture.png', blob: new Blob([text],{type:'image/png'}) });

test('refresh restores last synchronous text and full image bytes; remove survives next refresh', async () => {
  const f = fixture();
  let draft = await f.create();
  draft.text('最后一刻输入的草稿');
  await draft.setFiles([file('exact original bytes'), file('second attachment')]);
  draft = await f.create();
  assert.equal(draft.meta.text, '最后一刻输入的草稿');
  assert.equal(draft.files.length, 2);
  assert.equal(await draft.files[0].blob.text(), 'exact original bytes');
  assert.equal(draft.files[0].filename, 'fixture.png');
  await draft.setFiles(draft.files.slice(1));
  draft = await f.create();
  assert.equal(draft.files.length, 1);
  assert.equal(await draft.files[0].blob.text(), 'second attachment');
});

test('in-flight refresh preserves submission identity, original draft and image until exact acknowledgement', async () => {
  const f = fixture();
  let draft = await f.create();
  draft.text('  original  ');
  await draft.setFiles([file('img')]);
  const p = draft.begin('original',true);
  const previews = [{ filename: 'fixture.png', dataUrl: 'data:image/png;base64,aW1n' }];
  const original = draft.requestBody(previews);
  const oldKey = draft.imageKey;
  draft = await f.create();
  assert.deepEqual(draft.requestBody(previews), original);
  assert.match(draft.statusUrl(), new RegExp(p.id));
  assert.equal(draft.meta.text, '  original  ');
  assert.equal(await draft.files[0].blob.text(), 'img');
  assert.equal(await draft.accept('wrong-id'), false);
  assert.equal(draft.meta.pending.id, p.id);
  // Simulate interruption after accepted but before IndexedDB cleanup. The new generation ignores old image record.
  f.images.delete = async () => { throw Error('page left before cleanup'); };
  await draft.accept(p.id);
  assert.ok(f.data.has(oldKey));
  draft = await f.create();
  assert.equal(draft.meta.text, '');
  assert.equal(draft.files.length, 0);
  assert.equal(draft.meta.pending, null);
});

test('quick suggestion acceptance does not erase unrelated composer draft; group/owner/tab are isolated', async () => {
  const f = fixture(), draft = await f.create();
  draft.text('keep unsent draft');
  await draft.setFiles([file('private')]);
  const p = draft.begin('/status',false);
  assert.deepEqual(draft.requestBody([{dataUrl:'not sent'}]).images, []);
  await draft.accept(p.id);
  assert.equal(draft.meta.text, 'keep unsent draft');
  assert.equal(draft.files.length, 1);
  for (const [tab, group] of [['tab-B', scope], ['tab-A',{ownerQq:999,groupId:123}], ['tab-A',{ownerQq:456,groupId:789}]]) {
    const separate = await f.create(tab,group);
    assert.equal(separate.meta.text,''); assert.equal(separate.files.length,0);
  }
  assert.deepEqual(composerScope({owner_qq:'456',group_id:123}), scope);
  assert.equal(composerScope({owner_qq:'bad',group_id:123}),null);
});

test('storage quota failure never pretends an image or pending request was durably saved', async () => {
  const f = fixture(), draft = await f.create();
  f.images.put = async () => { throw Error('QuotaExceededError'); };
  await assert.rejects(draft.setFiles([file('image')]), /QuotaExceeded/);
  assert.equal(draft.files.length, 0);
  f.storage.setItem = () => { throw Error('QuotaExceededError'); };
  assert.throws(() => draft.begin('not safe to send',true), /QuotaExceeded/);
  assert.equal(draft.meta.pending, null);
});

test('duplicated browser tab claims separate draft ownership; expired images are pruned', async () => {
  const f=fixture();
  const ids=['12345678-0000-0000-0000-000000000001','12345678-0000-0000-0000-000000000002'];
  f.storage.setItem('qunxi-draft-tab',ids[0]);
  const locks={ request: async (key,_opts,cb) => { cb(key.endsWith(ids[0]) ? null : {}); } };
  assert.equal(await claimDraftTab(f.storage,locks,()=>ids[1]), ids[1]);
  const draft=await f.create();
  await draft.setFiles([file('expires')]);
  f.setTime(1700000000000+DRAFT_TTL+1);
  const fresh=await f.create();
  assert.equal(fresh.files.length,0);
  assert.equal(f.data.size,0);
});

test('composer UI only clears after receipt and checks status rather than resubmitting on reload', async () => {
  const source=await fs.readFile(new URL('../src/web/app.js',import.meta.url),'utf8');
  assert.match(source,/await draft\.setFiles\(\[\.\.\.draft\.files, \.\.\.add\]\)/);
  assert.match(source,/if \(draft\.meta\.pending\) void checkPending\(\)/);
  assert.match(source,/result\.accepted !== true \|\| result\.clientMessageId !== requestId/);
  assert.match(source,/await draft\.accept\(requestId\)/);
  assert.match(source,/saveDraftText\(\)/);
  const markup=source.slice(source.indexOf('function deliveryMarkup'),source.indexOf('function onDeliveryUpdate'));
  assert.match(markup,/d\.state === 'not_sent'/);
  assert.match(markup,/data-retry-message/);
  assert.match(markup,/d\.state === 'unknown' && !\['completed', 'silent', 'approval', 'skipped'\]/);
  assert.doesNotMatch(markup,/等待调度|已生成回复|已送达|提交中/);
});
