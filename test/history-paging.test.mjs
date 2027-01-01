import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { TranscriptStore } from '../src/transcript-store.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { MediaStore } from '../src/media-store.mjs';
import { createHubServer } from '../src/server.mjs';

const scope = { ownerQq:456, groupId:123 };
const config = () => ({
  qq:{group_id:scope.groupId,owner_qq:scope.ownerQq,owner_name:'主人',napcat_mode:'reverse_ws'},
  agents:{muse:{display_name:'Muse',qq:101},gemini:{display_name:'Gemini',qq:102}},
  routing:{paused:false,proactive_bot_to_bot:false,default_first_responder:'muse',debounce_ms:0,send_delay_min_ms:0,send_delay_max_ms:0}
});
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qunxi-history-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
const msg = i => ({ role: i % 3 === 0 ? 'system' : i % 3 === 1 ? 'owner':'muse', text:'entry '+i,timestamp:i+1 });
test('migration imports old 150 exactly once and all future history remains paged, scope-isolated and durable',t=>{
  const dir=temp(t), file=path.join(dir,'transcript.json');
  const legacy=Array.from({length:150},(_,i)=>msg(i));
  const source=JSON.stringify(legacy);
  fs.writeFileSync(file,source);
  let current={...scope};
  let store=new TranscriptStore(file,{getScope:()=>current,mirrorLegacy:false});
  try {
    for(let i=150;i<410;i++)store.append(msg(i));
    assert.equal(store.entries.length,150);
    const latest=store.page({limit:80});
    assert.equal(latest.entries.length,80);
    assert.equal(latest.hasMore,true);
    const all=[...latest.entries]; let cursor=latest.before;
    for(;;){
      const next=store.page({before:cursor,limit:1000});
      assert.ok(next.entries.length<=100);
      all.unshift(...next.entries);
      if(!next.hasMore)break;
      cursor=next.before;
    }
    assert.deepEqual(all.map(e=>e.text),Array.from({length:410},(_,i)=>'entry '+i));
    assert.deepEqual(all.map(e=>e.historySeq),Array.from({length:410},(_,i)=>i+1));
    assert.equal(store.historyVersion,0);
    current={ownerQq:456,groupId:321};
    assert.equal(store.entries.length,0);
    store.append({role:'system',text:'other group'});
    assert.equal(store.page().entries[0].text,'other group');
    current={ownerQq:999,groupId:123};
    assert.equal(store.entries.length,0);
    store.append({role:'owner',text:'other owner'});
    current={...scope};
    store.close();
    store=new TranscriptStore(file,{getScope:()=>current,mirrorLegacy:false});
    assert.equal(fs.readFileSync(file,'utf8'),source);
    assert.equal(store.page().entries.at(-1).historySeq,410);
    assert.equal(store.page({before:2}).entries[0].text,'entry 0');
    store.clear();
    assert.equal(store.page().hasMore,false);
    assert.equal(store.historyVersion,1);
    const next=store.append({role:'owner',text:'after clear'});
    assert.equal(next.historySeq,413,'sequence never reused');
    current={ownerQq:456,groupId:321};
    assert.equal(store.page().entries[0].text,'other group');
    assert.equal(store.historyVersion,0);
  } finally {store.close();}
});

test('mixed legacy record scopes never expose explicit foreign history or ambiguous rows',t=>{
  const dir=temp(t), file=path.join(dir,'transcript.json');
  fs.writeFileSync(file, JSON.stringify([
    {role:'owner',senderQq:456,groupId:123,text:'current'},
    {role:'owner',senderQq:999,groupId:999,text:'foreign'},
    {role:'muse',text:'ambiguous'},
  ]));
  let current={...scope};
  const store=new TranscriptStore(file,{getScope:()=>current,mirrorLegacy:false});
  try {
    assert.deepEqual(store.entries.map(e=>e.text),['current']);
    current={ownerQq:999,groupId:999};
    assert.deepEqual(store.entries.map(e=>e.text),['foreign']);
  } finally {store.close();}
});

