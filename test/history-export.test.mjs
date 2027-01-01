import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';
import { TranscriptStore } from '../src/transcript-store.mjs';

test('full export reads all non-system scoped records in order and validates local image references', async () => {
  const cfg = { qq:{group_id:123,owner_qq:456,owner_name:'owner',napcat_mode:'reverse_ws'},
    agents:{muse:{display_name:'Muse',qq:101},gemini:{display_name:'Gemini',qq:102}},
    routing:{paused:false,proactive_bot_to_bot:false,default_first_responder:'muse'} };
  const onebot = Object.assign(new EventEmitter(),{getStatus:()=>({}),isConnected:()=>false});
  const bridges = Object.fromEntries(['muse','gemini'].map(k=>[k,{isBusy:false}]));
  const orch = new GroupOrchestrator({config:cfg,onebot,bridges});
  const store = orch.transcriptStore;
  const server = createHubServer({config:cfg,onebot,bridges,orchestrator:orch,setupService:{getStatus:()=>({}),dispose(){}}});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  try {
    for(let i=0;i<210;i++) store.append({role:'owner',senderName:'测试主人',timestamp:i+1,text:`record-${String(i).padStart(3,'0')}`});
    store.append({role:'system',text:'system secret marker'});
    store.append({role:'muse',timestamp:100,senderName:'Agent\n# fake',text:'**Markdown remains**',images:[
      {id:'0123456789abcdef.png',url:'/api/media/0123456789abcdef.png',filename:'a]b\n# test'},
      {id:'unsafe.jpg',url:'https://not-local.invalid/media',filename:'unsafe'},
      {id:'../escape.png',url:'/api/media/../escape.png'},
    ]});
    cfg.qq.group_id=999; store.append({role:'owner',text:'foreign group marker'});
    cfg.qq.group_id=123; cfg.qq.owner_qq=999; store.append({role:'owner',text:'foreign owner marker'});
    cfg.qq.owner_qq=456;
    const origin=`http://127.0.0.1:${server.address().port}`;
    const req=(query='ownerQq=456&groupId=123',headers={'X-Dwell-Action':'history-export'})=>fetch(`${origin}/api/history/export?${query}`,{headers});
    assert.equal((await req(undefined,{})).status,403);
    assert.equal((await req(undefined,{'X-Qunxi-Action':'history-export'})).status,200);
    assert.equal((await req(undefined,{'X-Dwell-Action':'wrong','X-Qunxi-Action':'history-export'})).status,403);
    assert.equal((await req(undefined,{'X-Dwell-Action':'history-export','Origin':'https://not-local.invalid'})).status,403);
    assert.equal((await req('ownerQq=999&groupId=123')).status,409);
    assert.equal((await req('ownerQq=456&groupId=999')).status,409);
    assert.equal((await req('ownerQq=456')).status,400);
    const res=await req(); assert.equal(res.status,200);
    assert.equal(res.headers.get('content-type'),'text/markdown;charset=utf-8');
    assert.match(res.headers.get('content-disposition'),/^attachment; filename="dwell-chat-\d{4}-\d{2}-\d{2}\.md"$/);
    assert.equal(res.headers.get('cache-control'),'no-store');
    const md=await res.text();
    assert.deepEqual(md.match(/record-\d{3}/g),Array.from({length:210},(_,i)=>`record-${String(i).padStart(3,'0')}`));
    assert.match(md,/\*\*Markdown remains\*\*/);
    assert.ok(md.includes(`![a\\]b \\# test](${origin}/api/media/0123456789abcdef.png)`));
    assert.doesNotMatch(md,/system secret marker|foreign group marker|foreign owner marker|not-local\.invalid|escape\.png/);
    assert.doesNotMatch(md,/^# fake/m);
    cfg.qq.group_id=9999;
    const empty=await req('ownerQq=456&groupId=9999'); assert.equal(empty.status,200);
    assert.doesNotMatch(await empty.text(),/record-\d{3}/);
  } finally {
    server.dispose(); server.closeAllConnections?.(); await new Promise(resolve=>server.close(resolve)); orch.stop();
  }
});

test('forward-only snapshot excludes new appends and aborts on clear or scope change', async () => {
  let scope={ownerQq:456,groupId:123};
  const store=new TranscriptStore(null,{getScope:()=>scope});
  try {
    for(let i=0;i<205;i++) store.append({role:'owner',text:`row-${i}`});
    const snapshot=store.exportEntries({...scope});
    store.append({role:'owner',text:'after snapshot, before streaming'});
    const first=await snapshot.next(); assert.equal(first.value.text,'row-0');
    store.append({role:'owner',text:'later'});
    const rows=[first.value]; for await(const row of snapshot) rows.push(row);
    assert.equal(rows.length,205); assert.equal(rows.at(-1).text,'row-204');
    const switched=store.exportEntries({...scope}); await switched.next();
    scope={ownerQq:456,groupId:999}; await assert.rejects(switched.next(),/History changed/);
    scope={ownerQq:456,groupId:123};
    const cleared=store.exportEntries({...scope}); await cleared.next(); store.clear();
    await assert.rejects(cleared.next(),/History changed/);
  } finally {store.close();}
});
