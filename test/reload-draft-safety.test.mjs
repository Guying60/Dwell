import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const load=(agent,file)=>readFile(new URL(`../src/${agent}-agent-bridge/extension/${file}`,import.meta.url),'utf8');
function fn(source,name){const index=source.indexOf('function '+name+'(');assert.ok(index>=0,name);const start=source.lastIndexOf('\n',index)+1;const indent=source.slice(start,index).match(/^\s*/)[0];const close=source.indexOf('\n'+indent+'}',index)+indent.length+2;return source.slice(start,close);}
const element=(attrs={},text='',visible=true,children=[])=>({attrs,textContent:text,innerText:text,visible,children,getAttribute(k){return this.attrs[k]??null},contains(other){return this===other||children.includes(other)},querySelectorAll(sel){return sel.includes('img')?children.filter(x=>x.attrs.src):[]}});
for(const agent of ['muse','gemini']){
  const content=await load(agent,agent==='muse'?'content-muse.js':'content-agent.js');
  test(`${agent}: reload draft detection ignores generic send affordance and unrelated ornamental images; actual pending files/text/preview block`,()=>{
    const decoration=element({src:'https://fixture.invalid/avatar.png'}),send=element({'aria-label':'Send'});
    let value='',files=[],previews=[],buttons=[send],editorCount=1,busy=false,generating=false,approval=false,hydrated=true;
    const input=element({},'');input.tagName='TEXTAREA';
    const other=element();
    const root=element({},'');root.tagName='FORM';root.matches=()=>hydrated;root.contains=el=>el===input||el===root;
    root.querySelectorAll=sel=>sel==='input[type="file"]'?files:sel==='button'?buttons:sel.includes('attachment-preview')?previews:sel.includes('textarea')||sel==='fixture-editor'?(editorCount===1?[input]:editorCount===2?[input,other]:[]):sel.includes('img')?[decoration]:[];
    root.querySelector=()=>send;
    const ctx=vm.createContext({document:{hidden:true,hasFocus:()=>false,readyState:'complete'},activeTaskId:null,findComposerInput:()=>input,findComposerRoot:()=>root,findComposerContainer:()=>root,detectAuthState:()=> 'READY',detectAuthStateSync:()=> 'READY',isAgentGenerating:()=>generating,isMuseGenerating:()=>generating,scanApprovals:()=>approval?[{}]:[],isVisible:el=>el.visible,readInputValue:()=>value,SELECTORS:{hydratedEditor:'fixture-editor',composerRoot:'fixture-root'},reloadInstance:'fixture',location:{href:'https://fixture.invalid'},CONTENT_VERSION:'fixture'});
    vm.runInContext(fn(content,'inspectReloadDraft'),ctx);
    let result=ctx.inspectReloadDraft();assert.equal(result.ready,true);assert.equal(result.draft,false);assert.equal(result.diagnostic.draftPreviews,0);assert.equal(result.diagnostic.editorCount,1);
    value='private text never returned';result=ctx.inspectReloadDraft();assert.equal(result.reasonCode,'RELOAD_DRAFT');assert.equal(result.diagnostic.draftText,true);assert.ok(!JSON.stringify(result).includes(value));value='';
    files=[{files:[{name:'secret.pdf'}]}];result=ctx.inspectReloadDraft();assert.equal(result.diagnostic.draftFiles,1);assert.equal(result.draft,true);assert.ok(!JSON.stringify(result).includes('secret.pdf'));files=[];
    const preview=element({'data-attachment-id':'opaque'},'');previews=[preview];result=ctx.inspectReloadDraft();assert.equal(result.diagnostic.draftPreviews,1);assert.equal(result.draft,true);previews=[element({},'',false)];assert.equal(ctx.inspectReloadDraft().draft,false);previews=[];
    buttons=[element({'aria-label':'Remove image'})];assert.equal(ctx.inspectReloadDraft().draft,true);buttons=[send];
    editorCount=2;result=ctx.inspectReloadDraft();assert.equal(result.ready,false);assert.equal(result.reasonCode,'RELOAD_CONTENT_NOT_READY');editorCount=1;
    ctx.activeTaskId='private-id';result=ctx.inspectReloadDraft();assert.equal(result.reasonCode,'RELOAD_ACTIVE_TURN');assert.equal(result.busy,true);assert.ok(!JSON.stringify(result).includes('private-id'));ctx.activeTaskId=null;
    generating=true;assert.equal(ctx.inspectReloadDraft().reasonCode,'RELOAD_GENERATING');generating=false;approval=true;assert.equal(ctx.inspectReloadDraft().reasonCode,'RELOAD_APPROVAL');approval=false;
  });
  const worker=await load(agent,'background.js');
  test(`${agent}: reload checks exact first/confirm state, reports only bounded safe diagnostics`,async()=>{
    const url=agent==='muse'?'https://muse.ai/':'https://gemini.google.com/agent',sequence=[];let checks=0;
    let tab={id:12,url,status:'complete',frozen:false,discarded:false,active:false};let changedAtConfirm=false,freezeAtConfirm=false;
    let responses=[];let focusOwned=false;
    const context=vm.createContext({Date,reloadScheduled:false,reloadAcked:false,reloadBinding:null,reloadReady:false,activeTurnTickers:new Map(),lateMediaTasks:new Map(),cachedApprovals:[],imageDiagnosisBusy:false,nativeFocus:{state:()=>({owned:focusOwned}),releaseAll:async()=>assert.fail('no focus manipulation')},activeTabInfo:{tabId:12,url},RELOAD_BINDING_KEY:'fixture',isMuseUrl:u=>u===url,isAgentUrl:u=>u===url,isAppUrl:()=>false,sendWs:msg=>{sequence.push(msg.data);return true;},setTimeout:(f,ms)=>ms===250?(sequence.push('scheduled'),f()):setTimeout(f,ms),clearTimeout,chrome:{tabs:{get:async()=>({...tab,...(freezeAtConfirm&&checks?{frozen:true}:{}),...(changedAtConfirm&&checks?{url:url+'foreign'}:{})}),sendMessage:async()=>{const result=responses[checks++];return result;}},storage:{local:{set:async()=>{},remove:async()=>{}}},runtime:{reload:()=>sequence.push('reload')}}});
    vm.runInContext(fn(worker,'reloadBoundExtension'),context);
    const good={ok:true,protocol:1,instance:'fixture',url,ready:true,busy:false,draft:false,diagnostic:{draftText:false,draftFiles:0,draftPreviews:0,editorCount:1,hidden:true,focused:false,ready:true,busy:false,raw:'private',unsafeUrl:'https://private.invalid'}};
    tab.frozen=true;await context.reloadBoundExtension('one');assert.equal(sequence.at(-1).reasonCode,'RELOAD_TAB_FROZEN');assert.equal(sequence.at(-1).diagnostic.checkStage,'preflight');assert.equal(sequence.at(-1).diagnostic.frozen,true);assert.equal(checks,0);tab.frozen=false;
    responses=[good,{...good,draft:true,reasonCode:'RELOAD_DRAFT',diagnostic:{...good.diagnostic,draftText:true}}];checks=0;await context.reloadBoundExtension('two');assert.equal(sequence.at(-1).reasonCode,'RELOAD_DRAFT');assert.equal(sequence.at(-1).diagnostic.checkStage,'confirm');assert.equal(sequence.at(-1).diagnostic.draftText,true);assert.ok(!JSON.stringify(sequence).includes('private'));assert.ok(!sequence.includes('reload'));
    responses=[good,good];checks=0;changedAtConfirm=true;await context.reloadBoundExtension('three');assert.equal(sequence.at(-1).reasonCode,'RELOAD_BOUND_CHANGED');assert.equal(checks,1);changedAtConfirm=false;
    responses=[good,good];checks=0;freezeAtConfirm=true;await context.reloadBoundExtension('four');assert.equal(sequence.at(-1).reasonCode,'RELOAD_TAB_FROZEN');assert.equal(checks,1);freezeAtConfirm=false;
    responses=[good,good];checks=0;await context.reloadBoundExtension('five');assert.equal(sequence.at(-3).accepted,true);assert.equal(sequence.at(-3).diagnostic.checkStage,'accepted');assert.deepEqual(sequence.slice(-2),['scheduled','reload']);
  });
}

