import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { validateImageRequest, downloadGeneratedImage, diagnoseGeneratedImage, MAX_TURN_IMAGE_BYTES } from '../src/gemini-agent-bridge/extension/generated-image.js';

const src = await readFile(new URL('../src/gemini-agent-bridge/extension/content-agent.js', import.meta.url), 'utf8');
const from = src.indexOf('  function approvedGeneratedSource(');
const to = src.indexOf('  function classifyApprovalButtonRole(', from);
const fixtureCode = `${src.slice(from, to)}\n({ collectConversationBubbles, snapshotReply, freshReply, collectImageCandidates, imageReady, latestDiagnosticImage, extractImagesFromBubbles, readImageSource, readImageResponse })`;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

class Element {
  constructor(tag, attrs = {}, text = '', children = []) {
    this.tagName = tag.toUpperCase(); this.attrs = attrs; this.text = text;
    this.children = children; children.forEach(c => { c.parentElement = this; });
  }
  getAttribute(name) { return this.attrs[name] ?? null; }
  matches(sel) {
    if (sel === 'img') return this.tagName === 'IMG';
    const m = sel.match(/^\[([^=\]]+)(?:="([^"]+)")?\]$/);
    return Boolean(m && this.getAttribute(m[1]) !== null && (m[2] === undefined || this.getAttribute(m[1]) === m[2]));
  }
  querySelectorAll(sel) {
    const matches = sel.split(',').map(s => s.trim());
    const out = [];
    for (const c of this.children) { if (matches.some(s => c.matches(s))) out.push(c); out.push(...c.querySelectorAll(sel)); }
    return out;
  }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
  closest(s) { for (let n = this; n; n = n.parentElement) if (n.matches(s)) return n; return null; }
  getBoundingClientRect() { return { width: 200, height: 200 }; }
}
const el = (tag, attrs, text, ...children) => new Element(tag, attrs, text, children);
const row = (role, text, ...children) => el('div', { 'data-testid': 'vega-bubble-action-row', 'data-role': role }, text, ...children);
const img = (source = `data:image/png;base64,${PNG}`, ready = true) => Object.assign(el('img', {}, ''), { src: source, currentSrc: source, complete: ready, naturalWidth: ready ? 2048 : 0, naturalHeight: ready ? 2048 : 0 });
const card = (...images) => el('div', { 'data-testid': 'vega-response-card' }, '', el('div', { 'data-testid': 'image-media-container' }, '', ...images));

function harness(root, fetch = async () => { throw new Error('unexpected fetch'); }, extraContext={}) {
  return vm.runInNewContext(fixtureCode, {
    VEGA_ROW: '[data-testid="vega-bubble-action-row"]', VEGA_RESPONSE: '[data-testid="vega-response-card"]', VEGA_IMAGE: '[data-testid="image-media-container"]', VEGA_ASSISTANT_STACK: '[data-testid="vega-assistant-turn-stack"]',
    TURN_IMAGE_BYTES: 10 * 1024 * 1024, RASTER_MIME: /^(?:image\/(?:png|jpeg|gif|webp))$/i,
    document: root, location: { origin: 'https://gemini.google.com' }, HTMLElement: Element,
    getPageMode: () => 'agent', extractBubbleText: e => e.text, isVisible: () => true,
    URL, AbortSignal, fetch, btoa, Uint8Array, activeTaskId:null, ...extraContext,
  });
}

test('content never repeats a managed redirect whose approved target request failed',async()=>{
  let requests=0;
  const api=harness(el('main',{},''),async()=>assert.fail('do not repeat source or target fetch'),{
    activeTaskId:'turn_fixture',chrome:{runtime:{sendMessage:async msg=>{assert.equal(msg.type,'READ_GENERATED_IMAGE');requests++;return {ok:false,code:'fetch',reason:'FETCH_NETWORK',redirected:true,redirectStatus:302};}}},
  });
  await assert.rejects(api.readImageSource('https://lh3.google.com/gg/fixture-existing-image',1000),/redirect/);
  assert.equal(requests,1);
});

