import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const content=await readFile(new URL('../src/muse-agent-bridge/extension/content-muse.js',import.meta.url),'utf8');
const code=content.slice(content.indexOf('  const CONTENT_VERSION'),content.indexOf('  function dumpDomDiagnostics'));
const fixture=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const source='blob:https://muse.ai/current-generated-image';
const image=(src=source,ready=true)=>({currentSrc:src,src:src||'https://muse.ai/thread',complete:ready,naturalWidth:ready?498:0,naturalHeight:ready?498:0,hidden:false,getAttribute:key=>key==='src'?src:null,getBoundingClientRect:()=>({width:498,height:498})});
const root=(images=[],placeholder=false,explicitCard=true)=>({querySelectorAll(sel){if(sel==='img')return images;if(explicitCard&&sel.includes('hatch-chat-attachment-presentation-image')&&(images.length||placeholder))return [{querySelectorAll:()=>images}];return [];}});
async function replay({prompt='generate an image',lateAt=14000,placeholderAt=Infinity,nextAt=Infinity,reply='Here is your image',mediaSource=source,fail=false,timeoutMs=45000,wrongTurn=false,missingTurn=false,decoded=true,explicitCard=true}={}){
  let now=0,clickedAt=null,clicks=0,fetches=0;
  const events=[],input={tagName:'TEXTAREA',value:''};
  const page={hidden:false,hasFocus:()=>true,querySelector:()=>null,addEventListener:()=>{},removeEventListener:()=>{}};
  const user={role:'user',id:'u1',turnId:'user-t1',text:prompt,sendState:'sent',el:root()};
  const text={role:'assistant',id:'a1',turnId:'t1',text:reply,el:root()};
  const prior={role:'assistant',id:'a0',turnId:'old',text:'old',el:root([image('blob:https://muse.ai/old')])};
  const messages=()=>{
    if(!clicks)return [prior];const age=now-clickedAt;
    const rows=[prior,user];if(age>=1500)rows.push(text);
    if(age>=lateAt)rows.push({role:'assistant',id:'a2',turnId:missingTurn?'':wrongTurn?'other':'t1',text:'',hasMedia:true,el:root([image(mediaSource,decoded)],false,explicitCard)});
    else if(age>=placeholderAt)rows.push({role:'assistant',id:'a2',turnId:'t1',text:'',hasMedia:false,el:root([],true)});
    if(age>=nextAt)rows.push({role:'user',id:'u2',turnId:'user-t2',text:'next',el:root()}, {role:'assistant',id:'a3',turnId:'t2',text:'',hasMedia:true,el:root([image('blob:https://muse.ai/next')])});
    return rows;
  };
  const context=vm.createContext({window:new EventTarget(),document:page,Event,AbortController,AbortSignal,Date:{now:()=>now},location:{href:'https://muse.ai/thread'},MutationObserver:class{disconnect(){}},URL,Uint8Array,atob,btoa,
    chrome:{runtime:{sendMessage:async msg=>{events.push(msg);}}},next(ms){now+=ms},input,click(){clicks++;clickedAt=now;input.value=''},messages,
    fetch:async(url,opts)=>{fetches++;assert.equal(url,source);assert.equal(opts.redirect,'manual');if(fail)throw new Error('fixture failure');return new Response(fixture,{headers:{'content-type':'image/png'}});}});
  vm.runInContext(code+`
    waitForPageHydrated=async()=>({input,authState:'READY'});waitNextTick=async ms=>next(ms);findComposerRoot=()=>null;setInputValue=(el,value)=>{el.value=value;};findSendButton=()=>({});reliableClick=click;collectMuseMessages=messages;isMuseGenerating=()=>false;pushApprovalsIfChanged=()=>[];detectAuthStateSync=()=> 'READY';isVisible=()=>true;
  `,context);
  const result=await context.runTurn({taskId:'turn_test_01234567',prompt,timeoutMs});assert.equal(clicks,1);
  return {result,events,elapsed:now-clickedAt,fetches};
}

