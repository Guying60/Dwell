// Only the Google generated-image CDN observed in Gemini's response cards is allowed.
export const MAX_TURN_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

function allowedImageUrl(source) {
  const image = new URL(source);
  if (image.origin !== 'https://lh3.google.com' || !/^\/gg(?:\/|$)/.test(image.pathname) || image.username || image.password || /%2e|%2f|%5c/i.test(image.pathname)) return null;
  image.hash = '';
  return image.href;
}

export function validateImageRequest(message, sender, activeTask) {
  if (!activeTask || activeTask.tabId !== sender?.tab?.id || sender.frameId !== 0) return null;
  try {
    const page = new URL(sender.url || sender.tab.url);
    const url = allowedImageUrl(message.source);
    if (page.origin !== 'https://gemini.google.com' || !/^\/(?:u\/\d+\/)?(?:agent|app)(?:\/|$)/i.test(page.pathname)) return null;
    if (!url) return null;
    if (!Number.isSafeInteger(message.limit) || message.limit < 64 || message.limit > MAX_TURN_IMAGE_BYTES) return null;
    return { url, limit: message.limit };
  } catch { return null; }
}

function rasterMime(buf) {
  if (buf.length < 64) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (String.fromCharCode(...buf.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...buf.subarray(8, 12)) === 'WEBP') return 'image/webp';
  if (String.fromCharCode(...buf.subarray(0, 4)) === 'GIF8') return 'image/gif';
  return null;
}

// This target is the one Google redirect destination explicitly authorized by the user.
// Require an opaque, single-segment token and reject path normalization/encoded traversal.
export function approvedRedirectTarget(raw) {
  if (typeof raw !== 'string' || raw.length > 6144 || !/^https:\/\/lh3\.googleusercontent\.com\/rd-gg\/[A-Za-z0-9_~.+\-=]{16,4096}(?:\?[A-Za-z0-9_~.+\-=&%]{1,2048})?$/.test(raw) || /[\\\x00-\x20\x7f]|%(?:[01][a-f0-9]|7f|2e|2f|5c|25)|%(?![a-f0-9]{2})/i.test(raw)) return null;
  try {
    const target = new URL(raw);
    if (target.origin !== 'https://lh3.googleusercontent.com' || target.username || target.password || target.hash || !/^\/rd-gg\/[A-Za-z0-9_~.+\-=]+$/.test(target.pathname) || target.pathname.includes('..')) return null;
    return target.href;
  } catch { return null; }
}
const isRedirect = res => res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400);
const observedSourceRequests = new Set();
const activeSourceTransfers = new Set();
// Observe only one request initiated by this service worker, and only during its manual fetch.
// No blocking or extraHeaders. A foreign/ambiguous request cannot authorize a destination.
export async function observeGeneratedSource(chromeApi, source, runFetch, { settleMs=80 }={}) {
  const canonical = allowedImageUrl(source);
  if (!canonical || observedSourceRequests.has(canonical)) return {reason:'FETCH_REDIRECT_AMBIGUOUS'};
  const event = chromeApi?.webRequest?.onHeadersReceived;
  if (!event || !chromeApi?.runtime?.id) return {response:await runFetch(),reason:'FETCH_REDIRECT_UNOBSERVED'};
  let record=null, ambiguous=false, registered=false;
  const expectedInitiator = 'chrome-extension://' + chromeApi.runtime.id;
  const listener = details => {
    if (details.url !== canonical || details.initiator !== expectedInitiator || details.tabId !== -1 || details.method !== 'GET' || typeof details.requestId !== 'string' || !details.requestId || details.requestId.length > 128) return;
    if (![301,302,303,307,308].includes(details.statusCode)) return;
    if (record) { ambiguous=true; return; }
    const locations=(Array.isArray(details.responseHeaders) ? details.responseHeaders : []).filter(h=>typeof h?.name==='string' && h.name.toLowerCase()==='location');
    record={status:details.statusCode,location:locations.length===1 && typeof locations[0].value==='string' ? locations[0].value:null};
    if (locations.length!==1) ambiguous=true;
  };
  observedSourceRequests.add(canonical);
  try {
    try { event.addListener(listener,{urls:['https://lh3.google.com/gg','https://lh3.google.com/gg/*']},['responseHeaders']);registered=true; } catch {}
    const response=await runFetch();
    if (!isRedirect(response)) return {response};
    if (registered) await new Promise(resolve=>setTimeout(resolve,Math.min(200,Math.max(0,settleMs))));
    if (ambiguous) return {response,reason:'FETCH_REDIRECT_AMBIGUOUS'};
    if (!record) return {response,reason:'FETCH_REDIRECT_UNOBSERVED'};
    if (response.status!==0 && response.status!==record.status) return {response,reason:'FETCH_REDIRECT_AMBIGUOUS'};
    const target=approvedRedirectTarget(record.location);
    if (!target) return {response,reason:'FETCH_REDIRECT_REJECTED',redirectStatus:record.status};
    return {response,target,redirectStatus:record.status};
  } finally {
    try { if (registered) event.removeListener(listener); } finally { observedSourceRequests.delete(canonical); }
  }
}