test('generated image without an active turn cannot trigger any image read',async()=>{
  const api=harness(el('main',{},''),async()=>assert.fail('no passive generated URL fetch'));
  await assert.rejects(api.readImageSource('https://lh3.google.com/gg/fixture',1000),/cancelled/);
});

test('captures actual Vega standalone generated image card within only the anchored user turn', async () => {
  const old = row('user', 'old request');
  const oldImage = img('data:image/png;base64,AAAA'), prior = card(oldImage);
  const root = el('main', {}, '', old, row('assistant', 'old response'), prior);
  const api = harness(root);
  const snapshot = api.snapshotReply(api.collectConversationBubbles(), 'new logo');
  const generated = img();
  const uploaded = img('data:image/png;base64,BBBB');
  const unrelated = img('data:image/png;base64,CCCC');
  root.children.push(row('user', 'new logo', uploaded), row('assistant', 'here'), card(generated, img()), row('assistant', 'done'), row('user', 'other user turn'), card(unrelated));
  const fresh = api.freshReply(api.collectConversationBubbles(), snapshot);
  assert.deepEqual([...fresh.textBubbles.map(b => b.text)], ['here', '', 'done']);
  const result = await api.extractImagesFromBubbles(fresh.imageBubbles);
  assert.equal(result.imageCapture.candidates, 2);
  assert.equal(result.attachments.length, 1);
  assert.equal(result.attachments[0].base64, PNG);
  assert.equal(result.imageCapture.captured, 1);
  assert.ok(!api.collectImageCandidates(fresh.imageBubbles).images.includes(uploaded));
  assert.ok(!api.collectImageCandidates(fresh.imageBubbles).images.includes(oldImage));
  assert.ok(!api.collectImageCandidates(fresh.imageBubbles).images.includes(unrelated));
});

test('not-yet-loaded image is recognized as pending; unanchored conversation cannot leak it', async () => {
  const root = el('main', {}, '', row('user', 'previous'));
  const api = harness(root);
  const snap = api.snapshotReply(api.collectConversationBubbles(), 'requested image');
  const pending = img(undefined, false);
  root.children.push(row('user', 'unrelated manual input'), card(pending));
  assert.equal(api.freshReply(api.collectConversationBubbles(), snap).imageBubbles.length, 0);
  root.children.pop(); root.children.pop();
  root.children.push(row('user', 'requested image'), card(pending));
  const fresh = api.freshReply(api.collectConversationBubbles(), snap);
  assert.equal(api.collectImageCandidates(fresh.imageBubbles).images.length, 1);
  assert.equal(api.imageReady(pending), false);
  assert.equal((await api.extractImagesFromBubbles(fresh.imageBubbles)).imageCapture.unready, 1);
});

test('assistant-stack skeleton waits for lazy approved CDN media, never another user turn', async () => {
  const earlier=card(img('data:image/png;base64,AAAA'));
  const root=el('main',{},'',row('user','earlier'),row('assistant','earlier reply'),earlier);
  const api=harness(root,async()=>assert.fail('generated image must be read by the bound worker'),{activeTaskId:'turn_fixture',chrome:{runtime:{sendMessage:async msg=>{assert.equal(msg.type,'READ_GENERATED_IMAGE'); return {ok:true,bytes:Buffer.from(PNG,'base64').length,mimeType:'image/png',base64:PNG};}}}});
  const snapshot=api.snapshotReply(api.collectConversationBubbles(),'draw an image');
  const pending=el('div',{'data-testid':'vega-response-card'},'');
  const stack=el('div',{'data-testid':'vega-assistant-turn-stack'},'',row('assistant','working'),pending,row('assistant','done'));
  root.children.push(row('user','draw an image'),stack,row('user','next user'),card(img()));
  let fresh=api.freshReply(api.collectConversationBubbles(),snapshot);
  assert.equal(api.collectImageCandidates(fresh.imageBubbles).placeholders,0,'generic tool shell alone is not an image');
  assert.equal(api.collectImageCandidates(fresh.imageBubbles,true).placeholders,1,'anchored image intent waits for assistant card shell');
  const generated=img('https://lh3.google.com/gg/fixture',false);
  generated.getBoundingClientRect=()=>({width:0,height:0});
  pending.children.push(generated);generated.parentElement=pending;
  fresh=api.freshReply(api.collectConversationBubbles(),snapshot);
  const candidates=api.collectImageCandidates(fresh.imageBubbles);
  assert.equal(candidates.placeholders,0);
  assert.deepEqual([...candidates.images],[generated]);
  pending.children.push(img('https://arbitrary.invalid/fixture',false));
  const result=await api.extractImagesFromBubbles(fresh.imageBubbles);
  assert.equal(result.imageCapture.captured,1);
  assert.equal(result.imageCapture.lazyFetched,1);
  assert.equal(result.attachments[0].base64,PNG);
});

