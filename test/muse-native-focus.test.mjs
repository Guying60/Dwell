import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeFocus } from '../src/muse-agent-bridge/extension/native-focus.js';
import { formatTurnDiagnostic } from '../src/muse-agent-bridge/daemon.mjs';
import { readFile } from 'node:fs/promises';

const a = 'turn_one_12345678', b = 'turn_two_12345678';
const url = 'https://muse.ai/fixture', command = 'Emulation.setFocusEmulationEnabled';
const defer = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };

function fixture(opts = {}) {
  let now = 1000, enabled = true, current = true, userStops = 0, detachEvent;
  const timers = new Map(), calls = [], logs = [], conn = {}, tab = {id: 7, url, active:false, windowId:1, status:'complete'};
  const chrome = { tabs: {get: async id => { assert.equal(id, 7); return {...tab}; }}, windows: {get: async () => ({state:'normal',focused:true})},
    debugger: {
      getTargets: async () => { calls.push('check'); return [{tabId:7,type:'page',attached:!!opts.occupied}, {tabId:99,type:'page',get url(){throw Error('unrelated URL read');}}]; },
      attach: async (t,v) => { assert.deepEqual(t,{tabId:7}); assert.equal(v,'1.3'); calls.push('attach'); if(opts.attachError)throw Error('already attached'); if(opts.attachGate)await opts.attachGate.promise; },
      sendCommand: async (t,method,args) => { assert.deepEqual(t,{tabId:7}); assert.equal(method,command); assert.deepEqual(Object.keys(args),['enabled']); calls.push(args.enabled?'on':'off'); if(args.enabled&&opts.enableError)throw Error('private text ignored'); if(!args.enabled&&opts.resetError)throw Error('reset'); },
      detach: async t => { assert.deepEqual(t,{tabId:7});calls.push('detach'); if(opts.detachError)throw Error('failed'); },
      onDetach: {addListener:fn => {detachEvent=fn;}},
    },
  };
  if(opts.noPermission)delete chrome.debugger;
  const manager=createNativeFocus({chrome,enabled:()=>enabled,current:e=>current&&e.connection===conn,diagnose:(id,stage,fields)=>logs.push({taskId:id,stage,...fields}),onUserStop:()=>{enabled=false;userStops++;},now:()=>now,setTimer(fn,ms){const id=Symbol();timers.set(id,{fn,at:now+ms});return id;},clearTimer(id){timers.delete(id);}});
  return {manager,tab,calls,logs,conn,chrome,begin:(id=a,ms=30000)=>manager.begin(id,{...tab},conn,ms),stop:()=>{enabled=false;},invalidate:()=>{current=false;},detach:reason=>detachEvent({tabId:7},reason),userStops:()=>userStops,
    async advance(ms){now+=ms;for(const [id,t] of [...timers])if(t.at<=now){timers.delete(id);t.fn();}await manager.refresh();await new Promise(r=>setImmediate(r));}};
}

test('only a bound background Muse task gets native focus, then false and detach',async()=>{
  const f=fixture();await f.begin();assert.deepEqual(f.calls,['check','attach','on']);assert.equal(f.manager.state().owned,true);
  await f.manager.release(a,'FOCUS_FINISHED');assert.deepEqual(f.calls,['check','attach','on','off','detach']);assert.equal(f.manager.state().owned,false);
  assert.ok(f.logs.some(l=>l.stage==='native_focus_attached'));
  const m=JSON.parse(await readFile(new URL('../src/muse-agent-bridge/extension/manifest.json',import.meta.url)));
  assert.ok(m.permissions.includes('debugger'));assert.deepEqual(m.host_permissions,['https://muse.ai/*']);
  const gem=JSON.parse(await readFile(new URL('../src/gemini-agent-bridge/extension/manifest.json',import.meta.url)));assert.ok(!gem.permissions.includes('debugger'));
});

test('wrong origin, task, connection, unavailable permission and existing debugger fail closed',async()=>{
  for(const opts of [{occupied:true},{attachError:true},{noPermission:true}]){
    const f=fixture(opts);await f.begin();await f.manager.releaseAll('FOCUS_FINISHED');assert.ok(!f.calls.includes('on'));assert.ok(!f.calls.includes('detach'));
  }
  const f=fixture();await f.manager.begin('invalid',f.tab,f.conn,1000);await f.manager.begin(a,{...f.tab,url:'https://not-muse.example/'},f.conn,1000);await f.manager.begin(a,f.tab,{},1000);assert.deepEqual(f.calls,[]);
});

