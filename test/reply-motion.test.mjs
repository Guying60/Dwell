import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { GroupOrchestrator } from '../src/orchestrator.mjs';
import { animateLiveBatch, contentRevealClass, replyingAgents } from '../src/web/message-motion.js';
import { md } from '../src/web/markdown.js';

function fixture(t, sendTurn) {
  const onebot = Object.assign(new EventEmitter(), { getStatus:()=>({}), isConnected:()=>false, async sendGroupMessage(){ throw new Error('PASS must not be forwarded'); } });
  const config = { qq:{ group_id:123, owner_qq:456, owner_name:'fixture' }, agents:{ muse:{display_name:'Muse',qq:101}, gemini:{display_name:'Gemini',qq:102} }, routing:{ default_first_responder:'gemini', proactive_bot_to_bot:false, debounce_ms:0, send_delay_min_ms:0, send_delay_max_ms:0 } };
  const bridges={muse:{isBusy:false},gemini:{isBusy:false,sendTurn}};
  const orch=new GroupOrchestrator({config,onebot,bridges});
  t.after(()=>orch.stop());
  const events=[];
  orch.on('hub_event',event=>events.push(event));
  return {orch,bridges,events};
}

test('short PASS clears replying at bridge acknowledgement before silent turn is published; no AI message', async t => {
  let release;
  const f=fixture(t, async () => new Promise(r=>{ release=r; }));
  const pending=f.orch.handleSimulatedOwnerMessage('fixture');
  while(!release) await new Promise(r=>setImmediate(r));
  assert.equal(f.orch.getState().agents.gemini.replying,true);
  release({text:'[PASS]',images:[]});
  await pending;
  assert.equal(f.orch.getState().agents.gemini.replying,false);
  assert.equal(f.orch.getState().agents.gemini.busy,false);
  const silentEvent=f.events.findIndex(e=>e.type==='message'&&e.payload.role==='system'&&e.payload.text.includes('[PASS]'));
  assert.ok(silentEvent>=0);
  const started=f.events.findIndex(e=>e.type==='state'&&e.payload.agents.gemini.replying);
  assert.ok(started>=0 && started<silentEvent);
  assert.ok(f.events.slice(started+1,silentEvent).some(e=>e.type==='state'&&!e.payload.agents.gemini.replying));
  assert.equal(f.orch.transcript.some(e=>e.role==='gemini'),false);
});

test('replying terminal is emitted even if a receipt handler throws after bridge resolves', async t => {
  const f=fixture(t, async (_prompt,_images,opts) => ({ text:'[PASS]', images:[], deliveryStatus:{request_id:opts.requestId,state:'anchored'} }));
  const original=f.orch.transcriptStore.update.bind(f.orch.transcriptStore);
  let thrown=false;
  f.orch.transcriptStore.update=(entries,opts)=>{
    if (!thrown && entries.some(e=>e.deliveries.gemini.state==='delivered')) { thrown=true; throw Error('fixture receipt write error'); }
    return original(entries,opts);
  };
  await f.orch.handleSimulatedOwnerMessage('fixture');
  assert.equal(thrown,true);
  assert.equal(f.orch.getState().agents.gemini.replying,false);
  assert.ok(f.events.some(e=>e.type==='state'&&e.payload.agents.gemini.replying));
  assert.equal(f.events.filter(e=>e.type==='state').at(-1).payload.agents.gemini.replying,false);
});

test('bridge failure/timeout and pre-call approval exception cannot leave a stuck reply indicator', async t => {
  let calls=0;
  const f=fixture(t, async () => { calls++; throw Error('fixture timeout'); });
  await f.orch.handleSimulatedOwnerMessage('fixture timeout');
  assert.equal(f.orch.getState().agents.gemini.replying,false);
  const original=f.orch.approvals.poke.bind(f.orch.approvals);
  let once=true;
  f.orch.approvals.poke=(key)=>{ if(once){once=false;throw Error('fixture approval poll');} return original(key); };
  await f.orch.handleSimulatedOwnerMessage('fixture approval');
  assert.equal(calls,1);
  assert.equal(f.orch.getState().agents.gemini.replying,false);
  assert.equal(f.orch.getState().agents.gemini.busy,false);
});

test('UI distinguishes actual replies from busy reloads or probes and does not show stale state during reconnect', () => {
  const agents={ muse:{busy:true,replying:false,reloading_extension:true}, gemini:{busy:true,replying:false} };
  assert.deepEqual(replyingAgents(agents,{connected:true,ready:true}),[]);
  agents.gemini.replying=true;
  assert.deepEqual(replyingAgents(agents,{connected:true,ready:true}).map(([k])=>k),['gemini']);
  assert.deepEqual(replyingAgents(agents,{connected:false,ready:false}),[]);
  assert.deepEqual(replyingAgents(agents,{connected:true,ready:false}),[]);
});