test('image URL and raw-byte budget reject arbitrary URLs and oversized media', async () => {
  const calls = [];
  const api = harness(el('main', {}, ''), async (url, options) => {
    calls.push({ url, options });
    return new Response(Buffer.from(PNG, 'base64'), { headers: { 'content-type': 'image/png' } });
  });
  await assert.rejects(api.readImageSource('file:///private.png', 1000), /source/);
  await assert.rejects(api.readImageSource('https://evil.invalid/pic.png', 1000), /source/);
  await assert.rejects(api.readImageSource(`data:image/png;base64,${PNG}`, 5), /limit/);
  assert.equal(calls.length, 0);
  const result = await api.readImageSource('https://gemini.google.com/fixture.png', 1000);
  assert.equal(result.base64, PNG);
  assert.equal(calls[0].options.redirect, 'manual');
  await assert.rejects(api.readImageResponse(new Response(new Uint8Array(1000), { headers: { 'content-type': 'image/png' } }), 100), /limit/);
});

test('privileged generated image read is restricted to the current top-level Gemini tab and CDN path', () => {
  const source = 'https://lh3.google.com/gg/fixture?signature=fake';
  const request = { source, limit: 1000, taskId: 'test-turn' };
  const sender = { tab: { id: 7, url: 'https://gemini.google.com/agent' }, url: 'https://gemini.google.com/agent', frameId: 0 };
  const task = { tabId: 7 };
  assert.deepEqual(validateImageRequest(request, sender, task), { url: source, limit: 1000 });
  assert.equal(validateImageRequest(request, sender, null), null);
  assert.equal(validateImageRequest(request, { ...sender, frameId: 1 }, task), null);
  assert.equal(validateImageRequest(request, sender, { tabId: 8 }), null);
  assert.equal(validateImageRequest(request, { ...sender, url: 'https://example.invalid/agent' }, task), null);
  for (const invalid of ['https://evil.invalid/gg/1', 'https://lh3.google.com/other/path', 'https://lh3.google.com:444/gg/1', 'https://user:pass@lh3.google.com/gg/1', 'https://lh3.google.com/gg/a%2f..%2fadmin', 'file:///private.png']) {
    assert.equal(validateImageRequest({ ...request, source: invalid }, sender, task), null);
  }
  assert.equal(validateImageRequest({ ...request, limit: MAX_TURN_IMAGE_BYTES + 1 }, sender, task), null);
});

