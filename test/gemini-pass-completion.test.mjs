import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { formatGeminiTurnDiagnostic } from '../src/gemini-agent-bridge/daemon.mjs';

const source=await fs.readFile(new URL('../src/gemini-agent-bridge/extension/content-agent.js',import.meta.url),'utf8');
const freshSource=source.slice(source.indexOf('  function freshReply('),source.indexOf('  async function readImageResponse'));
const waitSource=source.slice(source.indexOf('  const CONTROL_PASS_RE'),source.indexOf('  async function waitForComposerReady'));
const bubble=(role,text)=>({role,text,el:{}});
function fixture({ timeline, generating=()=>false, approvals=()=>[], timeoutMs=15000, prompt='current prompt' }) {
  const oldUser=bubble('user','old prompt'),oldAssistant=bubble('assistant','old answer');
  const newUser=bubble('user',prompt),pass=bubble('assistant','[PASS]'),follow=bubble('assistant','follow-up content');
  const image={role:'assistant',text:'',el:{},image:true};
  const shell={role:'assistant',text:'',el:{},mediaShell:true};
  const snapshot={users:[oldUser],assistants:[oldAssistant],expectedPrompt:prompt,priorImages:new Set()};
  let elapsed=0;
  const logs=[];
  const context=vm.createContext({
    Date:{now:()=>10000+elapsed}, Set, JSON, LATE_MEDIA_SETTLE_MS:10000,
    generationSignals:()=>({generating:generating(elapsed),stop:generating(elapsed),progress:false,historicalStop:false,historicalProgress:false,currentProgress:false}),
    isAgentGenerating:()=>generating(elapsed),
    collectConversationBubbles:()=>timeline(elapsed,{oldUser,oldAssistant,newUser,pass,follow,image,shell}),
    collectImageCandidates:(bubbles,includeShells)=>({images:bubbles.filter(b=>b.image),placeholders:includeShells?bubbles.filter(b=>b.mediaShell).length:0}),
    imageSource:()=> 'fixture-image', imageReady:()=>true, approvedGeneratedSource:()=>false,
    pushApprovalsIfChanged:()=>approvals(elapsed),
    extractImagesFromBubbles:async bubbles=>({attachments:bubbles.filter(b=>b.image).map(()=>({base64:'fixture'})),imageCapture:{}}),
    waitNextTick:async ms=>{elapsed+=ms;},
  });
  vm.runInContext(freshSource+'\n'+waitSource,context);
  const wait=()=>context.waitForAssistantCompletion({replySnapshot:snapshot,timeoutMs,trace:(stage,fields)=>logs.push({stage,...fields,elapsed})});
  return {wait,logs,elapsed:()=>elapsed};
}

test('fresh anchored short PASS completes after normal quiet window, without waiting for a generation flag to have appeared',async()=>{
  const f=fixture({timeline:(_t,b)=>[b.oldUser,b.oldAssistant,b.newUser,b.pass]});
  const result=await f.wait();
  assert.equal(result.text,'[PASS]');
  assert.ok(f.elapsed()>=2000&&f.elapsed()<=2400);
  assert.ok(f.logs.some(e=>e.stage==='pass_candidate'&&e.anchored&&!e.generating));
  assert.ok(f.logs.some(e=>e.stage==='reply_finished'&&e.pass));
});

test('visible PASS cannot short-circuit real generation, new follow-up or approval',async()=>{
  const f=fixture({
    timeline:(t,b)=>[b.oldUser,b.oldAssistant,b.newUser,b.pass,...(t>=4500?[b.follow]:[])],
    generating:t=>t<5000,approvals:t=>t<3800?[{}]:[]
  });
  const result=await f.wait();
  assert.match(result.text,/follow-up content/);
  assert.ok(f.elapsed()>=6500);
  assert.ok(f.logs.some(e=>e.stage==='approval_wait'));
  assert.ok(f.logs.some(e=>e.stage==='generation_state'&&e.generating));
});

test('historical or fallback PASS without a matching user anchor is never reported as the current result',async()=>{
  const f=fixture({
    timeline:(t,b)=>t<4000?[b.oldUser,{...b.oldAssistant,text:'[PASS]'}]:[b.oldUser,b.oldAssistant,b.newUser,b.pass],
  });
  const result=await f.wait();
  assert.equal(result.text,'[PASS]');
  assert.ok(f.elapsed()>=6000);
  assert.ok(f.logs.some(e=>e.stage==='pass_candidate'&&e.stalePass));
  const stale=fixture({timeline:(_t,b)=>[b.oldUser,{...b.oldAssistant,text:'[PASS]'}],timeoutMs:3000});
  await assert.rejects(stale.wait(),{code:'TIMEOUT'});
});

test('image-intent turn settles long enough for a card appearing after normal text quiet; later user card is not captured',async()=>{
  const delayed=fixture({prompt:'draw an image',timeline:(t,b)=>[b.oldUser,b.oldAssistant,b.newUser,b.follow,...(t>=4500?[b.image]:[])]});
  const result=await delayed.wait();
  assert.equal(result.attachments.length,1);
  assert.ok(delayed.elapsed()>=6500&&delayed.elapsed()<10000);
  assert.ok(delayed.logs.some(e=>e.stage==='image_settle_wait'));
  const next=bubble('user','another user');
  const foreign=fixture({prompt:'draw an image',timeline:(t,b)=>[b.oldUser,b.oldAssistant,b.newUser,b.follow,...(t>=4500?[next,b.image]:[])]});
  const foreignResult=await foreign.wait();
  assert.equal(foreignResult.attachments.length,0);
  assert.ok(foreign.elapsed()>=10000&&foreign.elapsed()<11000);
  const pass=fixture({prompt:'draw an image',timeline:(_t,b)=>[b.oldUser,b.oldAssistant,b.newUser,b.shell,b.pass]});
  assert.equal((await pass.wait()).text,'[PASS]');
  assert.ok(pass.elapsed()<=2400,'PASS is not subject to image grace');
  const ordinary=fixture({timeline:(_t,b)=>[b.oldUser,b.oldAssistant,b.newUser,b.shell,b.follow]});
  assert.equal((await ordinary.wait()).text,'follow-up content');
  assert.ok(ordinary.elapsed()<=2400,'ordinary text plus generic card is not delayed');
});

test('diagnostics allowlist never logs DOM, prompt, reply text, URLs or arbitrary fields',()=>{
  const msg={taskId:'turn_abc_01234567',stage:'pass_candidate',elapsedMs:100,anchored:true,generating:true,historicalProgress:true,
    text:'private',prompt:'private',url:'https://private.invalid',content:'private',rawFields:{secret:'private'}};
  const parsed=JSON.parse(formatGeminiTurnDiagnostic(msg).slice('TURN_DIAG '.length));
  assert.deepEqual(parsed,{taskId:msg.taskId,stage:'pass_candidate',elapsedMs:100,anchored:true,generating:true,historicalProgress:true});
  assert.equal(formatGeminiTurnDiagnostic({...msg,stage:'private'}),null);
  assert.equal(formatGeminiTurnDiagnostic({...msg,taskId:'private'}),null);
});
