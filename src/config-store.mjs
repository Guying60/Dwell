import fs from 'node:fs';
import path from 'node:path';

let atomicSeq = 0;

function toNonNegInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function normalizeHttpUrl(raw, fieldName) {
  const str = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!str) return '';
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    throw new Error(`${fieldName} 不是合法的 URL: ${str}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${fieldName} 仅支持 http/https 协议: ${str}`);
  }
  return str;
}

export function defaultProactiveEndpoint(agentKey, baseUrl) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase) return '';
  if (agentKey === 'muse') return `${cleanBase}/muse/chat?max=15`;
  if (agentKey === 'gemini') return `${cleanBase}/agent/messages?max=15`;
  return '';
}

function isBuiltinProactiveEndpoint(endpoint, baseUrl) {
  if (!endpoint || !baseUrl) return false;
  try {
    const ep = new URL(endpoint);
    const base = new URL(baseUrl);
    if (ep.origin !== base.origin) return false;
    const basePath = base.pathname.replace(/\/+$/, '');
    const epPath = ep.pathname.replace(/\/+$/, '');
    return epPath === `${basePath}/muse/chat` || epPath === `${basePath}/agent/messages`;
  } catch {
    return false;
  }
}

export function writeJsonAtomicSync(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${++atomicSeq}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

/**
 * Normalizes a hub config object in-place so every downstream consumer can rely
 * on canonical field types and defaults without repetitive defensive checks.
 */
export function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};

  if (!cfg.server || typeof cfg.server !== 'object') cfg.server = {};
  cfg.server.host = String(cfg.server.host || '127.0.0.1').trim() || '127.0.0.1';
  cfg.server.port = clampInt(cfg.server.port, 0, 65535, 18765);
  if (cfg.server.allow_remote_http !== undefined) {
    cfg.server.allow_remote_http = Boolean(cfg.server.allow_remote_http);
  }

  if (!cfg.qq || typeof cfg.qq !== 'object') cfg.qq = {};
  cfg.qq.group_id = toNonNegInt(cfg.qq.group_id, 0);
  cfg.qq.owner_qq = toNonNegInt(cfg.qq.owner_qq, 0);
  cfg.qq.owner_name = String(cfg.qq.owner_name || '主人').trim() || '主人';
  cfg.qq.onebot_access_token = String(cfg.qq.onebot_access_token || '').trim();
  cfg.qq.llbot_auth_token = String(cfg.qq.llbot_auth_token || '').trim();
  cfg.qq.llbot_auto_recover = cfg.qq.llbot_auto_recover === true;
  cfg.qq.napcat_mode = cfg.qq.napcat_mode === 'forward_ws' ? 'forward_ws' : 'reverse_ws';
  if (!cfg.qq.forward_ws_urls || typeof cfg.qq.forward_ws_urls !== 'object') {
    cfg.qq.forward_ws_urls = {};
  }

  if (!cfg.agents || typeof cfg.agents !== 'object') cfg.agents = {};
  const agentKeys = Object.keys(cfg.agents);
  for (const key of agentKeys) {
    const a = cfg.agents[key];
    if (!a || typeof a !== 'object') continue;
    a.display_name = String(a.display_name || key).trim() || key;
    a.qq = toNonNegInt(a.qq, 0);
    a.aliases = Array.isArray(a.aliases) ? a.aliases.map((s) => String(s).trim()).filter(Boolean) : [];
    a.openai_base_url = String(a.openai_base_url || '').trim().replace(/\/+$/, '');
    a.api_key = String(a.api_key || '').trim();
    a.model = String(a.model || 'default').trim() || 'default';
    a.timeout_ms = clampInt(a.timeout_ms, 1000, 600000, 240000);
    if (!a.extra_headers || typeof a.extra_headers !== 'object') a.extra_headers = {};
    if (a.muse_cdp !== undefined) a.muse_cdp = String(a.muse_cdp).trim();
    if (!a.proactive_poll || typeof a.proactive_poll !== 'object') {
      a.proactive_poll = { enabled: false, endpoint: '', interval_ms: 15000 };
    } else {
      a.proactive_poll.enabled = Boolean(a.proactive_poll.enabled);
      a.proactive_poll.endpoint = String(a.proactive_poll.endpoint || '').trim();
      a.proactive_poll.interval_ms = clampInt(a.proactive_poll.interval_ms, 5000, 3600000, 15000);
    }
  }

  if (!cfg.routing || typeof cfg.routing !== 'object') cfg.routing = {};
  const r = cfg.routing;
  r.paused = Boolean(r.paused);
  const validResponders = new Set(['alternate', ...agentKeys]);
  if (!validResponders.has(r.default_first_responder)) {
    r.default_first_responder = 'alternate';
  }
  r.proactive_bot_to_bot = r.proactive_bot_to_bot !== undefined ? Boolean(r.proactive_bot_to_bot) : true;
  r.max_bot_hops = clampInt(r.max_bot_hops, 0, 20, 3);
  r.debounce_ms = clampInt(r.debounce_ms, 0, 15000, 2500);
  r.send_delay_min_ms = clampInt(r.send_delay_min_ms, 0, 60000, 0);
  r.send_delay_max_ms = clampInt(r.send_delay_max_ms, r.send_delay_min_ms, 60000, r.send_delay_min_ms);
  r.max_chunk_chars = clampInt(r.max_chunk_chars, 0, 10000, 800);
  r.max_unread_context = clampInt(r.max_unread_context, 1, 100, 12);

  return cfg;
}

/**
 * Single owner of hub configuration loading, validation, patching, and atomic persistence.
 */
export class ConfigStore {
  constructor({ config, configPath = null }) {
    this.config = normalizeConfig(config);
    this.configPath = configPath;
  }

