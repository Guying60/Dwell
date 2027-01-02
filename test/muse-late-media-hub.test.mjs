import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';

const taskId='turn_fixture_12345678';
const image={id:'fixture.png',url:'/api/media/fixture.png',mime:'image/png',size:128,filename:'fixture.png'};
const original={id:'original.png',url:'/api/media/original.png',mime:'image/png',size:128,filename:'original.png'};

function fixture(t,{text='text first',initial=[],qqFailure=false,qqOnline=true,followUp=false,transcriptPath=null}={}) {
  const sent=[],events=[];let turns=0,polls=0,cancellations=0,pollResult={state:'pending'};
  const onebot=Object.assign(new EventEmitter(),{
    getStatus:()=>({muse:{connected:qqOnline,qqOnline},gemini:{connected:false}}),
    isConnected:()=>qqOnline,
    async sendGroupMessage(agent,group,body,unused,images){sent.push({agent,group,body,images});if(qqFailure&&images?.length)throw Error('fixture uncertain QQ response');return {message_id:sent.length};},
  });
  const bridge={isBusy:false,async sendTurn(){turns++;return {text,images:initial,lateMediaTaskId:taskId};},async pollLateMedia(id){assert.equal(id,taskId);polls++;return pollResult;},async cancelLateMedia(id){assert.equal(id,taskId);cancellations++;}};
  const other={isBusy:false,async sendTurn(){turns++;return {text:'[PASS]'};}};
  const orch=new GroupOrchestrator({
    config:{qq:{group_id:123,owner_qq:456,owner_name:'fixture'},agents:{muse:{display_name:'Muse',qq:101},gemini:{display_name:'Gemini',qq:102}},routing:{default_first_responder:'muse',proactive_bot_to_bot:followUp,debounce_ms:0,send_delay_min_ms:0,send_delay_max_ms:0}},
    onebot,bridges:{muse:bridge,gemini:other},mediaStore:{resolveFile:id=>({id})},transcriptPath,mirrorLegacyTranscript:false,
  });
  orch.on('hub_event',e=>events.push(e));t.after(()=>{if(!orch._stopped)orch.stop();});
  return {orch,sent,events,turns:()=>turns,polls:()=>polls,cancellations:()=>cancellations,setPollResult:result=>{pollResult=result;}};
}

test('late image appends original history row and one QQ image-only send, never a new AI turn',async t=>{
  const f=fixture(t,{initial:[original]});
  await f.orch.handleSimulatedOwnerMessage('fixture');
  const entry=f.orch.transcript.find(e=>e.role==='muse');
  assert.equal(entry.text,'text first');assert.deepEqual(entry.images,[original]);
  assert.equal(f.sent.length,1);assert.equal(f.sent[0].body,'text first');
  const job=f.orch._lateMediaJobs.get(taskId);assert.ok(job);
  assert.equal(f.orch.getState().agents.muse.replying,false,'pending attachment does not hold typing indicator');
  await f.orch._pollLateMedia(job);
  assert.equal(f.sent.length,1);assert.equal(f.polls(),1);
  // A later human epoch on the same group must not orphan an existing card.
  f.orch.conversationEpoch++;
  f.setPollResult({state:'ready',images:[original,image,image]});
  await f.orch._pollLateMedia(job);
  const updated=f.orch.transcriptStore.findBySeq(entry.historySeq);
  assert.deepEqual(updated.images,[original,image]);assert.equal(updated.text,'text first');
  assert.equal(f.orch.transcript.filter(e=>e.role==='muse').length,1);
  assert.equal(f.events.filter(e=>e.type==='message_media').length,1);
  assert.equal(f.events.find(e=>e.type==='message_media').payload.historySeq,entry.historySeq);
  assert.equal(f.turns(),1);assert.equal(f.sent.length,2);assert.equal(f.sent[1].body,'');assert.deepEqual(f.sent[1].images,[{id:image.id}]);
  assert.deepEqual(f.orch.unread.gemini.find(m=>m.replyHistorySeq===entry.historySeq).images,[original,image]);
  await f.orch._pollLateMedia(job);assert.equal(f.polls(),2);assert.equal(f.sent.length,2);
});

test('already consumed context is not re-enqueued; uncertain QQ supplement is never retried',async t=>{
  const f=fixture(t,{qqFailure:true});await f.orch.handleSimulatedOwnerMessage('fixture');
  const job=f.orch._lateMediaJobs.get(taskId);
  f.orch.unread.gemini=[];f.setPollResult({state:'ready',images:[image]});
  await f.orch._pollLateMedia(job);
  assert.equal(f.orch.unread.gemini.length,0);assert.equal(f.turns(),1);assert.equal(f.sent.length,2);
  const stored=f.orch.transcriptStore.findBySeq(job.historySeq);assert.equal(stored.lateMediaQqAttempted,true);assert.deepEqual(stored.images,[image]);
  await f.orch._pollLateMedia(job);assert.equal(f.sent.length,2);
});

