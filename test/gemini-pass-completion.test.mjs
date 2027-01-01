import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { formatGeminiTurnDiagnostic } from '../src/gemini-agent-bridge/daemon.mjs';

const source=await fs.readFile(new URL('../src/gemini-agent-bridge/extension/content-agent.js',import.meta.url),'utf8');
const freshSource=source.slice(source.indexOf('  function freshReply('),source.indexOf('  async function readImageResponse'));
const waitSource=source.slice(source.indexOf('  const CONTROL_PASS_RE'),source.indexOf('  async function waitForComposerReady'));
const bubble=(role,text)=>({role,text,el:{}});
function fixture({ timeline, generating=()=>false, approvals=()=>[], timeoutMs=15000 }) {
  const oldUser=bubble('user','old prompt'),oldAssistant=bubble('assistant','old answer');
  const newUser=bubble('user','current prompt'),pass=bubble('assistant','[PASS]'),follow=bubble('assistant','follow-up content');
  const snapshot={users:[oldUser],assistants:[oldAssistant],expectedPrompt:'current prompt',priorImages:new Set()};
  let elapsed=0;
  const logs=[];
  const context=vm.createContext({
    Date:{now:()=>10000+elapsed}, Set, JSON,
    generationSignals:()=>({generating:generating(elapsed),stop:generating(elapsed),progress:false,historicalStop:false,historicalProgress:false,currentProgress:false}),
    isAgentGenerating:()=>generating(elapsed),
    collectConversationBubbles:()=>timeline(elapsed,{oldUser,oldAssistant,newUser,pass,follow}),
    collectImageCandidates:()=>({images:[],placeholders:0}),
    imageSource:()=>'', imageReady:()=>false,
    pushApprovalsIfChanged:()=>approvals(elapsed),
    extractImagesFromBubbles:async()=>({attachments:[],imageCapture:{}}),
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

test('diagnostics allowlist never logs DOM, prompt, reply text, URLs or arbitrary fields',()=>{
  const msg={taskId:'turn_abc_01234567',stage:'pass_candidate',elapsedMs:100,anchored:true,generating:true,historicalProgress:true,
    text:'private',prompt:'private',url:'https://private.invalid',content:'private',rawFields:{secret:'private'}};
  const parsed=JSON.parse(formatGeminiTurnDiagnostic(msg).slice('TURN_DIAG '.length));
  assert.deepEqual(parsed,{taskId:msg.taskId,stage:'pass_candidate',elapsedMs:100,anchored:true,generating:true,historicalProgress:true});
  assert.equal(formatGeminiTurnDiagnostic({...msg,stage:'private'}),null);
  assert.equal(formatGeminiTurnDiagnostic({...msg,taskId:'private'}),null);
});
