import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const content=await readFile(new URL('../src/muse-agent-bridge/extension/content-muse.js',import.meta.url),'utf8');
const shim=await readFile(new URL('../src/muse-agent-bridge/extension/page-keepalive.js',import.meta.url),'utf8');
const code=content.slice(content.indexOf('  const CONTENT_VERSION'),content.indexOf('  function dumpDomDiagnostics'));
const fixture=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const source='blob:https://muse.ai/current-generated-image';
const image=(src=source,ready=true)=>({currentSrc:src,src:src||'https://muse.ai/thread',complete:ready,naturalWidth:ready?498:0,naturalHeight:ready?498:0,hidden:false,getAttribute:key=>key==='src'?src:null,getBoundingClientRect:()=>({width:498,height:498})});
const root=(images=[],placeholder=false,explicitCard=true)=>({querySelectorAll(sel){if(sel==='img')return images;if(explicitCard&&sel.includes('hatch-chat-attachment-presentation-image')&&(images.length||placeholder))return [{querySelectorAll:()=>images,getBoundingClientRect:()=>({width:498,height:743,top:20,left:10,bottom:763,right:508})}];return [];}});
async function replay({prompt='generate an image',lateAt=14000,placeholderAt=Infinity,nextAt=Infinity,reply='Here is your image',mediaSource=source,fail=false,timeoutMs=45000,wrongTurn=false,missingTurn=false,decoded=true,explicitCard=true,hidden=false,sourceOnWake=false,textAt=1500,userPendingUntil=0,approvalUntil=0,generatingUntil=0,userText=prompt,userState='sent',userId='u1',cardId='a2',duplicateUser=false,placeholderOnWake=false,ack=false,hydratedOlder=false,foregroundAt=Infinity,sourceOnForeground=false,actualShim=false}={}){
  let now=0,clickedAt=null,clicks=0,fetches=0;
  const hiddenNow=()=>hidden&&(clickedAt==null||now-clickedAt<foregroundAt);
  const window=new EventTarget(),wakeTimes=[];window.innerWidth=1200;window.innerHeight=900;
  let materializedByLifecycle=false;
  if(actualShim){
    window.requestAnimationFrame=()=>1;window.cancelAnimationFrame=()=>{};
    class Document extends EventTarget {
      get hidden(){return hiddenNow();}
      get visibilityState(){return hiddenNow()?'hidden':'visible';}
      hasFocus(){return !hiddenNow();}
    }
    const mainDocument=new Document();
    vm.runInNewContext(shim,{window,document:mainDocument,Document,Event,CustomEvent,FocusEvent:Event,performance,setTimeout,clearTimeout});
    // The fixture's site waits for the same focus/visibility notification as
    // the previous pending-send fix, but only once its image card exists.
    let visibleSignal=false;
    mainDocument.addEventListener('visibilitychange',()=>{visibleSignal=!mainDocument.hidden;});
    window.addEventListener('focus',()=>{if(clickedAt!=null&&now-clickedAt>=lateAt&&visibleSignal&&mainDocument.hasFocus())materializedByLifecycle=true;});
  }
  let wakeProbe=null;
  window.addEventListener('__qq_hub_image_wake_probe_start__',event=>{wakeProbe={ticket:event.detail.imageWakeTicket,notified:false};});
  window.addEventListener('__qq_hub_pending_wake__',event=>{assert.equal(event.constructor,Event,'generated image and text use identical ordinary Event');wakeTimes.push(now-clickedAt);if(wakeProbe)wakeProbe.notified=true;});
  window.addEventListener('__qq_hub_image_wake_probe_end__',event=>{const probe=wakeProbe;wakeProbe=null;if(ack&&probe?.notified&&event.detail.imageWakeTicket===probe.ticket)window.dispatchEvent(new CustomEvent('__qq_hub_pending_wake_ack__',{detail:{imageWakeTicket:probe.ticket+(ack==='wrong'?1:0),handled:true,applied:true,realHidden:hiddenNow(),turnActive:true,pageVisible:true,pageFocused:true}}));});
  const events=[],input={tagName:'TEXTAREA',value:''};
  const page={get hidden(){return hiddenNow();},get visibilityState(){return hiddenNow()?'hidden':'visible';},hasFocus:()=>!hiddenNow(),querySelector:()=>null,addEventListener:()=>{},removeEventListener:()=>{}};
  const user={role:'user',id:userId,turnId:'user-t1',text:userText,sendState:userState,el:root()};
  const text={role:'assistant',id:'a1',turnId:'t1',text:reply,el:root()};
  const prior={role:'assistant',id:'a0',turnId:'old',text:'old',el:root([image('blob:https://muse.ai/old')])};
  const messages=()=>{
    if(!clicks)return [prior];const age=now-clickedAt;
    const historical=hydratedOlder?[{role:'user',id:'older-hydrated',turnId:'old-user-turn',text:'old hydrated history',sendState:'sent',el:root()}]:[];
    const rows=[...historical,prior,{...user,sendState:age<userPendingUntil?'pending':userState}];if(duplicateUser)rows.push({...user});if(age>=textAt)rows.push(text);
    const sourceMaterialized=(sourceOnWake&&wakeTimes.length)||(sourceOnForeground&&!hiddenNow())||materializedByLifecycle;
    if(age>=lateAt)rows.push({role:'assistant',id:cardId,turnId:missingTurn?'':wrongTurn?'other':'t1',text:'',hasMedia:true,el:placeholderOnWake&&!sourceMaterialized?root([],true,explicitCard):root([image(sourceMaterialized?source:mediaSource,decoded)],false,explicitCard)});
    else if(age>=placeholderAt)rows.push({role:'assistant',id:'a2',turnId:'t1',text:'',hasMedia:false,el:root([],true)});
    if(age>=nextAt)rows.push({role:'user',id:'u2',turnId:'user-t2',text:'next',el:root()}, {role:'assistant',id:'a3',turnId:'t2',text:'',hasMedia:true,el:root([image('blob:https://muse.ai/next')])});
    return rows;
  };
  page.querySelectorAll=()=>messages().map(m=>Object.assign(m.el,{getAttribute:key=>({'data-message-id':m.id,'data-message-role':m.role,'data-message-turn-id':m.turnId}[key]??null)}));
  const context=vm.createContext({reloadInstance:'fixture-instance',window,document:page,Event,CustomEvent,AbortController,AbortSignal,Date:{now:()=>now},location:{href:'https://muse.ai/thread'},MutationObserver:class{disconnect(){}},URL,Uint8Array,atob,btoa,
    chrome:{runtime:{sendMessage:async msg=>{events.push(msg);}}},next(ms){now+=ms},input,isGenerating(){return clickedAt!=null&&now-clickedAt<generatingUntil},approvals(){return clickedAt!=null&&now-clickedAt<approvalUntil?[{id:'approval'}]:[]},click(){clicks++;clickedAt=now;input.value=''},messages,
    fetch:async(url,opts)=>{fetches++;assert.equal(url,source);assert.equal(opts.redirect,'manual');if(fail)throw new Error('fixture failure');return new Response(fixture,{headers:{'content-type':'image/png'}});}});
  vm.runInContext(code+`
    waitForPageHydrated=async()=>({input,authState:'READY'});waitNextTick=async ms=>next(ms);findComposerRoot=()=>null;setInputValue=(el,value)=>{el.value=value;};findSendButton=()=>({});reliableClick=click;collectMuseMessages=messages;isMuseGenerating=isGenerating;pushApprovalsIfChanged=approvals;detectAuthStateSync=()=> 'READY';isVisible=()=>true;
  `,context);
  const result=await context.runTurn({taskId:'turn_test_01234567',prompt,timeoutMs});assert.equal(clicks,1);
  return {result,events,elapsed:now-clickedAt,fetches,wakeTimes,pollAfter:async ms=>{now+=ms;return {result:await context.pollLateMedia('turn_test_01234567'),fetches};}};
}

