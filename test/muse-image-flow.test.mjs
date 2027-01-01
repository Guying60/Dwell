import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { OpenAIBridgeClient } from '../src/openai-bridge.mjs';
import { MediaStore } from '../src/media-store.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { createHubServer } from '../src/server.mjs';

const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
const json=(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
const body=async req=>{const chunks=[];for await(const c of req)chunks.push(c);return Buffer.concat(chunks);};
async function listen(t,server){server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{server.dispose?.();server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));});return `http://127.0.0.1:${server.address().port}`;}

test('Muse assistant image reaches Hub history, exact QQ image and Gemini upload through the Web entry point',async t=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'muse-image-flow-'));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const mediaStore=new MediaStore(path.join(tmp,'media'));
  const sent=[],uploads=[],calls={muse:0,gemini:0};
  const museBase=await listen(t,http.createServer(async(req,res)=>{
    if(req.url==='/dl/image.png'){assert.equal(req.headers.authorization,'Bearer muse-fixture');res.writeHead(200,{'Content-Type':'image/png'});return res.end(PNG);}
    if(req.url==='/v1/chat/completions' && req.method==='POST'){
      await body(req);calls.muse++;
      return json(res,{choices:[{message:{role:'assistant',content:'图片测试完成',attachments:[{kind:'image',filename:'muse.png',mimeType:'image/png',downloadPath:'/dl/image.png'}]}}]});
    }
    return json(res,{data:[{id:'muse'}]});
  }));
  const geminiBase=await listen(t,http.createServer(async(req,res)=>{
    if(req.url==='/v1/bridge/status')return json(res,{extensionConnected:true});
    if(req.url==='/v1/uploads'&&req.method==='POST'){
      uploads.push({mime:req.headers['x-mime-type'],bytes:await body(req)});return json(res,{upload_id:'upl_0123456789abcdef'},201);
    }
    if(req.url==='/v1/chat/completions'&&req.method==='POST'){
      const value=JSON.parse((await body(req)).toString('utf8'));calls.gemini++;assert.deepEqual(value.file_ids,['upl_0123456789abcdef']);return json(res,{choices:[{message:{role:'assistant',content:'[PASS]'}}]});
    }
    return json(res,{data:[{id:'gemini-web'}]});
  }));
  const config={server:{host:'127.0.0.1',port:0},qq:{group_id:888,owner_qq:111,owner_name:'测试',napcat_mode:'reverse_ws'},agents:{muse:{display_name:'Muse',qq:222,aliases:['Muse'],openai_base_url:museBase+'/v1',api_key:'muse-fixture',model:'muse',timeout_ms:3000},gemini:{display_name:'Gemini',qq:333,aliases:['Gemini'],openai_base_url:geminiBase+'/v1',api_key:'gemini-fixture',model:'gemini-web',timeout_ms:3000}},routing:{paused:false,default_first_responder:'muse',proactive_bot_to_bot:true,max_bot_hops:1,debounce_ms:0,send_delay_min_ms:0,send_delay_max_ms:0,max_chunk_chars:800,max_unread_context:12}};
  const onebot=Object.assign(new EventEmitter(),{isConnected:()=>true,getStatus:()=>({muse:{connected:true,qqOnline:true},gemini:{connected:true,qqOnline:true}}),async sendGroupMessage(agent,group,text,at,images){sent.push({agent,group,text,images});return {message_id:1234+sent.length};}});
  const bridges={muse:new OpenAIBridgeClient('muse',config.agents.muse,{mediaStore}),gemini:new OpenAIBridgeClient('gemini',config.agents.gemini,{mediaStore})};
  const orchestrator=new GroupOrchestrator({config,onebot,bridges,mediaStore});t.after(()=>orchestrator.stop());
  const base=await listen(t,createHubServer({config,onebot,bridges,orchestrator,mediaStore,setupService:{getStatus:()=>({}),dispose(){}}}));
  const response=await fetch(base+'/api/simulate',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({text:'@Muse 生成一张图'})});assert.equal(response.status,200);assert.equal((await response.json()).ok,true);
  const end=Date.now()+4500;while(Date.now()<end&&(!orchestrator.transcript.some(x=>x.role==='muse'&&x.images?.length===1)||calls.gemini<1))await new Promise(r=>setTimeout(r,20));
  const message=orchestrator.transcript.find(x=>x.role==='muse');assert.equal(message?.images?.length,1);assert.equal(message.images[0].size,PNG.length);assert.equal(message.source,'qq+orchestrator');
  const fetched=await fetch(base+message.images[0].url);assert.equal(fetched.status,200);assert.equal(fetched.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await fetched.arrayBuffer()),PNG);
  assert.equal(calls.muse,1);assert.equal(calls.gemini,1);const qq=sent.filter(x=>x.agent==='muse'&&x.images?.length);assert.equal(qq.length,1);assert.equal(qq[0].group,888);assert.equal(qq[0].images.length,1);
  assert.equal(uploads.length,1);assert.equal(uploads[0].mime,'image/png');assert.deepEqual(uploads[0].bytes,PNG);
});