export async function downloadGeneratedImage(request, fetchImage = fetch, { metadataOnly = false, chromeApi = null, valid = async()=>true, diagnosticSession = false } = {}) {
  // Revalidate before fetching; never follow redirects or log the signed URL.
  try {
    if (!allowedImageUrl(request?.url) || !Number.isSafeInteger(request.limit) || request.limit < 64 || request.limit > MAX_TURN_IMAGE_BYTES) return { ok: false, code: 'source' };
  } catch { return { ok: false, code: 'source' }; }
  const canonical=allowedImageUrl(request.url);
  if(activeSourceTransfers.has(canonical))return {ok:false,code:'fetch',reason:'FETCH_REDIRECT_AMBIGUOUS'};
  activeSourceTransfers.add(canonical);
  const readUrl=(url,credentials)=>fetchImage(url,{credentials,redirect:'manual',referrerPolicy:'no-referrer',headers:{Accept:IMAGE_TYPES.join(', ')},signal:AbortSignal.timeout(12000)});
  let observation={};
  const read=async credentials=>{
    if (!await valid()) throw Object.assign(new Error('stale'),{name:'StaleImageRequest'});
    observation=chromeApi ? await observeGeneratedSource(chromeApi,canonical,()=>readUrl(canonical,credentials)) : {response:await readUrl(canonical,credentials)};
    if (!observation.response) throw Object.assign(new Error('ambiguous'),{name:'AmbiguousImageRequest'});
    return observation.response;
  };
  let redirectMeta={};
  const finish=result=>({...result,...redirectMeta});
  try {
    let lastCredentials = diagnosticSession ? 'include' : 'omit';
    let res = await read(lastCredentials);
    // Some displayed Google images require the existing Google session. No cookies are read or exported.
    if (!diagnosticSession && (res.status === 401 || res.status === 403)) {
      await res.body?.cancel();
      lastCredentials = 'include';
      res = await read(lastCredentials);
    }
    // One bounded retry only for a transient upstream response. 401/403,
    // missing files, rate limits, malformed bodies and policy failures are not retried.
    if (!metadataOnly && [502, 503, 504].includes(res.status)) {
      await res.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, 300));
      res = await read(lastCredentials);
    }
    if (isRedirect(res)) {
      await res.body?.cancel();
      if (!chromeApi) return {ok:false,code:'fetch',reason:'FETCH_REDIRECT'};
      if (Number.isInteger(observation.redirectStatus)) redirectMeta.redirectStatus=observation.redirectStatus;
      if (!observation.target) return finish({ok:false,code:'fetch',reason:observation.reason || 'FETCH_REDIRECT_UNOBSERVED'});
      if (!await chromeApi.permissions.contains({permissions:['webRequest'],origins:['https://lh3.google.com/*','https://lh3.googleusercontent.com/*']})) return finish({ok:false,code:'fetch',reason:'FETCH_REDIRECT_PERMISSION'});
      if (!await valid()) return finish({ok:false,code:'fetch',reason:'FETCH_REDIRECT_STALE'});
      redirectMeta.redirected=true;
      res=await readUrl(observation.target,'omit');
      if(Number.isInteger(res.status)&&res.status>=0&&res.status<=599) redirectMeta.targetStatus=res.status;
      // One separately authorized session diagnostic: normal image ingestion remains
      // anonymous at the validated target. Retry ONLY a target HTTP 403 once.
      if (diagnosticSession && res.status === 403) {
        await res.body?.cancel();
        if (!await chromeApi.permissions.contains({permissions:['webRequest'],origins:['https://lh3.google.com/*','https://lh3.googleusercontent.com/*']})) return finish({ok:false,code:'fetch',reason:'FETCH_REDIRECT_PERMISSION'});
        if (!await valid()) return finish({ok:false,code:'fetch',reason:'FETCH_REDIRECT_STALE'});
        res=await readUrl(observation.target,'include');
        if(Number.isInteger(res.status)&&res.status>=0&&res.status<=599) redirectMeta.targetStatus=res.status;
      }
      if(isRedirect(res)){await res.body?.cancel();return finish({ok:false,code:'fetch',reason:'FETCH_REDIRECT_CHAIN'});}
      if(!await valid()){await res.body?.cancel();return finish({ok:false,code:'fetch',reason:'FETCH_REDIRECT_STALE'});}
    }
    if (!res.ok) {
      await res.body?.cancel();
      const reason = [401,403,404,429].includes(res.status) ? 'FETCH_HTTP_' + res.status : res.status >= 500 ? 'FETCH_HTTP_5XX' : 'FETCH_HTTP_OTHER';
      return finish({ ok: false, code: 'fetch', reason });
    }
    const mime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!IMAGE_TYPES.includes(mime) && mime !== 'application/octet-stream') { await res.body?.cancel(); return finish({ok:false,code:'source'}); }
    if (Number(res.headers.get('content-length')) > request.limit) { await res.body?.cancel(); return finish({ok:false,code:'limit'}); }
    const reader = res.body?.getReader();
    if (!reader) return finish({ok:false,code:'fetch',reason:'FETCH_EMPTY'});
    let bytes = 0;
    const chunks = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > request.limit) { await reader.cancel(); return finish({ok:false,code:'limit'}); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const buf = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.byteLength; }
    const mimeType = rasterMime(buf);
    if (!mimeType || (mime !== 'application/octet-stream' && mime !== mimeType)) return finish({ok:false,code:'source'});
    if (!await valid()) return finish({ok:false,code:'fetch',reason:'FETCH_REDIRECT_STALE'});
    if (metadataOnly) return finish({ok:true,bytes,mimeType});
    let binary = '';
    for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return finish({ok:true,bytes,mimeType,base64:btoa(binary)});
  } catch (err) { return finish({ok:false,code:'fetch',reason:err?.name==='StaleImageRequest'?'FETCH_REDIRECT_STALE':err?.name==='AmbiguousImageRequest'?'FETCH_REDIRECT_AMBIGUOUS':['AbortError','TimeoutError'].includes(err?.name)?'FETCH_TIMEOUT':'FETCH_NETWORK'}); }
  finally { activeSourceTransfers.delete(canonical); }
}