test('late independent image card from exact anchored turn is captured rather than prematurely finishing text',async()=>{
  const r=await replay({prompt:'\u516b\u5343\u4ee3\u80fd\u4e0d\u80fd\u751f\u6210\u56fe\u7247\u6216\u8005\u627e\u4e00\u5f20\u56fe\u7247\u53d1\u51fa\u6765',reply:'\u6211\u53d1\u4e00\u5f20\u8bd5\u8bd5',placeholderAt:10000});assert.equal(r.result.lateMediaPending,true);assert.equal(r.result.attachments.length,0);assert.equal(r.fetches,0);assert.ok(r.elapsed>=10000&&r.elapsed<14000);const late=await r.pollAfter(40000);assert.equal(late.result.state,'ready');assert.equal(late.result.attachments[0].base64,fixture.toString('base64'));assert.equal(late.fetches,1);assert.ok(r.events.some(e=>e.stage==='image_settle_wait'));assert.ok(r.events.some(e=>e.stage==='media_captured'&&e.fields.captured===0));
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
    const r=await replay({lateAt:1500,...options});assert.equal(r.fetches,0);assert.equal(r.result.attachments.length,0);if(options.mediaSource===''){assert.ok(r.elapsed<8000);assert.equal(r.result.lateMediaPending,true);}else assert.ok(r.elapsed>=35000&&r.elapsed<42000);
    const captured=r.events.find(e=>e.stage==='media_captured');assert.equal(captured.fields.localSourceReady,0);assert.equal(captured.fields.pendingImages,1);assert.equal(captured.fields.missingSource,options.mediaSource===''?1:0);assert.equal(captured.fields.decodePending,options.mediaSource===''?0:1);
  }
});


