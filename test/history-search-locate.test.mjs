import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { mergeHistory, prependHistory, appendHistory, mergeReconnect, HISTORY_PAGE_SIZE, HISTORY_WINDOW_LIMIT } from '../src/web/history-window.js';

const source = await readFile(new URL('../src/web/app.js',import.meta.url),'utf8');
const code = source.slice(source.indexOf('async function requestHistory('),source.indexOf('function deliveryMarkup('));
const rows = (start,end,groupId=2)=>Array.from({length:end-start+1},(_,i)=>({historySeq:start+i,role:'muse',text:'fixture',historyScope:{ownerQq:1,groupId}}));

function fixture(){
  const initial=rows(121,200),draft={text:'unsent fixture',images:[{id:'fixture-image'}]};
  const S={state:{qq:{owner_qq:1,group_id:2}},ready:true,sse:'open',historyEnabled:true,historyScope:'1:2',historyVersion:4,historyGeneration:0,historyAbort:null,historyLoading:false,historyHasMore:true,historyHasNewer:false,historyDetached:false,historyHighWater:200,historyLiveBuffer:[],historyFocusSeq:null,transcript:initial,draft};
  const calls=[],frames=[],focus=[],redraws=[],toasts=[];
  const composerScope=qq=>({ownerQq:qq.owner_qq,groupId:qq.group_id});
  const el={list:{querySelector:s=>{const match=/data-history-seq="(\d+)"/.exec(s);return match&&S.transcript.some(m=>m.historySeq===Number(match[1]))?{classList:{add(){}},scrollIntoView(){focus.push(Number(match[1]));},focus(){}}:null;}}};
  const sandbox={S,el,URLSearchParams,AbortController,composerScope,scopeKey:qq=>`${qq.owner_qq}:${qq.group_id}`,HISTORY_PAGE_SIZE,CHAT_LIMIT:HISTORY_WINDOW_LIMIT,mergeHistory,prependHistory,appendHistory,updateHistoryButton(){},hasNewerHistory:()=>S.historyHasNewer||S.historyHighWater>(S.transcript.at(-1)?.historySeq||0),historyMedia:{apply(list){return list;}},renderTranscript(list){S.transcript=list;redraws.push(list.map(r=>r.historySeq));},redrawAtAnchor(list){S.transcript=list;redraws.push(list.map(r=>r.historySeq));},stopSmoothScroll(){},requestAnimationFrame:cb=>frames.push(cb),toast:msg=>toasts.push(msg),fetch:(url,opts)=>new Promise(resolve=>{calls.push({url:new URL(url,'http://localhost'),opts,resolve});})};
  const c=vm.createContext(sandbox);vm.runInContext(code,c);
  const respond=(index,entries,extra={})=>calls[index].resolve({ok:true,status:200,json:async()=>({ok:true,entries,hasMore:true,hasNewer:true,historyVersion:4,...extra})});
  return {S,c,calls,focus,frames,redraws,toasts,draft,respond};
}

test('forward history merges contiguous rows with current durable delivery state and a finite window',()=>{
  const current=rows(1,3);current[2].text='fresh';const newer=rows(3,6);const result=appendHistory(current,newer,4);
  assert.deepEqual(result.entries.map(r=>r.historySeq),[3,4,5,6]);assert.equal(result.entries[0].text,'fresh');assert.equal(result.trimmed,true);
});

test('actual app locator uses exact scope/version, centers original row and leaves composer untouched',async()=>{
  const f=fixture();const pending=f.c.locateHistory(50,4);
  const req=f.calls[0];assert.equal(req.url.searchParams.get('around'),'50');assert.equal(req.url.searchParams.get('historyVersion'),'4');assert.equal(req.url.searchParams.get('ownerQq'),'1');assert.equal(req.url.searchParams.get('groupId'),'2');assert.equal(req.opts.headers['X-Dwell-Action'],'history');
  f.respond(0,rows(10,89));assert.equal(await pending,true);assert.equal(f.S.historyFocusSeq,50);assert.equal(f.S.historyDetached,true);assert.equal(f.S.historyHasNewer,true);assert.equal(f.S.draft,f.draft);assert.deepEqual(f.focus,[50]);f.frames[0]();assert.deepEqual(f.focus,[50,50]);
  assert.equal(f.S.historyLoading,false);assert.equal(f.S.transcript[0].historySeq,10);
});