test('Gemini status probe observes frozen/discarded exact current binding without content ping or tab mutation, absent lifecycle remains unknown',async()=>{
  const source=await load('gemini','background.js');let tab={id:7,url:'https://gemini.google.com/agent',status:'complete',frozen:true,discarded:false},pings=0;
  const ctx=vm.createContext({activeTabInfo:{tabId:7,url:tab.url,pageMode:'agent',authState:'READY'},boundTabLifecycle:null,contentVersion:'1.0.6',cachedApprovals:[],reloadBinding:null,preferredReloadTab:null,config:{preferMode:'agent'},isAgentUrl:u=>u===tab.url,isAppUrl:()=>false,pageModeOf:()=> 'agent',setTimeout,clearTimeout,chrome:{tabs:{get:async()=>({...tab}),query:async()=>assert.fail('must retain exact current binding'),update:async()=>assert.fail('no tab update'),reload:async()=>assert.fail('no reload'),create:async()=>assert.fail('no create'),sendMessage:async()=>{pings++;return {ok:true,contentVersion:'fixture',tabUrl:tab.url,authState:'READY'};}}}});
  for(const name of ['rememberTabLifecycle','tabLifecycleInfo','findGeminiTab','probeActiveTabStatus'])vm.runInContext(fn(source,name),ctx);
  await ctx.probeActiveTabStatus();assert.equal(pings,0);assert.equal(ctx.tabLifecycleInfo().tabFrozen,true);assert.equal(ctx.tabLifecycleInfo().tabDiscarded,false);
  tab.frozen=false;tab.discarded=true;await ctx.probeActiveTabStatus();assert.equal(pings,0);assert.equal(ctx.tabLifecycleInfo().tabDiscarded,true);
  delete tab.frozen;delete tab.discarded;await ctx.probeActiveTabStatus();assert.equal(pings,1);assert.equal(ctx.tabLifecycleInfo().tabId,7);assert.equal(ctx.tabLifecycleInfo().tabFrozen,undefined);assert.equal(ctx.tabLifecycleInfo().tabDiscarded,undefined);
});
