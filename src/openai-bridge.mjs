import { reloadReason, reloadReasonMessage, safeReloadDiagnostic } from './reload-diagnostics.mjs';
import { defaultProactiveEndpoint } from './config-store.mjs';
import { logger, diagnostic } from './logger.mjs';
import { randomUUID } from 'node:crypto';

const MAX_REPLY_IMAGE_BYTES = 10 * 1024 * 1024;
const LATE_MEDIA_TASK_ID = /^turn_[a-z0-9]{1,12}_[a-f0-9]{8}$/;
const LATE_MEDIA_MIMES = new Set(['image/png','image/jpeg','image/gif','image/webp']);
function localMuseBase(raw) {
  try {
    const base = new URL(raw);
    return base.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(base.hostname) && base.pathname === '/v1' && !base.username && !base.password && !base.search && !base.hash ? base : null;
  } catch { return null; }
}

function isSameOrigin(targetUrl, origin) {
  if (!origin) return false;
  try {
    return new URL(targetUrl).origin === origin;
  } catch {
    return false;
  }
}

/**
 * OpenAI-compatible HTTP client supporting both standard multimodal `image_url`
 * and `/v1/uploads` + `file_ids` bridges.
 */
export class OpenAIBridgeClient {
  constructor(agentKey, agentConfig, { mediaStore = null } = {}) {
    this.agentKey = agentKey;
    this.config = agentConfig;
    this.mediaStore = mediaStore;
    this._queue = Promise.resolve();
    this._pendingCount = 0;
    this._reloadingExtension = false;
    this._lastHealth = { ok: false, checkedAt: 0, detail: '尚未检测' };
  }

  get isBusy() {
    return this._pendingCount > 0 || this._reloadingExtension;
  }

  get isReloadingExtension() { return this._reloadingExtension; }

  get lastHealth() {
    return this._lastHealth;
  }

  _baseUrl() {
    return String(this.config.openai_base_url || '').trim().replace(/\/+$/, '');
  }

  _uploadMode() {
    if (this.config.upload_mode) return this.config.upload_mode;
    return this.agentKey === 'gemini' ? 'v1_uploads' : 'image_url';
  }

  _healthProbe() {
    if (this.config.health_probe) return this.config.health_probe;
    if (this._uploadMode() === 'v1_uploads') return 'gemini_bridge';
    return this.agentKey === 'muse' ? 'muse' : 'models';
  }

  /**
   * Serializes calls per agent so browser-backed bridges never suffer concurrent tab collisions.
   */
  sendTurn(promptText, images = [], { requestId = null, turnId = requestId || randomUUID(), onDeliveryStatus = () => {} } = {}) {
    if (this._reloadingExtension) return Promise.reject(Object.assign(new Error('浏览器扩展正在重载，请稍后再试'), { deliveryStatus: requestId ? { request_id: requestId, state: 'not_sent', code: 'RELOAD_BUSY' } : null }));
    this._pendingCount += 1;
    logger.debug('bridge',diagnostic('BRIDGE_QUEUE',{agent:this.agentKey,turnId,requestId,stage:'queued',pendingCount:this._pendingCount,imageCount:images.length}));
    const task = this._queue.then(() => this._doChatCompletion(promptText, images, { requestId, turnId, onDeliveryStatus }));
    this._queue = task.catch(() => {});
    return task.finally(() => {
      this._pendingCount = Math.max(0, this._pendingCount - 1);
    });
  }

  _authHeaders() {
    return this.config.api_key ? { Authorization: `Bearer ${this.config.api_key}` } : {};
  }

