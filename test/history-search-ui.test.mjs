import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {createHistorySearch,makeHistorySearchQuery,normalizeHistoryScope,safeHistoryMediaUrl,appendSearchHighlight} from '../src/web/history-search.js';
class Node {
  constructor(doc,tag='div'){this.ownerDocument=doc;this.tagName=tag.toUpperCase();this.nodeType=1;this.children=[];this.dataset={};this.attrs={};this.hidden=false;this.value='';this.scrollTop=0;this._text='';this.listeners={};this.classList={add(){},remove(){}};}
  set textContent(v){this._text=String(v);this.children=[];}get textContent(){return this._text+this.children.map(c=>c.textContent).join('');}
  append(...nodes){for(const n of nodes){n.parent=this;this.children.push(n);}}
  replaceChildren(...nodes){this._text='';this.children=[];this.append(...nodes);}
  setAttribute(k,v){this.attrs[k]=String(v);}removeAttribute(k){delete this.attrs[k];}
  addEventListener(k,fn){(this.listeners[k]??=[]).push(fn);}fire(k,fields={}){const event={preventDefault(){},stopPropagation(){},...fields};for(const fn of this.listeners[k]||[])fn(event);}
  focus(){this.ownerDocument.focused=this;}
  getBoundingClientRect(){const index=this.parent?.children.indexOf(this)??0;return {top:Math.max(0,index)*64,bottom:Math.max(0,index)*64+64};}
}
function fixture(){
  const doc={createElement(tag){return new Node(doc,tag);},createTextNode(text){return {nodeType:3,textContent:String(text)};},getElementById(id){return nodes[id];}};
  const ids=['historySearchInput','historySearchSender','historySearchFrom','historySearchTo','historySearchScroll','historySearchResults','historySearchStatus','historySearchMore','historySearchRetry','historySearchReset','historySearchClose','historySearchBackdrop'];
  const nodes=Object.fromEntries(ids.map(id=>[id,new Node(doc)]));const panel=new Node(doc,'aside'),trigger=new Node(doc,'button');panel.hidden=true;const app=new Node(doc);const tabs=['all','text','image'].map(mode=>{const e=new Node(doc,'button');e.dataset.mode=mode;return e;});panel.querySelector=selector=>nodes[selector.slice(1)];panel.querySelectorAll=()=>tabs;panel.closest=()=>app;
  let scope={ownerQq:1,groupId:2,historyVersion:0,senders:[{key:'owner',label:'User'},{key:'muse',label:'Muse'},{key:'gemini',label:'Gemini'},{key:'other',label:'Other'}]};const calls=[],locates=[];let locateOk=true;
  const api=createHistorySearch({panel,trigger,getScope:()=>scope,onLocate:async(seq,version)=>{locates.push([seq,version]);return locateOk;},renderAvatar:()=>'<img src="https://evil.invalid">',formatTime:()=> '12:00',debounceMs:0,fetcher:(url,options)=>new Promise(resolve=>{calls.push({url,options,resolve});})});
  const settle=()=>new Promise(r=>setImmediate(r));const respond=async(index,items,{version=scope?.historyVersion??0,more=false,before=null,ok=true}={})=>{calls[index].resolve({ok,json:async()=>({ok,items,hasMore:more,before,historyVersion:version})});await settle();};
  const rows=()=>nodes.historySearchResults.children;const idsOf=()=>rows().map(x=>Number(x.dataset.seq));
  return {api,nodes,panel,trigger,tabs,calls,locates,respond,settle,rows,idsOf,setScope(v){scope=v;},setLocate(v){locateOk=v;},getScope:()=>scope};
}
const item=(seq,text='fixture',images=[])=>({historySeq:seq,role:'muse',senderName:'<Muse>',timestamp:1800000000000,text,images});

test('date range uses local midnight and next calendar day, query parameters and media are safe',()=>{
  const scope=normalizeHistoryScope({ownerQq:1,groupId:2,historyVersion:0});
  const q=makeHistorySearchQuery(scope,{q:' <b> ',mode:'image',sender:'muse',from:'2027-01-01',to:'2027-01-02'},123);
  assert.equal(q.get('q'),'<b>');assert.equal(q.get('from'),String(new Date(2027,0,1).getTime()));assert.equal(q.get('to'),String(new Date(2027,0,3).getTime()));assert.equal(q.get('before'),'123');assert.equal(q.get('historyVersion'),'0');
  assert.throws(()=>makeHistorySearchQuery(scope,{from:'2027-01-03',to:'2027-01-02'}),/日期/);
  assert.equal(safeHistoryMediaUrl({url:'/api/media/abcdef.png'}),'/api/media/abcdef.png');
  for(const url of ['https://evil.invalid/a.png','//evil.invalid/a.png','/api/media/../secret.png','/api/media/a.svg','/api/media/a.png?x=1'])assert.equal(safeHistoryMediaUrl({url}),null);
});

