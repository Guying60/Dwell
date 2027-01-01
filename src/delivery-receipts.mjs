const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TTL = 24 * 60 * 60 * 1000;
const LIMIT = 2000;

export class DeliveryReceipts {
  constructor({ now = Date.now, onChange = () => {} } = {}) {
    this.now = now;
    this.onChange = onChange;
    this.byId = new Map();
    this.byTask = new Map();
  }

  prune() {
    for (const [id, r] of this.byId) {
      if (r.state !== 'dispatching' && this.now() - r.updated > TTL) {
        this.byId.delete(id);
        if (r.task_id) this.byTask.delete(r.task_id);
      }
    }
  }

  get(id) {
    this.prune();
    return this.byId.get(id);
  }

  register(id) {
    if (id === undefined) return null;
    if (typeof id !== 'string' || !UUID.test(id)) throw Object.assign(new Error('Invalid delivery_request_id'), { statusCode: 400 });
    this.prune();
    if (this.byId.has(id)) throw Object.assign(new Error('Delivery request already exists'), { statusCode: 409, deliveryStatus: this.status(this.byId.get(id)) });
    if (this.byId.size >= LIMIT) throw Object.assign(new Error('Delivery receipt capacity reached'), { statusCode: 503 });
    const r = { request_id: id, state: 'dispatching', updated: this.now() };
    this.byId.set(id, r);
    this.onChange(this.status(r));
    return r;
  }

  bind(r, taskId) {
    if (!r) return;
    r.task_id = taskId;
    this.byTask.set(taskId, r);
    this.onChange(this.status(r));
  }

  update(r, state, code) {
    if (!r || r.state === 'anchored') return;
    if (r.state === 'not_sent' && state !== 'anchored') return;
    r.state = state;
    if (typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code)) r.code = code;
    else delete r.code;
    r.updated = this.now();
    this.onChange(this.status(r));
  }

  byTaskUpdate(taskId, state, code) {
    this.update(this.byTask.get(taskId), state, code);
  }

  status(r) {
    if (!r) return null;
    const { updated, ...publicReceipt } = r;
    return publicReceipt;
  }
}
