import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { mentionAt, replaceMention } from '../src/web/composer-mention.js';

const source = await readFile(new URL('../src/web/app.js', import.meta.url), 'utf8');
const actions = source.slice(source.indexOf('function updatePalette()'), source.indexOf('async function checkHealth('));
const wiring = source.slice(source.indexOf("  $('#commandsBtn').onclick ="), source.indexOf('  el.send.onclick ='));
const pointerWiring = source.slice(source.indexOf("  el.palette.addEventListener('mousedown'"), source.indexOf('  // Avatar image load'));

function ui(value = '', caret = value.length) {
  const events = new Map(), saved = [], button = {}, document = {activeElement:null};
  let sent = 0;
  const input = {value,selectionStart:caret,selectionEnd:caret,
    focus(){document.activeElement=this;}, setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;},
    addEventListener(name,handler){events.set(name,handler);}};
  input.focus();
  const palette = {hidden:true,innerHTML:'',querySelector:()=>null,addEventListener:(name,handler)=>events.set(name,handler)};
  const S = {draftReady:true,draftBusy:false,draft:{meta:{}},pal:null,palIdx:0,justSentAt:0};
  const c = vm.createContext({el:{input,palette},S,document,mentionAt,replaceMention,
    agentsOf:()=>[['muse',{display_name:'八千代'}],['gemini',{display_name:'Gemini'}]],
    commands:()=>[{k:'/status',d:'status',ic:'activity'},{k:'/pause',d:'pause',ic:'pause'}],
    esc:x=>String(x),avatar:()=>'',icon:()=>'',autosize(){},saveDraftText:x=>saved.push(x),syncSend(){},
    send:()=>sent++,performance:{now:()=>1000},draftDirty:false,flushDraftText(){},setTimeout:()=>{},
    $:()=>button,insertText(text){input.value=text;input.setSelectionRange(text.length,text.length);c.updatePalette();},
  });
  vm.runInContext(actions+'\n'+wiring+'\n'+pointerWiring,c);
  const event = (type,e={})=>events.get(type)?.(e);
  const key = (key,extra={})=>{let prevented=false;event('keydown',{key,code:key,preventDefault:()=>{prevented=true;},...extra});return prevented;};
  return {input,palette,S,c,saved,event,key,sent:()=>sent,button,document};
}

test('the actual palette opens for @ at any text position, including fullwidth and line breaks',()=>{
  for (const value of ['@','你好@','hello@','说完了，@','第一行\n下一行@','你好＠','hello＠','早上好@八','Hello@Gem']) {
    const f=ui(value);f.event('input');assert.equal(f.S.pal?.mode,'at',value);assert.equal(f.palette.hidden,false,value);
    assert.match(f.palette.innerHTML,/pal-item/);
  }
  const f=ui('问@Gem');f.event('input');assert.equal(f.S.pal.items.length,1);assert.equal(f.S.pal.items[0].agent,'gemini');
});

test('selecting a mention edits only its own fragment at the caret and preserves untouched text',()=>{
  const f=ui('你好@继续聊天',3);f.event('selectionchange');assert.equal(f.S.pal.mode,'at');f.event('mousedown',{target:{closest:()=>({dataset:{i:'0'}})},preventDefault(){}});
  assert.equal(f.input.value,'你好@八千代 继续聊天');assert.equal(f.input.selectionStart,'你好@八千代 '.length);assert.equal(f.palette.hidden,true);assert.ok(f.saved.includes(true));
  const mid=ui('先问@Gemini，然后继续','先问@Ge'.length);mid.event('click');mid.c.pickPalette(0);
  assert.equal(mid.input.value,'先问@Gemini ，然后继续');assert.equal(mid.input.selectionStart,'先问@Gemini '.length);
  const second=ui('已@八千代 再＠Gem 后面不动','已@八千代 再＠Gem'.length);second.event('click');second.c.pickPalette(0);
  assert.equal(second.input.value,'已@八千代 再@Gemini 后面不动');
  const line=ui('行首@\n保留下一行',3);line.event('click');line.c.pickPalette(0);line.event('selectionchange');
  assert.equal(line.input.value,'行首@八千代\n保留下一行');assert.equal(line.S.pal,null);
});

test('moving/reselecting the caret hides stale menus and does not eat unrelated content',()=>{
  const f=ui('开头@末尾',3);f.event('click');assert.equal(f.S.pal.mode,'at');
  f.input.setSelectionRange(1,1);f.c.pickPalette(0);assert.equal(f.input.value,'开头@末尾');assert.equal(f.S.pal,null);
  f.input.setSelectionRange(3,3);f.event('keyup',{key:'ArrowRight'});assert.equal(f.S.pal.mode,'at');
  f.input.setSelectionRange(0,2);f.event('selectionchange');assert.equal(f.S.pal,null);
  f.document.activeElement=null;f.input.setSelectionRange(3,3);f.event('selectionchange');assert.equal(f.S.pal,null);
});

test('a pasted/full email does not open a mention list while bare inline @ remains intentional',()=>{
  for(const text of ['foo@example.com','name@Gemini.com。','foo@some.domain.org.']){
    const caret=text.indexOf('@')+1;for(const position of [caret,text.length-1,text.length]){
      const f=ui(text,position);f.event('click');assert.equal(f.S.pal,null,`${text}/${position}`);
    }
  }
  assert.deepEqual(mentionAt('foo@',4),{start:3,end:4,query:''});
  assert.deepEqual(replaceMention('foo@xyz',mentionAt('foo@xyz',4),'Gemini','gemini'),{text:'foo@Gemini xyz',caret:11});
  assert.equal(mentionAt('foo@bar',4,5),null);
});

test('IME composition, key navigation, Escape, Enter, Tab and explicit commands preserve expected behavior',()=>{
  const f=ui('中文＠');f.event('compositionstart');f.event('input');assert.equal(f.S.pal,null);
  assert.equal(f.key('Enter',{isComposing:true}),false);assert.equal(f.sent(),0);f.event('compositionend');assert.equal(f.S.pal.mode,'at');
  assert.equal(f.key('ArrowDown'),true);assert.equal(f.S.palIdx,1);assert.equal(f.key('Enter'),true);assert.equal(f.input.value,'中文@Gemini ');assert.equal(f.sent(),0);
  assert.equal(f.key('Enter'),true);assert.equal(f.sent(),1);
  const esc=ui('文本@');esc.event('input');assert.equal(esc.key('Escape'),true);assert.equal(esc.S.pal,null);assert.equal(esc.input.value,'文本@');
  const tab=ui('看看@八');tab.event('input');assert.equal(tab.key('Tab'),true);assert.equal(tab.input.value,'看看@八千代 ');
  const cmd=ui('/sta');cmd.event('input');assert.equal(cmd.S.pal.mode,'cmd');cmd.key('Enter');assert.equal(cmd.input.value,'/status');
  const manual=ui('已有正文');manual.button.onclick();assert.equal(manual.S.pal.mode,'cmd');manual.event('selectionchange');assert.equal(manual.S.pal.mode,'cmd');
});
