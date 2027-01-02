import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { TranscriptStore } from '../src/transcript-store.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';

const scope = { ownerQq:456, groupId:123 };
const image = { id:'123abc.png',url:'/api/media/123abc.png',filename:'fixture.png',mime:'image/png',size:20,secret:'ignored' };
const fixture = (role,text,timestamp,images = []) => ({role,text,timestamp,images,senderName:role});
test('scoped literal search, sender/time filters, bounded snippet, safe images and late updates', () => {
  let current = {...scope};
  const s = new TranscriptStore(null,{getScope:()=>current});
  try {
    const a=s.append(fixture('owner','中文 Test 100%_ [a] '+ '🙂'.repeat(300)+' NEEdle end',100));
    const b=s.append(fixture('muse','[图片]',200,[image,{id:'bad.png',url:'https://invalid.test/bad.png'}]));
    const c=s.append(fixture('gemini','literal test 100%_ [a]',300));
    s.append(fixture('other','100XX a',400));
    s.append(fixture('system','test 100%_ [a]',500,[image]));
    s.append(fixture('other','bad image',600,[{id:'bad.png\n',url:'/api/media/bad.png\n'}]));
    current={ownerQq:999,groupId:123};s.append(fixture('owner','test',100,[image]));
    current={ownerQq:456,groupId:999};s.append(fixture('owner','test',100,[image]));
    current={...scope};
    const seqs=opts=>s.search(opts).items.map(x=>x.historySeq);
    assert.deepEqual(seqs({q:'TEST 100%_ [a]'}),[c.historySeq,a.historySeq]);
    assert.deepEqual(seqs({q:"' OR 1=1 --"}),[]);
    assert.deepEqual(seqs({q:'中'}),[a.historySeq]);
    assert.deepEqual(seqs({q:'test',sender:'owner'}),[a.historySeq]);
    assert.deepEqual(seqs({q:'test',from:100,to:300}),[a.historySeq]);
    assert.deepEqual(seqs({mode:'image'}),[b.historySeq]);
    assert.deepEqual(seqs({mode:'image',q:'fixture'}),[]);
    assert.equal(s.search({mode:'image'}).items[0].text,'');
    assert.deepEqual(s.search({mode:'image'}).items[0].images,[{id:image.id,url:image.url,filename:image.filename,mime:image.mime,size:image.size}]);
    assert.equal(seqs({mode:'text'}).includes(b.historySeq),false);
    const result=s.search({q:'needle'}).items[0];
    assert.match(result.text,/NEEdle/);
    assert.ok(result.text.length<=324);
    c.images=[image];s.update([c],{strict:true,scope});
    assert.deepEqual(seqs({mode:'image',q:'test'}),[c.historySeq]);
    assert.deepEqual(s.search({limit:2}).items.map(x=>x.historySeq),[6,4]);
    const page=s.search({limit:2});
    assert.equal(page.hasMore,true);
    assert.deepEqual(seqs({before:page.before,limit:2}),[3,2]);
  } finally{s.close();}
});

test('30k synthetic records: index-bounded result, cursor and exact anchor navigation',()=>{
  const s=new TranscriptStore();
  try {
    s._tx(()=>{for(let i=1;i<=30000;i++)s.append(fixture(i%10?'owner':'system',`record ${i} ${i%1000===0?'rare中文':'ordinary'}`,i));});
    // Search rare rows in the original message text; system rows excluded.
    s.update([ {...s.findBySeq(1000),role:'muse'}, {...s.findBySeq(2000),role:'gemini'} ],{strict:true});
    const start=performance.now();
    const matches=s.search({q:'rare中'});
    const elapsed=performance.now()-start;
    console.log('Synthetic 30k literal search:',elapsed.toFixed(1),'ms');
    assert.deepEqual(matches.items.map(x=>x.historySeq),[2000,1000]);
    assert.ok(elapsed<3000,'synthetic scan remains interactive');
    const window=s.locationPage({around:15000});
    assert.equal(window.entries.length,80);
    assert.equal(window.entries[39].historySeq,15000);
    assert.equal(window.hasMore,true);assert.equal(window.hasNewer,true);
    const next=s.locationPage({after:window.after});
    assert.equal(next.entries[0].historySeq,window.after+1);
    const previous=s.locationPage({before:window.before});
    assert.equal(previous.entries.at(-1).historySeq,window.before-1);
    const first=s.locationPage({around:1});
    assert.equal(first.before,1);assert.equal(first.after,80);assert.equal(first.hasMore,false);
    const last=s.locationPage({around:30000});
    assert.equal(last.after,30000);assert.equal(last.before,29921);assert.equal(last.hasNewer,false);
    assert.equal(s.locationPage({around:30001}),null);
    const latest=s.search({limit:50});
    const older=s.search({before:latest.before,limit:50});
    assert.equal(latest.items.length,50);assert.equal(older.items.length,50);
    assert.ok(older.items.every(x=>x.historySeq<latest.before));
  } finally{s.close();}
});