test('hidden current known card missing source uses existing wake and captures exactly once when blob materializes',async()=>{
  const r=await replay({lateAt:1500,mediaSource:'',decoded:false,hidden:true,sourceOnWake:true});
  assert.equal(r.wakeTimes.length,1);assert.ok(r.wakeTimes[0]>=3000);assert.equal(r.fetches,1);assert.equal(r.result.attachments.length,1);assert.ok(r.elapsed<10000);
  const wake=r.events.find(e=>e.stage==='image_source_wake');assert.equal(wake.fields.attempt,1);assert.equal(wake.fields.generatedCards,1);assert.equal(wake.fields.cardImageNodes,1);assert.equal(wake.fields.cardMissingSource,1);assert.equal(wake.fields.cardInViewport,1);assert.equal(wake.fields.cardZeroLayout,0);
  const states=r.events.filter(e=>e.stage==='image_source_state');assert.ok(states.length>=1);assert.equal(states[0].fields.cardMissingSource,1);const final=r.events.find(e=>e.stage==='media_captured');assert.equal(final.fields.localSourceReady,1);assert.equal(final.fields.cardSourceBlob,1);assert.equal(final.fields.readableCount,1);assert.ok(r.events.some(e=>e.stage==='image_source_wait_finished'&&e.fields.code==='WAKE_SOURCE_READY'));
});

test('the existing MAIN lifecycle signal still handles pending text; late card is registered if cooldown prevents second wake',async()=>{
  const r=await replay({actualShim:true,hidden:true,userPendingUntil:7000,textAt:8000,lateAt:10000,generatingUntil:10500,placeholderOnWake:true,mediaSource:'',decoded:false});
  assert.equal(r.events.filter(e=>e.stage==='pending_wake').length,1);
  const textAck=r.events.find(e=>e.stage==='pending_wake_result');assert.equal(textAck.fields.wakeAck,true);assert.equal(textAck.fields.wakeApplied,true);
  assert.ok(r.wakeTimes.length<=2);
  if(r.result.attachments.length)assert.equal(r.result.attachments[0].base64,fixture.toString('base64'));else assert.equal(r.result.lateMediaPending,true);
});

