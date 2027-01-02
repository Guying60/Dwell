import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {OpenAIBridgeClient} from '../src/openai-bridge.mjs';
import {createGeminiAgentDaemon} from '../src/gemini-agent-bridge/daemon.mjs';
import {createMuseAgentDaemon} from '../src/muse-agent-bridge/daemon.mjs';

async function fixture(t, agent, create) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dwell-reload-lifecycle-'));
  const token='fixture-only-token';
  const lines=[];
  const daemon=create({host:'127.0.0.1',port:0,token,attachmentsDir:dir,heartbeatIntervalMs:0,logger:(...args)=>lines.push(args.join(' '))});
  const addr=await daemon.listen(), base='http://127.0.0.1:'+addr.port;
  const sockets=[];
  async function connect() {
    const ws=new WebSocket('ws://127.0.0.1:'+addr.port+'/ws',[agent+'-agent-bridge','auth.'+Buffer.from(token).toString('hex')]);
    sockets.push(ws);
    await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
    return ws;
  }
  const socket=await connect();
  const manifest=JSON.parse(await fs.readFile(new URL('../src/'+agent+'-agent-bridge/extension/manifest.json',import.meta.url),'utf8'));
  const send=(data,ws=socket)=>ws.send(JSON.stringify(data));
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const health=()=>fetch(base+'/health').then(r=>r.json());
  const poll=async fn=>{for(let n=0;n<50;n++){if(await fn())return;await delay(10);}assert.fail('condition not observed');};
  const hello=(extra={},ws=socket)=>send({type:'HELLO',version:manifest.version,extensionVersion:manifest.version,contentVersion:manifest.version,authState:'READY',...extra},ws);
  t.after(async()=>{for(const ws of sockets)ws.close();await daemon.close();await fs.rm(dir,{recursive:true,force:true});});
  return {lines,base,socket,connect,send,headers,health,poll,hello};
}

test('Gemini worker remains connected while its exact bound page freezes, recovers, or changes',async t=>{
  const f=await fixture(t,'gemini',createGeminiAgentDaemon);
  const bridge=new OpenAIBridgeClient('gemini',{openai_base_url:f.base+'/v1',api_key:'fixture-only-token',health_probe:'gemini_bridge'});
  f.hello({tabId:11,tabFrozen:true,tabDiscarded:false,tabUrl:'https://gemini.google.com/agent',pageMode:'agent'});
  await f.poll(async()=>{const h=await f.health();return h.extensionConnected&&h.tabFrozen===true;});
  const h1=await bridge.checkHealth();
  assert.equal(h1.ok,true);assert.equal(h1.extensionConnected,true);assert.equal(h1.tabFrozen,true);assert.match(h1.detail,/冻结/);
  let dispatches=0;
  f.socket.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.type!=='RUN_TURN')return;dispatches++;
    f.send({type:'TASK_ERROR',taskId:m.taskId,code:'TAB_FROZEN',error:'fixture frozen',deliveryState:'not_sent'});
  });
  await assert.rejects(bridge.sendTurn('synthetic owner request',[],{requestId:randomUUID()}),err=>err.deliveryStatus?.state==='not_sent'&&err.deliveryStatus.code==='TAB_FROZEN');
  assert.equal(dispatches,1);
  assert.equal(bridge.lastHealth.ok,true);
  assert.equal(bridge.lastHealth.extensionConnected,true);
  assert.equal(bridge.lastHealth.tabFrozen,true);
  f.send({type:'BRIDGE_DIAGNOSTIC',stage:'tab_lifecycle',tabId:12,frozen:false});
  await delay(15);assert.equal((await f.health()).tabFrozen,true,'unbound tab cannot overwrite status');
  f.send({type:'BRIDGE_DIAGNOSTIC',stage:'tab_lifecycle',tabId:11,frozen:false});
  await f.poll(async()=>(await f.health()).tabFrozen===false);
  assert.equal((await bridge.checkHealth()).tabFrozen,false);
  f.send({type:'STATUS',tabId:22,tabDiscarded:true,authState:'READY'});
  await f.poll(async()=>(await f.health()).tabDiscarded===true);
  assert.equal((await f.health()).tabFrozen,null);
  assert.match((await bridge.checkHealth()).detail,/丢弃/);
  f.send({type:'STATUS',tabId:null});
  await f.poll(async()=>(await f.health()).tabDiscarded===null);
  assert.equal((await bridge.checkHealth()).tabDiscarded,null);
});

test('finished Muse task accepts bounded native-focus cleanup only, rejects unrelated diagnostic ids',async t=>{
  const f=await fixture(t,'muse',createMuseAgentDaemon);
  f.hello({tabUrl:'https://muse.ai/',authState:'READY'});
  await f.poll(async()=>(await f.health()).authState==='READY');
  let handledId;
  f.socket.addEventListener('message',event=>{
    const m=JSON.parse(event.data);if(m.type!=='RUN_TURN')return;
    handledId=m.taskId;
    f.send({type:'TURN_DIAGNOSTIC',taskId:m.taskId,stage:'native_focus_skipped',code:'FOCUS_DISABLED'});
    f.send({type:'TASK_DONE',taskId:m.taskId,text:'fixture',deliveryState:'anchored'});
    f.send({type:'TURN_DIAGNOSTIC',taskId:m.taskId,stage:'native_focus_released',code:'FOCUS_FINISHED',focusReset:true,focusDetached:true,focusCleanupFailed:false,url:'https://private.invalid/secret'});
    f.send({type:'TURN_DIAGNOSTIC',taskId:m.taskId,stage:'content_received'});
    f.send({type:'TURN_DIAGNOSTIC',taskId:'turn_bad_12345678',stage:'native_focus_error',code:'FOCUS_ERROR'});
  });
  const res=await fetch(f.base+'/v1/chat/completions',{method:'POST',headers:f.headers,body:JSON.stringify({model:'muse',messages:[{role:'user',content:'synthetic fixture'}]})});
  assert.equal(res.status,200);
  await res.json();
  await f.poll(()=>f.lines.some(l=>l.includes('native_focus_released')));
  assert.ok(handledId);
  const combined=f.lines.join('\n');
  assert.match(combined,/native_focus_skipped/);assert.match(combined,/FOCUS_DISABLED/);
  assert.match(combined,/"focusReset":true/);assert.match(combined,/"focusDetached":true/);
  assert.doesNotMatch(combined,/private.invalid|turn_bad_12345678|content_received/);
});
