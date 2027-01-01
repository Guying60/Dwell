import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { logger, diagnostic } from './logger.mjs';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CACHED_METADATA = 200;
const VALID_MEDIA_ID = /^[a-zA-Z0-9_-]+\.(png|jpg|gif|webp)$/;

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

const EXT_TO_MIME = Object.fromEntries(Object.entries(MIME_TO_EXT).map(([m, e]) => [e, m]));

/**
 * Detects real image MIME type from magic bytes so uploads never fail strict type checks.
 */
export function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

async function readResponseWithLimit(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel();
    throw new Error('图片超过 10MB 限制');
  }
  if (!res.body) return Buffer.alloc(0);

  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('图片超过 10MB 限制');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

export class MediaStore {
  constructor(mediaDir) {
    this.dir = mediaDir;
    this._meta = new Map();
  }

  saveBuffer(buf, origName = 'image', context = {}) {
    const rejectMedia = (reasonCode,message) => { logger.warn('media',diagnostic('MEDIA_STORE',{...context,result:'rejected',reasonCode})); throw new Error(message); };
    if (!Buffer.isBuffer(buf) || buf.length === 0) rejectMedia('EMPTY_IMAGE','图片内容为空');
    if (buf.length > MAX_IMAGE_BYTES) rejectMedia('IMAGE_LIMIT','图片超过 10MB 限制');
    const mime = detectImageMime(buf);
    if (!mime) rejectMedia('INVALID_MIME','仅支持 PNG / JPG / GIF / WebP 图片');

    const ext = MIME_TO_EXT[mime];
    const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
    const id = `${hash}${ext}`;
    fs.mkdirSync(this.dir, { recursive: true });
    const filePath = path.join(this.dir, id);

    const alreadyStored = fs.existsSync(filePath);
    if (alreadyStored) {
      const now = new Date();
      try { fs.utimesSync(filePath, now, now); } catch {}
    } else {
      fs.writeFileSync(filePath, buf);
      // Media is content-addressed durable history, not an evictable cache.
    }

    const base = path
      .basename(String(origName || 'image'), path.extname(String(origName || '')))
      .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, '_')
      .slice(0, 32) || 'image';

    const item = {
      id,
      url: `/api/media/${id}`,
      mime,
      filename: `${base}${ext}`,
      size: buf.length,
    };
    this._meta.delete(id);
    this._meta.set(id, item);
    while (this._meta.size > MAX_CACHED_METADATA) this._meta.delete(this._meta.keys().next().value);
    logger.debug('media',diagnostic('MEDIA_STORE',{...context,result:alreadyStored?'deduplicated':'stored',bytes:buf.length}));
    return item;
  }

  saveDataUrl(dataUrl, origName = 'image') {
    const m = /^data:([^;,]+)(?:;[^,]*)?;base64,(.+)$/i.exec(String(dataUrl || '').trim());
    if (!m) throw new Error('无效的图片 Base64 数据');
    const b64 = m[2].replace(/\s+/g, '');
    if (Math.floor((b64.length * 3) / 4) > MAX_IMAGE_BYTES + 4) {
      throw new Error('图片超过 10MB 限制');
    }
    return this.saveBuffer(Buffer.from(b64, 'base64'), origName);
  }

  async saveFromUrl(remoteUrl, { headers = {}, timeoutMs = 15000, redirect = 'follow', diagnosticContext = {} } = {}) {
    const startedAt=Date.now();
    logger.debug('media',diagnostic('MEDIA_FETCH',{...diagnosticContext,stage:'started',timeoutMs}));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(remoteUrl, { headers, signal: controller.signal, redirect });
      logger.debug('media',diagnostic('MEDIA_FETCH',{...diagnosticContext,stage:'response',statusCode:res.status,elapsedMs:Date.now()-startedAt}));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await readResponseWithLimit(res, MAX_IMAGE_BYTES);
      let urlName = 'image';
      try {
        urlName = path.basename(new URL(remoteUrl).pathname) || 'image';
      } catch {}
      const stored=this.saveBuffer(buf,urlName,diagnosticContext);
      logger.debug('media',diagnostic('MEDIA_FETCH',{...diagnosticContext,result:'stored',bytes:buf.length,elapsedMs:Date.now()-startedAt}));
      return stored;
    } catch (err) {
      logger.warn('media',diagnostic('MEDIA_FETCH',{...diagnosticContext,result:'error',reasonCode:err?.name==='AbortError'?'TIMEOUT':'FETCH_OR_VALIDATION_FAILED',elapsedMs:Date.now()-startedAt}));
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  saveLocalFile(srcPath, origName) {
    const stat = fs.statSync(srcPath);
    if (stat.size > MAX_IMAGE_BYTES) throw new Error('图片超过 10MB 限制');
    return this.saveBuffer(fs.readFileSync(srcPath), origName || path.basename(srcPath));
  }

  _filePathFor(id) {
    if (typeof id !== 'string' || !VALID_MEDIA_ID.test(id)) return null;
    return path.join(this.dir, id);
  }

  _buildRecord(id, filePath, buf) {
    const mime = EXT_TO_MIME[path.extname(id).toLowerCase()] || 'application/octet-stream';
    const meta = this._meta.get(id);
    let cachedDataUrl = null;
    return {
      id,
      filePath,
      buf,
      mime,
      filename: meta?.filename || id,
      get dataUrl() {
        cachedDataUrl ??= `data:${mime};base64,${buf.toString('base64')}`;
        return cachedDataUrl;
      },
    };
  }

  resolveFile(id) {
    const filePath = this._filePathFor(id);
    if (!filePath) return null;
    let buf;
    try {
      buf = fs.readFileSync(filePath);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    return this._buildRecord(id, filePath, buf);
  }

  async resolveFileAsync(id) {
    const filePath = this._filePathFor(id);
    if (!filePath) return null;
    let buf;
    try {
      buf = await fs.promises.readFile(filePath);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    return this._buildRecord(id, filePath, buf);
  }
}