test('old around responses, cleared version, and abandoned result cannot replace the current view',async()=>{
  const f=fixture();let current=true;const old=f.c.locateHistory(15,4,()=>current);current=false;const newRequest=f.c.locateHistory(80,4);
  assert.equal(f.calls[0].opts.signal.aborted,true);f.respond(1,rows(40,119));assert.equal(await newRequest,true);f.respond(0,rows(1,40));assert.equal(await old,false);assert.equal(f.S.historyFocusSeq,80);
  const stale=f.c.locateHistory(60,4);f.S.historyVersion=5;f.respond(2,rows(40,119));assert.equal(await stale,false);assert.equal(f.S.historyFocusSeq,80);
  const staleScope=f.c.locateHistory(60,5);f.S.historyScope='1:3';f.respond(3,rows(40,119),{historyVersion:5});assert.equal(await staleScope,false);
  assert.equal(f.S.historyLoading,false);assert.equal(f.S.draft,f.draft);
});

test('exact newer cursor reaches latest, preserves historical context, and keeps later live gap detached',async()=>{
  const f=fixture();const located=f.c.locateHistory(50,4);f.respond(0,rows(10,89));await located;
  const first=f.c.loadNewerHistory();assert.equal(f.calls[1].url.searchParams.get('after'),'89');f.respond(1,rows(90,169));await first;assert.equal(f.S.historyDetached,true);assert.equal(f.S.transcript.at(-1).historySeq,169);
  const second=f.c.loadNewerHistory();f.S.historyHighWater=202;f.respond(2,rows(170,200),{hasNewer:false});await second;assert.equal(f.S.historyDetached,true);assert.equal(f.S.transcript.at(-1).historySeq,200);
  const third=f.c.loadNewerHistory();f.respond(3,rows(201,202),{hasNewer:false});await third;assert.equal(f.S.historyDetached,false);assert.equal(f.S.historyHasNewer,false);assert.equal(f.S.transcript.at(-1).historySeq,202);assert.equal(f.S.draft,f.draft);
});

test('missing target or version mismatch never displays unrelated context',async()=>{
  const f=fixture();const pending=f.c.locateHistory(25,4);f.respond(0,rows(50,99));assert.equal(await pending,false);assert.equal(f.S.transcript[0].historySeq,121);assert.equal(f.toasts.length,1);
  assert.equal(await f.c.locateHistory(25,3),false);assert.equal(f.calls.length,1);
});

test('actual reconnect handler never replays buffered overlapping historical rows or invents newer pages',()=>{
  let stream;
  class EventSource { constructor(){stream=this;} }
  const state={qq:{owner_qq:1,group_id:2},historyVersion:4,historyHasMore:true,transcript:rows(130,160)};
  const S={state,ready:false,sse:'reconnecting',healthChecked:true,historyScope:'1:2',historyVersion:4,historyEnabled:true,historyHighWater:151,historyDetached:false,historyHasMore:true,transcript:rows(100,150),incoming:rows(151,151)};
  const scopeKey=()=> '1:2';const redraw=entries=>{S.transcript=entries;};
  const context=vm.createContext({EventSource,S,scopeKey,composerScope:()=>({ownerQq:1,groupId:2}),historyMedia:{apply(){},clear(){}},historySearch:null,mergeReconnect,nearBottom:()=>false,redrawAtAnchor:redraw,renderTranscript:redraw,resetHistory:redraw,webDiagnostic(){},scheduleState(){},ensureComposerScope(){},checkHealth(){}});
  vm.runInContext(source.slice(source.indexOf('function connect()'),source.indexOf('const nearBottom =')),context);
  context.connect();stream.onmessage({data:JSON.stringify({type:'state',payload:state})});
  assert.equal(S.incoming.length,0);assert.equal(S.transcript.filter(m=>m.historySeq===151).length,1);assert.equal(S.historyHasNewer,false);
  S.ready=false;S.historyDetached=true;S.historyFocusSeq=160;S.incoming=[];
  stream.onmessage({data:JSON.stringify({type:'state',payload:state})});assert.equal(S.historyDetached,true);assert.equal(S.historyHasNewer,false);assert.equal(S.historyFocusSeq,160);
});
