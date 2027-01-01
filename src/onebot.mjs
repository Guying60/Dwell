import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { logger } from './logger.mjs';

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
        const imgUrl = seg.data?.url || (typeof seg.data?.file === 'string' && /^https?:\/\//i.test(seg.data.file) ? seg.data.file : '');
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
    for (const match of raw.matchAll(/\[CQ:image,[^\]]*url=([^,\]]+)[^\]]*\]/g)) {
      images.push(match[1].replace(/&amp;/g, '&').trim());
    }
    text = raw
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
      .replace(/\[CQ:[^\]]+\]/g, '')
      .replace(/&#91;/g, '[')
      .replace(/&#93;/g, ']')
      .replace(/&#44;/g, ',')
      .replace(/&amp;/g, '&')
      .trim();
  }

  return { text, atTargets, hasMedia, images };
}

/**
 * Manages OneBot v11 WebSocket links for named bot accounts (muse, gemini).
 * Supports both Reverse WS (NapCat connects to us) and Forward WS (we connect to NapCat).
 */
export class OneBotManager extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.sockets = new Map(); // botKey -> { send(str), close(), mode, selfId, connectedAt }
    this.pendingCalls = new Map(); // echo -> { resolve, reject, timer }
    this.forwardTimers = new Map();
    this.stopped = false;
  }

  startForwardClients() {
    if (this.config.qq.napcat_mode !== 'forward_ws') return;
    const urls = this.config.qq.forward_ws_urls || {};
    for (const botKey of Object.keys(this.config.agents)) {
      const url = urls[botKey];
      if (url) {
        this._connectForward(botKey, url);
      }
    }
  }

  _connectForward(botKey, baseUrl) {
    if (this.stopped) return;
    let url = baseUrl;
    const token = this.config.qq.onebot_access_token;
    if (token && !url.includes('access_token=')) {
      url += (url.includes('?') ? '&' : '?') + `access_token=${encodeURIComponent(token)}`;
    }

    const ws = new WebSocket(url);
    ws.addEventListener('open', () => {
      this._registerSocket(botKey, {
        mode: 'forward_ws',
        selfId: this.config.agents[botKey]?.qq || null,
        connectedAt: Date.now(),
        send: (str) => ws.send(str),
        close: () => ws.close(),
      });
    });

    ws.addEventListener('message', (evt) => {
      this._handleRawMessage(botKey, String(evt.data));
    });

    ws.addEventListener('close', () => {
      this._unregisterSocket(botKey);
      if (!this.stopped) {
        const t = setTimeout(() => this._connectForward(botKey, baseUrl), 5000);
        this.forwardTimers.set(botKey, t);
      }
    });

    ws.addEventListener('error', () => {
      // Close handler will trigger reconnect
    });
  }

  attachReverseSocket(botKey, conn, selfIdHeader) {
    const existing = this.sockets.get(botKey);
    if (existing) {
      try {
        existing.close();
      } catch {
        // Ignore
      }
    }

    const selfId = selfIdHeader ? Number(selfIdHeader) : this.config.agents[botKey]?.qq || null;
    this._registerSocket(botKey, {
      mode: 'reverse_ws',
      selfId,
      connectedAt: Date.now(),
      send: (str) => conn.send(str),
      close: () => conn.close(),
    });

    conn.on('message', (raw) => {
      if (typeof raw === 'string') {
        this._handleRawMessage(botKey, raw);
      }
    });

    conn.on('close', () => {
      // Only unregister if this is still the active connection
      const cur = this.sockets.get(botKey);
      if (cur && cur._conn === conn) {
        this._unregisterSocket(botKey);
      }
    });

    // Save ref for identity check
    const entry = this.sockets.get(botKey);
    if (entry) entry._conn = conn;
  }

  _registerSocket(botKey, entry) {
    this.sockets.set(botKey, entry);
    logger.info('onebot', `NapCat (${botKey}) 已连接`, `${entry.mode} selfId=${entry.selfId ?? '-'}`);
    this.emit('status_change', this.getStatus());
  }

  _unregisterSocket(botKey) {
    if (this.sockets.delete(botKey)) {
      logger.warn('onebot', `NapCat (${botKey}) 连接已断开`);
      this.emit('status_change', this.getStatus());
    }
  }

  _handleRawMessage(botKey, raw) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }

    // Track self_id if reported by NapCat
    if (data.self_id) {
      const entry = this.sockets.get(botKey);
      if (entry && !entry.selfId) {
        entry.selfId = Number(data.self_id);
      }
    }

    // API call response
    if (data.echo && this.pendingCalls.has(data.echo)) {
      const pending = this.pendingCalls.get(data.echo);
      clearTimeout(pending.timer);
      this.pendingCalls.delete(data.echo);
      if (data.status === 'ok' || data.retcode === 0) {
        pending.resolve(data.data ?? data);
      } else {
        const msg = `OneBot error (${data.retcode}): ${data.message || data.wording || 'unknown'}`;
        logger.error('onebot', `API 调用失败 (${botKey})`, msg);
        pending.reject(new Error(msg));
      }
      return;
    }

    // Group message event
    if (data.post_type === 'message' && data.message_type === 'group') {
      const parsed = parseOneBotMessage(data);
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
        connected: Boolean(entry),
        mode: entry?.mode || this.config.qq.napcat_mode,
        selfId: entry?.selfId || this.config.agents[botKey]?.qq || null,
        connectedAt: entry?.connectedAt || null,
      };
    }
    return out;
  }

  callApi(botKey, action, params = {}, timeoutMs = 15000) {
    const entry = this.sockets.get(botKey);
    if (!entry) {
      return Promise.reject(new Error(`NapCat (${botKey}) 未连接`));
    }
    const echo = `${botKey}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(echo);
        reject(new Error(`OneBot API timeout: ${action} (${botKey})`));
      }, timeoutMs);
      this.pendingCalls.set(echo, { resolve, reject, timer });
      entry.send(JSON.stringify({ action, params, echo }));
    });
  }

  async sendGroupMessage(botKey, groupId, text, atQq = null, images = []) {
    const segments = [];
    if (atQq) {
      segments.push({ type: 'at', data: { qq: String(atQq) } });
      segments.push({ type: 'text', data: { text: ' ' } });
    }
    if (text) {
      segments.push({ type: 'text', data: { text } });
    }
    for (const img of images || []) {
      if (img?.filePath && fs.existsSync(img.filePath)) {
        const b64 = fs.readFileSync(img.filePath).toString('base64');
        segments.push({ type: 'image', data: { file: `base64://${b64}` } });
      } else if (img?.remoteUrl) {
        segments.push({ type: 'image', data: { file: img.remoteUrl } });
      }
    }
    if (segments.length === 0) return null;
    return this.callApi(botKey, 'send_group_msg', {
      group_id: Number(groupId),
      message: segments,
    });
  }

  stop() {
    this.stopped = true;
    for (const t of this.forwardTimers.values()) clearTimeout(t);
    this.forwardTimers.clear();
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('OneBotManager stopped'));
    }
    this.pendingCalls.clear();
    for (const entry of this.sockets.values()) {
      try {
        entry.close();
      } catch {
        // Ignore
      }
    }
    this.sockets.clear();
  }
}