test('original image source uses existing session immediately; no redundant 401/403 retry', async () => {
  const url = 'https://lh3.google.com/gg/fixture';
  const request = { url, limit: 1000 };
  const bytes = Buffer.from(PNG, 'base64');
  const calls = [];
  const result = await downloadGeneratedImage(request, async (source, opts) => {
    calls.push({ source, credentials: opts.credentials, redirect: opts.redirect, referrerPolicy: opts.referrerPolicy });
    return new Response(bytes, { headers: { 'content-type': 'image/png' } });
  });
  assert.deepEqual(result, { ok: true, bytes: bytes.length, mimeType: 'image/png', base64: PNG });
  assert.deepEqual(calls, [
    { source: url, credentials: 'include', redirect: 'manual', referrerPolicy: 'no-referrer' },
  ]);
  const unexpected = () => { assert.fail('Invalid target was requested'); };
  assert.deepEqual(await downloadGeneratedImage({ ...request, url: 'http://127.0.0.1/private' }, unexpected), { ok: false, code: 'source' });
  assert.deepEqual(await downloadGeneratedImage(request, async () => { throw new Error('redirect prevented'); }), { ok: false, code: 'fetch', reason: 'FETCH_NETWORK' });
  assert.deepEqual(await downloadGeneratedImage(request, async () => new Response(new Uint8Array(100), { headers: { 'content-type': 'image/png' } })), { ok: false, code: 'source' });
  assert.deepEqual(await downloadGeneratedImage({ ...request, limit: 65 }, async () => new Response(bytes, { headers: { 'content-type': 'image/png' } })), { ok: false, code: 'limit' });
});


test('CDN transient HTTP 503 gets one bounded retry; permanent HTTP 404/429 are classified without retry', async () => {
  const request = { url: 'https://lh3.google.com/gg/fixture', limit: 1000 };
  let calls = 0;
  const result = await downloadGeneratedImage(request, async () => ++calls === 1 ? new Response(null, { status: 503 }) : new Response(Buffer.from(PNG,'base64'), { headers: { 'content-type': 'image/png' } }));
  assert.equal(result.ok,true);
  assert.equal(calls,2);
  for (const status of [401,403,404,429]) {
    calls=0;
    const error=await downloadGeneratedImage(request, async () => {calls++;return new Response(null,{status});});
    assert.deepEqual(error, {ok:false, code:'fetch', reason:'FETCH_HTTP_'+status});
    assert.equal(calls,1);
  }
});


test('Gemini daemon health distinguishes stale worker/content revisions and missing tab', async t => {
  const { createGeminiAgentDaemon, formatGeminiTurnDiagnostic } = await import('../src/gemini-agent-bridge/daemon.mjs');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-version-fixture-'));
  const token = 'fixture-version-token';
  const daemon = createGeminiAgentDaemon({host:'127.0.0.1',port:0,token,attachmentsDir:dir,heartbeatIntervalMs:0, logger:()=>{}});
  const address=await daemon.listen();
  const socket=new WebSocket('ws://127.0.0.1:'+address.port+'/ws',['gemini-agent-bridge','auth.'+Buffer.from(token).toString('hex')]);
  t.after(async()=>{socket.close();await daemon.close();await fs.rm(dir,{recursive:true,force:true})});
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true})});
  const base='http://127.0.0.1:'+address.port;
  const get=async()=>await fetch(base+'/v1/bridge/status',{headers:{Authorization:'Bearer '+token}}).then(r=>r.json());
  async function verify(msg,expectedOutdated,expectedContent) {
    socket.send(JSON.stringify(msg));
    for(let i=0;i<30;i++) {const h=await get();if(h.extensionVersion===msg.version&&h.contentVersion===expectedContent&&h.extensionOutdated===expectedOutdated) {assert.equal(h.expectedExtensionVersion,'1.0.8');return;}await new Promise(r=>setTimeout(r,10));}
    assert.fail('version state not updated');
  }
  await verify({type:'HELLO',version:'1.0.0',tabUrl:'https://gemini.google.com/agent',authState:'READY'},true,null);
  await verify({type:'STATUS',version:'1.0.8',contentVersion:null,tabUrl:'https://gemini.google.com/agent'},true,null);
  await verify({type:'PONG',version:'1.0.8',contentVersion:'1.0.8',tabUrl:'https://gemini.google.com/agent'},false,'1.0.8');
  await verify({type:'STATUS',version:'1.0.8',contentVersion:null,tabUrl:null},false,null);
  assert.match(formatGeminiTurnDiagnostic({taskId:'turn_abc_12345678',stage:'image_fetch',code:'FETCH_HTTP_403'}),/FETCH_HTTP_403/);
  assert.match(formatGeminiTurnDiagnostic({taskId:'turn_abc_12345678',stage:'worker_received',version:'1.0.8'}),/1\.0\.8/);
});