test('only a small visible live tail batch animates; history, large reconnect and reduced motion do not', async () => {
  const base={following:true,visible:true,count:1,reducedMotion:false};
  assert.equal(animateLiveBatch(base),true);
  for(const patch of [{following:false},{visible:false},{count:5},{count:0},{reducedMotion:true}]) assert.equal(animateLiveBatch({...base,...patch}),false);
  const src=await fs.readFile(new URL('../src/web/app.js',import.meta.url),'utf8');
  const css=await fs.readFile(new URL('../src/web/styles.css',import.meta.url),'utf8');
  assert.match(src,/appendEntry\(m, false, fragment\)/);
  assert.match(src,/appendEntry\(m, animate\)/);
  assert.match(src,/replyingAgents\(S\.state\?\.agents/);
  assert.match(css,/@keyframes messageArrival/);
  assert.match(css,/\.message-enter \{ animation: messageArrival 340ms/);
  assert.match(css,/prefers-reduced-motion: reduce/);
  assert.match(css,/\.delivery-retry/);
});

test('independent text ink reveal handles CJK, Markdown and attachments; long text uses a bounded fade', async () => {
  assert.equal(contentRevealClass('今天的天气真不错。'),'reveal-inline');
  assert.equal(contentRevealClass('第一段\n\n第二段'),'reveal-flow');
  const markdown = '# 标题\n- **强调**\n- `命令`\n```js\nconsole.log(42)\n```';
  assert.equal(contentRevealClass(markdown),'reveal-flow');
  assert.match(md(markdown),/md-heading/);
  assert.match(md(markdown),/<strong>强调<\/strong>/);
  assert.match(md(markdown),/<li><code>命令<\/code><\/li>/);
  assert.match(md(markdown),/<pre class="code"/);
  assert.equal(contentRevealClass(''),'reveal-soft'); // image-only bubble
  assert.equal(contentRevealClass('长'.repeat(1001)),'reveal-soft');
  assert.equal(contentRevealClass('行\n'.repeat(19)),'reveal-soft');
  const src=await fs.readFile(new URL('../src/web/app.js',import.meta.url),'utf8');
  const css=await fs.readFile(new URL('../src/web/styles.css',import.meta.url),'utf8');
  assert.match(src,/live \? ` message-enter message-content-enter/);
  assert.match(src,/event\.target !== bubble \|\| event\.animationName !== 'messageArrival'/);
  assert.match(src,/showTxt \? `<div class="txt">\$\{md\(m\.text\)\}/);
  assert.match(src,/classList\.remove\('message-enter', 'message-content-enter', contentClass\)/);
  assert.match(css,/\.reveal-inline \.txt[\s\S]*?--ink-direction: 90deg/);
  assert.match(css,/\.reveal-flow \.txt[\s\S]*?--ink-direction: 180deg/);
  assert.match(css,/mask-image: linear-gradient\(var\(--ink-direction\)/);
  assert.match(css,/\.message-content-enter \.msg-imgs > img/);
  assert.match(css,/animation: none !important; mask-image: none !important/);
  assert.doesNotMatch(css,/\.message-content-enter[^\n]*animation-iteration-count:\s*infinite/);
});

test('real reply keeps replying active across send_delay until the message is published', async t => {
  const onebot = Object.assign(new EventEmitter(), { getStatus:()=>({}), isConnected:()=>false, async sendGroupMessage(){ return {}; } });
  const config = { qq:{ group_id:123, owner_qq:456, owner_name:'fixture' }, agents:{ muse:{display_name:'Muse',qq:101}, gemini:{display_name:'Gemini',qq:102} }, routing:{ default_first_responder:'gemini', proactive_bot_to_bot:false, debounce_ms:0, send_delay_min_ms:40, send_delay_max_ms:40 } };
  const bridges = { muse:{isBusy:false}, gemini:{isBusy:false, async sendTurn(){ return { text:'顺滑回复', images:[] }; }} };
  const orch = new GroupOrchestrator({ config, onebot, bridges });
  t.after(() => orch.stop());
  const events = [];
  orch.on('hub_event', e => events.push(e));
  await orch.handleSimulatedOwnerMessage('hello');
  const msgIdx = events.findIndex(e => e.type === 'message' && e.payload.role === 'gemini');
  const startedIdx = events.findIndex(e => e.type === 'state' && e.payload.agents.gemini.replying);
  assert.ok(startedIdx >= 0 && startedIdx < msgIdx);
  // No premature replying=false state event before the actual reply message is emitted.
  assert.equal(events.slice(startedIdx + 1, msgIdx).some(e => e.type === 'state' && !e.payload.agents.gemini.replying), false);
  // Replying clears right after the reply message is published.
  assert.equal(events.slice(msgIdx + 1).some(e => e.type === 'state' && !e.payload.agents.gemini.replying), true);
  assert.equal(orch.getState().agents.gemini.replying, false);
});

test('web UI receives AI reply immediately without waiting for slow QQ forwarding; failure downgrades source', async t => {
  let releaseQq;
  const onebot = Object.assign(new EventEmitter(), {
    getStatus: () => ({ gemini: { connected: true, qqOnline: true } }),
    isConnected: () => true,
    async sendGroupMessage() { return await new Promise((resolve, reject) => { releaseQq = { resolve, reject }; }); },
  });
  const config = { qq:{ group_id:123, owner_qq:456, owner_name:'fixture' }, agents:{ muse:{display_name:'Muse',qq:101}, gemini:{display_name:'Gemini',qq:102} }, routing:{ default_first_responder:'gemini', proactive_bot_to_bot:false, debounce_ms:0, send_delay_min_ms:0, send_delay_max_ms:0 } };
  const bridges = { muse:{isBusy:false}, gemini:{isBusy:false, async sendTurn(){ return { text:'立刻推送到网页', images:[] }; }} };
  const orch = new GroupOrchestrator({ config, onebot, bridges });
  t.after(() => orch.stop());
  const events = [];
  orch.on('hub_event', e => events.push(e));
  const pending = orch.handleSimulatedOwnerMessage('hi');
  while (!releaseQq) await new Promise(r => setImmediate(r));
  // Before QQ OneBot resolves, Web UI has already received the AI message and cleared replying.
  assert.ok(events.some(e => e.type === 'message' && e.payload.role === 'gemini' && e.payload.text === '立刻推送到网页'));
  assert.equal(orch.getState().agents.gemini.replying, false);
  releaseQq.reject(new Error('qq timeout'));
  await pending;
  const stored = orch.transcript.find(e => e.role === 'gemini');
  assert.equal(stored.source, 'web_only+orchestrator');
});
