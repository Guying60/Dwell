import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createMuseAgentDaemon } from '../src/muse-agent-bridge/daemon.mjs';
import { createGeminiAgentDaemon } from '../src/gemini-agent-bridge/daemon.mjs';
import { DeliveryReceipts } from '../src/delivery-receipts.mjs';

test('receipt state survives stale errors and only bounded terminal receipts expire', () => {
  let now = 0;
  const receipts = new DeliveryReceipts({ now: () => now });
  const id = randomUUID(), r = receipts.register(id);
  receipts.bind(r, 'task');
  receipts.byTaskUpdate('task','unknown','TIMEOUT');
  assert.equal(receipts.status(r).state,'unknown');
  receipts.byTaskUpdate('task','anchored');
  receipts.byTaskUpdate('task','not_sent','TAB_FROZEN');
  assert.equal(receipts.status(r).state,'anchored');
  assert.throws(() => receipts.register(id), { statusCode: 409 });
  now += 24 * 60 * 60 * 1000 + 1;
  assert.equal(receipts.get(id),undefined);
});

for (const [name, create] of [['muse', createMuseAgentDaemon], ['gemini', createGeminiAgentDaemon]]) {
  test(`${name}: explicit anchor receipts, no duplicate dispatch, pre-submit failure, unknown and late anchor`, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'delivery-receipts-'));
    const token = 'fixture-delivery';
    const daemon = create({ host:'127.0.0.1', port:0, token, attachmentsDir:dir, heartbeatIntervalMs:0, logger:()=>{} });
    const addr = await daemon.listen();
    const base = `http://127.0.0.1:${addr.port}`;
    let ws;
    t.after(async () => {
      ws?.close();
      await daemon.close();
      await fs.rm(dir,{ recursive:true, force:true });
    });
    const headers = { 'Content-Type':'application/json', Authorization:`Bearer ${token}` };
    const call = id => fetch(`${base}/v1/chat/completions`, {
      method:'POST', headers, body: JSON.stringify({ delivery_request_id:id, messages:[{role:'user',content:'fixture'}] })
    });
    const statusURL = id => `${base}/v1/turn-status?request_id=${id}`;
    const status = async id => (await fetch(statusURL(id),{headers})).json();
    const poll = async fn => {
      for(let i=0;i<100;i++){const v=await fn();if(v)return v;await delay(10);}
      assert.fail('condition not reached');
    };
    const id0 = randomUUID();
    assert.equal((await fetch(statusURL(id0))).status,401);
    assert.equal((await fetch(statusURL(id0),{headers})).status,404);
    assert.equal((await call('not-uuid')).status,400);
    const unavailable = await call(id0);
    assert.equal(unavailable.status,503);
    assert.equal((await unavailable.json()).delivery_status.state,'not_sent');
    ws = await new Promise((resolve,reject)=>{
      const w=new WebSocket(`ws://127.0.0.1:${addr.port}/ws`,[`${name}-agent-bridge`,`auth.${Buffer.from(token).toString('hex')}`]);
      w.addEventListener('open',()=>resolve(w),{once:true});w.addEventListener('error',reject,{once:true});
    });
    const send = msg=>ws.send(JSON.stringify(msg));
    const turns=[];
    ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.type==='RUN_TURN')turns.push(m);});
    send({type:'HELLO',version:'fixture',authState:'READY'});
    await poll(async()=> (await (await fetch(`${base}/health`)).json()).authState==='READY');
    const id1=randomUUID(), result1=call(id1);
    const turn1=await poll(()=>turns[0]);
    assert.equal((await status(id1)).state,'dispatching');
    const duplicate=await call(id1);
    assert.equal(duplicate.status,409);
    assert.equal((await duplicate.json()).delivery_status.state,'dispatching');
    assert.equal(turns.length,1);
    send({type:'TURN_DIAGNOSTIC',taskId:turn1.taskId,stage:'anchor_observed'});
    assert.equal((await status(id1)).state,'dispatching','legacy trace is not a proof');
    send({type:'TURN_DELIVERY',taskId:turn1.taskId,state:'anchored'});
    await poll(async()=> (await status(id1)).state==='anchored');
    send({type:'TASK_ERROR',taskId:turn1.taskId,code:'TIMEOUT',error:'fixture timeout'});
    assert.equal((await (await result1).json()).delivery_status.state,'anchored');

    const id2=randomUUID(), result2=call(id2), turn2=await poll(()=>turns[1]);
    send({type:'TASK_ERROR',taskId:turn2.taskId,code:'TAB_FROZEN',error:'fixture frozen',deliveryState:'not_sent'});
    assert.equal((await (await result2).json()).delivery_status.state,'not_sent');

    const id3=randomUUID(), result3=call(id3), turn3=await poll(()=>turns[2]);
    send({type:'TASK_ERROR',taskId:turn3.taskId,code:'TIMEOUT',error:'fixture timeout'});
    assert.equal((await (await result3).json()).delivery_status.state,'unknown');
    send({type:'TURN_DELIVERY',taskId:turn3.taskId,state:'anchored'});
    await poll(async()=> (await status(id3)).state==='anchored');

    const id4=randomUUID(), result4=call(id4), turn4=await poll(()=>turns[3]);
    send({type:'TASK_DONE',taskId:turn4.taskId,text:'fixture answer'});
    assert.equal((await (await result4).json()).delivery_status.state,'unknown','old completion is not proof');
    assert.equal(turns.length,4);
  });

  test(`${name}: delivery proof requires new exact user anchor and media if present`,async()=>{
    const file=name==='muse'?'content-muse.js':'content-agent.js';
    const source=await fs.readFile(new URL(`../src/${name}-agent-bridge/extension/${file}`,import.meta.url),'utf8');
    const anchorStart=source.indexOf('  function hasDeliveryAnchor('),start=name==='muse'?source.indexOf('  function isMeaningfulNativeAssistant('):anchorStart,end=source.indexOf('\n  }',anchorStart)+4;
    const normalize=s=>String(s||'').replace(/\s+/g,' ').trim();
    const ctx=vm.createContext({normalizePromptText:normalize,Set});
    vm.runInContext(source.slice(start,end),ctx);
    const old={role:'user',id:'old',text:'fixture',el:{querySelector:()=>null},hasMedia:false};
    const fresh={role:'user',id:'new',text:'fixture',el:{querySelector:()=>null},hasMedia:false};
    const snapshot={userCount:1,lastKnownUserId:'old',knownUserEls:new Set([old.el]),knownUserIds:new Set(['old']),users:[old],expectedPrompt:'fixture'};
    const proof=(b,f=false)=>name==='muse'?ctx.hasDeliveryAnchor(b,snapshot,'fixture',f):ctx.hasDeliveryAnchor(b,snapshot,f);
    assert.equal(proof([old]),false);
    assert.equal(proof([old,{...fresh,text:'different'}]),false);
    assert.equal(proof([old,fresh]),name!=='muse');
    assert.equal(proof([old,fresh],true),false);
    assert.equal(proof([old,{...fresh,hasMedia:true,el:{querySelector:()=>({})}}],true),name!=='muse');
    if(name==='muse') {
      const assistant={role:'assistant',id:'reply',text:'answer',hasMedia:false};
      assert.equal(proof([old,{...fresh,sendState:'pending'},assistant]),false,'pending UI is not proof');
      assert.equal(proof([old,{...fresh,sendState:'sent'}]),true,'native explicit acknowledgement');
      assert.equal(proof([old,fresh,assistant]),true,'new assistant content proves delivery');
      assert.equal(proof([old,fresh,{...assistant,text:'Thinking…'}]),false,'placeholder is not proof');
      assert.equal(proof([old,{...fresh,hasMedia:true},assistant],true),true);
    }
  });
}
