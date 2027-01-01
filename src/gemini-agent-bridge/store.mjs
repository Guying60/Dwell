import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const UPLOAD_TTL_MS = 15 * 60 * 1000;
const MAX_UPLOADS = 40;
const MAX_ATTACHMENTS = 120;

const BLOCKED_EXTS = new Set([
  '.exe', '.msi', '.dll', '.bat', '.cmd', '.com', '.scr', '.ps1', '.vbs',
  '.sh', '.bash', '.zsh', '.dmg', '.pkg', '.app', '.jar', '.apk', '.so', '.dylib',
]);

const IMAGE_MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

const SAFE_ATTACHMENT_ID = /^att_[a-f0-9]{16}$/;

export function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

export function isExecutableBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return false;
  if (buf[0] === 0x4d && buf[1] === 0x5a) return true; // PE/MZ
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true; // ELF
  if (buf.length >= 4) {
    const u32 = buf.readUInt32BE(0);
    if (u32 === 0xfeedface || u32 === 0xfeedfacf || u32 === 0xcafebabe || u32 === 0xcefaedfe || u32 === 0xcffaedfe) {
      return true; // Mach-O
    }
  }
  if (buf[0] === 0x23 && buf[1] === 0x21) return true; // #! script
  return false;
}

export function sanitizeFilename(rawName, fallbackExt = '') {
  const raw = path.basename(String(rawName || 'file')).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').trim();
  const cleaned = raw.replace(/^\.+/, '') || 'file';
  const ext = path.extname(cleaned).toLowerCase();
  const base = path.basename(cleaned, ext).slice(0, 48) || 'file';
  const finalExt = ext && ext.length <= 12 ? ext : fallbackExt;
  return `${base}${finalExt}`;
}

function badFileError(msg) {
  return Object.assign(new Error(msg), { statusCode: 400 });
}

export function assertSafeFile(buf, filename, mimeType = '') {
  if (!Buffer.isBuffer(buf) || buf.length === 0) throw badFileError('文件内容为空');
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (BLOCKED_EXTS.has(ext)) throw badFileError(`禁止上传或保存可执行文件 (${ext})`);
  if (/application\/x-(?:msdownload|dosexec|sh|executable|mach-binary)/i.test(String(mimeType || ''))) {
    throw badFileError('禁止可执行文件 MIME 类型');
  }
  if (isExecutableBuffer(buf)) throw badFileError('检测到可执行文件头，已拒绝');
}

/**
 * In-memory upload store for `/v1/uploads` -> `file_ids` transfers to the browser extension.
 */
export class BridgeUploadStore {
  constructor({ maxBytes = MAX_UPLOAD_BYTES, ttlMs = UPLOAD_TTL_MS } = {}) {
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this._items = new Map();
  }

  _prune(now = Date.now()) {
    for (const [id, item] of this._items) {
      if (now - item.createdAt > this.ttlMs) this._items.delete(id);
    }
    while (this._items.size > MAX_UPLOADS) {
      const oldest = this._items.keys().next().value;
      if (!oldest) break;
      this._items.delete(oldest);
    }
  }

  save(buf, filename = 'upload.bin', mimeType = 'application/octet-stream') {
    this._prune();
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw new Error('上传文件为空');
    if (buf.length > this.maxBytes) throw new Error(`上传文件超过上限 (${Math.round(this.maxBytes / 1024 / 1024)}MB)`);
    assertSafeFile(buf, filename, mimeType);

    const detectedImg = detectImageMime(buf);
    const finalMime = detectedImg || String(mimeType || 'application/octet-stream').trim() || 'application/octet-stream';
    const fallbackExt = detectedImg ? IMAGE_MIME_TO_EXT[detectedImg] || '' : '';
    const safeName = sanitizeFilename(filename, fallbackExt);
    const id = `upl_${crypto.randomBytes(8).toString('hex')}`;
    const record = {
      id,
      filename: safeName,
      mimeType: finalMime,
      size: buf.length,
      base64: buf.toString('base64'),
      createdAt: Date.now(),
    };
    this._items.set(id, record);
    return {
      upload_id: id,
      id,
      filename: safeName,
      mimeType: finalMime,
      size: buf.length,
    };
  }

  resolveMany(ids) {
    this._prune();
    const out = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const rec = this._items.get(String(id || ''));
      if (!rec) continue;
      out.push({
        id: rec.id,
        filename: rec.filename,
        mimeType: rec.mimeType,
        size: rec.size,
        base64: rec.base64,
      });
    }
    return out;
  }
}

/**
 * Disk-backed store for reply images/files returned from the Gemini Agent page.
 */
export class BridgeAttachmentStore {
  constructor(outputDir, { maxBytes = MAX_ATTACHMENT_BYTES } = {}) {
    this.dir = path.resolve(outputDir);
    this.maxBytes = maxBytes;
    this._index = new Map();
  }

  _prune() {
    while (this._index.size > MAX_ATTACHMENTS) {
      const oldest = this._index.keys().next().value;
      if (!oldest) break;
      const meta = this._index.get(oldest);
      this._index.delete(oldest);
      if (meta?.path) {
        try { fs.unlinkSync(meta.path); } catch {}
      }
    }
  }

  saveBase64({ base64, filename = 'image.png', mimeType = 'image/png', kind = 'image' }) {
    const rawB64 = String(base64 || '').replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, '');
    if (!rawB64) throw new Error('附件内容为空');
    if (Math.floor((rawB64.length * 3) / 4) > this.maxBytes + 8) {
      throw new Error('附件体积超过上限');
    }
    const buf = Buffer.from(rawB64, 'base64');
    if (buf.length === 0 || buf.length > this.maxBytes) throw new Error('附件体积异常');
    assertSafeFile(buf, filename, mimeType);

    const detectedImg = detectImageMime(buf);
    const finalMime = detectedImg || String(mimeType || 'application/octet-stream').trim();
    const fallbackExt = detectedImg ? IMAGE_MIME_TO_EXT[detectedImg] || '.png' : '';
    const safeName = sanitizeFilename(filename, fallbackExt);
    const id = `att_${crypto.randomBytes(8).toString('hex')}`;
    const storedName = `${id}__${safeName}`;
    fs.mkdirSync(this.dir, { recursive: true });
    const fullPath = path.resolve(this.dir, storedName);
    if (!fullPath.startsWith(this.dir + path.sep)) {
      throw new Error('非法附件路径');
    }
    fs.writeFileSync(fullPath, buf);

    const meta = {
      id,
      filename: safeName,
      mimeType: finalMime,
      size: buf.length,
      kind: detectedImg ? 'image' : kind || 'file',
      stored: true,
      path: fullPath,
      downloadPath: `/attachments/${id}/${encodeURIComponent(safeName)}`,
      createdAt: Date.now(),
    };
    this._index.set(id, meta);
    this._prune();
    return meta;
  }

  resolve(id, requestedFilename = '') {
    if (!SAFE_ATTACHMENT_ID.test(String(id || ''))) return null;
    const meta = this._index.get(id);
    if (!meta) return null;
    if (requestedFilename && requestedFilename !== meta.filename) return null;
    const resolved = path.resolve(meta.path);
    if (!resolved.startsWith(this.dir + path.sep)) return null;
    if (!fs.existsSync(resolved)) return null;
    return meta;
  }
}
