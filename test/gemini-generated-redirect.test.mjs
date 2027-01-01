import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedRedirectTarget, downloadGeneratedImage, diagnoseGeneratedImage, observeGeneratedSource } from '../src/gemini-agent-bridge/extension/generated-image.js';
const source='https://lh3.google.com/gg/source-signed-secret';
const target='https://lh3.googleusercontent.com/rd-gg/'+ 'aZ8_-'.repeat(115);
const req={url:source,limit:1000};
const fixture=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const opaque=()=>({type:'opaqueredirect',status:0,ok:false});
const raster=()=>new Response(fixture,{headers:{'content-type':'image/png'}});
function chromeFixture({permission=true}={}) {
  const handlers=new Set();
  const api={runtime:{id:'fixture-extension'},permissions:{contains:async query=>{assert.deepEqual(query,{permissions:['webRequest'],origins:['https://lh3.google.com/*','https://lh3.googleusercontent.com/*']});return permission;}},webRequest:{onHeadersReceived:{addListener(fn,filter,extra){assert.deepEqual(filter,{urls:['https://lh3.google.com/gg','https://lh3.google.com/gg/*']});assert.deepEqual(extra,['responseHeaders']);handlers.add(fn);},removeListener(fn){handlers.delete(fn);}}}};
  function emit(overrides={}){for(const listener of handlers)listener({url:source,initiator:'chrome-extension://fixture-extension',tabId:-1,method:'GET',requestId:'101',statusCode:302,responseHeaders:[{name:'Location',value:target}],...overrides});}
  return {api,emit,handlers};
}

test('one-hop target parser accepts exact observed shape, rejects arbitrary origins, traversal, paths, encoded slash, controls and port',()=>{
  assert.equal(approvedRedirectTarget(target),target);
  assert.equal(approvedRedirectTarget(target+'?sig=a%3D&exp=123'),target+'?sig=a%3D&exp=123');
  for(const bad of ['http://lh3.googleusercontent.com/rd-gg/'+ 'a'.repeat(16),target.replace('lh3.googleusercontent.com','other.googleusercontent.com'),target.replace('lh3.googleusercontent.com','lh3.googleusercontent.com:443'),target.replace('lh3.googleusercontent.com','u@lh3.googleusercontent.com'),target.replace('/rd-gg/','/other/'),target+'/other',target+'#fragment',target+'%2fhidden',target+'%252fhidden',target+'%5c',target+'%2e',target+'\\hidden',target+'\n',target+'?q=%25',target+'?q=abc%ZZ',target+'?q=%0d%0a',target+'?q=%00',target+'?q=%7f',target+'?q=https://other.invalid','https://lh3.googleusercontent.com/rd-gg/abcdefghijklmnop..'])assert.equal(approvedRedirectTarget(bad),null,bad);
});

test('actual opaque source redirect and exact observer event produce one anonymous target GET; source/Location omitted from diagnosis',async()=>{
  const f=chromeFixture(),calls=[];
  const diagnostic=await diagnoseGeneratedImage(req,async(url,opts)=>{
    calls.push([url,opts.credentials,opts.redirect,opts.referrerPolicy]);
    if(url===source){f.emit();return opaque();}return raster();
  },{chromeApi:f.api});
  assert.deepEqual(diagnostic,{code:'FETCH_REDIRECT_OK',stage:'fetch',credentialedStatus:0,targetAnonymousStatus:200,bytes:fixture.length,mimeType:'image/png',redirectStatus:302,targetStatus:200,redirected:true});
  assert.deepEqual(calls,[[source,'include','manual','no-referrer'],[target,'omit','manual','no-referrer']]);
  assert.equal(f.handlers.size,0);
  assert.ok(!JSON.stringify(diagnostic).includes(source));assert.ok(!JSON.stringify(diagnostic).includes(target));
});

test('wrong initiator, tab, request URL, method and late/missing event never authorize target request',async()=>{
  for(const bad of [{initiator:'https://gemini.google.com'},{tabId:7},{url:source+'x'},{method:'POST'},{requestId:''}]){
    const f=chromeFixture(),calls=[];
    const result=await downloadGeneratedImage(req,async url=>{calls.push(url);f.emit(bad);return opaque();},{chromeApi:f.api});
    assert.equal(result.reason,'FETCH_REDIRECT_UNOBSERVED');assert.deepEqual(calls,[source]);assert.equal(f.handlers.size,0);
  }
});

