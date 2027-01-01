import assert from 'node:assert/strict';
import test from 'node:test';
import { TranscriptStore } from '../src/transcript-store.mjs';
import { HistoryMediaUpdates } from '../src/web/history-media.js';

const scope = { ownerQq: 456, groupId: 123 };
const foreign = { ownerQq: 999, groupId: 123 };
const image = id => ({ id: `${id}.png`, url: `/api/media/${id}.png`, filename: `${id}.png` });
const entry = (historySeq, historyScope = scope, images = []) => ({ historySeq, historyScope, role: 'muse', text: 'reply', images, source: 'chat' });
const update = (historySeq, images, historyScope = scope, historyVersion = 1) => ({ historySeq, historyScope, historyVersion, images });

test('late image updates every copy of original bubble, not the stream order, and reconcile stale page fetches', () => {
  const updates = new HistoryMediaUpdates(2);
  const a=image('a'), b=image('b'), c=image('c');
  const transcript=[entry(10,scope,[a]),entry(11),entry(12)];
  const incoming=[entry(10,scope,[a])];
  const buffer=[entry(10,scope,[a,b])];
  assert.equal(updates.accept(update(10,[a,b,b]),scope,1,[transcript,incoming,buffer]),true);
  for (const list of [transcript,incoming,buffer]) {
    assert.deepEqual(list[0].images,[a,b]);
    assert.equal(list[0].text,'reply'); assert.equal(list[0].source,'chat');
  }
  assert.deepEqual(transcript.map(x=>x.historySeq),[10,11,12]);
  assert.ok(transcript[1].images.length===0 && transcript[2].images.length===0);
  // A response fetched before the update arrived still gets the late image;
  // an older update must not remove any already present images.
  const fetched=[entry(10,scope,[a,c])];
  updates.apply(fetched,scope,1);
  assert.deepEqual(fetched[0].images,[a,c,b]);
  updates.accept(update(10,[a]),scope,1,[fetched]);
  assert.deepEqual(fetched[0].images,[a,c,b]);
  assert.equal(updates.accept(update(10,[image('wrong')],foreign),scope,1,[transcript]),false);
  assert.equal(updates.accept(update(10,[image('wrong')],scope,0),scope,1,[transcript]),false);
  assert.equal(updates.accept(update(10,[{id:'bad.png',url:'https://external.invalid'}]),scope,1,[transcript]),false);
  const wrongRow=[entry(10,foreign,[a])]; updates.apply(wrongRow,scope,1);
  assert.deepEqual(wrongRow[0].images,[a]);
  updates.accept(update(11,[a]),scope,1,[]); updates.accept(update(12,[a]),scope,1,[]);
  assert.equal(updates.pending.size,2);
  updates.clear(); assert.equal(updates.pending.size,0);
});

test('history sequence lookup and scoped strict update cannot modify foreign or cleared rows', () => {
  let current=scope;
  const store=new TranscriptStore(null,{getScope:()=>current});
  try {
    const row=store.append({role:'muse',text:'original'});
    const original=store.findBySeq(row.historySeq);
    original.images=[image('a')];
    store.update([original],{strict:true,scope});
    assert.deepEqual(store.findBySeq(row.historySeq).images,[image('a')]);
    current=foreign;
    const foreignRow=store.append({role:'muse',text:'foreign'});
    assert.equal(store.findBySeq(row.historySeq),undefined);
    assert.throws(()=>store.update([original],{strict:true,scope}),/scope changed/);
    assert.throws(()=>store.update([{...original,historyScope:foreign}],{strict:true,scope:foreign}),/entry missing/);
    assert.equal(store.findBySeq(foreignRow.historySeq).text,'foreign');
    current=scope;
    store.clear();
    assert.throws(()=>store.update([original],{strict:true,scope}),/entry missing/);
  } finally {store.close();}
});
