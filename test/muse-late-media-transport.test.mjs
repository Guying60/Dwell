import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { createMuseAgentDaemon } from '../src/muse-agent-bridge/daemon.mjs';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXS4AAAAASUVORK5CYII=';
const id='turn_fixture_12345678';
const url='https://muse.ai/fixture';

test('late media worker restricts to exact bound task, tab and connection, never focusses or navigates',async()=>{
  const source=await fs.readFile(new URL('../src/muse-agent-bridge/extension/background.js',import.meta.url),'utf8');
  const socket={readyState:1};let calls=0;
  const tab={id:12,url,status:'complete',active:false};
  const context=vm.createContext({Date,Map,WebSocket:{OPEN:1},socket,lateMediaTasks:new Map(),activeTurnTickers:new Map([[id,{tabId:12,connection:socket}]]),LATE_MEDIA_MAX:6,LATE_MEDIA_TTL:180000,nativeFocus:{release:async()=>{},refreshLate:()=>{}},isMuseUrl:x=>x===url,reloadScheduled:false,reloadBinding:null,setTimeout,clearTimeout,chrome:{tabs:{get:async tabId=>{assert.equal(tabId,12);return {...tab};},sendMessage:async(tabId,msg)=>{assert.equal(tabId,12);assert.equal(msg.type,'POLL_LATE_MEDIA');assert.equal(msg.taskId,id);calls++;return {ok:true,state:'ready',attachments:[{base64:png,mimeType:'image/png'}]};}}}});
  vm.runInContext(source.slice(source.indexOf('function pruneLateMedia()'),source.indexOf('function emitTaskDoneOnce(')),context);
  assert.equal(context.registerLateMedia(id,{lateMediaPending:true,tabUrl:url},{...tab,id:13}),false);
  assert.equal(context.registerLateMedia(id,{lateMediaPending:true,tabUrl:url},tab),true);
  assert.equal((await context.pollLateMedia({taskId:'turn_other_12345678'})).state,'cancelled');
  tab.frozen=true;assert.equal((await context.pollLateMedia({taskId:id})).state,'pending');assert.equal(calls,0);
  tab.frozen=false;assert.equal((await context.pollLateMedia({taskId:id})).state,'ready');assert.equal((await context.pollLateMedia({taskId:id})).state,'ready');assert.equal(calls,1);
  context.socket={readyState:1};assert.equal((await context.pollLateMedia({taskId:id})).state,'cancelled');assert.equal(calls,1);
});

test('Muse late media endpoint is authenticated, exact-task-only, idempotent and cancelled after reconnect',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'muse-late-media-'));
  const token='fixture';const daemon=createMuseAgentDaemon({port:0,host:'127.0.0.1',token,attachmentsDir:dir,heartbeatIntervalMs:0,logger:()=>{}});
  const addr=await daemon.listen();const base=`http://127.0.0.1:${addr.port}`;
  const sockets=[];t.after(async()=>{for(const ws of sockets)ws.close();await daemon.close();await fs.rm(dir,{recursive:true,force:true});});
  const connect=()=>new Promise((resolve,reject)=>{const ws=new WebSocket(`ws://127.0.0.1:${addr.port}/ws`,['muse-agent-bridge','auth.'+Buffer.from(token).toString('hex')]);sockets.push(ws);ws.addEventListener('open',()=>resolve(ws),{once:true});ws.addEventListener('error',reject,{once:true});});
  const post=(route,body,auth=true)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
  const ws=await connect();let taskId,polls=0,turns=0,cancelled=0;
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.type==='RUN_TURN'){turns++;taskId=m.taskId;ws.send(JSON.stringify({type:'TASK_DONE',taskId,text:'fixture',lateMediaPending:true,attachments:[]}));}else if(m.type==='CANCEL_LATE_MEDIA'){assert.equal(m.taskId,taskId);cancelled++;}else if(m.type==='RPC_REQUEST'){assert.equal(m.action,'POLL_LATE_MEDIA');assert.equal(m.payload.taskId,taskId);polls++;ws.send(JSON.stringify({type:'RPC_RESPONSE',reqId:m.reqId,ok:true,data:polls===1?{ok:true,state:'pending',attachments:[]}:{ok:true,state:'ready',attachments:[{base64:png,mimeType:'image/png'}]}}));}});
  const done=await post('/v1/chat/completions',{messages:[{role:'user',content:'fixture'}]});assert.equal(done.status,200);const response=await done.json();assert.equal(response.late_media_task_id,taskId);
  assert.equal((await post('/v1/late-media',{task_id:taskId},false)).status,401);
  assert.equal((await post('/v1/late-media',{task_id:taskId,url:'https://private.invalid'})).status,400);
  assert.equal((await (await post('/v1/late-media',{task_id:'turn_unknown_12345678'})).json()).state,'cancelled');assert.equal(polls,0);
  assert.equal((await (await post('/v1/late-media',{task_id:taskId})).json()).state,'pending');
  const [ready,retry]=await Promise.all([post('/v1/late-media',{task_id:taskId}).then(r=>r.json()),post('/v1/late-media',{task_id:taskId}).then(r=>r.json())]);
  assert.equal(ready.state,'ready');assert.equal(ready.attachments.length,1);assert.equal(ready.attachments[0].mimeType,'image/png');assert.deepEqual(ready,retry);assert.equal(polls,2);assert.equal(turns,1);
  assert.equal((await post('/v1/late-media/cancel',{task_id:taskId},false)).status,401);
  assert.equal((await post('/v1/late-media/cancel',{task_id:'turn_unknown_12345678'})).status,200);assert.equal(cancelled,0);
  assert.equal((await (await post('/v1/late-media/cancel',{task_id:taskId})).json()).state,'cancelled');
  await delay(20);assert.equal(cancelled,1);assert.equal((await (await post('/v1/late-media',{task_id:taskId})).json()).state,'cancelled');
  await post('/v1/late-media/cancel',{task_id:taskId});await delay(10);assert.equal(cancelled,1);
  const fresh=await connect();assert.equal((await (await post('/v1/late-media',{task_id:taskId})).json()).state,'cancelled');assert.equal(polls,2);assert.equal(turns,1);
});
