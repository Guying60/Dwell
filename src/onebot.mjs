import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { logger, diagnostic } from './logger.mjs';
import { randomUUID } from 'node:crypto';
const qqDiag = (code, fields) => logger.debug('onebot', diagnostic(code, fields));

const DEFAULT_HEARTBEAT_MS = 30000;
const ACCOUNT_POLL_MS = 30000;
const ACCOUNT_TTL_MS = 65000;

function unescapeCq(str) {
  return str
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&amp;/g, '&');
}

/**
 * Parses OneBot v11 message payload (supports both segment array & CQ string).
 * Returns { text, atTargets, hasMedia, images }.
 */
export function parseOneBotMessage(event) {
  const atTargets = [];
  const images = [];
  let hasMedia = false;
  let text = '';

  const msg = event?.message;
  if (Array.isArray(msg)) {
    const parts = [];
    for (const seg of msg) {
      if (!seg || typeof seg !== 'object') continue;
      if (seg.type === 'text') {
        parts.push(String(seg.data?.text ?? ''));
      } else if (seg.type === 'at') {
        const qq = String(seg.data?.qq ?? '');
        if (qq) atTargets.push(qq);
      } else if (seg.type === 'image') {
        hasMedia = true;
        const imgUrl =
          seg.data?.url ||
          (typeof seg.data?.file === 'string' && /^https?:\/\//i.test(seg.data.file) ? seg.data.file : '');
        if (imgUrl) images.push(imgUrl);
        parts.push('[图片]');
      } else if (seg.type === 'face') {
        parts.push('[表情]');
      } else if (seg.type === 'record') {
        hasMedia = true;
        parts.push('[语音]');
      } else if (seg.type === 'video') {
        hasMedia = true;
        parts.push('[视频]');
      } else if (seg.type === 'file') {
        hasMedia = true;
        parts.push(`[文件:${seg.data?.name || '附件'}]`);
      }
    }
    text = parts.join('').trim();
  } else {
    const raw = String(typeof msg === 'string' ? msg : event?.raw_message ?? '');
    for (const match of raw.matchAll(/\[CQ:at,[^\]]*qq=([^,\]]+)[^\]]*\]/g)) {
      atTargets.push(match[1].trim());
    }
    for (const match of raw.matchAll(/\[CQ:image,([^\]]+)\]/g)) {
      const attrs = match[1];
      const urlMatch = /(?:^|,)url=([^,\]]+)/.exec(attrs);
      const fileMatch = /(?:^|,)file=(https?:\/\/[^,\]]+)/i.exec(attrs);
      const rawUrl = urlMatch?.[1] || fileMatch?.[1];
      if (rawUrl) images.push(unescapeCq(rawUrl).trim());
    }
    text = unescapeCq(
      raw
        .replace(/\[CQ:at,[^\]]*\]/g, '')
        .replace(/\[CQ:reply,[^\]]*\]/g, '')
        .replace(/\[CQ:image,[^\]]*\]/g, () => {
          hasMedia = true;
          return '[图片]';
        })
        .replace(/\[CQ:face,[^\]]*\]/g, '[表情]')
        .replace(/\[CQ:record,[^\]]*\]/g, () => {
          hasMedia = true;
          return '[语音]';
        })
        .replace(/\[CQ:video,[^\]]*\]/g, () => {
          hasMedia = true;
          return '[视频]';
        })
        .replace(/\[CQ:[^\]]+\]/g, ''),
    ).trim();
  }

  return { text, atTargets, hasMedia, images };
}

/**
 * Manages OneBot v11 WebSocket links for configured bot accounts.
 * Supports both Reverse WS (NapCat connects to us) and Forward WS (we connect to NapCat).
 */
export class OneBotManager extends EventEmitter {
  constructor(config, { heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS } = {}) {
    super();
    this.config = config;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.sockets = new Map(); // botKey -> { _conn, send, close, mode, selfId, connectedAt, heartbeat }
    this.pendingCalls = new Map(); // echo -> { botKey, resolve, reject, timer }
    this.forwardTimers = new Map();
    this.stopped = false;
  }

  startForwardClients() {
    if (this.config.qq.napcat_mode !== 'forward_ws') return;
    const urls = this.config.qq.forward_ws_urls || {};
    for (const botKey of Object.keys(this.config.agents)) {
      const url = urls[botKey];
      if (url) this._connectForward(botKey, url);
    }
  }