test('duplicate event/multiple Location, unapproved target, missing permission and stale turn fail closed',async()=>{
  for(const mode of ['duplicate','multiple','wrongTarget','permission','stale']){
    const f=chromeFixture({permission:mode!=='permission'});let calls=0,valid=true;
    const result=await downloadGeneratedImage(req,async()=>{calls++;if(mode==='duplicate'){f.emit();f.emit({requestId:'102'});}else if(mode==='multiple'){f.emit({responseHeaders:[{name:'Location',value:target},{name:'location',value:target}]});}else if(mode==='wrongTarget'){f.emit({responseHeaders:[{name:'Location',value:'https://external.invalid/rd-gg/no'}]});}else{f.emit();if(mode==='stale')valid=false;}return opaque();},{chromeApi:f.api,valid:async()=>valid});
    const expected={duplicate:'FETCH_REDIRECT_AMBIGUOUS',multiple:'FETCH_REDIRECT_AMBIGUOUS',wrongTarget:'FETCH_REDIRECT_REJECTED',permission:'FETCH_REDIRECT_PERMISSION',stale:'FETCH_REDIRECT_STALE'}[mode];
    assert.equal(result.reason,expected);assert.equal(calls,1);assert.equal(f.handlers.size,0);
  }
});

test('direct success unchanged; second redirect prohibited even on authorized origin; normal session fallback only original',async()=>{
  let f=chromeFixture(),calls=[];
  let result=await downloadGeneratedImage(req,async(url,opts)=>{calls.push([url,opts.credentials]);return raster();},{chromeApi:f.api});
  assert.equal(result.ok,true);assert.equal(result.redirected,undefined);assert.deepEqual(calls,[[source,'omit']]);assert.equal(f.handlers.size,0);
  f=chromeFixture();calls=[];
  result=await downloadGeneratedImage(req,async(url,opts)=>{calls.push([url,opts.credentials]);if(calls.length===1)return new Response(null,{status:403});if(url===source){f.emit();return opaque();}return opaque();},{chromeApi:f.api});
  assert.equal(result.reason,'FETCH_REDIRECT_CHAIN');assert.deepEqual(calls,[[source,'omit'],[source,'include'],[target,'omit']]);assert.equal(f.handlers.size,0);
});

test('concurrent same source request is refused and observer always removed after throw',async()=>{
  const f=chromeFixture();let go;const requested=new Promise(resolve=>go=resolve);let complete;const delayed=new Promise(resolve=>complete=resolve);
  const first=downloadGeneratedImage(req,async url=>{go();await delayed;if(url===source){f.emit();return opaque();}return raster();},{chromeApi:f.api});
  await requested;
  const duplicate=await downloadGeneratedImage(req,async()=>assert.fail('duplicate fetch'),{chromeApi:f.api});
  assert.equal(duplicate.reason,'FETCH_REDIRECT_AMBIGUOUS');complete();assert.equal((await first).ok,true);assert.equal(f.handlers.size,0);
  await assert.rejects(observeGeneratedSource(f.api,source,async()=>{throw new Error('fixture abort')}),/fixture abort/);assert.equal(f.handlers.size,0);
});


test('session diagnosis uses original include, anonymous target, then one credentialed target only for 403',async()=>{
  const f=chromeFixture(),calls=[];
  const d=await diagnoseGeneratedImage(req,async(url,opts)=>{
    calls.push([url,opts.credentials,opts.redirect,opts.referrerPolicy]);
    if(url===source){f.emit();return opaque();}
    if(opts.credentials==='omit')return new Response(null,{status:403});
    return raster();
  },{chromeApi:f.api});
  assert.deepEqual(calls,[[source,'include','manual','no-referrer'],[target,'omit','manual','no-referrer'],[target,'include','manual','no-referrer']]);
  assert.deepEqual(d,{code:'FETCH_REDIRECT_OK',stage:'fetch',credentialedStatus:0,targetAnonymousStatus:403,targetCredentialedStatus:200,bytes:fixture.length,mimeType:'image/png',redirectStatus:302,targetStatus:200,redirected:true});
  assert.equal(f.handlers.size,0);
});

test('diagnostic target retry excludes anything other than 403 and rejects stale scope or permission before retry; production target remains anonymous',async()=>{
  for(const mode of ['401','429','503','stale','revoked','normal']){
    const f=chromeFixture();let calls=[],valid=true,permitted=true;
    f.api.permissions.contains=async()=>permitted;
    const read=async(url,opts)=>{calls.push([url,opts.credentials]);if(url===source){f.emit();return opaque();}
      if(mode==='stale')valid=false;if(mode==='revoked')permitted=false;
      return new Response(null,{status:['401','429','503'].includes(mode)?Number(mode):403});};
    const result=await (mode==='normal'?downloadGeneratedImage:diagnoseGeneratedImage)(req,read,{chromeApi:f.api,valid:async()=>valid});
    assert.deepEqual(calls,[[source,mode==='normal'?'omit':'include'],[target,'omit']]);
    assert.equal(result.reason||result.code,mode==='stale'?'FETCH_REDIRECT_STALE':mode==='revoked'?'FETCH_REDIRECT_PERMISSION':mode==='normal'?'FETCH_HTTP_403':mode==='503'?'FETCH_HTTP_5XX':'FETCH_HTTP_'+mode);
    assert.equal(f.handlers.size,0);
  }
});
