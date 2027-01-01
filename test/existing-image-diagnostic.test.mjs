import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';

async function listen(t, server) {
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(async()=>{server.dispose?.();server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));});
  return server.address().port;
}

test('Gemini manifest introduces only the approved redirect host and observational permission',()=>{
  const manifest=JSON.parse(fs.readFileSync(new URL('../src/gemini-agent-bridge/extension/manifest.json',import.meta.url),'utf8'));
  assert.equal(manifest.version,'1.0.4');
  assert.deepEqual([...manifest.permissions].sort(),['alarms','scripting','storage','tabs','webRequest'].sort());
  assert.deepEqual([...manifest.host_permissions].sort(),['https://gemini.google.com/*','https://lh3.google.com/*','https://lh3.googleusercontent.com/*'].sort());
});

test('existing-image diagnostic calls only authenticated local managed bridge and projects status metadata', async t=>{
  let calls=0;
  const daemon=http.createServer((req,res)=>{
    calls++;
    assert.equal(req.url,'/v1/bridge/diagnose-image');assert.equal(req.method,'POST');assert.equal(req.headers.authorization,'Bearer fixture');
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({ok:true,diagnostic:{code:'FETCH_REDIRECT_OK',stage:'fetch',credentialedStatus:0,redirectStatus:302,targetAnonymousStatus:403,targetCredentialedStatus:200,targetStatus:200,redirected:true,bytes:1024,mimeType:'image/jpeg',url:'https://private.invalid/signed',base64:'private-image',location:'https://private.invalid/target'}}));
  });
  const port=await listen(t,daemon);
  const bridge=new OpenAIBridgeClient('gemini',{openai_base_url:`http://127.0.0.1:${port}/v1`,api_key:'fixture'});
  assert.throws(()=>bridge.diagnoseExistingImage(port+1),/本机受管/);
  const pending=bridge.diagnoseExistingImage(port);
  assert.equal(bridge.isBusy,true);assert.throws(()=>bridge.diagnoseExistingImage(port),/空闲/);
  assert.deepEqual(await pending,{ok:true,diagnostic:{code:'FETCH_REDIRECT_OK',stage:'fetch',credentialedStatus:0,targetAnonymousStatus:403,targetCredentialedStatus:200,targetStatus:200,redirectStatus:302,redirected:true,bytes:1024,mimeType:'image/jpeg'}});
  assert.equal(bridge.isBusy,false);assert.equal(calls,1);
});

test('Hub rejects a foreign origin, arbitrary image URL, busy or unmanaged diagnostic; sends no model/QQ message', async t=>{
  const config={qq:{group_id:123,owner_qq:456,owner_name:'fixture',napcat_mode:'reverse_ws'},agents:{muse:{display_name:'Muse',qq:101},gemini:{display_name:'Gemini',qq:102}},routing:{paused:true,default_first_responder:'muse',proactive_bot_to_bot:false,debounce_ms:0}};
  const onebot=Object.assign(new EventEmitter(),{getStatus:()=>({}),isConnected:()=>false,sendGroupMessage:async()=>assert.fail('unexpected QQ message')});
  let calls=0,managed=true,busy=false;
  const bridges={muse:{isBusy:false,sendTurn:async()=>assert.fail('model call')},gemini:{get isBusy(){return busy;},sendTurn:async()=>assert.fail('model call'),diagnoseExistingImage:async port=>{assert.equal(port,8765);calls++;return {ok:true,diagnostic:{code:'OK',stage:'fetch',bytes:123}};}}};
  const orchestrator=new GroupOrchestrator({config,onebot,bridges});
  t.after(()=>orchestrator.stop());
  const bridgeManager=Object.assign(new EventEmitter(),{getStatus:()=>({gemini:{managed,state:'running',pid:100,port:8765}})});
  const server=createHubServer({config,onebot,bridges,orchestrator,bridgeManager,setupService:{getStatus:()=>({}),dispose() {}}});
  const port=await listen(t,server), base=`http://127.0.0.1:${port}`;
  const post=(body,origin=base)=>fetch(base+'/api/bridge/diagnose-image',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Qunxi-Action':'diagnose-generated-image'},body:JSON.stringify(body)});
  assert.equal((await post({},'https://example.invalid')).status,403);
  assert.equal((await post({url:'https://example.invalid/image'})).status,400);
  managed=false;assert.equal((await post({})).status,409);managed=true;
  busy=true;assert.equal((await post({})).status,409);busy=false;
  const result=await post({});assert.equal(result.status,200);assert.deepEqual(await result.json(),{ok:true,diagnostic:{code:'OK',stage:'fetch',bytes:123}});
  assert.equal(calls,1);
});
