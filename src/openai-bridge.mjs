import fs from 'node:fs';
import { logger } from './logger.mjs';

/**
 * Standard OpenAI-compatible HTTP client for local bridges with dual-protocol image support:
 * - Meta Muse (duclm1x1/Muse-Chat-MCP) / standard OpenAI bridges: multimodal `image_url`
 * - Gemini Web (JefferyWanJian/gemini-web-bridge): `/v1/uploads` + `file_ids` + `attachments` extraction
 */
export class OpenAIBridgeClient {
  constructor(agentKey, agentConfig, { mediaStore = null } = {}) {
    this.agentKey = agentKey;
    this.config = agentConfig;
    this.mediaStore = mediaStore;
    this._queue = Promise.resolve();
    this._busy = false;
    this._lastHealth = { ok: false, checkedAt: 0, detail: '尚未检测' };
  }

  get isBusy() {
    return this._busy;
  }

  get lastHealth() {
    return this._lastHealth;
  }

  /**
   * Serializes calls per agent so browser-backed bridges never get concurrent tab collisions.
   */
  sendTurn(promptText, images = []) {
    const task = this._queue.then(() => this._doChatCompletion(promptText, images));
    this._queue = task.catch(() => {});
    return task;
  }

  async sendPrompt(promptText) {
    const res = await this.sendTurn(promptText, []);
    return res.text;
  }

  _authHeaders() {
    const headers = {};
    if (this.config.api_key) headers['Authorization'] = `Bearer ${this.config.api_key}`;
    return headers;
  }

  _resolveImages(images) {
    if (!Array.isArray(images) || images.length === 0) return [];
    const out = [];
    for (const item of images.slice(0, 4)) {
      if (item?.buf && item?.dataUrl) {
        out.push(item);
      } else if (item?.id && this.mediaStore) {
        const resolved = this.mediaStore.resolveFile(item.id);
        if (resolved) out.push(resolved);
      }
    }
    return out;
  }

