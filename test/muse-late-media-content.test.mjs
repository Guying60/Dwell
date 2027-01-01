import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
const content=await readFile(new URL('../src/muse-agent-bridge/extension/content-muse.js',import.meta.url),'utf8');
const code=content.slice(content.indexOf('  const CONTENT_VERSION'),content.indexOf('  function dumpDomDiagnostics'));
const base=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const other=Buffer.concat([base,Buffer.from([1])]);
const blob='blob:https://muse.ai/generated';
const task='turn_test_01234567';
const img=(src,ready=false)=>({src,currentSrc:src,complete:ready,naturalWidth:ready?498:0,naturalHeight:ready?498:0,hidden:false,getAttribute:key=>key==='src'?src:null,getBoundingClientRect:()=>({width:498,height:743})});
const rect={width:498,height:743,left:0,top:0,right:498,bottom:743};
const card=images=>({images,querySelectorAll(sel){return sel==='img'?this.images:[];},getBoundingClientRect:()=>rect});
const row=(id,role,turnId,cards=[],extras=[])=>({id,role,turnId,cards,extras,querySelectorAll(sel){if(sel.includes('hatch-chat-attachment-presentation-image'))return this.cards;if(sel==='img')return [...this.cards.flatMap(c=>c.images),...this.extras];throw new Error('unexpected target query');},getAttribute(key){return {'data-message-id':this.id,'data-message-role':this.role,'data-message-turn-id':this.turnId}[key]??null;}});
function rig(){
  let now=0,fetches=[];
  const user=row('u1','user','user-1'),attachment=row('a2','assistant','assistant-1',[card([])]),text=row('a1','assistant','assistant-1');
  const doc={rows:[user,text,attachment],querySelectorAll(sel){assert.equal(sel,'[data-message-item]');return this.rows;}};
  const ctx=vm.createContext({reloadInstance:'original',document:doc,location:{href:'https://muse.ai/thread'},window:{innerWidth:800,innerHeight:800},console,URL,Date:{now:()=>now},AbortController,AbortSignal,Uint8Array,atob,btoa,isVisible:()=>true,fetch:async(url,opts)=>{fetches.push(url);assert.equal(opts.redirect,'manual');assert.equal(opts.credentials,'include');assert.ok([blob,blob+'2',blob+'alias'].includes(url),'only exact owned media');return new Response(url===blob+'alias'?base:other,{headers:{'content-type':'image/png'}});}});
  vm.runInContext(code+'\nisVisible=()=>true;',ctx);
  const candidate={userId:'u1',assistantTurnId:'assistant-1',cardIds:['a2']};
  function register(id=task,initial=[],seen=new Set(),exclude=new Set()){return ctx.registerLateMedia(id,candidate,initial,seen,exclude);}
  return {ctx,doc,user,text,attachment,fetches,register,advance(ms){now+=ms;}};
}

test('late blob after 45 seconds is captured from exact old row despite newer subsequent user, cached idempotently',async()=>{
  const r=rig();assert.equal(r.register(),true);
  assert.equal((await r.ctx.pollLateMedia(task)).state,'pending');
  r.advance(45000);r.attachment.cards[0].images=[img(blob)];
  r.doc.rows.push(row('u2','user','user-2'),row('a3','assistant','assistant-2',[card([img('blob:https://muse.ai/never-next')])], [img('https://muse.ai/never-other',true)]));
  const result=await r.ctx.pollLateMedia(task);assert.equal(result.state,'ready');assert.equal(result.attachments.length,1);assert.equal(result.attachments[0].base64,other.toString('base64'));assert.deepEqual(r.fetches,[blob]);
  const again=await r.ctx.pollLateMedia(task);assert.equal(again.state,'ready');assert.equal(again.attachments[0].base64,result.attachments[0].base64);assert.deepEqual(r.fetches,[blob]);
});

test('route/reload/card ID removal/group or next user before card/duplicate ID cancels without inspecting other media',async()=>{
  for(const mode of ['route','removed','group','duplicate','reordered','document']){
    const r=rig();r.register();r.advance(45000);r.attachment.cards[0].images=[img(blob)];
    if(mode==='route')r.ctx.location.href='https://muse.ai/new';
    if(mode==='removed')r.doc.rows.pop();
    if(mode==='group')r.attachment.turnId='other';
    if(mode==='duplicate')r.doc.rows.push(row('a2','assistant','assistant-1',[card([img(blob)])]));
    if(mode==='reordered')r.doc.rows.splice(2,0,row('u2','user','user-2'));
    if(mode==='document')r.ctx.document={querySelectorAll:()=>assert.fail('must not scan replacement document')};
    assert.equal((await r.ctx.pollLateMedia(task)).state,'cancelled',mode);assert.equal(r.fetches.length,0);
  }
});

test('initial captured image is not duplicated even if its blob alias changes; only explicit card source fetched',async()=>{
  const r=rig(),initial=[{filename:'muse_1.png',mimeType:'image/png',base64:base.toString('base64'),kind:'image'}];
  assert.equal(r.register(task,initial,new Set([blob+'old']),new Set([initial[0].base64])),true);
  r.attachment.cards[0].images=[img(blob+'alias'),img(blob+'2')];r.attachment.extras=[img('https://muse.ai/never-other',true)];
  const result=await r.ctx.pollLateMedia(task);assert.equal(result.state,'ready');assert.equal(result.attachments.length,1);assert.equal(result.attachments[0].base64,other.toString('base64'));assert.deepEqual(r.fetches,[blob+'alias',blob+'2']);
});

test('registration and poll are bounded, TTL expires, max6 evicts, cancel frees ready results',async()=>{
  const r=rig();for(let i=0;i<7;i++)assert.equal(r.register('turn_test_'+i.toString(16).padStart(8,'0')),true);
  assert.equal((await r.ctx.pollLateMedia('turn_test_00000000')).state,'expired');
  r.advance(180001);assert.equal((await r.ctx.pollLateMedia('turn_test_00000006')).state,'expired');assert.equal(r.fetches.length,0);
  assert.equal(r.register(),true);assert.equal(r.ctx.cancelLateMedia(task).state,'cancelled');assert.equal((await r.ctx.pollLateMedia(task)).state,'expired');
});