test('late independent image card from exact anchored turn is captured rather than prematurely finishing text',async()=>{
  const r=await replay({prompt:'\u516b\u5343\u4ee3\u80fd\u4e0d\u80fd\u751f\u6210\u56fe\u7247\u6216\u8005\u627e\u4e00\u5f20\u56fe\u7247\u53d1\u51fa\u6765',reply:'\u6211\u53d1\u4e00\u5f20\u8bd5\u8bd5',placeholderAt:10000});assert.equal(r.result.attachments?.length,1);assert.equal(r.result.attachments[0].base64,fixture.toString('base64'));assert.equal(r.fetches,1);assert.ok(r.elapsed>=14000&&r.elapsed<19000);assert.ok(r.events.some(e=>e.stage==='image_settle_wait'));assert.ok(r.events.some(e=>e.stage==='media_captured'&&e.fields.captured===1));
});
test('ordinary/PASS and ready image retain short quiet completion; missing explicit image is bounded',async()=>{
  for(const r of [await replay({prompt:'hello',reply:'Hi',lateAt:Infinity}),await replay({reply:'[PASS]',lateAt:Infinity}),await replay({lateAt:1500})])assert.ok(r.elapsed<7000,JSON.stringify(r.result));
  const missing=await replay({lateAt:Infinity});assert.ok(missing.elapsed>=35000&&missing.elapsed<42000);assert.equal(missing.result.attachments.length,0);
  const deadline=await replay({lateAt:Infinity,timeoutMs:9000});assert.ok(deadline.elapsed<12000);
});
test('next user and wrong native turn media cannot leak; arbitrary image URL rejected; fetch failure classified',async()=>{
  const next=await replay({nextAt:6000,lateAt:Infinity});assert.equal(next.fetches,0);assert.equal(next.result.attachments.length,0);assert.ok(next.elapsed<8000);
  const wrong=await replay({wrongTurn:true,lateAt:6000});assert.equal(wrong.fetches,0);assert.equal(wrong.result.attachments.length,0);
  const missing=await replay({missingTurn:true,lateAt:6000});assert.equal(missing.fetches,0);assert.equal(missing.result.attachments.length,0);
  const unsafe=await replay({mediaSource:'https://unapproved.invalid/image.png'});assert.equal(unsafe.fetches,0);assert.equal(unsafe.result.attachments.length,0);assert.ok(unsafe.events.some(e=>e.stage==='media_captured'&&e.fields.sourceFailures===1));
  const failed=await replay({fail:true});assert.equal(failed.fetches,1);assert.equal(failed.result.attachments.length,0);assert.ok(failed.events.some(e=>e.stage==='media_captured'&&e.fields.fetch===1));assert.ok(failed.events.some(e=>e.stage==='image_fetch'&&e.fields.code==='FETCH_NETWORK'));
});


test('known current attachment blob is readable before background img decode completes',async()=>{
  const r=await replay({lateAt:1500,decoded:false});
  assert.equal(r.fetches,1);assert.equal(r.result.attachments.length,1);assert.equal(r.result.attachments[0].base64,fixture.toString('base64'));assert.ok(r.elapsed<7000);
  const captured=r.events.find(e=>e.stage==='media_captured');assert.equal(captured.fields.decodePending,1);assert.equal(captured.fields.localSourceReady,1);assert.equal(captured.fields.missingSource,0);assert.equal(captured.fields.pendingImages,0);
  const data=await replay({lateAt:1500,decoded:false,mediaSource:'data:image/png;base64,'+fixture.toString('base64')});assert.equal(data.fetches,0);assert.equal(data.result.attachments.length,1);assert.ok(data.elapsed<7000);
});

test('source missing versus undecoded non-card/foreign blob remain pending without any fetch',async()=>{
  for(const options of [{mediaSource:'',decoded:false},{decoded:false,explicitCard:false},{mediaSource:'blob:https://foreign.invalid/private',decoded:false}]){
    const r=await replay({lateAt:1500,...options});assert.equal(r.fetches,0);assert.equal(r.result.attachments.length,0);assert.ok(r.elapsed>=35000&&r.elapsed<42000);
    const captured=r.events.find(e=>e.stage==='media_captured');assert.equal(captured.fields.localSourceReady,0);assert.equal(captured.fields.pendingImages,1);assert.equal(captured.fields.missingSource,options.mediaSource===''?1:0);assert.equal(captured.fields.decodePending,options.mediaSource===''?0:1);
  }
});
