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

export async function downloadGeneratedImage(request, fetchImage = fetch, { metadataOnly = false } = {}) {
  // Revalidate before fetching; never follow redirects or log the signed URL.
  try {
    if (!allowedImageUrl(request?.url) || !Number.isSafeInteger(request.limit) || request.limit < 64 || request.limit > MAX_TURN_IMAGE_BYTES) return { ok: false, code: 'source' };
  } catch { return { ok: false, code: 'source' }; }
  const read = credentials => fetchImage(request.url, { credentials, redirect: 'manual', referrerPolicy: 'no-referrer',
    headers: { Accept: IMAGE_TYPES.join(', ') }, signal: AbortSignal.timeout(12000) });
  try {
    let lastCredentials = 'omit';
    let res = await read(lastCredentials);
    // Some displayed Google images require the existing Google session. No cookies are read or exported.
    if (res.status === 401 || res.status === 403) {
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
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel();
      return { ok: false, code: 'fetch', reason: 'FETCH_REDIRECT' };
    }
    if (!res.ok) {
      await res.body?.cancel();
      const reason = [401,403,404,429].includes(res.status) ? 'FETCH_HTTP_' + res.status : res.status >= 500 ? 'FETCH_HTTP_5XX' : 'FETCH_HTTP_OTHER';
      return { ok: false, code: 'fetch', reason };
    }
    const mime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!IMAGE_TYPES.includes(mime) && mime !== 'application/octet-stream') { await res.body?.cancel(); return { ok: false, code: 'source' }; }
    if (Number(res.headers.get('content-length')) > request.limit) { await res.body?.cancel(); return { ok: false, code: 'limit' }; }
    const reader = res.body?.getReader();
    if (!reader) return { ok: false, code: 'fetch', reason: 'FETCH_EMPTY' };
    let bytes = 0;
    const chunks = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > request.limit) { await reader.cancel(); return { ok: false, code: 'limit' }; }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const buf = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.byteLength; }
    const mimeType = rasterMime(buf);
    if (!mimeType || (mime !== 'application/octet-stream' && mime !== mimeType)) return { ok: false, code: 'source' };
    if (metadataOnly) return { ok: true, bytes, mimeType };
    let binary = '';
    for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { ok: true, bytes, mimeType, base64: btoa(binary) };
  } catch (err) { return { ok: false, code: 'fetch', reason: ['AbortError','TimeoutError'].includes(err?.name) ? 'FETCH_TIMEOUT' : 'FETCH_NETWORK' }; }
}

// One diagnostic request; no URLs, cookies, body, Location or encoded media are returned.
export async function diagnoseGeneratedImage(request, fetchImage = fetch) {
  const statuses = {};
  const deadline = AbortSignal.timeout(15000);
  const result = await downloadGeneratedImage(request, async (url, options) => {
    const response = await fetchImage(url, {...options, signal: AbortSignal.any([options.signal, deadline])});
    if (Number.isSafeInteger(response.status) && response.status >= 0 && response.status <= 599) statuses[options.credentials === 'include' ? 'credentialedStatus' : 'anonymousStatus'] = response.status;
    return response;
  }, { metadataOnly: true });
  return {code: result.ok ? 'OK' : result.reason || String(result.code || 'fetch').toUpperCase(), stage:'fetch', ...statuses, ...(result.ok ? {bytes:result.bytes} : {})};
}
