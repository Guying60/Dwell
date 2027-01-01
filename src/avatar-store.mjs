import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomicSync } from './config-store.mjs';
import { logger, diagnostic, diagnosticError } from './logger.mjs';
import { detectImageMime } from './media-store.mjs';

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const MAX_QQ_CACHE_FILES = 60;
const NEGATIVE_CACHE_MS = 60 * 1000;
const VALID_MODES = new Set(['qq', 'custom', 'default']);
const VALID_FILE_NAME = /^[a-zA-Z0-9_-]+\.(png|jpg|gif|webp)$/;

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

const EXT_TO_MIME = Object.fromEntries(Object.entries(MIME_TO_EXT).map(([m, e]) => [e, m]));

export const EXAMPLE_QQ_BY_ROLE = {
  owner: 100000001,
  muse: 200000001,
  gemini: 200000002,
};

const DEFAULT_QQ_AVATAR_URLS = [
  (uin) => `https://q1.qlogo.cn/g?b=qq&nk=${uin}&s=640`,
  (uin) => `https://q.qlogo.cn/headimg_dl?dst_uin=${uin}&spec=640&img_type=jpg`,
];

export function isValidQqNumber(qq, role = null) {
  const n = Number(qq);
  if (!Number.isInteger(n) || n < 10000 || n > 9999999999999) return false;
  if (role && EXAMPLE_QQ_BY_ROLE[role] && n === EXAMPLE_QQ_BY_ROLE[role]) return false;
  return true;
}

async function readResponseWithLimit(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel();
    throw new Error('头像图片超过 5MB 限制');
  }
  if (!res.body) return Buffer.alloc(0);

  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error('头像图片超过 5MB 限制');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function makeEtag(prefix, buf) {
  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
  return `W/"${prefix}-${hash}"`;
}

/**
 * Owns member avatar preferences, persistent custom avatar uploads, and cached QQ avatar fetching.
 * Stored separately from MediaStore so chat image pruning never deletes user avatars.
 */
export class AvatarStore {
  constructor(
    baseDir = null,
    {
      fetchImpl = fetch,
      qqAvatarUrls = DEFAULT_QQ_AVATAR_URLS,
      qqCacheTtlMs = 6 * 3600 * 1000,
      qqTimeoutMs = 8000,
    } = {},
  ) {
    this.baseDir = baseDir;
    this.manifestPath = baseDir ? path.join(baseDir, 'avatars.json') : null;
    this.customDir = baseDir ? path.join(baseDir, 'custom') : null;
    this.qqCacheDir = baseDir ? path.join(baseDir, 'qq-cache') : null;
    this._fetch = fetchImpl;
    this._qqAvatarUrls = qqAvatarUrls;
    this._qqCacheTtlMs = qqCacheTtlMs;
    this._qqTimeoutMs = qqTimeoutMs;

    this._prefs = this._loadManifest();
    this._memCustom = new Map(); // filename -> { buf, mime, etag }
    this._qqMemCache = new Map(); // uinStr -> { buf, mime, etag, fetchedAt, failedAt }
    this._inflightQq = new Map(); // uinStr -> Promise<record | null>
  }

  _loadManifest() {
    if (!this.manifestPath || !fs.existsSync(this.manifestPath)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'));
      if (!raw || typeof raw !== 'object') return {};
      const clean = {};
      for (const [role, entry] of Object.entries(raw)) {
        if (!entry || typeof entry !== 'object') continue;
        const mode = VALID_MODES.has(entry.mode) ? entry.mode : 'qq';
        const file = typeof entry.file === 'string' && VALID_FILE_NAME.test(entry.file) ? entry.file : null;
        const updatedAt = Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0;
        clean[role] = { mode, file, updatedAt };
      }
      return clean;
    } catch (err) {
      logger.warn('avatar', diagnostic('AVATAR_CACHE', { stage: 'load', result: 'failed', errorCode: diagnosticError(err) }));
      return {};
    }
  }

