import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHubServer } from '../src/server.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { MediaStore } from '../src/media-store.mjs';
import { SimulationLedger, SIMULATION_TTL_MS } from '../src/simulation-ledger.mjs';

const scope = { ownerQq: 456, groupId: 123 };
const config = () => ({
  qq: { group_id: scope.groupId, owner_qq: scope.ownerQq, owner_name: '主人', napcat_mode:'reverse_ws' },
  agents: { muse: { display_name:'Muse',qq:101 }, gemini:{display_name:'Gemini',qq:102} },
  routing: { paused:true, default_first_responder:'muse', proactive_bot_to_bot:false, debounce_ms:0 }
});
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const body = (text = 'fixture', images = []) => ({text, images, clientMessageId:randomUUID(), clientCreatedAt:Date.now(), scope});

async function fixture(dir, waitFor = null) {
  const cfg = config();
  const onebot = Object.assign(new EventEmitter(),{getStatus:()=>({})});
  const bridges = {muse:{isBusy:false},gemini:{isBusy:false}};
  const mediaStore = new MediaStore(path.join(dir,'media'));
  const orchestrator = new GroupOrchestrator({config:cfg, onebot,bridges,mediaStore,transcriptPath:path.join(dir,'transcript.json')});
  let calls = 0;
  const original = orchestrator.handleSimulatedOwnerMessage.bind(orchestrator);
  orchestrator.handleSimulatedOwnerMessage = async (...args) => {
    calls++;
    if (waitFor) await waitFor;
    return original(...args);
  };
  const server = createHubServer({config:cfg,onebot,bridges,orchestrator,mediaStore,simulationLedgerPath:path.join(dir,'ledger.json'),setupService:{getStatus:()=>({}),dispose(){}}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base = 'http://127.0.0.1:'+server.address().port;
  const post = (payload,headers={})=>fetch(base+'/api/simulate',{
    method:'POST',headers:{'Content-Type':'application/json','X-Qunxi-Action':'simulate-message',Origin:base,...headers},body:JSON.stringify(payload)
  });
  const get = (payload,headers={})=>fetch(base+'/api/simulate/status?'+new URLSearchParams({clientMessageId:payload.clientMessageId,clientCreatedAt:String(payload.clientCreatedAt),ownerQq:String(payload.scope.ownerQq),groupId:String(payload.scope.groupId)}),{headers:{'X-Qunxi-Action':'simulate-status',...headers}});
  const close = async()=>{server.dispose();orchestrator.stop();server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));};
  const setScope = () => fetch(base+'/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({qq:{group_id:999}})});
  return {post,get,setScope,orchestrator,close,calls:()=>calls};
}
const pause = ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('simulation idempotency covers concurrent refresh, images, scope and durable restart', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'simulate-fixture-'));
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  let f=await fixture(dir,gate);
  t.after(async()=>{release();if(f)await f.close();fs.rmSync(dir,{recursive:true,force:true});});
  const msg=body('fixture with image',[{filename:'sample.png',dataUrl:png}]);
  assert.equal((await f.get(msg,{'X-Qunxi-Action':'wrong'})).status,403);
  assert.equal((await f.get(msg,{'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await f.post(msg,{Origin:'https://attacker.invalid'})).status,403);
  assert.equal((await (await f.get(msg)).json()).state,'not_found');
  const invalid=body('',[{filename:'bad.png',dataUrl:''}]);
  assert.equal((await f.post(invalid)).status,400);
  assert.equal((await (await f.get(invalid)).json()).state,'not_found');
  const sending=f.post(msg);
  for(let i=0;i<100&&f.calls()===0;i++)await pause(10);
  assert.equal(f.calls(),1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'ledger.json'),'utf8'))[0].state,'reserved');
  assert.equal((await f.setScope()).status,409);
  assert.equal((await (await f.get(msg)).json()).state,'pending');
  const duplicate=await f.post(msg);
  assert.equal(duplicate.status,202);
  assert.equal((await duplicate.json()).state,'pending');
  assert.equal((await f.post({...msg,text:'changed'})).status,409);
  assert.equal((await f.get({...msg,scope:{ownerQq:999,groupId:123}})).status,409);
  release();
  const accepted=await (await sending).json();
  assert.equal(accepted.state,'accepted');
  assert.equal(accepted.accepted,true);
  assert.equal(accepted.images.length,1);
  assert.ok(accepted.id);
  assert.deepEqual(await (await f.post(msg)).json(),accepted);
  assert.deepEqual(await (await f.get(msg)).json(),{ok:true,clientMessageId:msg.clientMessageId,accepted:true,state:'accepted',id:accepted.id});
  const first=JSON.parse(fs.readFileSync(path.join(dir,'transcript.json'),'utf8')).filter(m=>m.role==='owner');
  assert.equal(first.length,1);assert.equal(first[0].id,accepted.id);assert.equal(f.calls(),1);
  const ledger=JSON.parse(fs.readFileSync(path.join(dir,'ledger.json'),'utf8'));
  assert.equal(ledger.length,1);assert.equal(Object.hasOwn(ledger[0],'text'),false);assert.equal(JSON.stringify(ledger).includes(png),false);
  await f.close();f=null;
  f=await fixture(dir);
  assert.equal((await (await f.get(msg)).json()).state,'accepted');
  assert.deepEqual(await (await f.post(msg)).json(),accepted);
  assert.equal(f.calls(),0);
  assert.equal(f.orchestrator.transcript.filter(m=>m.role==='owner').length,1);
  const slash=body('/status');
  const slashResult=await (await f.post(slash)).json();
  assert.equal(slashResult.accepted,true);assert.equal(slashResult.id,null);
  assert.deepEqual(await (await f.post(slash)).json(),slashResult);
  assert.equal(f.calls(),1,'slash command dispatched exactly once');
});

test('reserved crash and expired IDs remain unknown; corrupt ledger fails closed', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'simulate-crash-'));
  const msg=body('/status');
  const ledgerPath=path.join(dir,'ledger.json');
  const ledger=new SimulationLedger(ledgerPath);
  ledger.reserve({clientMessageId:msg.clientMessageId,createdAt:msg.clientCreatedAt,...scope,fingerprint:createHash('sha256').update(JSON.stringify([msg.text,[]])).digest('hex')});
  let f=await fixture(dir);
  t.after(async()=>{if(f)await f.close();fs.rmSync(dir,{recursive:true,force:true});});
  assert.equal((await (await f.get(msg)).json()).state,'unknown');
  assert.equal((await f.post(msg)).status,409);
  const old={...body(),clientCreatedAt:Date.now()-SIMULATION_TTL_MS-1000};
  assert.equal((await (await f.get(old)).json()).state,'unknown');
  assert.equal((await f.post(old)).status,409);
  assert.equal(f.calls(),0);
  await f.close();f=null;
  fs.writeFileSync(ledgerPath,'invalid');
  f=await fixture(dir);
  assert.equal((await f.get(body())).status,503);
  assert.equal((await f.post(body())).status,503);
  assert.equal(f.calls(),0);
});