test('foreground task stays unmodified until background, and user cancellation stops future automatic attach',async()=>{
  const f=fixture();f.tab.active=true;await f.begin();assert.deepEqual(f.calls,[]);f.tab.active=false;await f.manager.refresh();assert.deepEqual(f.calls,['check','attach','on']);
  f.detach('canceled_by_user');assert.equal(f.userStops(),1);assert.equal(f.manager.state().owned,false);await f.begin(b);assert.deepEqual(f.calls,['check','attach','on']);
});

test('overlapping late and current leases retain only one owned session and cancel individually',async()=>{
  const f=fixture();await f.begin(a);f.manager.retainLate(a,181000);await f.begin(b);assert.deepEqual(f.calls,['check','attach','on']);
  await f.manager.release(a,'FOCUS_CANCELLED');assert.equal(f.manager.state().owned,true);await f.manager.release(b,'FOCUS_FINISHED');assert.deepEqual(f.calls,['check','attach','on','off','detach']);
});

test('late lease renews only while registered polls continue, then stops even if cancel IPC is lost',async()=>{
  const f=fixture();await f.begin();f.manager.retainLate(a,181000);await f.advance(10000);f.manager.refreshLate(a);await f.advance(10000);assert.equal(f.manager.state().owned,true);await f.advance(2001);await f.manager.releaseAll('FOCUS_EXPIRED');assert.deepEqual(f.calls,['check','attach','on','off','detach']);
});

test('cancel during attach cannot enable delayed session and never detaches a failed attach',async()=>{
  const gate=defer(),f=fixture({attachGate:gate});const run=f.begin();await new Promise(r=>setImmediate(r));assert.deepEqual(f.calls,['check','attach']);
  const cancelled=f.manager.release(a,'FOCUS_CANCELLED');gate.resolve();await run;await cancelled;assert.deepEqual(f.calls,['check','attach','detach']);assert.equal(f.manager.state().owned,false);
});

test('navigation, disconnection, approval, and expiry clean up without sending CDP to another origin',async()=>{
  const f=fixture();await f.begin();f.tab.url='https://example.invalid/';await f.manager.releaseTab(7,'FOCUS_NAVIGATION');assert.deepEqual(f.calls,['check','attach','on','detach']);
  for(const reason of ['FOCUS_DISCONNECTED','FOCUS_APPROVAL','FOCUS_RELOAD','FOCUS_USER_STOP']){
    const x=fixture();await x.begin();await x.manager.releaseAll(reason);assert.deepEqual(x.calls,['check','attach','on','off','detach']);
  }
  const x=fixture();await x.begin(a,1000);await x.advance(1001);await x.manager.releaseAll('FOCUS_EXPIRED');assert.deepEqual(x.calls,['check','attach','on','off','detach']);
});

test('enable/reset errors detach only owned sessions; failed detach blocks subsequent attaches',async()=>{
  for(const opts of [{enableError:true},{resetError:true}]){
    const f=fixture(opts);await f.begin();await f.manager.release(a,'FOCUS_FINISHED');assert.deepEqual(f.calls,['check','attach','on','off','detach']);assert.equal(f.manager.state().owned,false);
  }
  const f=fixture({detachError:true});await f.begin();await f.manager.release(a,'FOCUS_FINISHED');await f.begin(b);assert.deepEqual(f.calls,['check','attach','on','off','detach']);assert.equal(f.manager.state().status,'cleanup_failed');assert.equal(f.manager.state().owned,true);
});

test('focus diagnostic emits only bounded codes and metadata',()=>{
  const result=formatTurnDiagnostic({taskId:a,stage:'native_focus_attached',code:'OK',tabId:7,url:'https://private.invalid/signed',text:'do not log'});
  assert.match(result,/native_focus_attached/);assert.match(result,/"code":"OK"/);assert.doesNotMatch(result,/private|do not log/);
});