test('real local server routes protect scope/origin, validate filters and versions, preserve old pagination',async()=>{
  const cfg={qq:{group_id:123,owner_qq:456,owner_name:'owner',napcat_mode:'reverse_ws'},agents:{muse:{display_name:'Muse',qq:101},gemini:{display_name:'Gemini',qq:102}},routing:{paused:true,proactive_bot_to_bot:false}};
  const onebot=Object.assign(new EventEmitter(),{getStatus:()=>({}),isConnected:()=>false});
  const bridges={muse:{isBusy:false},gemini:{isBusy:false}};
  const orch=new GroupOrchestrator({config:cfg,onebot,bridges});
  const store=orch.transcriptStore;
  const server=createHubServer({config:cfg,onebot,bridges,orchestrator:orch,setupService:{getStatus:()=>({}),dispose(){}}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    for(let i=1;i<=120;i++)store.append(fixture('owner',`literal 中文 ${i}`,i));
    const base='http://127.0.0.1:'+server.address().port;
    const get=(route,query={},headers={'X-Dwell-Action':route==='search'?'history-search':'history'})=>{
      const params=new URLSearchParams({ownerQq:456,groupId:123,...query});
      return fetch(base+'/api/history'+(route==='search'?'/search':'')+'?'+params,{headers});
    };
    assert.equal((await get('search',{},{})).status,403);
    assert.equal((await get('search',{}, {'X-Dwell-Action':'history-search',Origin:'https://example.test'})).status,403);
    assert.equal((await get('search',{groupId:999})).status,409);
    for(const invalid of [{q:'x'.repeat(201)},{sender:'system'},{mode:'bad'},{from:2,to:1},{before:3},{before:'NaN'},{limit:0}])
      assert.equal((await get('search',invalid)).status,400);
    const first=await(await get('search',{q:'中文',limit:999})).json();
    assert.equal(first.items.length,50);assert.equal(first.before,71);assert.equal(first.hasMore,true);assert.equal(first.historyVersion,0);
    const second=await(await get('search',{before:first.before,historyVersion:first.historyVersion})).json();
    assert.equal(second.items[0].historySeq,70);
    const around=await(await get('history',{around:50,historyVersion:0})).json();
    assert.equal(around.entries.length,80);assert.equal(around.entries[39].historySeq,50);
    const after=await(await get('history',{after:around.after,historyVersion:0})).json();
    assert.equal(after.entries[0].historySeq,around.after+1);assert.equal(after.hasNewer,false);
    assert.equal((await get('history',{around:50})).status,400);
    assert.equal((await get('history',{after:2,before:3,historyVersion:0})).status,400);
    assert.equal((await get('history',{around:121,historyVersion:0})).status,404);
    const old=await(await get('history',{limit:999})).json();
    assert.equal(old.entries.length,100);
    assert.equal('hasNewer' in old,false);
    store.clear();
    assert.equal((await get('search',{before:71,historyVersion:0})).status,409);
    assert.equal((await get('history',{around:50,historyVersion:0})).status,409);
  } finally {
    server.dispose();server.closeAllConnections?.();await new Promise(r=>server.close(r));orch.stop();
  }
});
