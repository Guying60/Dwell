import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { createHubServer } from '../src/server.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';

const scope={ownerQq:456,groupId:123};
const config=()=>({
  qq:{group_id:123,owner_qq:456,owner_name:'owner',napcat_mode:'reverse_ws'},
  agents:{muse:{display_name:'Muse',qq:101},gemini:{display_name:'Gemini',qq:102}},
  routing:{paused:true,default_first_responder:'muse',proactive_bot_to_bot:false,debounce_ms:0}
});
function orchestra() {
  const cfg=config();
  const onebot=Object.assign(new EventEmitter(),{getStatus:()=>({}),isConnected:()=>false,sendGroupMessage:async()=>{throw Error('unexpected external send');}});
  const bridges=Object.fromEntries(['muse','gemini'].map(k=>[k,{isBusy:false,isReloadingExtension:false,sendTurn:async()=>{throw Error('unexpected model send');},checkHealth:async()=>{}}]));
  const orch=new GroupOrchestrator({config:cfg,onebot,bridges});
  return {cfg,onebot,bridges,orch};
}
async function fixture(t){
  const f=orchestra(); let now=1000, shutdowns=0;
  const server=createHubServer({config:f.cfg,onebot:f.onebot,bridges:f.bridges,orchestrator:f.orch,
    controlNow:()=>now,onShutdown:()=>{shutdowns++;},setupService:{getStatus:()=>({}),dispose(){},runAction:async()=>({ok:true})}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.dispose();server.closeAllConnections?.();await new Promise(r=>server.close(r));f.orch.stop();});
  const base='http://127.0.0.1:'+server.address().port;
  const post=(path,body,action,headers={})=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:base,...(action?{'X-Dwell-Action':action}:{}),...headers},body:JSON.stringify(body)});
  const confirm=(action,overrides={},headers={})=>post('/api/control/confirm',{action,scope,...overrides},'control-confirm',headers);
  const run=(action,challenge,headers={},extra={})=>action==='clear'?post('/api/setup/action',{action:'clear_chat',challenge,...extra},'control-clear',headers):
    action==='reset'?post('/api/action',{action:'reset',challenge,...extra},'control-reset',headers):post('/api/shutdown',{challenge,...extra},'control-shutdown',headers);
  return {...f,post,confirm,run,advance:ms=>{now+=ms;},shutdowns:()=>shutdowns};
}
const token=async r=>{assert.equal(r.status,200);return (await r.json()).challenge;};

test('destructive controls require a real local explicit challenge; wrong action/scope/origin, expiry and replay fail',async t=>{
  const f=await fixture(t);
  await f.orch.handleSimulatedOwnerMessage('keep me');
  f.orch.botHops=5;
  assert.equal((await f.post('/api/setup/action',{action:'clear_chat'})).status,403);
  assert.equal((await f.post('/api/action',{action:'reset'})).status,403);
  assert.equal((await f.post('/api/shutdown',{})).status,403);
  assert.equal((await f.post('/api/simulate',{text:'/reset'})).status,403);
  assert.equal((await f.post('/api/simulate',{text:'/reset confirm'},null,{Origin:'https://example.invalid'})).status,403);
  assert.equal(f.orch.transcript.filter(m=>m.role==='owner').length,1);
  assert.equal(f.orch.botHops,5);
  assert.equal(f.shutdowns(),0);
  assert.equal((await f.confirm('clear',{}, {Origin:'https://example.invalid'})).status,403);
  assert.equal((await f.confirm('clear',{scope:{ownerQq:999,groupId:123}})).status,409);
  assert.equal((await f.confirm('clear',{extra:true})).status,400);
  assert.equal((await f.confirm('clear')).status,409,'clear cannot orphan idle unread contexts');
  assert.equal(f.orch.extensionReloadBlocker(),null,'idle unread does not block extension reload');
  const resetForClear=await token(await f.confirm('reset'));
  assert.equal((await f.run('reset',resetForClear)).status,200);
  assert.equal(f.orch.transcript.filter(m=>m.role==='owner').length,1,'reset does not erase history');
  const c=await token(await f.confirm('clear'));
  assert.equal((await f.run('reset',c)).status,409);
  assert.equal((await f.run('clear',c,{Origin:'https://example.invalid'})).status,403);
  assert.equal((await f.run('clear',c,{}, {extra:true})).status,400);
  f.advance(60000);
  assert.equal((await f.run('clear',c)).status,409);
  const fresh=await token(await f.confirm('clear'));
  assert.equal((await f.run('clear',fresh)).status,200);
  assert.equal(f.orch.transcript.length,0);
  assert.equal((await f.run('clear',fresh)).status,409);
  const scopeBound=await token(await f.confirm('reset'));
  f.cfg.qq.owner_qq=999;
  assert.equal((await f.run('reset',scopeBound)).status,409);
  f.cfg.qq.owner_qq=456;
  const shutdown=await token(await f.confirm('shutdown'));
  assert.equal((await f.run('shutdown',shutdown)).status,200);
  assert.equal((await f.run('shutdown',shutdown)).status,409);
  await new Promise(r=>setTimeout(r,180));
  assert.equal(f.shutdowns(),1);
});