test('CDN redirect is detected without following or exporting Location', async () => {
  const request = {url:'https://lh3.google.com/gg/fixture', limit:1000};
  let calls=0;
  const opaque=await downloadGeneratedImage(request, async(url,opts)=>{calls++;assert.equal(opts.redirect,'manual');return { type:'opaqueredirect',status:0, ok:false };});
  assert.deepEqual(opaque,{ok:false,code:'fetch',reason:'FETCH_REDIRECT'});assert.equal(calls,1);
  const ordinary=await downloadGeneratedImage(request,async()=>{calls++;return Response.redirect('https://external.invalid/never',302);});
  assert.deepEqual(ordinary,{ok:false,code:'fetch',reason:'FETCH_REDIRECT'});assert.equal(calls,2);
});


test('diagnostic picks only latest visible assistant generated card and refuses ambiguity', () => {
  const oldImage=img('https://lh3.google.com/gg/old');
  const latestImage=img('https://lh3.google.com/gg/new');
  const userImage=img('https://lh3.google.com/gg/user');
  const root=el('main',{},'',row('user','previous'),card(oldImage),row('user','new',userImage),row('assistant','ok'),card(latestImage));
  const api=harness(root);
  assert.equal(api.latestDiagnosticImage(api.collectConversationBubbles()).source,latestImage.src);
  root.children.push(card(img('https://lh3.google.com/gg/x'),img('https://lh3.google.com/gg/y')));
  assert.equal(api.latestDiagnosticImage(api.collectConversationBubbles()).code,'DIAG_AMBIGUOUS');
});

test('direct image diagnosis reports anonymous/credentialed HTTP status, not source or bytes encoding', async () => {
  const request={url:'https://lh3.google.com/gg/private-signed-url',limit:1000};
  let calls=0;
  const result=await diagnoseGeneratedImage(request,async(url,opts)=>{calls++;assert.equal(opts.redirect,'manual');assert.equal(opts.credentials,'include');return new Response(Buffer.from(PNG,'base64'),{headers:{'content-type':'image/png'}});});
  assert.deepEqual(result,{code:'OK',stage:'fetch',credentialedStatus:200,bytes:Buffer.from(PNG,'base64').length,mimeType:'image/png'});
  assert.equal(calls,1);assert.ok(!JSON.stringify(result).includes('private-signed-url'));assert.ok(!JSON.stringify(result).includes(PNG));
  const opaque=await diagnoseGeneratedImage(request,async()=>({type:'opaqueredirect',status:0,ok:false}));
  assert.deepEqual(opaque,{code:'FETCH_REDIRECT',stage:'fetch',credentialedStatus:0});
});

test('diagnose-image RPC requires authentication, empty body and current loaded bound content; returns metadata only', async t=> {
  const { createGeminiAgentDaemon }=await import('../src/gemini-agent-bridge/daemon.mjs');
  const fs=await import('node:fs/promises'),os=await import('node:os'),path=await import('node:path');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'gemini-diagnostic-fixture-'));
  const token='fixture-diagnostic-token';
  const daemon=createGeminiAgentDaemon({host:'127.0.0.1',port:0,token,attachmentsDir:dir,heartbeatIntervalMs:0,logger:()=>{}});
  const address=await daemon.listen(),base='http://127.0.0.1:'+address.port;
  const socket=new WebSocket('ws://127.0.0.1:'+address.port+'/ws',['gemini-agent-bridge','auth.'+Buffer.from(token).toString('hex')]);
  t.after(async()=>{socket.close();await daemon.close();await fs.rm(dir,{recursive:true,force:true})});
  await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true})});
  const request=(body='{}',auth=true)=>fetch(base+'/v1/bridge/diagnose-image',{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+token}:{})},body});
  assert.equal((await request('{}',false)).status,401);
  assert.equal((await request('{"url":"https://arbitrary.invalid"}')).status,400);
  assert.equal((await request()).status,409);
  socket.send(JSON.stringify({type:'HELLO',version:'1.0.8',contentVersion:'1.0.8',tabUrl:'https://gemini.google.com/agent',authState:'READY'}));
  for(let i=0;i<20;i++){const h=await fetch(base+'/health').then(r=>r.json());if(h.contentVersion==='1.0.8')break;await new Promise(r=>setTimeout(r,10));}
  let rpc;
  const gotRpc=new Promise(resolve=>socket.addEventListener('message',ev=>{const m=JSON.parse(ev.data);if(m.action==='DIAGNOSE_GENERATED_IMAGE'){rpc=m;resolve(m)}}));
  const pendingRen=request();await gotRpc;
  assert.match(rpc.payload.nonce,/^[a-f0-9]{32}$/);assert.deepEqual(Object.keys(rpc.payload),['nonce']);
  assert.equal((await request()).status,409);
  socket.send(JSON.stringify({type:'RPC_RESPONSE',reqId:rpc.reqId,ok:true,data:{code:'FETCH_REDIRECT',stage:'fetch',anonymousStatus:0,source:'https://signed.invalid',base64:PNG,cookie:'secret'}}));
  const completed=await pendingRen;assert.equal(completed.status,200);assert.deepEqual(await completed.json(),{ok:true,diagnostic:{code:'FETCH_REDIRECT',stage:'fetch',anonymousStatus:0}});
});