test('persistent missing source returns text promptly and stops after inline wake, no second deferred wake',async()=>{
  const r=await replay({lateAt:1500,mediaSource:'',decoded:false,hidden:true});
  assert.equal(r.wakeTimes.length,1);assert.equal(r.fetches,0);assert.equal(r.result.attachments.length,0);assert.equal(r.result.lateMediaPending,true);assert.ok(r.elapsed<8000);assert.equal(r.events.filter(e=>e.stage==='image_source_state').length,1);
  const pending=await r.pollAfter(40000);assert.equal(pending.result.state,'pending');assert.equal(r.wakeTimes.length,1);
  const shared=await replay({lateAt:7000,textAt:7000,userPendingUntil:7000,mediaSource:'',decoded:false,hidden:true});assert.ok(shared.wakeTimes.length<=2);assert.equal(shared.events.filter(e=>e.stage==='pending_wake').length,1);assert.equal(shared.result.lateMediaPending,true);
});

test('foreground, next user, foreign turn, non-card, ordinary or PASS, approval and generation are not image-woken',async()=>{
  for(const options of [{hidden:false},{nextAt:2500},{wrongTurn:true},{explicitCard:false},{prompt:'hello',reply:'Hi',lateAt:Infinity},{reply:'[PASS]'},{approvalUntil:Infinity},{generatingUntil:Infinity}]){
    const r=await replay({lateAt:1500,mediaSource:'',decoded:false,hidden:true,...options});assert.equal(r.wakeTimes.length,0,JSON.stringify(options));assert.equal(r.events.filter(e=>e.stage==='image_source_wake').length,0);assert.equal(r.fetches,0);assert.ok(r.events.filter(e=>e.stage==='image_source_state').length<=12);
  }
});


test('implicit repeated-image request has no keyword intent but actual card still authorizes one missing-source wake',async()=>{
  const r=await replay({prompt:'你再发一个',reply:'好，试试',lateAt:1500,mediaSource:'',decoded:false,hidden:true,sourceOnWake:true});
  assert.equal(r.wakeTimes.length,1);assert.equal(r.fetches,1);assert.equal(r.result.attachments.length,1);assert.equal(r.events.find(e=>e.stage==='image_settle_wait').fields.imageExpected,0);
});


test('actual implicit prompt fingerprint with punctuation and unknown receipt wakes fresh placeholder and captures without falsely acknowledging delivery',async()=>{
  const r=await replay({prompt:'你再发一个',userText:'你再发一个。',userState:'unknown',reply:'好，试试',lateAt:1500,mediaSource:'',decoded:false,hidden:true,sourceOnWake:true,placeholderOnWake:true,ack:true});
  assert.equal(r.wakeTimes.length,1);assert.equal(r.fetches,1);assert.equal(r.result.attachments.length,1);assert.equal(r.result.deliveryState,'unknown');
  assert.equal(r.events.filter(e=>e.type==='CONTENT_TURN_DELIVERY').length,0);
  const wake=r.events.find(e=>e.stage==='image_source_wake').fields;assert.equal(wake.nativeConfirmed,false);assert.equal(wake.nativePending,false);assert.equal(wake.wakeUserFresh,true);assert.equal(wake.wakeUserUnique,true);assert.equal(wake.wakeCardFresh,true);assert.equal(wake.cardPlaceholders,1);assert.equal(wake.cardImageNodes,0);
  const ack=r.events.find(e=>e.stage==='image_source_wake_result').fields;assert.equal(ack.wakeDispatched,true);assert.equal(ack.wakeAck,true);assert.equal(ack.wakeApplied,true);assert.equal(ack.mainHidden,true);assert.equal(ack.mainTurnActive,true);
});