test('active/debounce/approval guards are checked at issue and execution; idle queue reset deliberately allowed',async t=>{
  const f=await fixture(t);
  await f.orch.handleSimulatedOwnerMessage('queued');
  const owner=f.orch.transcript.find(e=>e.role==='owner');
  f.orch._debounceTimer=setTimeout(()=>{},60000);
  f.orch._debounceTimer.unref();
  f.orch._pendingHumanMentions.add('muse');
  assert.ok(f.orch.getState().runtime.control_blockers.clear);
  assert.equal(f.orch.getState().runtime.control_blockers.reset,null);
  assert.equal((await f.confirm('clear')).status,409);
  assert.equal((await f.confirm('shutdown')).status,409);
  const reset=await token(await f.confirm('reset'));
  f.bridges.muse.isBusy=true;
  assert.equal((await f.run('reset',reset)).status,409);
  assert.equal((await f.confirm('reset')).status,409);
  f.bridges.muse.isBusy=false;
  assert.equal((await f.run('reset',reset)).status,409,'blocked execution consumes confirmation');
  const list=f.orch.approvals.list.bind(f.orch.approvals);
  f.orch.approvals.list=()=>[{id:'fixture'}];
  assert.equal((await f.confirm('reset')).status,409);
  f.orch.approvals.list=list;
  const reset2=await token(await f.confirm('reset'));
  assert.equal((await f.run('reset',reset2)).status,200);
  assert.equal(f.orch._debounceTimer,null);
  assert.equal(f.orch.unread.muse.length,0);
  assert.equal(f.orch.transcriptStore.findById(owner.id).deliveries.muse.state,'not_sent');
  assert.equal((await f.run('reset',reset2)).status,409);
  const inflight={...owner,id:'fixture-inflight',deliveries:{muse:{state:'sending',attempt:1}}};
  f.orch.transcriptStore.append(inflight);
  assert.equal((await f.confirm('clear')).status,409);
  inflight.deliveries.muse.state='unknown';f.orch.transcriptStore.update([inflight],{strict:true});
  assert.ok(await token(await f.confirm('clear')),'historical terminal unknown does not permanently lock controls');
});

test('owner reset requires first command then same source/group confirmation, does not reset on nonowner and consumes blocked attempts',async t=>{
  const {cfg,orch,bridges}=orchestra();
  t.after(()=>orch.stop());
  let seq=0;
  const qq=(text,userId=456,groupId=123)=>orch.handleIncomingGroupMessage({viaBot:'muse',groupId,userId,messageId:'fixture-'+(++seq),senderName:'fixture',text,atTargets:[],images:[],timestamp:Date.now()});
  await orch.handleSimulatedOwnerMessage('queued');
  orch.botHops=4;
  await orch.handleSimulatedOwnerMessage('/reset confirm');
  assert.equal(orch.botHops,4);
  await qq('/reset');
  assert.equal(orch.botHops,4);
  assert.ok(orch.transcript.some(m=>m.role==='system'&&m.text.includes('/reset confirm')));
  await qq('/reset confirm',999);
  assert.equal(orch.botHops,4);
  await qq('/reset confirm',456,999);
  assert.equal(orch.botHops,4);
  await orch.handleSimulatedOwnerMessage('/reset confirm');
  assert.equal(orch.botHops,4);
  bridges.muse.isBusy=true;
  await qq('/reset confirm');
  assert.equal(orch.botHops,4);
  bridges.muse.isBusy=false;
  await qq('/reset confirm');
  assert.equal(orch.botHops,4,'blocked confirmation consumed');
  await qq('/reset');
  orch._resetConfirmation.expires=Date.now()-1;
  await qq('/reset confirm');
  assert.equal(orch.botHops,4);
  await qq('/reset');
  await qq('/reset confirm');
  assert.equal(orch.botHops,0);
  assert.equal(orch.unread.muse.length,0);
  await qq('/reset confirm');
  assert.match(orch.transcript.at(-1).text,/请先发送/);
});

test('explicit force shutdown bypasses busy/approval blockers while force is rejected for clear/reset or invalid types',async t=>{
  const f=await fixture(t);
  f.bridges.muse.isBusy=true;
  f.orch.approvals.list=()=>[{id:'fixture'}];
  // Normal shutdown is blocked (409) with task reason
  const blocked=await f.confirm('shutdown');
  assert.equal(blocked.status,409);
  assert.match((await blocked.json()).error,/正在处理|授权/);
  // Force is strictly rejected for clear/reset and non-boolean values
  assert.equal((await f.confirm('clear',{force:true})).status,400);
  assert.equal((await f.confirm('reset',{force:true})).status,400);
  assert.equal((await f.confirm('shutdown',{force:'yes'})).status,400);
  // Explicit force=true shutdown issues challenge and executes even while busy
  const forceToken=await token(await f.confirm('shutdown',{force:true}));
  assert.equal((await f.run('shutdown',forceToken)).status,200);
  // Duplicate shutdown after already shutting down is still rejected
  assert.equal((await f.confirm('shutdown',{force:true})).status,409);
  await new Promise(r=>setTimeout(r,180));
  assert.equal(f.shutdowns(),1);
});
