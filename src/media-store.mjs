import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_STORED_FILES = 200;

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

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

export class MediaStore {
  constructor(mediaDir) {
    this.dir = mediaDir;
    this._meta = new Map();
  }

  _ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _prune() {
    try {
      const files = fs
        .readdirSync(this.dir)
        .map((name) => {
          const full = path.join(this.dir, name);
          return { name, full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => a.mtime - b.mtime);
      for (const old of files.slice(0, Math.max(0, files.length - MAX_STORED_FILES))) {
        fs.unlinkSync(old.full);
        this._meta.delete(old.name);
      }
    } catch {}
  }

  saveBuffer(buf, origName = 'image') {
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw new Error('图片内容为空');
    if (buf.length > MAX_IMAGE_BYTES) throw new Error('图片超过 10MB 限制');
    const mime = detectImageMime(buf);
    if (!mime) throw new Error('仅支持 PNG / JPG / GIF / WebP 图片');
    const ext = MIME_TO_EXT[mime];
    const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
    const id = `${Date.now().toString(36)}_${hash}${ext}`;
    this._ensureDir();
    const filePath = path.join(this.dir, id);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, buf);
      this._prune();
    }
    const base = path.basename(String(origName || 'image'), path.extname(String(origName || '')))
      .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, '_')
      .slice(0, 32) || 'image';
    const item = {
      id,
      url: `/api/media/${id}`,
      mime,
      filename: `${base}${ext}`,
      size: buf.length,
    };
    this._meta.set(id, item);
    return item;
  }

  saveDataUrl(dataUrl, origName = 'image') {
    const m = /^data:([^;]+);base64,(.+)$/i.exec(String(dataUrl || '').trim());
    if (!m) throw new Error('无效的图片 Base64 数据');
    return this.saveBuffer(Buffer.from(m[2], 'base64'), origName);
  }

  async saveFromUrl(remoteUrl, { headers = {}, timeoutMs = 15000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(remoteUrl, { headers, signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const urlName = (() => {
        try { return path.basename(new URL(remoteUrl).pathname) || 'image'; } catch { return 'image'; }
      })();
      return this.saveBuffer(buf, urlName);
    } finally {
      clearTimeout(timer);
    }
  }

  saveLocalFile(srcPath, origName) {
    const buf = fs.readFileSync(srcPath);
    return this.saveBuffer(buf, origName || path.basename(srcPath));
  }

  resolveFile(id) {
    if (!id || !/^[a-zA-Z0-9_.-]+$/.test(id)) return null;
    const filePath = path.join(this.dir, id);
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    const mime = detectImageMime(buf) || 'application/octet-stream';
    const meta = this._meta.get(id);
    return {
      id,
      filePath,
      buf,
      mime,
      filename: meta?.filename || id,
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
    };
  }
}