  _connectForward(botKey, baseUrl) {
    if (this.stopped) return;
    let url = baseUrl;
    const token = this.config.qq.onebot_access_token;
    if (token && !url.includes('access_token=')) {
      url += (url.includes('?') ? '&' : '?') + `access_token=${encodeURIComponent(token)}`;
    }

    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      logger.error('onebot', diagnostic('QQ_CONNECTION',{agent:botKey,mode:'forward_ws',result:'error',reasonCode:'INVALID_ADDRESS'}));
      return;
    }

    ws.addEventListener('open', () => {
      if (this.stopped) {
        ws.close();
        return;
      }
      this._registerSocket(botKey, {
        _conn: ws,
        mode: 'forward_ws',
        selfId: this.config.agents[botKey]?.qq || null,
        connectedAt: Date.now(),
        send: (str) => {
          if (ws.readyState !== WebSocket.OPEN) return false;
          ws.send(str);
          return true;
        },
        close: () => ws.close(),
      });
    });

    ws.addEventListener('message', (evt) => {
      if (this.sockets.get(botKey)?._conn === ws) this._handleRawMessage(botKey, String(evt.data));
    });

    ws.addEventListener('close', () => {
      if (this.sockets.get(botKey)?._conn === ws) {
        this._unregisterSocket(botKey);
      }
      if (!this.stopped) {
        const timer = setTimeout(() => {
          this.forwardTimers.delete(botKey);
          this._connectForward(botKey, baseUrl);
        }, 5000);
        timer.unref();
        this.forwardTimers.set(botKey, timer);
      }
    });