  // Read only an already-completed native task's bounded attachment receipt.
  // Not queued with sendTurn: a slow image must not block other conversation.
  async pollLateMedia(taskId, { signal, turnId } = {}) {
    const base = localMuseBase(this._baseUrl());
    if (this.agentKey !== 'muse' || !base || !this.config.api_key || !LATE_MEDIA_TASK_ID.test(taskId) || this._reloadingExtension || signal?.aborted) return { state:'cancelled', images:[] };
    try {
      const res = await fetch(`${base.origin}/v1/late-media`, {
        method:'POST', headers:{...this._authHeaders(),'Content-Type':'application/json'},
        body:JSON.stringify({task_id:taskId}), redirect:'error',
        signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(7000)]) : AbortSignal.timeout(7000),
      });
      if (!res.ok) return {state:[400,401,403,404,410].includes(res.status)?'cancelled':'pending',images:[]};
      const data=await res.json();
      if (data?.ok!==true || !['pending','ready','expired','cancelled'].includes(data.state)) return {state:'cancelled',images:[]};
      if (data.state!=='ready') return {state:data.state,images:[]};
      if (!Array.isArray(data.attachments)||!data.attachments.length||data.attachments.length>4) return {state:'cancelled',images:[]};
      const ids=new Set(), images=new Map(); let size=0;
      for(const att of data.attachments){
        if (!/^att_[a-f0-9]{16}$/.test(att?.id||'')||ids.has(att.id)||att.kind!=='image'||!LATE_MEDIA_MIMES.has(att.mimeType)||!Number.isSafeInteger(att.size)||att.size<1||size+att.size>MAX_REPLY_IMAGE_BYTES||typeof att.downloadPath!=='string'||!att.downloadPath.startsWith(`/attachments/${att.id}/`)) return {state:'cancelled',images:[]};
        const path=new URL(att.downloadPath,base.origin);
        if (path.origin!==base.origin||path.search||path.hash||path.pathname.split('/').length!==4||!path.pathname.startsWith(`/attachments/${att.id}/`)) return {state:'cancelled',images:[]};
        ids.add(att.id);size+=att.size;
      }
      for(const att of data.attachments){
        if (signal?.aborted) return {state:'cancelled',images:[]};
        const stored=await this._extractReplyImages({attachments:[{...att,downloadUrl:undefined}]},'',base.href,{agent:'muse',turnId,taskId});
        if (!stored.length) return {state:'pending',images:[]};
        for(const image of stored) images.set(image.id,image);
      }
      return signal?.aborted?{state:'cancelled',images:[]}:{state:'ready',images:[...images.values()]};
    } catch { return {state:signal?.aborted?'cancelled':'pending',images:[]}; }
  }

  async cancelLateMedia(taskId) {
    const base = localMuseBase(this._baseUrl());
    if (this.agentKey !== 'muse' || !base || !this.config.api_key || !LATE_MEDIA_TASK_ID.test(taskId)) return;
    try { await fetch(base.origin + '/v1/late-media/cancel', {method:'POST',headers:{...this._authHeaders(),'Content-Type':'application/json'},body:JSON.stringify({task_id:taskId}),redirect:'error',signal:AbortSignal.timeout(2000)}); } catch {}
  }

  async reloadExtension(managedPort) {
    if (this.isBusy) throw new Error('桥接正在处理任务，请等空闲后再重载');
    if (!['muse', 'gemini'].includes(this.agentKey)) throw new Error('仅支持内置 Muse / Gemini 扩展');
    const base = new URL(this._baseUrl());
    if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(base.hostname) || base.username || base.password || base.pathname !== '/v1' || base.search || base.hash || Number(base.port || 80) !== managedPort) {
      throw new Error('仅支持本机受管桥接扩展');
    }
    if (!this.config.api_key) throw new Error('桥接未配置本机认证，不能远程重载扩展');
    const origin = `http://127.0.0.1:${managedPort}`;
    this._reloadingExtension = true;
    try {
      const res = await fetch(`${origin}/v1/bridge/reload-extension`, {
        method: 'POST', headers: { ...this._authHeaders(), 'Content-Type': 'application/json' },
        body: '{}', redirect: 'error', signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.accepted !== true) {
        const reasonCode = reloadReason(data.error?.reasonCode);
        const error = new Error(res.status === 404 ? '桥接尚不支持一键重载，请先手动更新并重载扩展' : reloadReasonMessage(this.agentKey, reasonCode));
        error.reloadReason = reasonCode;
        error.reloadDiagnostic = safeReloadDiagnostic(data.error?.diagnostic);
        throw error;
      }
      const deadline = Date.now() + 15000;
      let workerReady = false;
      while (Date.now() < deadline) {
        try {
          const status = await fetch(`${origin}/health`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
          const h = status.ok ? await status.json().catch(() => ({})) : {};
          workerReady = h.extensionConnected === true && h.extensionHealthy !== false &&
            Boolean(h.expectedExtensionVersion) && h.extensionVersion === h.expectedExtensionVersion;
          if (h.reloadPending === false && h.reloadCompleted === true && workerReady &&
              h.contentVersion === h.expectedExtensionVersion && h.authState === 'READY') {
            return { ok: true, accepted: true, reconnected: true, refreshRequired: false };
          }
        } catch { workerReady = false; }
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      return { ok: true, accepted: true, reconnected: false, refreshRequired: workerReady };
    } finally {
      this._reloadingExtension = false;
    }
  }

  /** Local one-shot diagnosis of the latest existing generated Gemini image. No model turn. */
  diagnoseExistingImage(managedPort) {
    if (this.agentKey !== 'gemini' || this.isBusy) throw new Error('仅可在 Gemini 空闲时诊断已有生成图');
    const base = new URL(this._baseUrl());
    if (base.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(base.hostname) || base.username || base.password || base.pathname !== '/v1' || base.search || base.hash || Number(base.port || 80) !== managedPort || !this.config.api_key) {
      throw new Error('仅支持已认证的本机受管 Gemini 桥接');
    }
    this._pendingCount += 1;
    const task = this._queue.then(async () => {
      const res = await fetch(`http://127.0.0.1:${managedPort}/v1/bridge/diagnose-image`, {
        method: 'POST', headers: { ...this._authHeaders(), 'Content-Type': 'application/json' }, body: '{}', redirect: 'error', signal: AbortSignal.timeout(35000),
      });
      if (!res.ok) throw new Error(res.status === 404 ? '当前桥接版本不支持已有图片诊断，请更新并重载' : `图片诊断未执行（HTTP ${res.status}）；请确认原 Gemini 标签页及扩展均就绪且没有等待中的任务`);
      const data = await res.json();
      if (!data?.ok || !data.diagnostic || typeof data.diagnostic !== 'object') throw new Error('图片诊断未返回有效结果');
      const raw=data.diagnostic;
      const codes=new Set(['OK','PERMISSION','SCOPE','SOURCE','LIMIT','CANCELLED','DIAG_BUSY','DIAG_NOT_READY','DIAG_NO_IMAGE','DIAG_AMBIGUOUS','DIAG_STALE','FETCH','FETCH_REDIRECT','FETCH_NETWORK','FETCH_TIMEOUT','FETCH_TRANSPORT','FETCH_EMPTY','FETCH_FORMAT','FETCH_HTTP_401','FETCH_HTTP_403','FETCH_HTTP_404','FETCH_HTTP_429','FETCH_HTTP_5XX','FETCH_HTTP_OTHER','FETCH_REDIRECT_OK','FETCH_REDIRECT_UNOBSERVED','FETCH_REDIRECT_AMBIGUOUS','FETCH_REDIRECT_REJECTED','FETCH_REDIRECT_PERMISSION','FETCH_REDIRECT_STALE','FETCH_REDIRECT_CHAIN']);
      const safe={ code:codes.has(raw.code)?raw.code:'FETCH_UNCLASSIFIED' };
      if (['selection','permission','fetch'].includes(raw.stage)) safe.stage=raw.stage;
      for (const key of ['statusCode','anonymousStatus','credentialedStatus','targetAnonymousStatus','targetCredentialedStatus','targetStatus']) if (Number.isInteger(raw[key]) && (raw[key]===0 || raw[key]>=100 && raw[key]<=599)) safe[key]=raw[key];
      if (Number.isInteger(raw.redirectStatus) && raw.redirectStatus>=300 && raw.redirectStatus<=399) safe.redirectStatus=raw.redirectStatus;
      if (typeof raw.redirected === 'boolean') safe.redirected=raw.redirected;
      if (['OK','FETCH_REDIRECT_OK'].includes(safe.code) && Number.isInteger(raw.bytes) && raw.bytes>=64 && raw.bytes<=10*1024*1024) safe.bytes=raw.bytes;
      if (['OK','FETCH_REDIRECT_OK'].includes(safe.code) && ['image/png','image/jpeg','image/webp','image/gif'].includes(raw.mimeType)) safe.mimeType=raw.mimeType;
      logger.info('bridge',diagnostic('IMAGE_READ_DIAG',{agent:'gemini',reasonCode:safe.code,stage:safe.stage,statusCode:safe.statusCode,anonymousStatus:safe.anonymousStatus,credentialedStatus:safe.credentialedStatus,redirectStatus:safe.redirectStatus,targetStatus:safe.targetStatus,targetAnonymousStatus:safe.targetAnonymousStatus,targetCredentialedStatus:safe.targetCredentialedStatus,redirected:safe.redirected,bytes:safe.bytes,mimeType:safe.mimeType}));
      return {ok:true,diagnostic:safe};
    });
    this._queue = task.catch(() => {});
    return task.finally(() => { this._pendingCount=Math.max(0,this._pendingCount-1); });
  }

  _resolveImages(images) {
    if (!Array.isArray(images) || images.length === 0) return [];
    const out = [];
    for (const item of images.slice(0, 4)) {
      if (item?.buf && item?.mime) {
        out.push(item);
      } else if (item?.id && this.mediaStore) {
        const resolved = this.mediaStore.resolveFile(item.id);
        if (resolved) out.push(resolved);
      }
    }
    return out;
  }

  async _uploadViaV1Uploads(baseUrl, resolvedImages, signal, context = {}) {
    const ids = [];
    for (const img of resolvedImages) {
      const uploadAt=Date.now();
      logger.debug('bridge',diagnostic('BRIDGE_MEDIA',{...context,operation:'upload',stage:'started',bytes:img.buf.length}));
      const res = await fetch(`${baseUrl}/uploads`, {
        method: 'POST',
        headers: {
          ...this._authHeaders(),
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent(img.filename),
          'X-Mime-Type': img.mime,
        },
        body: img.buf,
        signal,
      });
      logger.debug('bridge',diagnostic('BRIDGE_MEDIA',{...context,operation:'upload',stage:'response',statusCode:res.status,elapsedMs:Date.now()-uploadAt}));
      if (res.status === 404 || res.status === 405) return null;
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`图片上传失败 HTTP ${res.status}: ${txt.slice(0, 160)}`);
      }
      const meta = await res.json();
      const id = meta.upload_id || meta.id;
      if (id) ids.push(id);
    }
    return ids.length > 0 ? ids : null;
  }

  async _extractReplyImages(data, replyText, baseUrl, context = {}) {
    if (!this.mediaStore) return [];
    const out = [];
    const authHeaders = this._authHeaders();
    let origin = '';
    try {
      origin = new URL(baseUrl).origin;
    } catch {}
    const seenDescriptors = new Set();
    const seenMedia = new Set();
    let bytes = 0;
    const add = (item) => {
      if (seenMedia.has(item.id) || bytes + item.size > MAX_REPLY_IMAGE_BYTES) return;
      seenMedia.add(item.id);
      bytes += item.size;
      out.push(item);
    };

    const attachments = [
      ...(Array.isArray(data?.choices?.[0]?.message?.attachments) ? data.choices[0].message.attachments : []),
      ...(Array.isArray(data?.attachments) ? data.attachments : []),
    ];
    for (const att of attachments) {
      if (out.length >= 4 || bytes >= MAX_REPLY_IMAGE_BYTES) break;
      const isImg = att?.kind === 'image' || String(att?.mimeType || '').startsWith('image/');
      if (!isImg) continue;
      try {
        const source = att.downloadUrl || att.downloadPath;
        if (!source || !origin) continue;
        const dl = new URL(source, origin);
        if (!/^https?:$/.test(dl.protocol) || dl.origin !== origin || dl.username || dl.password) continue;
        dl.hash = '';
        const idKey = att.id ? `id:${att.id}` : null;
        if (seenDescriptors.has(dl.href) || (idKey && seenDescriptors.has(idKey))) continue;
        seenDescriptors.add(dl.href);
        if (idKey) seenDescriptors.add(idKey);
        add(await this.mediaStore.saveFromUrl(dl.href, { headers: authHeaders, redirect: 'error', diagnosticContext:context }));
      } catch (err) {
        logger.warn('bridge', diagnostic('BRIDGE_MEDIA',{...context,operation:'reply_attachment',result:'error',reasonCode:'ATTACHMENT_FETCH_FAILED'}));
      }
    }

    for (const match of String(replyText || '').matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g)) {
      if (out.length >= 4 || bytes >= MAX_REPLY_IMAGE_BYTES) break;
      const imgUrl = match[1];
      try {
        if (seenDescriptors.has(imgUrl)) continue;
        seenDescriptors.add(imgUrl);
        const headers = isSameOrigin(imgUrl, origin) ? authHeaders : {};
        add(await this.mediaStore.saveFromUrl(imgUrl, { headers, diagnosticContext:context }));
      } catch (err) {
        logger.debug('bridge', diagnostic('BRIDGE_MEDIA',{...context,operation:'markdown_image',result:'error',reasonCode:'IMAGE_FETCH_FAILED'}));
      }
    }

    return out;
  }

  async _doChatCompletion(promptText, images = [], { requestId = null, turnId = requestId || randomUUID(), onDeliveryStatus = () => {} } = {}) {
    const t0 = Date.now();
    const trace = {agent:this.agentKey,turnId,requestId};
    const baseUrl = this._baseUrl();
    if (!baseUrl) throw Object.assign(new Error(`[${this.agentKey}] 未配置 openai_base_url`), { deliveryStatus: requestId ? { request_id: requestId, state: 'not_sent', code: 'BRIDGE_NOT_CONFIGURED' } : null });

    const url = `${baseUrl}/chat/completions`;
    const timeoutMs = Number(this.config.timeout_ms || 240000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const resolvedImages = this._resolveImages(images);
    logger.debug('bridge',diagnostic('BRIDGE_REQUEST',{...trace,stage:'prepared',textLength:promptText.length,imageCount:resolvedImages.length,count:images.length,timeoutMs}));

    // Receipts are supported only by the two authenticated, native loopback bridges.
    let receiptEndpoint = null;
    if (requestId && this.config.api_key && ['muse', 'gemini'].includes(this.agentKey)) {
      try {
        const base = new URL(baseUrl);
        if (base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) && base.pathname === '/v1' && !base.username && !base.password && !base.search && !base.hash) receiptEndpoint = `${baseUrl}/turn-status?request_id=${encodeURIComponent(requestId)}`;
      } catch {}
    }
    let receipt = null, receiptPoll = null, polling = false, dispatched = false;
    const report = raw => {
      if (raw?.request_id !== requestId || !['dispatching', 'anchored', 'not_sent', 'unknown'].includes(raw?.state)) return;
      if (receipt?.state === 'anchored' && raw.state !== 'anchored') return;
      if (receipt && receipt.state !== 'dispatching' && raw.state === 'dispatching') return;
      const next = { request_id: requestId, state: raw.state };
      if (/^turn_[a-z0-9]+_[a-f0-9]{8}$/.test(raw.task_id || '')) next.task_id = raw.task_id;
      if (/^[A-Z0-9_]{1,64}$/.test(raw.code || '')) next.code = raw.code;
      if (JSON.stringify(next) !== JSON.stringify(receipt)) { receipt = next; logger.debug('bridge',diagnostic('BRIDGE_RECEIPT',{...trace,taskId:receipt.task_id,status:receipt.state,reasonCode:receipt.code,elapsedMs:Date.now()-t0})); onDeliveryStatus(receipt); }
    };
    const readReceipt = async () => {
      if (!receiptEndpoint || polling) return;
      polling = true;
      try {
        const r = await fetch(receiptEndpoint, { headers: this._authHeaders(), redirect: 'error', signal: AbortSignal.timeout(1500) });
        if (r.ok) report(await r.json());
      } catch {} finally { polling = false; }
    };
    try {
      if (requestId && resolvedImages.length !== images.length) throw Object.assign(new Error('原消息附件无法读取，未提交'), { code: 'ATTACHMENT_MISSING' });
      const headers = {
        'Content-Type': 'application/json',
        ...this._authHeaders(),
      };

      let userContent = promptText;
      let fileIds = null;

      if (resolvedImages.length > 0) {
        if (this._uploadMode() === 'v1_uploads') {
          fileIds = await this._uploadViaV1Uploads(baseUrl, resolvedImages, controller.signal, trace);
        }
        if (!fileIds) {
          userContent = [
            { type: 'text', text: promptText },
            ...resolvedImages.map((img) => ({ type: 'image_url', image_url: { url: img.dataUrl } })),
          ];
        }
      }

      const body = {
        model: this.config.model || 'default',
        messages: [{ role: 'user', content: userContent }],
        stream: false,
      };
      if (fileIds) body.file_ids = fileIds;

      if (this.config.extra_body && typeof this.config.extra_body === 'object') {
        for (const [k, v] of Object.entries(this.config.extra_body)) {
          if (v !== undefined && v !== null && String(v).trim() !== '') {
            body[k] = v;
          }
        }
      }

      if (this.config.extra_headers && typeof this.config.extra_headers === 'object') {
        for (const [k, v] of Object.entries(this.config.extra_headers)) {
          if (v === undefined || v === null || String(v).trim() === '') continue;
          const strVal = String(v);
          const hasNonAscii = /[^\x00-\xff]/.test(strVal);
          if (hasNonAscii && k.toLowerCase() === 'x-muse-chat') {
            body.chat = strVal;
          } else {
            headers[k] = hasNonAscii ? encodeURIComponent(strVal) : strVal;
          }
        }
      }

      if (receiptEndpoint) body.delivery_request_id = requestId;
      else delete body.delivery_request_id;
      if (receiptEndpoint) receiptPoll = setInterval(() => { void readReceipt(); }, 700);
      dispatched = true;
      logger.debug('bridge',diagnostic('BRIDGE_REQUEST',{...trace,stage:'dispatched',mode:fileIds?'v1_uploads':resolvedImages.length?'image_url':'text',imageCount:resolvedImages.length}));
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      logger.debug('bridge',diagnostic('BRIDGE_REQUEST',{...trace,stage:'http_response',statusCode:res.status,elapsedMs:Date.now()-t0}));
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        let data;
        try { data = JSON.parse(errText); } catch {}
        if (receiptEndpoint) report(data?.delivery_status || data?.error?.delivery_status);
        if (this.agentKey === 'gemini' && localMuseBase(baseUrl) && data?.error?.code === 'TAB_FROZEN') {
          throw Object.assign(new Error('Gemini 标签页被浏览器冻结，尚未提交消息'), { code: 'TAB_FROZEN' });
        }
        throw new Error(`HTTP ${res.status} from ${url}: ${errText.slice(0, 300)}`);
      }

      const data = await res.json();
      if (receiptEndpoint) { report(data.delivery_status); await readReceipt(); }
      const content = extractReplyText(data);
      const replyImages = await this._extractReplyImages(data, content, baseUrl, trace);
      const needsApproval = Boolean(data?.needs_approval || data?.needsApproval);
      const probe = this._healthProbe();
      this._lastHealth = {
        ...this._lastHealth,
        ok: true,
        checkedAt: Date.now(),
        detail: this._lastHealth?.extensionOutdated ? this._lastHealth.detail : '正常响应',
        ...(probe === 'muse'
          ? {
              museLoggedIn: true,
              ...(typeof this._lastHealth?.extensionConnected === 'boolean' ? { extensionConnected: true } : {}),
            }
          : {}),
        ...(probe === 'gemini_bridge' ? { extensionConnected: true, tabFrozen: false, tabDiscarded: false } : {}),
      };
      logger.info('bridge',diagnostic('BRIDGE_REQUEST',{...trace,stage:'terminal',result:needsApproval?'approval':'completed',elapsedMs:Date.now()-t0,textLength:content.length,imageCount:replyImages.length}));
      const lateMediaTaskId = this.agentKey==='muse' && this.config.api_key && localMuseBase(baseUrl) && LATE_MEDIA_TASK_ID.test(data?.late_media_task_id||'') ? data.late_media_task_id : null;
      return { text: content, images: replyImages, needsApproval, ...(lateMediaTaskId?{lateMediaTaskId}:{}), ...(requestId ? { deliveryStatus: receipt || { request_id: requestId, state: 'unknown', code: 'NO_NATIVE_RECEIPT' } } : {}) };
    } catch (err) {
      if (requestId) {
        if (dispatched) { await readReceipt(); if (!receipt || receipt.state === 'dispatching') report({ request_id: requestId, state: 'unknown', code: 'SEND_UNCONFIRMED' }); }
        else report({ request_id: requestId, state: 'not_sent', code: err?.code || 'PRE_SUBMIT_FAILED' });
      }
      const msg = err?.name === 'AbortError' ? `请求超时 (${Math.round(timeoutMs / 1000)}s)` : err?.message || String(err);
      const frozen = this.agentKey === 'gemini' && (err?.code === 'TAB_FROZEN' || receipt?.state === 'not_sent' && receipt.code === 'TAB_FROZEN');
      this._lastHealth = frozen
        ? { ...this._lastHealth, ok: true, extensionConnected: true, tabFrozen: true, checkedAt: Date.now(), detail: '扩展已连 · Gemini 标签页已冻结' }
        : { ...this._lastHealth, ok: false, checkedAt: Date.now(), detail: msg };
      logger.error('bridge',diagnostic('BRIDGE_REQUEST',{...trace,stage:'terminal',result:'error',elapsedMs:Date.now()-t0,reasonCode:err?.name==='AbortError'?'TIMEOUT':(receipt?.code||(!dispatched?'PRE_SUBMIT_FAILED':'HTTP_OR_TRANSPORT_ERROR'))}));
      throw Object.assign(new Error(`[${this.agentKey}] ${msg}`), { deliveryStatus: receipt });
    } finally {
      if (receiptPoll) clearInterval(receiptPoll);
      clearTimeout(timer);
    }
  }

  async testConnection() {
    const t0 = Date.now();
    try {
      const res = await this.sendTurn('这是一条连通性测试消息，请简短回复 OK。', []);
      return {
        ok: true,
        latencyMs: Date.now() - t0,
        reply: (res.text || '').slice(0, 80) || '(收到空文本)',
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        error: err.message,
      };
    }
  }

  async checkHealth() {
    const baseUrl = this._baseUrl();
    if (!baseUrl) {
      this._lastHealth = { ok: false, checkedAt: Date.now(), detail: '未配置 openai_base_url' };
      return this._lastHealth;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const headers = this._authHeaders();
      const res = await fetch(`${baseUrl}/models`, { headers, signal: controller.signal });
      if (!res.ok) {
        this._lastHealth = { ok: false, checkedAt: Date.now(), detail: `HTTP ${res.status}` };
        return this._lastHealth;
      }

      const data = await res.json().catch(() => ({}));
      const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
      let detail = models.length > 0 ? `在线 (${models.slice(0, 3).join(', ')})` : '在线';
      let extensionConnected = null;
      let museLoggedIn = null;
      let extensionVersion = null, contentVersion = null, expectedExtensionVersion = null, extensionOutdated = false;
      const readVersion = st => {
        const norm = value => typeof value === 'string' && /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(value) ? value : null;
        extensionVersion = norm(st?.extensionVersion);
        contentVersion = norm(st?.contentVersion);
        expectedExtensionVersion = norm(st?.expectedExtensionVersion);
        extensionOutdated = st?.extensionOutdated === true;
      };

      const probe = this._healthProbe();
      let pageMode = null;
      let authState = null;
      let tabFrozen = null, tabDiscarded = null;
      if (probe === 'gemini_bridge') {
        try {
          const stRes = await fetch(`${baseUrl}/bridge/status`, { headers, signal: controller.signal });
          if (stRes.ok) {
            const st = await stRes.json().catch(() => null);
            readVersion(st?.extension?.expectedExtensionVersion ? st.extension : st);
            const conn = st?.extension?.connected ?? st?.extensionConnected ?? st?.connected;
            pageMode = st?.extension?.pageMode || st?.pageMode || null;
            authState = st?.extension?.authState || st?.authState || null;
            tabFrozen = typeof st?.tabFrozen === 'boolean' ? st.tabFrozen : null;
            tabDiscarded = typeof st?.tabDiscarded === 'boolean' ? st.tabDiscarded : null;
            if (typeof conn === 'boolean') {
              extensionConnected = conn;
              detail = !conn
                ? '服务在线 · 等待浏览器扩展连入'
                : authState === 'UNAUTHENTICATED'
                  ? '扩展已连 · 请在浏览器登录 Google'
                  : authState === 'BLOCKED'
                    ? '扩展已连 · 页面触发人机验证'
                    : pageMode === 'agent'
                      ? '在线 · Gemini Agent 扩展已连'
                      : '在线 · 浏览器扩展已连';
            }
          }
        } catch {}
      } else if (probe === 'muse') {
        try {
          const origin = new URL(baseUrl).origin;
          const stRes = await fetch(`${origin}/health`, { headers, signal: controller.signal });
          if (stRes.ok) {
            const st = await stRes.json().catch(() => null);
            readVersion(st);
            if (typeof st?.extensionConnected === 'boolean') {
              extensionConnected = st.extensionConnected;
              authState = st.authState || null;
              museLoggedIn = st.extensionConnected
                ? authState !== 'UNAUTHENTICATED' && authState !== 'BLOCKED'
                : false;
              detail = !st.extensionConnected
                ? '服务在线 · 等待浏览器扩展连入'
                : authState === 'UNAUTHENTICATED'
                  ? '扩展已连 · 请在浏览器登录 Meta Muse'
                  : authState === 'BLOCKED'
                    ? '扩展已连 · 页面触发人机验证'
                    : '在线 · Muse 扩展已连';
            } else if (st?.browserRunning === true && typeof st.loggedIn === 'boolean') {
              museLoggedIn = st.loggedIn;
              detail = st.loggedIn ? '在线 · Muse 已登录' : '服务在线 · Muse 尚未登录';
            }
          }
        } catch {}
      }

      if (extensionConnected && extensionOutdated) {
        detail = expectedExtensionVersion && extensionVersion === expectedExtensionVersion
          ? '扩展已更新，网页脚本未就绪。请先保存草稿并刷新原网页'
          : '扩展版本过旧，请重载扩展';
      }
      if (extensionConnected && this.agentKey === 'gemini') {
        if (tabDiscarded === true) detail = '扩展已连 · Gemini 标签页已被浏览器丢弃';
        else if (tabFrozen === true) detail = '扩展已连 · Gemini 标签页已冻结';
      }
      if (expectedExtensionVersion && (this._lastHealth.expectedExtensionVersion !== expectedExtensionVersion || this._lastHealth.extensionVersion !== extensionVersion || this._lastHealth.contentVersion !== contentVersion || this._lastHealth.extensionOutdated !== extensionOutdated)) {
        logger[extensionOutdated ? 'warn' : 'debug']('bridge', diagnostic('EXTENSION_VERSION', { agent: this.agentKey, extensionVersion, contentVersion, expectedExtensionVersion, extensionOutdated }));
      }
      this._lastHealth = { ok: true, checkedAt: Date.now(), detail, extensionConnected, museLoggedIn, pageMode, authState,
        extensionVersion, contentVersion, expectedExtensionVersion, extensionOutdated, tabFrozen, tabDiscarded };
    } catch (err) {
      this._lastHealth = {
        ok: false,
        checkedAt: Date.now(),
        detail: err?.name === 'AbortError' ? '连接超时' : '桥接未启动',
      };
    } finally {
      clearTimeout(timer);
    }
    return this._lastHealth;
  }

  async fetchApprovals() {
    const baseUrl = this._baseUrl();
    if (!baseUrl) return { ok: false, approvals: [] };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`${baseUrl}/approvals`, {
        headers: this._authHeaders(),
        signal: controller.signal,
      });
      if (!res.ok) return { ok: false, approvals: [] };
      const data = await res.json().catch(() => null);
      return {
        ok: true,
        approvals: Array.isArray(data?.approvals) ? data.approvals : [],
      };
    } catch {
      return { ok: false, approvals: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  async respondApproval({ id, decision = null, optionIndex = null, waitFollowUp = true } = {}) {
    if (this._reloadingExtension) throw new Error('浏览器扩展正在重载，请稍后处理审批');
    const baseUrl = this._baseUrl();
    if (!baseUrl) throw new Error(`[${this.agentKey}] 未配置 openai_base_url`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35000);
    try {
      const res = await fetch(`${baseUrl}/approvals/respond`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this._authHeaders(),
        },
        body: JSON.stringify({ id, decision, optionIndex, waitFollowUp }),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) {
        const msg = data?.error?.message || data?.error || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      const images = await this._extractReplyImages(data, data?.followUpReply || '', baseUrl);
      return {
        ok: true,
        clickedLabel: data?.clickedLabel || null,
        followUpReply: String(data?.followUpReply || '').trim(),
        images,
        approvals: Array.isArray(data?.approvals) ? data.approvals : [],
      };
    } finally {
      clearTimeout(timer);
    }
  }

  resolveProactiveEndpoint() {
    const poll = this.config.proactive_poll;
    if (!poll?.enabled) return '';
    const raw = String(poll.endpoint || '').trim() || defaultProactiveEndpoint(this.agentKey, this._baseUrl());
    if (!raw) return '';
    try {
      const u = new URL(raw);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      if (
        this.agentKey === 'muse' &&
        (u.pathname.endsWith('/muse/chat') || u.pathname.endsWith('/agent/messages')) &&
        !u.searchParams.has('target')
      ) {
        const chatTarget = String(this.config.extra_headers?.['x-muse-chat'] || '').trim();
        if (chatTarget) u.searchParams.set('target', chatTarget);
      }
      return u.href;
    } catch {
      return '';
    }
  }

  async fetchProactiveSnapshot(stage = 'poll') {
    const endpoint = this.resolveProactiveEndpoint();
    const startedAt = Date.now();
    const trace = (result, fields) => {
      const level = result === 'error' ? 'warn' : 'debug';
      logger[level]('bridge', diagnostic('PROACTIVE_READ', {
        agent: this.agentKey, stage, result, elapsedMs: Date.now() - startedAt, ...fields,
      }));
      return null;
    };
    if (!endpoint) return trace('error', { reasonCode: 'INVALID_ENDPOINT' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(endpoint, { headers: this._authHeaders(), redirect: 'error', signal: controller.signal });
      if (!res.ok) return trace('error', { reasonCode: 'HTTP_ERROR', statusCode: res.status });
      const data = await res.json();
      if (data?.ok === false) return trace('unavailable', {
        reasonCode: data.detail === 'extension_disconnected' ? 'EXTENSION_DISCONNECTED' : 'BRIDGE_REFUSED',
      });
      if (data?.frozen) return trace('unavailable', { reasonCode: 'TAB_FROZEN' });
      if (data?.busy) return trace('unavailable', { reasonCode: 'BUSY' });
      if (data?.historyReady === false) return trace('unavailable', { reasonCode: 'HISTORY_NOT_READY' });
      if (data?.authState && data.authState !== 'READY') return trace('unavailable', { reasonCode: 'AUTH_NOT_READY' });

      const list = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : null;
      if (!list) return trace('error', { reasonCode: 'INVALID_MESSAGES' });
      if (!list.length && (data.threadUrl === null || data.tabUrl === null)) {
        return trace('unavailable', { reasonCode: 'NO_TAB' });
      }

      const messages = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rawRole = String(item.role || item.sender || '').toLowerCase();
        const role =
          rawRole === 'assistant' || rawRole === 'model' || rawRole === this.agentKey
            ? 'assistant'
            : rawRole === 'user' || rawRole === 'human'
              ? 'user'
              : rawRole || 'unknown';
        const text = String(item.content ?? item.text ?? '').trim();
        if (!text) continue;
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        messages.push({ id, role, text });
      }

      let threadUrl = null;
      const rawUrl = typeof data?.threadUrl === 'string' ? data.threadUrl : typeof data?.tabUrl === 'string' ? data.tabUrl : '';
      if (rawUrl) {
        try {
          const parsed = new URL(rawUrl);
          parsed.hash = '';
          threadUrl = parsed.href;
        } catch {
          threadUrl = rawUrl;
        }
      }

      const generating = typeof data?.generating === 'boolean' ? data.generating : null;
      trace('ok', { rows: data.count, count: messages.length, generating });
      return { threadUrl, generating, messages };
    } catch (err) {
      return trace('error', { reasonCode: err.name === 'AbortError' ? 'TIMEOUT' : err instanceof SyntaxError ? 'INVALID_JSON' : 'FETCH_FAILED' });
    } finally {
      clearTimeout(timer);
    }
  }
}

export function extractReplyText(data) {
  if (!data || typeof data !== 'object') return '';
  const choice = data.choices?.[0];
  const msgContent = choice?.message?.content;
  if (typeof msgContent === 'string') return msgContent.trim();
  if (Array.isArray(msgContent)) {
    return msgContent
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('')
      .trim();
  }
  return '';
}
