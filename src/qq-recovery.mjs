import { diagnostic, logger } from './logger.mjs';

const INTERVAL_MS = 15000;
const GRACE_MS = 60000;
const WINDOW_MS = 180000;
const VERIFY_MS = 90000;
const BOTS = { muse: 200000001, gemini: 200000002 };

// No credentials, query strings or messages are sent to these public origins.
export async function probeNetwork(fetcher = fetch) {
  const links = await Promise.all(['https://www.qq.com/', 'https://api-auth.luckylillia.com/'].map(async url => {
    try {
      const res = await fetcher(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000) });
      return res.status < 500 && res.status !== 429 ? 'reachable' : 'degraded';
    } catch { return 'unreachable'; }
  }));
  if (links.every(x => x === 'reachable')) return 'online';
  if (links.every(x => x === 'unreachable')) return 'offline';
  return 'degraded';
}

export class QqRecovery {
  constructor({ config, onebot, docker, onChange = () => {}, isBusy = () => false, probe = probeNetwork, now = Date.now }) {
    Object.assign(this, { config, onebot, docker, onChange, isBusy, probe, now });
    this.previous = new Map();
    this.outage = null;
    this.losses = 0;
    this.labels = {};
    this.running = false;
    this.stopped = false;
    this.lastNetwork = null;
  }

  start() {
    if (!this.timer) {
      this.timer = setInterval(() => { this.tick().catch(() => logger.warn('qq-recovery', '恢复检测异常，已停止本轮')); }, INTERVAL_MS);
      this.timer.unref();
    }
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.stopped = true;
  }

  getStatus() { return { ...this.labels }; }

  enabled() {
    return !this.stopped && this.config.qq.llbot_auto_recover === true && this.docker.state === 'running';
  }

  account(key) {
    const qq = Number(this.config.agents[key]?.qq);
    const other = key === 'muse' ? 'gemini' : 'muse';
    if (!Object.hasOwn(BOTS, key) || !Number.isSafeInteger(qq) || qq < 10000 || qq === BOTS[key] ||
        qq === Number(this.config.qq.owner_qq) || qq === Number(this.config.agents[other]?.qq)) return null;
    return String(qq);
  }

  verified(key, qq, status) {
    const link = this.onebot.getStatus()[key];
    return this.account(key) === qq && link?.connected === true && String(link.selfId) === qq && link.qqOnline === status;
  }

  label(key, value) {
    if ((this.labels[key] || '') === value) return;
    if (value) this.labels[key] = value;
    else delete this.labels[key];
    this.onChange();
  }

  onlineAccounts() {
    return new Map(Object.keys(BOTS).flatMap(key => {
      const qq = this.account(key);
      if (qq && this.verified(key, qq, true)) {
        this.label(key, '');
        return [[key, qq]];
      }
      return [];
    }));
  }