// One diagnostic request; no URLs, cookies, body, Location or encoded media are returned.
export async function diagnoseGeneratedImage(request, fetchImage = fetch, options = {}) {
  const statuses = {};
  const deadline = AbortSignal.timeout(15000);
  const result = await downloadGeneratedImage(request, async (url, options) => {
    const response = await fetchImage(url, {...options, signal: AbortSignal.any([options.signal, deadline])});
    if (Number.isSafeInteger(response.status) && response.status >= 0 && response.status <= 599) {
      const origin=new URL(url).origin, credentialed=options.credentials==='include';
      if(origin==='https://lh3.google.com') statuses[credentialed?'credentialedStatus':'anonymousStatus']=response.status;
      else if(origin==='https://lh3.googleusercontent.com')statuses[credentialed?'targetCredentialedStatus':'targetAnonymousStatus']=response.status;
    }
    return response;
  }, { ...options, metadataOnly: true, diagnosticSession: true });
  return {code:result.ok?(result.redirected?'FETCH_REDIRECT_OK':'OK'):result.reason||String(result.code||'fetch').toUpperCase(),stage:'fetch',...statuses,...(result.ok?{bytes:result.bytes,mimeType:result.mimeType}:{}),...(Number.isInteger(result.redirectStatus)?{redirectStatus:result.redirectStatus}:{}),...(Number.isInteger(result.targetStatus)?{targetStatus:result.targetStatus}:{}),...(result.redirected?{redirected:true}:{})};
}