test('highlight uses text nodes for malicious/literal regex strings; no HTML injection',()=>{
  const f=fixture(),el=new Node(f.panel.ownerDocument);appendSearchHighlight(el,'<img onerror=x> a+b A+B','a+b');
  assert.equal(el.textContent,'<img onerror=x> a+b A+B');assert.equal(el.children.filter(n=>n.tagName==='MARK').length,2);assert.equal(el.children.some(n=>n.tagName==='IMG'),false);
});

test('new query aborts stale response and scope/version change invalidates results',async()=>{
  const f=fixture();f.api.open();assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.headers['X-Dwell-Action'],'history-search');
  f.nodes.historySearchInput.value='new';f.nodes.historySearchInput.fire('keydown',{key:'Enter'});assert.equal(f.calls.length,2);assert.equal(f.calls[0].options.signal.aborted,true);
  await f.respond(1,[item(20,'new')]);await f.respond(0,[item(5,'old')]);assert.deepEqual(f.idsOf(),[20]);
  f.setScope({...f.getScope(),historyVersion:1});f.api.refreshScope();assert.equal(f.calls.length,3);assert.deepEqual(f.idsOf(),[]);
  await f.respond(2,[item(30,'fresh')]);assert.deepEqual(f.idsOf(),[30]);f.setScope(null);f.api.refreshScope();assert.deepEqual(f.idsOf(),[]);
});

test('exact cursor pagination, successful locate preserves results and failed locate keeps panel open',async()=>{
  const f=fixture();f.api.open();await f.respond(0,[item(20),item(19)],{more:true,before:19});assert.deepEqual(f.idsOf(),[20,19]);
  f.nodes.historySearchMore.fire('click');assert.equal(new URL(f.calls[1].url,'http://local').searchParams.get('before'),'19');
  await f.respond(1,[item(18),item(19),item(17)],{more:true,before:17});assert.deepEqual(f.idsOf(),[20,19,18,17]);
  f.setLocate(false);f.rows()[2].children[0].fire('click');await f.settle();assert.equal(f.api.isOpen(),true);assert.match(f.nodes.historySearchStatus.textContent,/无法定位/);
  f.setLocate(true);f.rows()[2].children[0].fire('click');await f.settle();assert.deepEqual(f.locates,[[18,0],[18,0]]);assert.equal(f.api.isOpen(),false);assert.equal(f.panel.hidden,true);
  f.api.open();assert.deepEqual(f.idsOf(),[20,19,18,17]);assert.equal(f.calls.length,2,'preserved query not rerun unnecessarily');
});

test('local image thumbnails only, safe avatar fallback, live update marks closed cache dirty',async()=>{
  const f=fixture();f.api.open();await f.respond(0,[item(10,'<script>bad</script>',[{url:'https://evil.invalid/p.png'},{url:'/api/media/safe.png',filename:'<x>'}])]);
  const row=f.rows()[0].children[0],avatar=row.children[0],body=row.children[1];assert.equal(avatar.textContent,'<');assert.match(body.textContent,/<script>/);const grid=body.children.at(-1);assert.equal(grid.children.length,1);assert.equal(grid.children[0].src,'/api/media/safe.png');
  f.api.close();f.api.markMedia({historySeq:10,images:[{url:'/api/media/late.webp'}]});assert.equal(f.calls.length,1);f.api.open();assert.equal(f.calls.length,2);await f.respond(1,[item(10,'same',[{url:'/api/media/late.webp'}])]);assert.deepEqual(f.idsOf(),[10]);
});

test('markup contains right-side search, filters, newer-history control and no old local bar',async()=>{
  const html=await readFile(new URL('../src/web/index.html',import.meta.url),'utf8');const css=await readFile(new URL('../src/web/history-search.css',import.meta.url),'utf8');
  assert.match(html,/id="historySearchPanel"/);assert.match(html,/id="historyNewer"/);assert.doesNotMatch(html,/id="searchBar"/);assert.match(css,/history-search-open #railRight/);assert.match(css,/@media\(max-width:620px\)/);
});