test('newly hydrated earlier history cannot block the unique last current anchored user or leak old cards',async()=>{
  const r=await replay({prompt:'你再发一个',userText:'你再发一个。',userState:'unknown',reply:'好，试试',lateAt:1500,mediaSource:'',decoded:false,hidden:true,sourceOnWake:true,placeholderOnWake:true,ack:true,hydratedOlder:true});
  assert.equal(r.wakeTimes.length,1);assert.equal(r.fetches,1);assert.equal(r.result.attachments.length,1);assert.equal(r.result.deliveryState,'unknown');
  const wake=r.events.find(e=>e.stage==='image_source_wake').fields;assert.equal(wake.freshUserCount,2);assert.equal(wake.wakeUserUnique,true);assert.equal(wake.wakeCardFresh,true);
});

test('image wake rejects unknown/no or duplicate fresh user ID, native pending, old or missing assistant IDs, and wrong group',async()=>{
  for(const options of [{userId:''},{duplicateUser:true},{userState:'pending'},{cardId:'a0'},{cardId:''},{wrongTurn:true}]){
    const r=await replay({lateAt:1500,mediaSource:'',decoded:false,hidden:true,placeholderOnWake:true,...options});
    assert.equal(r.wakeTimes.length,0,JSON.stringify(options));assert.equal(r.fetches,0);assert.ok(r.events.filter(e=>e.stage==='image_source_wake_blocked').length<=12);
    const expected=options.userId===''?'WAKE_NO_NEW_USER':options.userState==='pending'?'WAKE_USER_PENDING':options.cardId===''?'WAKE_NO_FRESH_CARD':null;
    if(expected)assert.ok(r.events.some(e=>e.stage==='image_source_wake_blocked'&&e.fields.code===expected),expected+' '+JSON.stringify(options)+' '+JSON.stringify(r.events.filter(e=>e.stage==='image_source_wake_blocked').map(e=>e.fields.code)));
  }
});

test('manual foreground may make original late card readable after text was returned',async()=>{
  const r=await replay({prompt:'你再发一个',userText:'你再发一个。',userState:'unknown',reply:'好，试试',lateAt:1500,mediaSource:'',decoded:false,hidden:true,placeholderOnWake:true,ack:true,foregroundAt:6500,sourceOnForeground:true});
  assert.equal(r.wakeTimes.length,1);assert.equal(r.fetches,0);assert.equal(r.result.deliveryState,'unknown');assert.equal(r.result.lateMediaPending,true);
  const ack=r.events.find(e=>e.stage==='image_source_wake_result');assert.equal(ack.fields.wakeApplied,true);
  const late=await r.pollAfter(40000);assert.equal(late.result.state,'ready');assert.equal(late.fetches,1);
});

test('missing or mismatched shim ACK is explicitly reported without assuming delivery or source materialization',async()=>{
  for(const ack of [false,'wrong']){
    const r=await replay({lateAt:1500,mediaSource:'',decoded:false,hidden:true,placeholderOnWake:true,ack});
    assert.equal(r.wakeTimes.length,1);assert.equal(r.fetches,0);assert.equal(r.result.lateMediaPending,true);assert.equal(r.events.filter(e=>e.stage==='image_source_wake_result').length,1);
    for(const e of r.events.filter(e=>e.stage==='image_source_wake_result')){assert.equal(e.fields.wakeDispatched,true);assert.equal(e.fields.wakeAck,false);assert.equal(e.fields.wakeApplied,undefined);}
  }
});


test('image-only known fresh placeholder returns successful empty text with late-media pending',async()=>{
  const r=await replay({reply:'',lateAt:1500,mediaSource:'',decoded:false,hidden:false});
  assert.equal(r.result.ok,true);assert.equal(r.result.text,'');assert.equal(r.result.lateMediaPending,true);assert.equal(r.result.attachments.length,0);assert.ok(r.elapsed<8000);
});