  _saveManifest() {
    if (!this.manifestPath) return;
    writeJsonAtomicSync(this.manifestPath, this._prefs);
  }

  getRolePref(role) {
    const entry = this._prefs[role];
    if (!entry) return { mode: 'qq', file: null, updatedAt: 0 };
    return {
      mode: VALID_MODES.has(entry.mode) ? entry.mode : 'qq',
      file: entry.file || null,
      updatedAt: entry.updatedAt || 0,
    };
  }

  _hasCustomFile(file) {
    if (!file || !VALID_FILE_NAME.test(file)) return false;
    if (this._memCustom.has(file)) return true;
    if (this.customDir) return fs.existsSync(path.join(this.customDir, file));
    return false;
  }

  _readCustomFile(file) {
    if (!file || !VALID_FILE_NAME.test(file)) return null;
    const cached = this._memCustom.get(file);
    if (cached) return cached;
    if (!this.customDir) return null;
    const full = path.join(this.customDir, file);
    let buf;
    try {
      buf = fs.readFileSync(full);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    const mime = detectImageMime(buf) || EXT_TO_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const record = { buf, mime, etag: makeEtag('custom', buf), cacheControl: 'public, max-age=31536000, immutable' };
    this._memCustom.set(file, record);
    return record;
  }

  _deleteCustomFile(file) {
    if (!file || !VALID_FILE_NAME.test(file)) return;
    this._memCustom.delete(file);
    if (!this.customDir) return;
    try {
      fs.unlinkSync(path.join(this.customDir, file));
    } catch {}
  }

  getRoleView(role, qq) {
    const pref = this.getRolePref(role);
    const validQq = isValidQqNumber(qq, role) ? Number(qq) : 0;
    const hasCustom = this._hasCustomFile(pref.file);
    let effectiveMode = pref.mode;
    if (effectiveMode === 'custom' && !hasCustom) {
      effectiveMode = 'qq';
    }

    let url = null;
    if (effectiveMode === 'custom') {
      url = `/api/avatar/${encodeURIComponent(role)}?v=${pref.updatedAt || 1}`;
    } else if (effectiveMode === 'qq' && validQq > 0) {
      url = `/api/avatar/${encodeURIComponent(role)}?v=qq-${validQq}-${pref.updatedAt || 0}`;
    }

    return {
      mode: effectiveMode,
      url,
      qq: validQq,
      hasCustom,
      updatedAt: pref.updatedAt,
    };
  }

  getStateForRoles(roles, qqByRole = {}) {
    const out = {};
    for (const role of roles) {
      out[role] = this.getRoleView(role, qqByRole[role]);
    }
    return out;
  }

  setCustomAvatar(role, dataUrlOrBuffer) {
    let buf;
    if (Buffer.isBuffer(dataUrlOrBuffer)) {
      buf = dataUrlOrBuffer;
    } else {
      const m = /^data:([^;,]+)(?:;[^,]*)?;base64,(.+)$/i.exec(String(dataUrlOrBuffer || '').trim());
      if (!m) throw new Error('无效的头像图片数据');
      const b64 = m[2].replace(/\s+/g, '');
      if (Math.floor((b64.length * 3) / 4) > MAX_AVATAR_BYTES + 4) {
        throw new Error('头像图片超过 5MB 限制');
      }
      buf = Buffer.from(b64, 'base64');
    }

    if (!Buffer.isBuffer(buf) || buf.length === 0) throw new Error('头像图片内容为空');
    if (buf.length > MAX_AVATAR_BYTES) throw new Error('头像图片超过 5MB 限制');
    const mime = detectImageMime(buf);
    if (!mime) throw new Error('仅支持 PNG / JPG / GIF / WebP 头像图片');

    const ext = MIME_TO_EXT[mime];
    const safeRole = String(role || 'member').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'member';
    const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);
    const file = `${safeRole}_${hash}${ext}`;

    const prev = this.getRolePref(role);
    if (this.customDir) {
      fs.mkdirSync(this.customDir, { recursive: true });
      const filePath = path.join(this.customDir, file);
      const tmpPath = path.join(this.customDir, `.${file}.${process.pid}.${Date.now()}.tmp`);
      try {
        fs.writeFileSync(tmpPath, buf);
        fs.renameSync(tmpPath, filePath);
      } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw err;
      }
    }

