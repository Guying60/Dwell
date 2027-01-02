import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('../src/gemini-agent-bridge/extension/background.js',import.meta.url),'utf8');
const code=source.slice(source.indexOf('async function recoverReloadBinding('),source.indexOf('\nfunction sendReloadReadyHello()'));
const url='https://gemini.google.com/agent/fixture';
const version='1.0.8',doc='fixture-document';
function fixture(options={}) {
  const binding={tabId:7,url,instance:'old-context',expires:Date.now()+60000,...options.binding};
  let saved={...binding}, receiver=options.receiver??'missing',removed=0;
  const calls=[],reports=[];
  const tab={id:7,url,status:'complete',active:false,frozen:false,discarded:false,...options.tab};
  const state={Date,setTimeout,clearTimeout,reloadBinding:binding,reloadScheduled:false,reloadRecoveryInProgress:false,lastReloadRecoveryReport:null,
    socket:{},connected:true,activeTurnTickers:new Map(),cachedApprovals:[],imageDiagnosisBusy:false,
    preferredReloadTab:null,reloadReady:false,contentVersion:null,extensionVersion:version,activeTabInfo:{tabId:7,url},
    isAgentUrl:u=>typeof u==='string'&&u.startsWith('https://gemini.google.com/agent/'),isAppUrl:()=>false,
    rememberTabLifecycle(){},lastError:null,RELOAD_BINDING_KEY:'reload-binding',
    sendWs(m){reports.push(m);return true;},
    chrome:{
      tabs:{get:async id=>{assert.equal(id,7);return {...tab};},
        sendMessage:async (id,message,target)=>{assert.equal(id,7);assert.equal(message.type,'CHECK_RELOAD');calls.push({check:target});
          if(receiver==='missing')throw new Error('Could not establish connection. Receiving end does not exist.');
          if(receiver==='ambiguous')throw new Error('The message port closed before a response was received.');
          if(receiver==='timeout')throw Object.assign(new Error('fixture timeout'),{code:'RELOAD_CHECK_TIMEOUT'});
          return {ok:true,protocol:1,url,instance:receiver==='old'?'old-context':'new-context',contentVersion:receiver==='old'?'1.0.7':version,ready:true,busy:false,draft:false,...options.page};
        },update(){throw Error('must not switch tabs');},reload(){throw Error('must not reload pages');}},
      storage:{local:{get:async()=>({'reload-binding':saved}),set:async values=>{saved={...values['reload-binding']};calls.push({persist:true});},remove:async()=>{saved=null;removed++;}}},
      scripting:{executeScript:async spec=>{
        calls.push({inject:spec.files?.[0]||'document-proof',target:spec.target});
        if(!spec.files){assert.deepEqual(Array.from(spec.target.frameIds),[0]);assert.equal(spec.args[0],url);if(options.proofMismatch)return [{frameId:0,documentId:doc,result:false}];return [{frameId:0,documentId:doc,result:true}];}
        assert.deepEqual(Array.from(spec.target.documentIds),[doc]);assert.equal(Object.hasOwn(spec.target,'frameIds'),false);
        if(options.throwInjection)throw Error('untrusted fixture error');
        if(spec.files[0]==='page-keepalive.js'){assert.equal(spec.world,'MAIN');if(options.navigate)tab.url='https://gemini.google.com/agent/different';if(options.freezeOnMain)tab.frozen=true;}
        if(spec.files[0]==='content-agent.js')receiver='new';
        return [{frameId:0,documentId:options.changedDocument?'other-document':doc}];
      }}
    }};
  const ctx=vm.createContext(state);vm.runInContext(code,ctx);
  return {ctx,calls,reports,tab,get saved(){return saved;},get removed(){return removed;},set receiver(r){receiver=r;},set saved(v){saved=v;}};
}
const injected=f=>f.calls.filter(c=>c.inject).map(c=>c.inject);
test('background reload: missing receiver consumes one exact-document injection, then confirms new script and READY', async()=>{
  const f=fixture();
  assert.equal(await f.ctx.recoverReloadBinding(),true);
  assert.deepEqual(injected(f),['document-proof','page-keepalive.js','content-agent.js']);
  const indices=f.calls.map(c=>c.persist?'persist':c.inject||'check');
  assert.deepEqual(indices,['check','persist','document-proof','page-keepalive.js','content-agent.js','check']);
  assert.equal(f.calls.at(-1).check.documentId,doc);
  assert.equal(f.ctx.reloadReady,true);assert.equal(f.ctx.contentVersion,version);assert.equal(f.ctx.reloadBinding,null);assert.equal(f.removed,1);
  assert.equal(await f.ctx.recoverReloadBinding(),false);
  assert.deepEqual(f.reports.map(x=>x.reasonCode),['RELOAD_RECEIVER_MISSING','RELOAD_RECOVERY_INJECTED','RELOAD_RECOVERY_READY']);
});
test('never inject for expired/used/unknown receiver, stale content, wrong target, frozen/discarded/loading, in-flight work',async()=>{
  for(const options of [
    {binding:{expires:Date.now()-1}},{binding:{recoveryInjectionAttempted:true}},{receiver:'ambiguous'},{receiver:'timeout'},
    {receiver:'old'},{receiver:'new',page:{draft:true}},{tab:{url:'https://gemini.google.com/agent/other'}},
    {tab:{frozen:true}},{tab:{discarded:true}},{tab:{status:'loading'}}
  ]){
    const f=fixture(options);assert.equal(await f.ctx.recoverReloadBinding(),false,JSON.stringify(options));
    assert.deepEqual(injected(f),[]);assert.equal(f.removed,0);assert.ok(f.ctx.reloadBinding);assert.equal(f.ctx.reloadReady,false);
  }
  const busy=fixture();busy.ctx.activeTurnTickers.set('task',{});assert.equal(await busy.ctx.recoverReloadBinding(),false);assert.deepEqual(injected(busy),[]);
  const stale=fixture();stale.saved={...stale.saved,instance:'different'};assert.equal(await stale.ctx.recoverReloadBinding(),false);assert.deepEqual(injected(stale),[]);
});
test('document identity, navigation, injection failure, or an actual draft cannot clear the binding or repeat injection',async()=>{
  for(const options of [{proofMismatch:true},{navigate:true},{freezeOnMain:true},{changedDocument:true},{throwInjection:true},{page:{draft:true}},{page:{busy:true}},{page:{ready:false}}]){
    const f=fixture(options);
    assert.equal(await f.ctx.recoverReloadBinding(),false,JSON.stringify(options));
    const attempts=injected(f);assert.ok(attempts.length>=1);assert.equal(f.saved.recoveryInjectionAttempted,true);
    assert.equal(f.removed,0);
    if(options.navigate||options.freezeOnMain||options.changedDocument||options.proofMismatch||options.throwInjection)assert.equal(attempts.includes('content-agent.js'),false);
    assert.equal(await f.ctx.recoverReloadBinding(),false);
    assert.deepEqual(injected(f),attempts);
  }
});
test('concurrent restoration uses one injection, existing fresh receiver needs no injection', async()=>{
  const f=fixture();const first=f.ctx.recoverReloadBinding(),second=f.ctx.recoverReloadBinding();
  assert.equal(await second,false);assert.equal(await first,true);assert.equal(injected(f).filter(x=>x==='content-agent.js').length,1);
  const fresh=fixture({receiver:'new',binding:{expires:Date.now()-1000}});
  assert.equal(await fresh.ctx.recoverReloadBinding(),true);assert.deepEqual(injected(fresh),[]);
});
test('health probe does not inject, and ordinary RPC cannot run during unresolved reload binding',()=>{
  const probe=source.slice(source.indexOf('async function probeActiveTabStatus()'),source.indexOf('async function diagnoseBoundGeneratedImage'));
  assert.doesNotMatch(probe,/executeScript|sendToTabContent|runtime\.reload|tabs\.update|tabs\.reload/);
  assert.match(source,/if \(reloadScheduled \|\| reloadBinding \|\| reloadRecoveryInProgress\)/);
});
