import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { HISTORY_PAGE_SIZE, HISTORY_WINDOW_LIMIT, mergeHistory, prependHistory, mergeReconnect } from '../src/web/history-window.js';

const seqs = (start, end) => Array.from({ length: end - start + 1 }, (_, i) => ({ historySeq: start + i, text: 'fixture', timestamp: start + i }));
const ids = rows => rows.map(m => m.historySeq);

test('the initial 80-message window can reach all 150 retained records through a cursor page', () => {
  assert.equal(HISTORY_PAGE_SIZE, 80);
  const latest = seqs(71,150);
  const result = prependHistory(latest, seqs(1,70));
  assert.deepEqual(ids(result.entries), ids(seqs(1,150)));
  assert.equal(result.detached,false);
});

test('overlapping page and live arrival keep one stable sequence and retain newer delivery state', () => {
  const rows = seqs(81,160);
  rows[0].deliveries = { muse: {state:'delivered'} };
  const old = seqs(1,81);
  old[80].deliveries = { muse: {state:'queued'} };
  const result = prependHistory([...rows, ...seqs(161,163)], old);
  assert.deepEqual(ids(result.entries), ids(seqs(1,163)));
  assert.equal(result.entries[80].deliveries.muse.state,'delivered');
  assert.deepEqual(ids(mergeHistory(seqs(101,160),seqs(150,165))), ids(seqs(101,165)));
});

test('very old history pages remain a contiguous bounded view instead of rendering 10k messages', () => {
  const recent = seqs(4401,5000);
  const current = prependHistory(recent, seqs(4321,4400));
  assert.equal(current.entries.length,HISTORY_WINDOW_LIMIT);
  assert.equal(current.detached,true);
  assert.deepEqual(ids(current.entries),ids(seqs(4321,4920)));
  const older = prependHistory(current.entries,seqs(4241,4320));
  assert.deepEqual(ids(older.entries),ids(seqs(4241,4840)));
});

test('SSE reconnect preserves historical window, deduplicates overlap and never bridges an unloaded gap', () => {
  const during = mergeReconnect(seqs(100,220),seqs(180,259),{reading:true,detached:false});
  assert.deepEqual(ids(during.entries),ids(seqs(100,259)));
  assert.equal(during.detached,false);
  const gap = mergeReconnect(seqs(1,600),seqs(1000,1079),{reading:true,detached:true});
  assert.deepEqual(ids(gap.entries),ids(seqs(1,600)));
  assert.equal(gap.detached,true);
  const bottom = mergeReconnect(gap.entries,seqs(1000,1079),{reading:false,detached:true});
  assert.deepEqual(ids(bottom.entries),ids(seqs(1000,1079)));
});

test('UI uses exclusive cursor, stable scroll anchor, bounded window and read-only reconnect path', async () => {
  const source=await fs.readFile(new URL('../src/web/app.js',import.meta.url),'utf8');
  const markup=await fs.readFile(new URL('../src/web/index.html',import.meta.url),'utf8');
  assert.match(source,/query\.set\('before', String\(before\)\)/);
  assert.match(source,/data-history-seq/);
  assert.match(source,/visibleHistoryAnchor\(\)/);
  assert.match(source,/scrollTop \+= node\.getBoundingClientRect\(\)\.top/);
  assert.match(source,/mergeReconnect\(S\.transcript/);
  assert.match(source,/S\.historyDetached\) \{ void loadLatestHistory\(\); return; \}/);
  assert.match(markup,/id="historyMore"/);
  assert.match(source,/headers: \{ 'X-Qunxi-Action': 'history' \}/);
});
