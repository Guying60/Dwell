import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeFocus } from '../src/muse-agent-bridge/extension/native-focus.js';
const task='turn_fixture_12345678', tab={id:7,url:'https://muse.ai/fixture',active:true,windowId:1};
function fixture({enabled=true,detachError=false}={}) {
  const logs=[];
  const manager=createNativeFocus({enabled:()=>enabled,current:()=>true,diagnose:(taskId,stage,fields)=>logs.push({taskId,stage,...fields}),onUserStop(){},setTimer:()=>1,clearTimer(){},chrome:{tabs:{get:async()=>({...tab})},windows:{get:async()=>({focused:true,state:'normal'})},debugger:{getTargets:async()=>[{type:'page',tabId:7,attached:false}],attach:async()=>{},sendCommand:async()=>{},detach:async()=>{if(detachError)throw new Error('private');}}}});
  return {manager,logs};
}
test('focus skip metadata distinguishes disabled, invalid binding and foreground without flooding',async()=>{
  const disabled=fixture({enabled:false});await disabled.manager.begin(task,tab,{},1000);
  assert.equal(disabled.logs[0].code,'FOCUS_DISABLED');
  const f=fixture();await f.manager.begin(task,{...tab,url:'https://private.invalid'}, {},1000);await f.manager.begin(task,tab,{},1000);await f.manager.refresh();await f.manager.refresh();
  assert.deepEqual(f.logs.map(x=>x.code),['FOCUS_INVALID_BINDING','FOCUS_FOREGROUND']);assert.doesNotMatch(JSON.stringify(f.logs),/private\.invalid/);
});
test('focus release records reset and detach result without raw errors',async()=>{
  tab.active=false;
  for(const detachError of [false,true]){
    const f=fixture({detachError});await f.manager.begin(task,tab,{},1000);await f.manager.release(task,'FOCUS_FINISHED');
    const last=f.logs.at(-1);assert.equal(last.focusReset,true);assert.equal(last.focusDetached,!detachError);assert.equal(last.focusCleanupFailed,detachError);assert.doesNotMatch(JSON.stringify(last),/private/);
  }
  tab.active=true;
});