  async _uploadViaV1Uploads(baseUrl, resolvedImages, signal) {
    const ids = [];
    for (const img of resolvedImages) {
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
      if (res.status === 404 || res.status === 405) return null; // Bridge does not use /v1/uploads; fallback to image_url
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`图片上传失败 HTTP ${res.status}: ${txt.slice(0, 160)}`);
      }
      const meta = await res.json();
      const id = meta.upload_id || meta.id;
      if (id) ids.push(id);
    }
    return ids;
  }

  async _extractReplyImages(data, replyText, baseUrl) {
    if (!this.mediaStore) return [];
    const out = [];
    const authHeaders = this._authHeaders();
    const origin = (() => { try { return new URL(baseUrl).origin; } catch { return ''; } })();

    // 1. gemini-web-bridge structured attachments
    const attachments = [
      ...(Array.isArray(data?.choices?.[0]?.message?.attachments) ? data.choices[0].message.attachments : []),
      ...(Array.isArray(data?.attachments) ? data.attachments : []),
    ];
    for (const att of attachments) {
      if (out.length >= 4) break;
      const isImg = att?.kind === 'image' || String(att?.mimeType || '').startsWith('image/');
      if (!isImg) continue;
      try {
        if (att.path && fs.existsSync(att.path)) {
          out.push(this.mediaStore.saveLocalFile(att.path, att.filename));
          continue;
        }
        const dl = att.downloadUrl || att.localUrl || (att.downloadPath && origin ? `${origin}${att.downloadPath}` : '');
        if (dl) out.push(await this.mediaStore.saveFromUrl(dl, { headers: authHeaders }));
      } catch (err) {
        logger.warn('bridge', `[${this.agentKey}] 回传图片提取失败: ${err.message}`);
      }
    }

    // 2. Markdown image links in reply text (e.g. Muse-Chat-MCP or other bridges)
    for (const m of String(replyText || '').matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g)) {
      if (out.length >= 4) break;
      try {
        out.push(await this.mediaStore.saveFromUrl(m[1], { headers: authHeaders }));
      } catch {}
    }

    return out;
  }

  async _doChatCompletion(promptText, images = []) {
    this._busy = true;
    const t0 = Date.now();
    const baseUrl = String(this.config.openai_base_url || '').replace(/\/+$/, '');
    const url = `${baseUrl}/chat/completions`;
    const timeoutMs = Number(this.config.timeout_ms || 240000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const resolvedImages = this._resolveImages(images);
    logger.debug('bridge', `[${this.agentKey}] 发送请求`, `${url} (${promptText.length} chars, ${resolvedImages.length} imgs)`);

    try {
      const headers = {
        'Content-Type': 'application/json',
        ...this._authHeaders(),
      };

      let userContent = promptText;
      let fileIds = null;

      if (resolvedImages.length > 0) {
        const preferV1Uploads = this.config.upload_mode === 'v1_uploads' || (!this.config.upload_mode && this.agentKey === 'gemini');
        if (preferV1Uploads) {
          fileIds = await this._uploadViaV1Uploads(baseUrl, resolvedImages, controller.signal);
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
      if (fileIds?.length) body.file_ids = fileIds;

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
          } else if (!hasNonAscii) {
            headers[k] = strVal;
          } else {
            headers[k] = encodeURIComponent(strVal);
          }
        }
      }

      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} from ${url}: ${errText.slice(0, 300)}`);
      }

      const data = await res.json();
      const content = extractReplyText(data);
      const replyImages = await this._extractReplyImages(data, content, baseUrl);
      this._lastHealth = { ok: true, checkedAt: Date.now(), detail: '正常响应' };
      logger.info(
        'bridge',
        `[${this.agentKey}] 回复完成 (${Date.now() - t0}ms, ${content.length} 字${replyImages.length ? `, ${replyImages.length} 图` : ''})`,
      );
      return { text: content, images: replyImages };
    } catch (err) {
      const msg = err?.name === 'AbortError' ? `请求超时 (${Math.round(timeoutMs / 1000)}s)` : err?.message || String(err);
      this._lastHealth = { ok: false, checkedAt: Date.now(), detail: msg };
      logger.error('bridge', `[${this.agentKey}] 调用失败 (${Date.now() - t0}ms)`, msg);
      throw new Error(`[${this.agentKey}] ${msg}`);
    } finally {
      clearTimeout(timer);
      this._busy = false;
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
    const baseUrl = String(this.config.openai_base_url || '').replace(/\/+$/, '');
    if (!baseUrl) {
      this._lastHealth = { ok: false, checkedAt: Date.now(), detail: '未配置 openai_base_url' };
      return this._lastHealth;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const headers = this._authHeaders();
      const res = await fetch(`${baseUrl}/models`, { headers, signal: controller.signal });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
        let detail = models.length > 0 ? `在线 (${models.slice(0, 3).join(', ')})` : '在线';
        let extensionConnected = null;

        // Probe gemini-web-bridge extension link status or Muse login status when applicable
        let museLoggedIn = null;
        if (this.agentKey === 'gemini' || this.config.upload_mode === 'v1_uploads') {
          try {
            const stRes = await fetch(`${baseUrl}/bridge/status`, { headers, signal: controller.signal });
            if (stRes.ok) {
              const st = await stRes.json().catch(() => null);
              const conn = st?.extension?.connected ?? st?.extensionConnected ?? st?.connected;
              if (typeof conn === 'boolean') {
                extensionConnected = conn;
                detail = conn ? '在线 · Chrome/Edge 扩展已连' : '服务在线 · 等待浏览器扩展连入';
              }
            }
          } catch {}
        } else if (this.agentKey === 'muse') {
          try {
            const origin = new URL(baseUrl).origin;
            const stRes = await fetch(`${origin}/health`, { headers, signal: controller.signal });
            if (stRes.ok) {
              const st = await stRes.json().catch(() => null);
              if (st?.browserRunning === true && typeof st.loggedIn === 'boolean') {
                museLoggedIn = st.loggedIn;
                detail = st.loggedIn ? '在线 · Muse 已登录' : '服务在线 · Muse 尚未登录';
              }
            }
          } catch {}
        }

        this._lastHealth = { ok: true, checkedAt: Date.now(), detail, extensionConnected, museLoggedIn };
      } else {
        this._lastHealth = { ok: false, checkedAt: Date.now(), detail: `HTTP ${res.status}` };
      }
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

  async fetchLatestAssistantMessage() {
    const poll = this.config.proactive_poll;
    if (!poll?.enabled || !poll.endpoint) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(poll.endpoint, { headers: this._authHeaders(), signal: controller.signal });
      if (!res.ok) return null;
      const data = await res.json();
      const list = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : [];
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const item = list[i];
        const role = String(item?.role || item?.sender || '').toLowerCase();
        if (role === 'assistant' || role === 'model' || role === 'muse') {
          const text = String(item?.content ?? item?.text ?? '').trim();
          if (text) return text;
        }
      }
      return null;
    } catch {
      return null;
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
  if (typeof choice?.text === 'string') return choice.text.trim();
  if (typeof data.reply === 'string') return data.reply.trim();
  return '';
}