test('reset, clear, pause, scope change, expiration and shutdown cancel delayed receipt without sending or updating history',async t=>{
  for(const stop of [o=>o.resetConversation(),o=>o.clearTranscript(),o=>o.updateRouting({paused:true}),o=>{const previous={ownerQq:o.config.qq.owner_qq,groupId:o.config.qq.group_id};o.config.qq.group_id=999;o.historyScopeChanged(previous);},o=>{o._lateMediaJobs.get(taskId).deadline=Date.now()-1;},o=>o.beginControlledShutdown()]){
    const f=fixture(t);await f.orch.handleSimulatedOwnerMessage('fixture');const job=f.orch._lateMediaJobs.get(taskId);
    f.setPollResult({state:'ready',images:[image]});stop(f.orch);await f.orch._pollLateMedia(job);
    assert.equal(f.orch._lateMediaJobs.size,0);assert.equal(f.sent.length,1);assert.equal(f.polls(),0);assert.equal(f.events.filter(e=>e.type==='message_media').length,0);
  }
});

test('clear while a late-media read is in flight cannot resurrect the original row or send an image',async t=>{
  const f=fixture(t);await f.orch.handleSimulatedOwnerMessage('fixture');const job=f.orch._lateMediaJobs.get(taskId);
  let release;f.setPollResult(new Promise(resolve=>{release=resolve;}));
  const pending=f.orch._pollLateMedia(job);
  assert.equal(f.polls(),1);
  f.orch.clearTranscript();release({state:'ready',images:[image]});await pending;
  assert.equal(f.cancellations(),1,'cancel must propagate the exact task to its bridge');
  assert.equal(f.orch.transcriptStore.findBySeq(job.historySeq),undefined);
  assert.equal(f.events.filter(e=>e.type==='message_media').length,0);assert.equal(f.sent.length,1);
});

test('restart keeps the original durable text but never replays an expired native task or uncertain QQ supplement',async t=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'dwell-late-test-'));
  const transcriptPath=path.join(temp,'fixture.json');
  const first=fixture(t,{transcriptPath});await first.orch.handleSimulatedOwnerMessage('fixture');
  const seq=first.orch._lateMediaJobs.get(taskId).historySeq;first.orch.stop();
  const second=fixture(t,{transcriptPath});second.setPollResult({state:'ready',images:[image]});
  try{
    assert.equal(second.orch.transcriptStore.findBySeq(seq).text,'text first');
    assert.equal(second.orch._lateMediaJobs.size,0);assert.equal(second.polls(),0);assert.equal(second.sent.length,0);
  }finally{
    second.orch.stop();
    for(const name of ['fixture.json','fixture.sqlite','fixture.sqlite-shm','fixture.sqlite-wal'])await fs.rm(path.join(temp,name),{force:true});
    await fs.rmdir(temp);
  }
});

test('image-only pending creates one original row but sends no empty QQ placeholder or extra AI turn',async t=>{
  const f=fixture(t,{text:'',followUp:true});await f.orch.handleSimulatedOwnerMessage('fixture');
  const job=f.orch._lateMediaJobs.get(taskId);assert.ok(job);assert.equal(f.sent.length,0);assert.equal(f.turns(),1);
  f.setPollResult({state:'ready',images:[image]});await f.orch._pollLateMedia(job);
  assert.equal(f.sent.length,1);assert.equal(f.sent[0].body,'');assert.equal(f.turns(),1);
  assert.equal(f.orch.transcript.filter(e=>e.role==='muse').length,1);
});

test('local bridge polls exact task ID and uses only approved daemon attachment descriptor; outside clients fail closed',async t=>{
  const att={id:'att_0123456789abcdef',kind:'image',mimeType:'image/png',size:128,downloadPath:'/attachments/att_0123456789abcdef/fixture.png'};
  let response={ok:true,state:'ready',attachments:[att]}, requests=0, downloads=0;
  const server=createServer(async(req,res)=>{requests++;assert.equal(req.method,'POST');assert.equal(req.url,'/v1/late-media');assert.equal(req.headers.authorization,'Bearer fixture');let body='';for await(const part of req)body+=part;assert.deepEqual(JSON.parse(body),{task_id:taskId});res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(response));});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const base=`http://127.0.0.1:${server.address().port}/v1`;
  const client=new OpenAIBridgeClient('muse',{openai_base_url:base,api_key:'fixture'},{mediaStore:{async saveFromUrl(url,options){downloads++;assert.equal(url,new URL(att.downloadPath,base).href);assert.equal(options.redirect,'error');return image;}}});
  assert.deepEqual(await client.pollLateMedia(taskId),{state:'ready',images:[image]});assert.equal(downloads,1);
  response={ok:true,state:'ready',attachments:[{...att,downloadPath:'/attachments/att_0123456789abcdef/../secret'}]};
  assert.equal((await client.pollLateMedia(taskId)).state,'cancelled');assert.equal(downloads,1);
  assert.equal((await client.pollLateMedia('https://private.invalid')).state,'cancelled');
  const other=new OpenAIBridgeClient('gemini',{openai_base_url:base,api_key:'fixture'});assert.equal((await other.pollLateMedia(taskId)).state,'cancelled');assert.equal(requests,2);
});
