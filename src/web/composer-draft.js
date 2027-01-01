// Session-scoped metadata is synchronous, so even an immediate refresh preserves text.
// Image bytes are stored transactionally in IndexedDB, not as transient object URLs.
export const DRAFT_TTL = 30 * 24 * 60 * 60 * 1000;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024 - 8192;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
// Keep the original browser storage namespace so Dwell upgrades retain drafts.

export async function claimDraftTab(storage = sessionStorage, locks = navigator.locks, uuid = () => crypto.randomUUID()) {
  let id = storage.getItem('qunxi-draft-tab');
  if (!UUID.test(id || '')) id = uuid();
  // Duplicated browser tabs can inherit sessionStorage. A live tab owns its key;
  // a duplicate gets a new key and never overwrites the original draft.
  if (locks?.request) {
    for (;;) {
      const won = await new Promise((resolve, reject) => {
        locks.request(`qunxi-draft:${id}`, { ifAvailable: true }, lock => {
          resolve(!!lock);
          if (lock) return new Promise(() => {}); // Released automatically on navigation/close.
        }).catch(reject);
      });
      if (won) break;
      id = uuid();
    }
  }
  storage.setItem('qunxi-draft-tab', id);
  return id;
}

export function openDraftImages(idb = indexedDB) {
  return new Promise((resolve, reject) => {
    const req = idb.open('qunxi-composer-drafts', 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore('images', { keyPath: 'key' });
      store.createIndex('updatedAt', 'updatedAt');
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('草稿数据库被另一个页面阻塞'));
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      function tx(mode, work) {
        return new Promise((done, fail) => {
          const transaction = db.transaction('images', mode);
          let result;
          transaction.oncomplete = () => done(result);
          transaction.onabort = transaction.onerror = () => fail(transaction.error || new Error('草稿保存失败'));
          work(transaction.objectStore('images'), value => { result = value; });
        });
      }
      resolve({
        get: key => tx('readonly', (s, result) => { const r = s.get(key); r.onsuccess = () => result(r.result?.files || []); }),
        put: (key, files, updatedAt) => tx('readwrite', s => s.put({ key, files, updatedAt })),
        delete: key => tx('readwrite', s => s.delete(key)),
        prune: cutoff => tx('readwrite', s => {
          const cur = s.index('updatedAt').openCursor(IDBKeyRange.upperBound(cutoff));
          cur.onsuccess = () => { const c = cur.result; if (c) { c.delete(); c.continue(); } };
        }),
      });
    };
  });
}

export function composerScope(qq) {
  const ownerQq = Number(qq?.owner_qq), groupId = Number(qq?.group_id);
  if (!Number.isSafeInteger(ownerQq) || ownerQq <= 0 || !Number.isSafeInteger(groupId) || groupId <= 0) return null;
  return { ownerQq, groupId };
}

export class ComposerDraft {
  constructor({ storage, images, tab, scope, now = Date.now, uuid = () => crypto.randomUUID() }) {
    this.storage = storage; this.images = images; this.scope = scope;
    this.now = now; this.uuid = uuid;
    this.key = `qunxi-draft:${tab}:${scope.ownerQq}:${scope.groupId}`;
    this.files = [];
    this.meta = null;
  }
  get imageKey() { return `${this.key}:${this.meta.generation}`; }
  async load() {
    let m = null;
    try { m = JSON.parse(this.storage.getItem(this.key)); } catch {}
    if (!m || !UUID.test(m.generation || '') || typeof m.text !== 'string' || !Number.isFinite(m.updatedAt) || this.now() - m.updatedAt > DRAFT_TTL) {
      m = { generation: this.uuid(), text: '', pending: null, updatedAt: this.now() };
    }
    this.meta = m;
    this.files = await this.images.get(this.imageKey);
    this.write({});
    if (this.files.length) await this.images.put(this.imageKey, this.files, this.now());
    await this.images.prune(this.now() - DRAFT_TTL).catch(() => {});
    return this;
  }
  write(patch) {
    const next = { ...this.meta, ...patch, updatedAt: this.now() };
    this.storage.setItem(this.key, JSON.stringify(next));
    this.meta = next;
  }
  text(value) { this.write({ text: value }); }
  async setFiles(files) {
    if (files.length > 4 || files.reduce((n, f) => n + f.blob.size, 0) > MAX_IMAGE_BYTES) throw new Error('图片合计过大，请分多条发送');
    await this.images.put(this.imageKey, files, this.now());
    this.files = files;
    this.write({});
  }
  begin(text, useDraft) {
    if (this.meta.pending) throw new Error('已有待确认的发送');
    const pending = { id: this.uuid(), createdAt: this.now(), text, useDraft };
    this.write({ pending });
    return pending;
  }
  async accept(id) {
    const pending = this.meta.pending;
    if (!pending || pending.id !== id) return false;
    if (!pending.useDraft) { this.write({ pending: null }); return true; }
    const oldKey = this.imageKey;
    // Change generation synchronously first: a reload before deletion cannot resurrect sent images.
    this.write({ generation: this.uuid(), text: '', pending: null });
    this.files = [];
    await this.images.delete(oldKey).catch(() => {});
    return true;
  }
  releasePending() { this.write({ pending: null }); }
  requestBody(previews) {
    const p = this.meta.pending;
    if (!p) throw new Error('没有待发送消息');
    return { text: p.text, images: p.useDraft ? previews : [], clientMessageId: p.id, clientCreatedAt: p.createdAt, scope: this.scope };
  }
  statusUrl() {
    const p = this.meta.pending;
    const q = new URLSearchParams({ clientMessageId: p.id, clientCreatedAt: String(p.createdAt), ownerQq: String(this.scope.ownerQq), groupId: String(this.scope.groupId) });
    return `/api/simulate/status?${q}`;
  }
}