    const record = { buf, mime, etag: makeEtag('custom', buf), cacheControl: 'public, max-age=31536000, immutable' };
    this._memCustom.set(file, record);
    if (prev.file && prev.file !== file) {
      this._deleteCustomFile(prev.file);
    }

    const updatedAt = Math.max(Date.now(), (prev.updatedAt || 0) + 1);
    this._prefs[role] = { mode: 'custom', file, updatedAt };
    this._saveManifest();
    return this.getRolePref(role);
  }

  setMode(role, mode, { qq = 0, refresh = false, clearCustom = false } = {}) {
    if (!VALID_MODES.has(mode)) {
      throw new Error(`不支持的头像模式: ${mode}`);
    }
    const prev = this.getRolePref(role);
    let file = prev.file;
    if (clearCustom && file) {
      this._deleteCustomFile(file);
      file = null;
    }
    if (mode === 'custom' && !this._hasCustomFile(file)) {
      throw new Error('尚未上传自定义头像');
    }
    if (refresh && isValidQqNumber(qq, role)) {
      this.invalidateQqCache(qq);
    }

    const updatedAt = Math.max(Date.now(), (prev.updatedAt || 0) + 1);
    this._prefs[role] = { mode, file, updatedAt };
    this._saveManifest();
    return this.getRolePref(role);
  }

  clearCustom(role) {
    return this.setMode(role, 'qq', { clearCustom: true });
  }

  invalidateQqCache(uin) {
    const key = String(Number(uin));
    this._qqMemCache.delete(key);
    if (!this.qqCacheDir) return;
    for (const ext of Object.values(MIME_TO_EXT)) {
      try {
        fs.unlinkSync(path.join(this.qqCacheDir, `${key}${ext}`));
      } catch {}
    }
  }

  _readQqDiskCache(uinStr) {
    if (!this.qqCacheDir) return null;
    for (const [mime, ext] of Object.entries(MIME_TO_EXT)) {
      const full = path.join(this.qqCacheDir, `${uinStr}${ext}`);
      try {
        const stat = fs.statSync(full);
        const buf = fs.readFileSync(full);
        const realMime = detectImageMime(buf) || mime;
        return {
          buf,
          mime: realMime,
          etag: makeEtag(`qq-${uinStr}`, buf),
          cacheControl: 'public, max-age=3600',
          fetchedAt: stat.mtimeMs,
        };
      } catch {}
    }
    return null;
  }

  _writeQqDiskCache(uinStr, buf, mime) {
    if (!this.qqCacheDir) return;
    const ext = MIME_TO_EXT[mime];
    if (!ext) return;
    try {
      fs.mkdirSync(this.qqCacheDir, { recursive: true });
      for (const otherExt of Object.values(MIME_TO_EXT)) {
        if (otherExt !== ext) {
          try { fs.unlinkSync(path.join(this.qqCacheDir, `${uinStr}${otherExt}`)); } catch {}
        }
      }
      const target = path.join(this.qqCacheDir, `${uinStr}${ext}`);
      const tmp = path.join(this.qqCacheDir, `.${uinStr}.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, target);
      this._pruneQqDiskCache();
    } catch (err) {
      logger.warn('avatar', diagnostic('AVATAR_CACHE', { stage: 'save', result: 'failed', errorCode: diagnosticError(err) }));
    }
  }

  _pruneQqDiskCache() {
    if (!this.qqCacheDir) return;
    let entries;
    try {
      entries = fs.readdirSync(this.qqCacheDir);
    } catch {
      return;
    }
    const files = [];
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      const full = path.join(this.qqCacheDir, name);
      try {
        files.push({ full, mtime: fs.statSync(full).mtimeMs });
      } catch {}
    }
    if (files.length <= MAX_QQ_CACHE_FILES) return;
    files.sort((a, b) => a.mtime - b.mtime);
    for (const old of files.slice(0, files.length - MAX_QQ_CACHE_FILES)) {
      try { fs.unlinkSync(old.full); } catch {}
    }
  }

  async _downloadQqAvatar(uinStr) {
    let lastErr = null;
    for (const buildUrl of this._qqAvatarUrls) {
      const url = buildUrl(uinStr);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this._qqTimeoutMs);
      try {
        const res = await this._fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          lastErr = new Error(`HTTP ${res.status}`);
          continue;
        }
        const buf = await readResponseWithLimit(res, MAX_AVATAR_BYTES);
        const mime = detectImageMime(buf);
        if (!mime) {
          lastErr = new Error('返回内容不是有效图片');
          continue;
        }
        return {
          buf,
          mime,
          etag: makeEtag(`qq-${uinStr}`, buf),
          cacheControl: 'public, max-age=3600',
          fetchedAt: Date.now(),
        };
      } catch (err) {
        lastErr = err;
      } finally {
        clearTimeout(timer);
      }
    }
    if (lastErr) {
      logger.warn('avatar', diagnostic('AVATAR_CACHE', { stage: 'fetch', result: 'failed', errorCode: diagnosticError(lastErr) }));
    }
    return null;
  }

  async fetchQqAvatar(uin, { forceRefresh = false } = {}) {
    if (!isValidQqNumber(uin)) return null;
    const uinStr = String(Number(uin));
    const now = Date.now();

    const mem = this._qqMemCache.get(uinStr);
    if (!forceRefresh && mem) {
      if (mem.buf && now - mem.fetchedAt < this._qqCacheTtlMs) {
        return mem;
      }
      if (mem.failedAt && now - mem.failedAt < NEGATIVE_CACHE_MS) {
        return null;
      }
    }

    const disk = this._readQqDiskCache(uinStr);
    if (!forceRefresh && disk && now - disk.fetchedAt < this._qqCacheTtlMs) {
      this._qqMemCache.set(uinStr, disk);
      return disk;
    }

    if (!forceRefresh && this._inflightQq.has(uinStr)) {
      return this._inflightQq.get(uinStr);
    }

    const task = this._downloadQqAvatar(uinStr)
      .then((fresh) => {
        if (fresh) {
          this._qqMemCache.set(uinStr, fresh);
          this._writeQqDiskCache(uinStr, fresh.buf, fresh.mime);
          return fresh;
        }
        // Offline / transient error: serve stale disk cache if available
        if (disk && !forceRefresh) {
          this._qqMemCache.set(uinStr, { ...disk, fetchedAt: now - this._qqCacheTtlMs + NEGATIVE_CACHE_MS });
          return disk;
        }
        this._qqMemCache.set(uinStr, { buf: null, failedAt: Date.now() });
        return null;
      })
      .finally(() => {
        if (this._inflightQq.get(uinStr) === task) {
          this._inflightQq.delete(uinStr);
        }
      });

    this._inflightQq.set(uinStr, task);
    return task;
  }

  async resolveRoleAvatar(role, qq, { forceRefresh = false } = {}) {
    const pref = this.getRolePref(role);
    if (pref.mode === 'default') return null;
    if (pref.mode === 'custom') {
      const custom = this._readCustomFile(pref.file);
      if (custom) return custom;
    }
    if (!isValidQqNumber(qq, role)) return null;
    return this.fetchQqAvatar(qq, { forceRefresh });
  }
}