    ws.addEventListener('error', () => {
      // Followed by close event which triggers reconnect
    });
  }

  attachReverseSocket(botKey, conn, selfIdHeader) {
    const existing = this.sockets.get(botKey);
    if (existing) {
      this._unregisterSocket(botKey);
      try { existing.close(); } catch {}
    }

    let alive = true;
    const heartbeat =
      this.heartbeatIntervalMs > 0
        ? setInterval(() => {
            if (!alive) {
              logger.warn('onebot', diagnostic('QQ_CONNECTION',{agent:botKey,mode:'reverse_ws',result:'closed',reasonCode:'HEARTBEAT_TIMEOUT'}));
              conn.close(1001, 'Heartbeat timeout');
              return;
            }
            alive = false;
            conn.ping();
          }, this.heartbeatIntervalMs)
        : null;
    heartbeat?.unref();

    const selfId = selfIdHeader ? Number(selfIdHeader) : this.config.agents[botKey]?.qq || null;
    this._registerSocket(botKey, {
      _conn: conn,
      mode: 'reverse_ws',
      selfId,
      connectedAt: Date.now(),
      heartbeat,
      send: (str) => conn.send(str),
      close: () => conn.close(),
    });

    conn.on('pong', () => { alive = true; });
    conn.on('message', (raw) => {
      alive = true;
      if (typeof raw === 'string' && this.sockets.get(botKey)?._conn === conn) this._handleRawMessage(botKey, raw);
    });
    conn.on('error', (err) => {
      logger.warn('onebot', diagnostic('QQ_CONNECTION',{agent:botKey,mode:'reverse_ws',result:'error',reasonCode:'SOCKET_ERROR'}));
    });
    conn.on('close', () => {
      clearInterval(heartbeat);
      if (this.sockets.get(botKey)?._conn === conn) {
        this._unregisterSocket(botKey);
      }
    });
  }

  _registerSocket(botKey, entry) {
    Object.assign(entry, { qqOnline: null, observedAt: 0, revision: 0, probeAt: 0 });
    this.sockets.set(botKey, entry);
    entry.accountTimer = setInterval(() => {
      if (Date.now() - entry.observedAt >= ACCOUNT_POLL_MS) this.checkAccount(botKey);
    }, ACCOUNT_POLL_MS);
    entry.accountTimer.unref();
    this.checkAccount(botKey);
    logger.info('onebot', diagnostic('QQ_CONNECTION',{agent:botKey,mode:entry.mode,status:'connected'}));
    this.emit('status_change', this.getStatus());
  }

  _unregisterSocket(botKey) {
    const entry = this.sockets.get(botKey);
    if (!entry) return;
    clearInterval(entry.heartbeat);
    clearInterval(entry.accountTimer);
    this.sockets.delete(botKey);
    for (const [echo, pending] of this.pendingCalls) {
      if (pending.botKey !== botKey) continue;
      clearTimeout(pending.timer);
      this.pendingCalls.delete(echo);
      if (pending.trace) qqDiag('QQ_API',{...pending.trace,result:'unknown',reasonCode:'SOCKET_DISCONNECTED',elapsedMs:Date.now()-pending.startedAt});
      pending.reject(new Error(`OneBot (${botKey}) 连接已断开`));
    }
    logger.warn('onebot', diagnostic('QQ_CONNECTION',{agent:botKey,mode:entry.mode,status:'disconnected'}));
    this.emit('status_change', this.getStatus());
  }

  _observe(botKey, entry, online) {
    if (!entry || this.sockets.get(botKey) !== entry) return;
    const transitioned = entry.qqOnline !== online;
    const changed = transitioned || (online !== null && Date.now() - entry.observedAt > ACCOUNT_TTL_MS);
    if (transitioned) qqDiag('QQ_ACCOUNT',{agent:botKey,status:online===true?'online':online===false?'offline':'unknown'});
    entry.qqOnline = online;
    entry.observedAt = online === null ? 0 : Date.now();
    entry.revision++;
    if (changed) this.emit('status_change', this.getStatus());
  }

  async checkAccount(botKey) {
    const entry = this.sockets.get(botKey);
    if (!entry) return;
    if (entry.probe) return entry.probe;
    if (Date.now() - entry.probeAt < 5000) return;
    entry.probeAt = Date.now();
    const revision = entry.revision;
    entry.probe = this.callApi(botKey, 'get_status', {}, 4000)
      .then(status => {
        // A heartbeat or explicit logout received during this call is newer evidence.
        if (entry.revision === revision)
          this._observe(botKey, entry, typeof status?.online === 'boolean' ? status.online : null);
      }, () => {
        if (entry.revision === revision) this._observe(botKey, entry, null);
      }).finally(() => { entry.probe = null; });
    return entry.probe;
  }

  _handleRawMessage(botKey, raw) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }

    if (!data || typeof data !== 'object') return;
    const socket = this.sockets.get(botKey);
    if (data.post_type === 'meta_event' && data.meta_event_type === 'heartbeat' && typeof data.status?.online === 'boolean') {
      this._observe(botKey, socket, data.status.online);
    }
    if (data.self_id) {
      const entry = this.sockets.get(botKey);
      if (entry && !entry.selfId) entry.selfId = Number(data.self_id);
    }

    if (data.echo && this.pendingCalls.has(data.echo)) {
      const pending = this.pendingCalls.get(data.echo);
      if (pending.botKey !== botKey) return;
      clearTimeout(pending.timer);
      this.pendingCalls.delete(data.echo);
      if (data.status === 'ok' || data.retcode === 0) {
        if (pending.trace) qqDiag('QQ_API',{...pending.trace,result:'success',statusCode:Number(data.retcode)||0,elapsedMs:Date.now()-pending.startedAt});
        if (pending.action === 'send_group_msg' && data.data?.message_id != null) this._observe(botKey, socket, true);
        pending.resolve(data.data ?? data);
      } else {
        // 1200 alone is generic; only an explicit login failure proves the QQ session is down.
        const loginRequired = Number(data.retcode) === 1200 && /not logged in|未登录|未登陆/i.test([data.message, data.wording].join(' '));
        if (loginRequired) this._observe(botKey, socket, false);
        const msg = `OneBot error (${data.retcode}): ${data.message || data.wording || 'unknown'}`;
        if (pending.trace) logger.error('onebot', diagnostic('QQ_API',{...pending.trace,result:'error',statusCode:Number(data.retcode),reasonCode:loginRequired?'LOGIN_REQUIRED':'REMOTE_API_ERROR',elapsedMs:Date.now()-pending.startedAt}));
        pending.reject(new Error(msg));
      }
      return;
    }

    if (data.post_type === 'message' && data.message_type === 'group') {
      const parsed = parseOneBotMessage(data);
      qqDiag('QQ_INGRESS',{agent:botKey,stage:'parsed',imageCount:parsed.images?.length||0,textLength:parsed.text?.length||0});
      this.emit('group_message', {
        viaBot: botKey,
        groupId: Number(data.group_id),
        userId: Number(data.user_id),
        messageId: data.message_id != null ? String(data.message_id) : null,
        senderName: data.sender?.card || data.sender?.nickname || String(data.user_id),
        text: parsed.text,
        atTargets: parsed.atTargets,
        hasMedia: parsed.hasMedia,
        images: parsed.images,
        timestamp: data.time ? Number(data.time) * 1000 : Date.now(),
      });
    }
  }

  isConnected(botKey) {
    return this.sockets.has(botKey);
  }

  getStatus() {
    const out = {};
    for (const botKey of Object.keys(this.config.agents)) {
      const entry = this.sockets.get(botKey);
      out[botKey] = {
        connected: Boolean(entry), // WebSocket only; never use for account readiness.
        qqOnline: entry && Date.now() - entry.observedAt <= ACCOUNT_TTL_MS ? entry.qqOnline : null,
        mode: entry?.mode || this.config.qq.napcat_mode,
        selfId: entry?.selfId || this.config.agents[botKey]?.qq || null,
        connectedAt: entry?.connectedAt || null,
      };
    }
    return out;
  }

  callApi(botKey, action, params = {}, timeoutMs = 15000, context = {}) {
    const startedAt = Date.now();
    const trace = action==='send_group_msg' ? {agent:botKey,operation:'send_group_msg',attemptId:randomUUID(),turnId:context.turnId,chunkIndex:context.chunkIndex} : null;
    if (trace) qqDiag('QQ_API',{...trace,stage:'started',timeoutMs});
    const entry = this.sockets.get(botKey);
    if (!entry) {
      if (trace) qqDiag('QQ_API',{...trace,result:'not_sent',reasonCode:'DISCONNECTED'});
      return Promise.reject(new Error(`OneBot (${botKey}) 未连接`));
    }
    const echo = `${botKey}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(echo);
        if (trace) qqDiag('QQ_API',{...trace,result:'unknown',reasonCode:'TIMEOUT',elapsedMs:Date.now()-startedAt});
        reject(new Error(`OneBot API timeout: ${action} (${botKey})`));
      }, timeoutMs);
      this.pendingCalls.set(echo, { botKey, action, resolve, reject, timer, trace, startedAt });
      try {
        const sent = entry.send(JSON.stringify({ action, params, echo }));
        if (sent === false) {
          clearTimeout(timer);
          this.pendingCalls.delete(echo);
          if (trace) qqDiag('QQ_API',{...trace,result:'not_sent',reasonCode:'SOCKET_NOT_READY',elapsedMs:Date.now()-startedAt});
          reject(new Error(`OneBot (${botKey}) 发送失败：连接未就绪`));
        }
      } catch (err) {
        clearTimeout(timer);
        this.pendingCalls.delete(echo);
        if (trace) qqDiag('QQ_API',{...trace,result:'unknown',reasonCode:'SEND_EXCEPTION',elapsedMs:Date.now()-startedAt});
        reject(err);
      }
    });
  }

  async sendGroupMessage(botKey, groupId, text, atQq = null, images = [], context = {}) {
    const segments = [];
    if (atQq) {
      segments.push({ type: 'at', data: { qq: String(atQq) } });
      segments.push({ type: 'text', data: { text: ' ' } });
    }
    if (text) {
      segments.push({ type: 'text', data: { text } });
    }
    for (const img of images || []) {
      if (Buffer.isBuffer(img?.buf)) {
        segments.push({ type: 'image', data: { file: `base64://${img.buf.toString('base64')}` } });
      } else if (img?.filePath && fs.existsSync(img.filePath)) {
        segments.push({ type: 'image', data: { file: `base64://${fs.readFileSync(img.filePath).toString('base64')}` } });
      } else if (img?.remoteUrl) {
        segments.push({ type: 'image', data: { file: img.remoteUrl } });
      }
    }
    qqDiag('QQ_FORWARD',{agent:botKey,turnId:context.turnId,chunkIndex:context.chunkIndex,stage:'encoded',imageCount:segments.filter(s=>s.type==='image').length,count:segments.length});
    if (segments.length === 0) return null;
    return this.callApi(botKey, 'send_group_msg', {
      group_id: Number(groupId),
      message: segments,
    },15000,context);
  }

  stop() {
    this.stopped = true;
    for (const timer of this.forwardTimers.values()) clearTimeout(timer);
    this.forwardTimers.clear();
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('OneBotManager stopped'));
    }
    this.pendingCalls.clear();
    for (const entry of this.sockets.values()) {
      clearInterval(entry.heartbeat);
      clearInterval(entry.accountTimer);
      try { entry.close(); } catch {}
    }
    this.sockets.clear();
  }
}