test('diagnostic worker is bound to exact current tab/frame and refuses stale nonce, wrong origin or busy', async () => {
  const source=await readFile(new URL('../src/gemini-agent-bridge/extension/background.js', import.meta.url),'utf8');
  const from=source.indexOf('async function diagnoseBoundGeneratedImage('),to=source.indexOf('async function handleDaemonMessage(',from);
  const page='https://gemini.google.com/agent';
  const selectedSource='https://lh3.google.com/gg/private';
  let version='1.0.8',tab={id:7,url:page,status:'complete'},calls=[],fetches=0;
  const context={fetch:undefined,usedImageDiagnosisNonces:new Set(),imageDiagnosisBusy:false,reloadScheduled:false,reloadBinding:null,activeTurnTickers:new Map(),cachedApprovals:[],activeTabInfo:{tabId:7,url:page,authState:'READY'},contentVersion:version,extensionVersion:version,socket:{},connected:true,isAgentUrl:u=>u===page,isAppUrl:()=>false,MAX_TURN_IMAGE_BYTES,validateImageRequest,
    diagnoseGeneratedImage:async request=>{assert.equal(request.url,selectedSource);fetches++;return {code:'OK',stage:'fetch',bytes:123};},
    chrome:{permissions:{contains:async()=>true},tabs:{get:async id=>{assert.equal(id,7);return tab;},sendMessage:async(id,msg,scope)=>{assert.equal(id,7);assert.equal(scope.frameId,0);calls.push(msg.type);return {ok:true,nonce:msg.nonce,instance:'fixture-instance',source:selectedSource,contentVersion:version};}}}};
  const diagnose=vm.runInNewContext(source.slice(from,to)+'\ndiagnoseBoundGeneratedImage',context);
  const nonce='a'.repeat(32);assert.equal((await diagnose({nonce})).code,'OK');
  assert.deepEqual(calls,['DIAGNOSE_GENERATED_IMAGE_SOURCE','DIAGNOSE_GENERATED_IMAGE_VERIFY']);
  assert.equal(fetches,1);assert.equal((await diagnose({nonce})).code,'DIAG_STALE');
  tab={id:7,url:'https://external.invalid',status:'complete'};assert.equal((await diagnose({nonce:'b'.repeat(32)})).code,'DIAG_STALE');
  assert.equal(fetches,1);assert.equal(calls.length,2);
  context.activeTurnTickers.set('fixture',{});assert.equal((await diagnose({nonce:'c'.repeat(32)})).code,'DIAG_BUSY');assert.equal(fetches,1);
  context.activeTurnTickers.clear();context.reloadBinding={tabId:7};assert.equal((await diagnose({nonce:'d'.repeat(32)})).code,'DIAG_BUSY');assert.equal(fetches,1);
});
