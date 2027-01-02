import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../src/muse-agent-bridge/extension/background.js', import.meta.url),'utf8');
const start=source.indexOf('async function reloadBoundExtension('), end=source.indexOf('\n}',start)+2;
const url='https://muse.ai/fixture';
const result={ok:true,protocol:1,instance:'fixture',url,ready:true,busy:false,draft:false};

async function run({tab={},page={},approval=false,lateTab,focusOwned=false}={}) {
  const replies=[];let reads=0, checks=0, reloads=0;
  const ctx=vm.createContext({Date,clearTimeout,nativeFocus:{releaseAll:async()=>{},state:()=>({owned:focusOwned})},bounded:p=>p,setTimeout:(fn,ms)=>ms===250?fn():setTimeout(fn,ms),reloadScheduled:false,reloadAcked:false,reloadBinding:null,reloadReady:false,activeTurnTickers:new Map(),cachedApprovals:approval?[{}]:[],activeTabInfo:{tabId:1,url},RELOAD_BINDING_KEY:'fixture',isMuseUrl:x=>x===url,sendWs:m=>{replies.push(m.data);return true;},chrome:{tabs:{get:async()=>({id:1,url,status:'complete',...tab,...(++reads>1?lateTab:{})}),sendMessage:async()=>{checks++;return {...result,...page};}},storage:{local:{set:async()=>{},remove:async()=>{}}},runtime:{reload:()=>{reloads++;}}}});
  vm.runInContext(source.slice(start,end),ctx);
  await ctx.reloadBoundExtension('rpc_fixture');
  return {reply:replies[0],checks,reloads};
}

test('Muse reload can check inactive idle page without focus and refuses frozen/discarded/changed tab before checking content',async()=>{
  assert.equal((await run({tab:{active:false}})).reloads,1);
  for(const [tab,reasonCode] of [[{frozen:true},'RELOAD_TAB_FROZEN'],[{discarded:true},'RELOAD_TAB_DISCARDED'],[{url:'https://private.invalid'},'RELOAD_BOUND_CHANGED']]) {
    const out=await run({tab});assert.equal(out.reply.reasonCode,reasonCode);assert.equal(out.checks,0);assert.equal(out.reloads,0);
  }
  assert.equal((await run({focusOwned:true})).reply.reasonCode,'RELOAD_ACTIVE_TURN');
  const late=await run({lateTab:{frozen:true}});assert.equal(late.reply.reasonCode,'RELOAD_TAB_FROZEN');assert.equal(late.checks,1);assert.equal(late.reloads,0);
});
test('Muse reload differentiates actual draft, generation, approval and unknown readiness',async()=>{
  for(const [page,reasonCode] of [[{draft:true},'RELOAD_DRAFT'],[{busy:true,reasonCode:'RELOAD_GENERATING'},'RELOAD_GENERATING'],[{ready:false},'RELOAD_CONTENT_NOT_READY'],[{instance:null},'RELOAD_CONTENT_UNKNOWN']]){
    const out=await run({page});assert.equal(out.reply.reasonCode,reasonCode);assert.equal(out.reloads,0);
  }
  assert.equal((await run({approval:true})).reply.reasonCode,'RELOAD_APPROVAL');
});

test('Muse CHECK_RELOAD inspects actual text and attachments, not a generic enabled action button',async()=>{
  const content=await fs.readFile(new URL('../src/muse-agent-bridge/extension/content-muse.js',import.meta.url),'utf8');
  const start=content.indexOf('  function inspectReloadDraft() {'),end=content.indexOf('  chrome.runtime.onMessage.addListener',start);
  const check=({text='',attachment=false,unknown=false,generating=false,approval=false}={})=>{
    const input={contains:()=>false};const other={contains:()=>false};
    const root={querySelectorAll:selector=>selector==='editor'?(unknown?[input,other]:[input]):selector==='input[type="file"]'?(attachment?[{files:[{}]}]:[]):[],querySelector:()=>null,matches:()=>true,contains:()=>true};
    const ctx=vm.createContext({msg:{type:'CHECK_RELOAD'},findComposerInput:()=>input,findComposerRoot:()=>root,SELECTORS:{hydratedEditor:'editor',composerRoot:'known'},document:{hidden:true,hasFocus:()=>false,readyState:'complete'},isVisible:()=>true,detectAuthStateSync:()=> 'READY',isMuseGenerating:()=>generating,scanApprovals:()=>approval?[{}]:[],activeTaskId:null,readInputValue:()=>text,findSendButton:()=>{throw Error('a generic action button must not decide draft presence')},reloadInstance:'fixture',location:{href:url},CONTENT_VERSION:'fixture'});
    vm.runInContext(content.slice(start,end),ctx);
    return ctx.inspectReloadDraft();
  };
  assert.equal(check().draft,false);
  assert.equal(check({text:'unsent fixture'}).reasonCode,'RELOAD_DRAFT');
  assert.equal(check({attachment:true}).reasonCode,'RELOAD_DRAFT');
  assert.equal(check({unknown:true}).reasonCode,'RELOAD_CONTENT_NOT_READY');
  assert.equal(check({generating:true}).reasonCode,'RELOAD_GENERATING');
  assert.equal(check({approval:true}).reasonCode,'RELOAD_APPROVAL');
});

 test('Muse managed local reload surfaces exact finite refusal reason to Hub client', async t=>{
   const {createServer}=await import('node:http');
   const {once}=await import('node:events');
   const {OpenAIBridgeClient}=await import('../src/openai-bridge.mjs');
   let reasonCode='RELOAD_TAB_FROZEN';
   const server=createServer((_req,res)=>{res.writeHead(503,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'Fixture refusal',reasonCode}}));});
   server.listen(0,'127.0.0.1');await once(server,'listening');
   t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
   const port=server.address().port;
   const client=new OpenAIBridgeClient('muse',{openai_base_url:`http://127.0.0.1:${port}/v1`,api_key:'fixture'});
   await assert.rejects(client.reloadExtension(port),err=>err.message.includes('冻结') && err.reloadReason==='RELOAD_TAB_FROZEN');
   reasonCode='https://private.invalid';
   await assert.rejects(client.reloadExtension(port),err=>err.reloadReason==='RELOAD_RPC_REFUSED');
 });
