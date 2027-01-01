import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { logger } from '../src/logger.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { OneBotManager } from '../src/onebot.mjs';
import { MediaStore } from '../src/media-store.mjs';
import { sanitizeBridgeChildLine } from '../src/bridge-manager.mjs';

const secret='PRIVATE_FIXTURE_BODY_AND_TOKEN';
const rawId='98765432109876';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
const cfg=()=>({qq:{group_id:123,owner_qq:Number(rawId),owner_name:secret,napcat_mode:'reverse_ws'},agents:{muse:{display_name:'Muse',qq:101},gemini:{display_name:'Gemini',qq:102}},routing:{paused:false,default_first_responder:'muse',proactive_bot_to_bot:false,debounce_ms:0,send_delay_min_ms:0,send_delay_max_ms:0}});
const capture=t=>{
  const list=[];const listener=e=>list.push(e);logger.on('entry',listener);
  t.after(()=>logger.off('entry',listener));return list;
};
const metadata=entries=>entries.flatMap(e=>{const m=/^([A-Z][A-Z0-9_]+) (\{.*\})$/.exec(e.message);return m?[{code:m[1],...JSON.parse(m[2])}]:[]});
const noPrivate=entries=>{const text=JSON.stringify(entries);assert.ok(!text.includes(secret));assert.ok(!text.includes(rawId));assert.ok(!text.includes('https://private.invalid'));};

test('owner routing, durable delivery, native turn and QQ forward share safe internal ids; private text/QQ/URL absent',async t=>{
  const entries=capture(t),dir=fs.mkdtempSync(path.join(os.tmpdir(),'diag-routing-'));
  const media=new MediaStore(dir);const image=media.saveBuffer(png,secret+'.png');
  const onebot=Object.assign(new EventEmitter(),{getStatus:()=>({muse:{connected:true,qqOnline:true}}),sendGroupMessage:async()=>({message_id:rawId})});
  const bridges={muse:{isBusy:false,sendTurn:async(_p,_i,opts)=>{
    const status={request_id:opts.requestId,state:'anchored',task_id:'turn_abc_deadbeef'};
    opts.onDeliveryStatus(status);return{text:secret,images:[image],deliveryStatus:status};
  }},gemini:{isBusy:false}};
  const orchestrator=new GroupOrchestrator({config:cfg(),onebot,bridges,mediaStore:media});
  t.after(()=>{orchestrator.stop();fs.rmSync(dir,{recursive:true,force:true});});
  const evt={groupId:123,userId:Number(rawId),messageId:rawId,viaBot:'muse',text:secret,images:[image],atTargets:[],timestamp:Date.now()};
  await orchestrator.handleIncomingGroupMessage(evt);
  await orchestrator.handleIncomingGroupMessage(evt);
  orchestrator.recordSystemNotice('https://private.invalid/'+secret+' '+rawId,'error');
  const records=metadata(entries);const owner=orchestrator.transcript.find(e=>e.role==='owner');
  const stored=records.find(e=>e.code==='MESSAGE_STORED'&&e.messageId===owner.id);
  assert.ok(stored);
  const receipt=records.find(e=>e.code==='DELIVERY_STATE'&&e.messageId===owner.id&&e.status==='delivered');
  assert.ok(receipt?.requestId);
  const turn=records.find(e=>e.code==='REPLY_STATE'&&e.stage==='started');
  assert.equal(turn.turnId,receipt.requestId);
  assert.ok(records.some(e=>e.code==='QQ_FORWARD'&&e.turnId===turn.turnId&&e.result==='sent'));
  assert.ok(records.some(e=>e.code==='MESSAGE_INGRESS'&&e.reasonCode==='DUPLICATE'));
  assert.ok(records.some(e=>e.code==='MEDIA_STORE'&&e.result==='stored'));
  noPrivate(entries);
});

test('bridge HTTP error and OneBot login failure record only stage, safe code and duration',async t=>{
  const entries=capture(t);
  const server=http.createServer((req,res)=>{req.resume();res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:secret+' https://private.invalid/'+rawId}}));});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const bridge=new OpenAIBridgeClient('gemini',{openai_base_url:'http://127.0.0.1:'+server.address().port+'/v1',api_key:secret,timeout_ms:5000});
  await assert.rejects(bridge.sendTurn(secret,[]));
  const manager=new OneBotManager(cfg());
  t.after(()=>manager.stop());
  manager._registerSocket('muse',{mode:'reverse_ws',selfId:Number(rawId),connectedAt:Date.now(),close(){},send(raw){
    const request=JSON.parse(raw);
    queueMicrotask(()=>manager._handleRawMessage('muse',JSON.stringify(request.action==='get_status'?
      {echo:request.echo,status:'ok',retcode:0,data:{online:true}}:
      {echo:request.echo,status:'failed',retcode:1200,message:'Direct client not logged in '+secret+' '+rawId})));
    return true;
  }});
  await assert.rejects(manager.sendGroupMessage('muse',123,secret,null,[]));
  const records=metadata(entries);
  assert.ok(records.some(e=>e.code==='BRIDGE_REQUEST'&&e.stage==='http_response'&&e.statusCode===502));
  assert.ok(records.some(e=>e.code==='BRIDGE_REQUEST'&&e.result==='error'));
  assert.ok(records.some(e=>e.code==='QQ_API'&&e.reasonCode==='LOGIN_REQUIRED'&&e.statusCode===1200));
  assert.ok(records.some(e=>e.code==='QQ_ACCOUNT'&&e.status==='offline'));
  noPrivate(entries);
});

test('child bridge diagnostics preserve structured stage/receipt/media counters while dropping raw output',()=>{
  assert.equal(sanitizeBridgeChildLine('arbitrary stderr '+secret+' https://private.invalid','gemini'),null);
  const receiptId=randomUUID();
  const line=sanitizeBridgeChildLine('[gemini-agent-bridge] DELIVERY_RECEIPT '+JSON.stringify({request_id:receiptId,task_id:'turn_abc_deadbeef',state:'anchored',code:'OK',body:secret,url:'https://private.invalid'}),'gemini');
  assert.match(line,/^DELIVERY_RECEIPT /);
  const parsed=JSON.parse(line.slice(line.indexOf(' ')+1));
  assert.equal(parsed.requestId,receiptId);
  assert.equal(parsed.taskId,'turn_abc_deadbeef');
  assert.equal(parsed.status,'anchored');
  assert.ok(!line.includes(secret));
  const capture=sanitizeBridgeChildLine('IMAGE_CAPTURE '+JSON.stringify({candidates:3,source:1,stored:2,observedPlaceholders:1,prompt:secret}),'gemini');
  assert.deepEqual(JSON.parse(capture.slice(capture.indexOf(' ')+1)),{candidates:3,stored:2,observedPlaceholders:1,agent:'gemini',sourceFailures:1});
  const native=sanitizeBridgeChildLine('TURN_DIAG '+JSON.stringify({taskId:'turn_abc_deadbeef',stage:'tab_selected',elapsedMs:3,tabId:4,frozen:true,text:secret}),'muse');
  assert.ok(native.includes('"frozen":true'));
  assert.ok(!native.includes(secret));
  assert.equal(sanitizeBridgeChildLine('TURN_DIAG '+JSON.stringify({taskId:'turn_abc_deadbeef',stage:secret}),'muse'),null);
  const forged=sanitizeBridgeChildLine('TURN_DIAG '+JSON.stringify({taskId:'turn_abc_deadbeef',stage:'worker_error',code:secret,status:secret,operation:secret,reason:secret}),'muse');
  assert.ok(!forged.includes(secret));
});