test('old delivery retry and image file survive beyond recent cache, startup recovers old pending receipt; API bounds and scope',async t=>{
  const dir=temp(t), file=path.join(dir,'transcript.json');
  const mediaStore=new MediaStore(path.join(dir,'media'));
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
  const image=mediaStore.saveBuffer(png,'original.png');
  // Distinct fixture bytes retain valid PNG signature; saveBuffer only checks signature.
  for(let i=0;i<205;i++)mediaStore.saveBuffer(Buffer.concat([png,Buffer.from(String(i))]),'fixture.png');
  assert.equal(mediaStore._meta.size,200);
  assert.deepEqual(mediaStore.resolveFile(image.id).buf,png);
  const id=randomUUID(), uncertain=randomUUID();
  const record=(id,delivery)=>({role:'owner',id,senderQq:456,groupId:123,senderName:'owner',text:'old request',images:[image],timestamp:1,deliveries:delivery});
  fs.writeFileSync(file,JSON.stringify([
    record(id,{muse:{state:'not_sent',attempt:1},gemini:{state:'delivered',attempt:1}}),
    record(uncertain,{muse:{state:'sending',attempt:1}}),
    ...Array.from({length:200},(_,i)=>msg(i))
  ]));
  const cfg=config(), calls=[];
  const onebot=Object.assign(new EventEmitter(),{getStatus:()=>({}),isConnected:()=>false});
  const bridges=Object.fromEntries(['muse','gemini'].map(k=>[k,{isBusy:false,sendTurn:async(prompt,images,opts)=>{
    calls.push({k,prompt,images});const deliveryStatus={request_id:opts.requestId,state:'anchored'};
    opts.onDeliveryStatus(deliveryStatus);return{text:'ok',deliveryStatus};
  }}]));
  const orch=new GroupOrchestrator({config:cfg,onebot,bridges,transcriptPath:file,mirrorLegacyTranscript:false,mediaStore});
  const server=createHubServer({config:cfg,onebot,bridges,orchestrator:orch,mediaStore,setupService:{getStatus:()=>({}),dispose(){}}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    assert.equal(orch.transcript.some(e=>e.id===id),false);
    assert.equal(orch.transcriptStore.findById(uncertain).deliveries.muse.state,'unknown');
    assert.equal(orch.getState().historyHasMore,true);
    const base='http://127.0.0.1:'+server.address().port;
    const get=(query,headers={'X-Qunxi-Action':'history'})=>fetch(base+'/api/history?'+query,{headers});
    assert.equal((await get('ownerQq=456&groupId=123',{})).status,403);
    assert.equal((await get('ownerQq=999&groupId=123')).status,409);
    const newest=await(await get('ownerQq=456&groupId=123&limit=999')).json();
    assert.equal(newest.entries.length,100);assert.equal(newest.hasMore,true);
    const older=await(await get('ownerQq=456&groupId=123&before=3')).json();
    assert.deepEqual(older.entries.map(e=>e.id),[id,uncertain]);
    assert.equal(older.entries[0].images[0].id,image.id);
    assert.equal((await get('ownerQq=456&groupId=123&before=bad')).status,400);
    orch.retryOwnerMessage(id,'muse',1);
    for(let i=0;i<100&&orch.extensionReloadBlocker();i++)await new Promise(r=>setTimeout(r,10));
    assert.equal(calls.length,1);
    assert.equal(calls[0].images[0].id,image.id);
    assert.equal(orch.transcriptStore.findById(id).deliveries.muse.state,'delivered');
    assert.throws(()=>orch.retryOwnerMessage(id,'muse',1));
    const abandoned = randomUUID();
    orch.transcriptStore.append(record(abandoned,{muse:{state:'queued',attempt:0}}));
    cfg.qq.owner_qq = 999;
    orch.historyScopeChanged(scope);
    assert.equal(orch.transcript.length,0);
    cfg.qq.owner_qq = scope.ownerQq;
    assert.equal(orch.transcriptStore.findById(abandoned).deliveries.muse.state,'not_sent');
    assert.equal(orch.transcriptStore.findById(abandoned).deliveries.muse.code,'ROUTING_CHANGED');
  } finally {
    server.dispose();server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));orch.stop();
  }
});