  static load(configPath, examplePath) {
    if (!fs.existsSync(configPath)) {
      fs.copyFileSync(examplePath, configPath);
      console.log(`[初始化] 已从 ${path.basename(examplePath)} 生成 ${configPath}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      throw new Error(`配置文件解析失败 (${configPath}): ${err.message}`);
    }
    return new ConfigStore({ config: parsed, configPath });
  }

  validatePatch(patch) {
    if (!patch || typeof patch !== 'object') {
      throw new Error('配置补丁必须为对象');
    }

    const validatedUrls = new Map();
    if (patch.agents && typeof patch.agents === 'object') {
      for (const [key, agentPatch] of Object.entries(patch.agents)) {
        if (!this.config.agents[key] || !agentPatch || typeof agentPatch !== 'object') continue;
        if (agentPatch.openai_base_url !== undefined) {
          validatedUrls.set(key, normalizeHttpUrl(agentPatch.openai_base_url, `${key}.openai_base_url`));
        }
        if (agentPatch.muse_cdp !== undefined && String(agentPatch.muse_cdp).trim()) {
          normalizeHttpUrl(agentPatch.muse_cdp, `${key}.muse_cdp`);
        }
      }
    }
    return validatedUrls;
  }

  /**
   * Validates the full patch first, then applies it atomically to in-memory config.
   */
  applyPatch(patch) {
    const validatedUrls = this.validatePatch(patch);

    if (patch.qq && typeof patch.qq === 'object') {
      const q = this.config.qq;
      if (patch.qq.group_id !== undefined) q.group_id = toNonNegInt(patch.qq.group_id, q.group_id);
      if (patch.qq.owner_qq !== undefined) q.owner_qq = toNonNegInt(patch.qq.owner_qq, q.owner_qq);
      if (patch.qq.owner_name !== undefined) q.owner_name = String(patch.qq.owner_name).trim() || q.owner_name;
      if (patch.qq.onebot_access_token !== undefined) q.onebot_access_token = String(patch.qq.onebot_access_token).trim();
      if (patch.qq.llbot_auth_token !== undefined) q.llbot_auth_token = String(patch.qq.llbot_auth_token).trim();
      if (typeof patch.qq.llbot_auto_recover === 'boolean') q.llbot_auto_recover = patch.qq.llbot_auto_recover;
    }

    if (patch.agents && typeof patch.agents === 'object') {
      for (const [key, agentPatch] of Object.entries(patch.agents)) {
        const target = this.config.agents[key];
        if (!target || !agentPatch || typeof agentPatch !== 'object') continue;
        if (agentPatch.display_name !== undefined) {
          target.display_name = String(agentPatch.display_name).trim() || target.display_name;
        }
        if (agentPatch.qq !== undefined) target.qq = toNonNegInt(agentPatch.qq, target.qq);
        if (validatedUrls.has(key)) {
          const prevBaseUrl = target.openai_base_url;
          const nextBaseUrl = validatedUrls.get(key);
          target.openai_base_url = nextBaseUrl;
          const curEp = String(target.proactive_poll?.endpoint || '').trim();
          if (!curEp || isBuiltinProactiveEndpoint(curEp, prevBaseUrl)) {
            target.proactive_poll.endpoint = defaultProactiveEndpoint(key, nextBaseUrl);
          }
        }
        if (Array.isArray(agentPatch.aliases)) {
          target.aliases = agentPatch.aliases.map((s) => String(s).trim()).filter(Boolean);
        }
        if (agentPatch.muse_chat !== undefined) {
          target.extra_headers = { ...target.extra_headers, 'x-muse-chat': String(agentPatch.muse_chat).trim() };
        }
        if (agentPatch.muse_cdp !== undefined) {
          target.muse_cdp = String(agentPatch.muse_cdp).trim();
        }
        if (typeof agentPatch.proactive_poll_enabled === 'boolean') {
          target.proactive_poll.enabled = agentPatch.proactive_poll_enabled;
        }
      }
    }

    return this.config;
  }

  applyRoutingPatch(patch) {
    if (!patch || typeof patch !== 'object') return this.config.routing;
    const r = this.config.routing;
    const validResponders = new Set(['alternate', ...Object.keys(this.config.agents)]);
    if (typeof patch.paused === 'boolean') r.paused = patch.paused;
    if (typeof patch.proactive_bot_to_bot === 'boolean') r.proactive_bot_to_bot = patch.proactive_bot_to_bot;
    if (patch.max_bot_hops != null) r.max_bot_hops = clampInt(patch.max_bot_hops, 0, 20, r.max_bot_hops);
    if (validResponders.has(patch.default_first_responder)) r.default_first_responder = patch.default_first_responder;
    if (patch.debounce_ms != null) r.debounce_ms = clampInt(patch.debounce_ms, 0, 15000, r.debounce_ms);
    return r;
  }

  setServerHost(host) {
    this.config.server.host = host;
    this.save();
  }

  save() {
    if (!this.configPath) return;
    writeJsonAtomicSync(this.configPath, this.config);
  }

  toPublicView(autostart) {
    return {
      autostart,
      qq: {
        group_id: this.config.qq.group_id,
        owner_qq: this.config.qq.owner_qq,
        owner_name: this.config.qq.owner_name,
        llbot_auto_recover: this.config.qq.llbot_auto_recover,
      },
      agents: Object.fromEntries(
        Object.entries(this.config.agents).map(([key, a]) => [
          key,
          {
            display_name: a.display_name,
            qq: a.qq,
            aliases: a.aliases,
            openai_base_url: a.openai_base_url,
            muse_chat: a.extra_headers['x-muse-chat'] || '',
            muse_cdp: a.muse_cdp || '',
            proactive_poll_enabled: a.proactive_poll.enabled,
          },
        ]),
      ),
    };
  }
}