  async tick() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      if (!this.enabled()) {
        this.previous.clear();
        this.outage = null;
        this.losses = 0;
        this.lastNetwork = null;
        for (const key of Object.keys(this.labels)) this.label(key, '');
        return;
      }
      const online = this.onlineAccounts();
      // Healthy accounts need no external probes. After a restart, never arm an already-offline account.
      if (!this.outage && [...this.previous].every(([key, qq]) => online.get(key) === qq)) {
        this.previous = online;
        this.losses = 0;
        return;
      }
      // If an account becomes healthy on its own, there is no pending recovery for it.
      if (this.outage && [...this.outage.targets].every(([key, t]) => online.get(key) === t.qq || this.account(key) !== t.qq)) {
        for (const key of this.outage.targets.keys()) this.label(key, '');
        this.outage = null;
        this.previous = online;
        this.losses = 0;
        return;
      }
      const network = await this.probe();
      if (!this.enabled()) return;
      if (network !== this.lastNetwork) {
        this.lastNetwork = network;
        logger.info('qq-recovery', diagnostic('QQ_NETWORK', { result: ['online', 'offline', 'degraded'].includes(network) ? network : 'unknown' }));
      }
      if (network !== 'online') {
        this.losses = network === 'offline' ? this.losses + 1 : 0;
        if (!this.outage && network === 'degraded') this.previous.clear();
        if (!this.outage && this.losses >= 2 && this.previous.size) {
          this.outage = { targets: new Map([...this.previous].map(([key, qq]) => [key, { qq }])), good: 0, restoredAt: null };
          logger.info('qq-recovery', diagnostic('QQ_RECOVERY', { stage: 'armed', count: this.previous.size }));
        }
        if (this.outage) {
          this.outage.good = 0;
          this.outage.restoredAt = null;
          for (const [key, t] of this.outage.targets) {
            if (!t.attempted && !this.verified(key, t.qq, true)) this.label(key, '网络尚未稳定，等待恢复');
          }
        }
        return;
      }
      this.losses = 0;
      if (!this.outage) {
        this.previous = this.onlineAccounts();
        return;
      }
      const outage = this.outage;
      if (++outage.good < 2) return;
      outage.restoredAt ??= this.now();
      const now = this.now();
      await Promise.all([...outage.targets].map(async ([key, t]) => {
        if (this.account(key) !== t.qq) { outage.targets.delete(key); this.label(key, ''); return; }
        if (this.verified(key, t.qq, true)) {
          logger.info('qq-recovery', diagnostic('QQ_RECOVERY', { agent: key, stage: 'verified', result: 'online' }));
          outage.targets.delete(key); this.label(key, ''); return;
        }
        if (t.attempted) {
          if (now >= t.verifyUntil) {
            logger.warn('qq-recovery', diagnostic('QQ_RECOVERY', { agent: key, stage: 'verification', result: 'failed', reasonCode: 'VERIFY_TIMEOUT' }));
            outage.targets.delete(key); this.label(key, '恢复未确认，请检查 LLBot 登录');
          }
          return;
        }
        if (now - outage.restoredAt < GRACE_MS) {
          this.label(key, '网络已恢复，等待 LLBot 自动重连'); return;
        }
        if (now - outage.restoredAt > WINDOW_MS) {
          logger.warn('qq-recovery', diagnostic('QQ_RECOVERY', { agent: key, result: 'failed', reasonCode: 'RECOVERY_WINDOW_EXPIRED' }));
          outage.targets.delete(key); this.label(key, '账号状态未能确认，请检查 LLBot'); return;
        }
        const canLogin = () => this.enabled() && this.outage === outage && !this.isBusy(key) && this.verified(key, t.qq, false);
        if (!canLogin()) return;
        // Mark before any async I/O or POST. No repeated auth attempts, even on timeout.
        t.attempted = true;
        logger.info('qq-recovery', diagnostic('QQ_RECOVERY', { agent: key, stage: 'quick_login', result: 'started' }));
        t.verifyUntil = now + VERIFY_MS;
        this.label(key, '正在快速登录');
        let result;
        try {
          result = await this.docker.quickLogin(key, t.qq, canLogin);
        } catch { result = 'failed'; }
        logger.info('qq-recovery', diagnostic('QQ_RECOVERY', { agent: key, stage: 'quick_login', result: ['accepted', 'already_online', 'no_cache', 'auth_required', 'cancelled', 'failed'].includes(result) ? result : 'unknown' }));
        if (!this.enabled() || this.outage !== outage || this.account(key) !== t.qq) return;
        if (this.verified(key, t.qq, true)) {
          outage.targets.delete(key); this.label(key, ''); return;
        }
        if (result !== 'accepted' && result !== 'already_online') {
          outage.targets.delete(key);
          const label = result === 'no_cache' ? '无可用快速登录，请手动登录'
            : result === 'auth_required' ? 'WebUI 未授权，请检查 LLBot'
              : result === 'cancelled' ? '账号状态已变化，请检查 LLBot' : '快速登录未成功，请检查 LLBot';
          this.label(key, label);
          logger.warn('qq-recovery', `(${key}) ${label}`);
          return;
        }
        t.verifyUntil = this.now() + VERIFY_MS;
        this.label(key, '等待 QQ 在线确认');
        try { await this.onebot.checkAccount(key); } catch {}
        if (this.verified(key, t.qq, true)) {
          outage.targets.delete(key); this.label(key, '');
          logger.info('qq-recovery', `(${key}) QQ 已恢复在线`);
        }
      }));
      if (!outage.targets.size) {
        this.outage = null;
        this.previous = this.onlineAccounts();
      }
    } finally { this.running = false; }
  }
}
