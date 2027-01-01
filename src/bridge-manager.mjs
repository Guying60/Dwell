import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { logger } from './logger.mjs';

export function findChromiumExe() {
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    const candidates = [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ].filter(Boolean);
    return candidates.find((p) => fs.existsSync(p)) || null;
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ].find((p) => fs.existsSync(p)) || null;
  }
  return ['/usr/bin/google-chrome', '/usr/bin/microsoft-edge', '/usr/bin/chromium'].find((p) => fs.existsSync(p)) || null;
}

export function detectMuseChannel() {
  if (process.env.MUSE_CHANNEL) return process.env.MUSE_CHANNEL;
  return /msedge/i.test(findChromiumExe() || '') ? 'msedge' : 'chrome';
}

/**
 * Pre-configures the Gemini Agent browser extension so it auto-enables and connects
 * directly to our local port & token without manual popup setup.
 * Supports both our built-in extension (`config.js`) and legacy `dist/background.js`.
 */
export function prepareGeminiExtension(extDir, port, token) {
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const tok = String(token || 'gemini-bridge');

  const cfgPath = path.join(extDir, 'config.js');
  if (fs.existsSync(cfgPath)) {
    const next = [
      '// Auto-managed by qq-agent-hub BridgeManager / SetupService.',
      `export const DEFAULT_BRIDGE_CONFIG = ${JSON.stringify({ enabled: true, wsUrl, token: tok, preferMode: 'agent' }, null, 2)};`,
      '',
    ].join('\n');
    const orig = fs.readFileSync(cfgPath, 'utf8');
    if (next !== orig) fs.writeFileSync(cfgPath, next, 'utf8');
    return true;
  }

  const bgPath = path.join(extDir, 'background.js');
  if (!fs.existsSync(bgPath)) return false;

  const orig = fs.readFileSync(bgPath, 'utf8');
  const defaultRe = /var DEFAULT_LOCAL_BRIDGE_CONFIG = \{[\s\S]*?\};/;
  if (!defaultRe.test(orig)) {
    logger.warn('bridge', '未在 Gemini 扩展中匹配到配置文件，跳过自动预配置', extDir);
    return false;
  }

  const nextDefault = `var DEFAULT_LOCAL_BRIDGE_CONFIG = ${JSON.stringify({ enabled: true, wsUrl, token: tok })};`;
  const next = orig
    .replace(defaultRe, nextDefault)
    .replace(
      /enabled:\s*Boolean\(saved\?\.enabled\),/,
      'enabled: typeof saved?.enabled === "boolean" ? saved.enabled : DEFAULT_LOCAL_BRIDGE_CONFIG.enabled,',
    )
    .replace(
      /token:\s*typeof saved\?\.token === "string" \? saved\.token\.trim\(\) : ""/,
      'token: typeof saved?.token === "string" && saved.token.trim() ? saved.token.trim() : DEFAULT_LOCAL_BRIDGE_CONFIG.token',
    );
  if (next !== orig) {
    fs.writeFileSync(bgPath, next, 'utf8');
  }
  return true;
}

const DEFAULT_SPECS = {
  muse: {
    label: 'Muse 桥',
    dirName: 'Muse-Chat-MCP',
    repo: 'https://github.com/duclm1x1/Muse-Chat-MCP.git',
    entry: 'muse-server.mjs',
    runnerScript: (rootDir) => path.join(rootDir, 'src', 'muse-bridge-runner.mjs'),
    args: ['muse-server.mjs', '--serve-only'],
    defaultPort: 8787,
    allowAnyLocalPort: true,
    buildEnv: (cfg, port, entryDir) => ({
      MUSE_DIR: entryDir,
      MUSE_SHIM_PORT: String(port),
      MUSE_CHANNEL: detectMuseChannel(),
      ...(cfg.muse_cdp ? { MUSE_CDP: String(cfg.muse_cdp).trim() } : {}),
    }),
  },
  gemini: {
    label: 'Gemini Agent 桥',
    builtin: true,
    builtinDir: (rootDir) => path.join(rootDir, 'src', 'gemini-agent-bridge'),
    entry: 'daemon.mjs',
    args: ['daemon.mjs'],
    defaultPort: 8765,
    allowAnyLocalPort: true,
    buildEnv: (cfg, port, _entryDir, rootDir) => ({
      GEMINI_BRIDGE_PORT: String(port),
      GEMINI_BRIDGE_TOKEN: cfg.api_key || 'gemini-bridge',
      GEMINI_BRIDGE_ATTACHMENTS_DIR: path.join(rootDir, 'data', 'gemini-attachments'),
    }),
    prepare: (dir, cfg, port) => prepareGeminiExtension(path.join(dir, 'extension'), port, cfg.api_key || 'gemini-bridge'),
  },
};

function parseLocalPort(baseUrl) {
  try {
    const u = new URL(baseUrl);
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return null;
    const p = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const s = net.createConnection({ port, host: '127.0.0.1' });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(500, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

function runCmd(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const winCmd = process.platform === 'win32' && cmd.endsWith('.cmd');
    const child = spawn(winCmd ? 'cmd.exe' : cmd, winCmd ? ['/d', '/s', '/c', cmd, ...args] : args, {
      cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let errTail = '';
    child.stderr.on('data', (c) => {
      errTail = (errTail + c).slice(-400);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} 退出码 ${code}${errTail.trim() ? `: ${errTail.trim().split(/\r?\n/).at(-1)}` : ''}`));
    });
  });
}

function killTreeSync(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {}
}

function killTreeAsync(pid) {
  if (!pid) return Promise.resolve();
  if (process.platform !== 'win32') {
    try { process.kill(pid, 'SIGTERM'); } catch {}
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => resolve());
    killer.on('close', () => resolve());
    killer.unref();
  });
}

function needsDependencies(dir, hasBuild) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const deps = Object.keys(pkg.dependencies || {}).length;
    const devDeps = hasBuild ? Object.keys(pkg.devDependencies || {}).length : 0;
    return deps + devDeps > 0;
  } catch {
    return false;
  }
}

/**
 * Auto-installs (and builds), starts, probes, and shuts down managed local bridges.
 */
export class BridgeManager extends EventEmitter {
  constructor({ rootDir, config, bridges, specs = DEFAULT_SPECS }) {
    super();
    this.rootDir = rootDir;
    this.vendorDir = path.join(rootDir, 'vendor');
    this.config = config;
    this.bridges = bridges;
    this._entries = new Map();
    this._stopped = false;

    for (const [key, spec] of Object.entries(specs)) {
      const cfg = config.agents?.[key];
      if (!cfg) continue;
      const localPort = parseLocalPort(cfg.openai_base_url);
      const managed = localPort != null && (spec.allowAnyLocalPort || localPort === spec.defaultPort);
      const port = localPort || spec.defaultPort;
      const dir = spec.builtin && typeof spec.builtinDir === 'function'
        ? spec.builtinDir(rootDir)
        : path.join(this.vendorDir, spec.dirName);
      this._entries.set(key, {
        key,
        spec,
        dir,
        port,
        managed,
        envSignature: this._computeEnvSignature(spec, cfg, port, dir),
        child: null,
        terminatingPid: null,
        state: managed ? 'stopped' : 'external',
        detail: '',
        busy: null,
        probe: null,
      });
    }
  }

  _computeEnvSignature(spec, cfg, port, dir) {
    const env = spec.buildEnv ? spec.buildEnv(cfg || {}, port, dir, this.rootDir) : {};
    return JSON.stringify([port, env]);
  }

  getStatus() {
    const out = {};
    for (const [k, e] of this._entries) {
      out[k] = { managed: e.managed, state: e.state, detail: e.detail, pid: e.child?.pid || null, port: e.port };
    }
    return out;
  }

  _notify(e, logMsg = '', level = 'info') {
    this.emit('change', { key: e.key, logMsg, level });
  }

  async ensureAll() {
    await Promise.allSettled(
      Array.from(this._entries.values())
        .filter((e) => e.managed)
        .map((e) => this._ensure(e)),
    );
  }

  _ensure(e) {
    if (e.busy) return e.busy;
    e.busy = this._ensureImpl(e).finally(() => {
      e.busy = null;
    });
    return e.busy;
  }

  async _installIfNeeded(e) {
    if (e.spec.builtin) {
      if (fs.existsSync(path.join(e.dir, e.spec.entry))) return true;
      e.state = 'error';
      e.detail = '内置桥接文件缺失';
      this._notify(e, `${e.spec.label} 内置脚本缺失: ${path.join(e.dir, e.spec.entry)}`, 'error');
      return false;
    }
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const hasRepo = fs.existsSync(path.join(e.dir, e.spec.entry));
    const hasBuild = Boolean(e.spec.buildArtifact);
    const buildPath = hasBuild ? path.join(e.dir, e.spec.buildArtifact) : null;
    const nodeModulesPath = path.join(e.dir, 'node_modules');

    let installDeps = false;
    if (hasRepo) {
      installDeps = !fs.existsSync(nodeModulesPath) && needsDependencies(e.dir, hasBuild);
    }
    const runBuild = hasBuild && !fs.existsSync(buildPath);

    if (hasRepo && !installDeps && !runBuild) return true;

    try {
      fs.mkdirSync(this.vendorDir, { recursive: true });
      e.state = 'installing';
      if (!hasRepo) {
        e.detail = '正在拉取仓库…';
        logger.info('bridge', `拉取 ${e.spec.label}`, e.spec.repo);
        this._notify(e, `首次启动：正在拉取 ${e.spec.label}…`);
        fs.rmSync(e.dir, { recursive: true, force: true });
        await runCmd('git', ['clone', '--depth', '1', e.spec.repo, e.dir], this.rootDir);
        installDeps = !fs.existsSync(nodeModulesPath) && needsDependencies(e.dir, hasBuild);
      }
      if (installDeps) {
        e.detail = '正在安装依赖…';
        logger.info('bridge', `安装 ${e.spec.label} 依赖`, e.dir);
        this._notify(e, `正在安装 ${e.spec.label} 依赖…`);
        try {
          await runCmd(npmBin, ['install', '--no-audit', '--no-fund'], e.dir);
        } catch (err) {
          fs.rmSync(nodeModulesPath, { recursive: true, force: true });
          throw err;
        }
      }
      if (hasBuild && !fs.existsSync(buildPath)) {
        e.detail = '正在编译 Chrome 扩展…';
        logger.info('bridge', `编译 ${e.spec.label} 扩展`, e.dir);
        this._notify(e, `正在编译 ${e.spec.label} 扩展…`);
        await runCmd(npmBin, e.spec.buildArgs || ['run', 'build'], e.dir);
      }
      return true;
    } catch (err) {
      e.state = 'error';
      e.detail = '安装失败';
      logger.error('bridge', `${e.spec.label} 自动安装失败: ${err.message}`, err);
      this._notify(e, `${e.spec.label} 自动安装失败: ${err.message}`, 'error');
      return false;
    }
  }

  async _ensureImpl(e) {
    if (this._stopped || !e.managed || (e.child && e.child.exitCode === null)) return;

    if (await isPortOpen(e.port)) {
      const h = await this.bridges[e.key]?.checkHealth();
      if (h?.ok) {
        e.state = 'external';
        e.detail = '已在外部运行';
        this._notify(e);
      } else {
        e.state = 'port_conflict';
        e.detail = `端口 ${e.port} 被其他程序占用`;
        logger.warn('bridge', `${e.spec.label} 端口 ${e.port} 已被其他程序占用`, h?.detail || '');
        this._notify(
          e,
          `${e.spec.label} 端口 :${e.port} 被其他程序占用（${h?.detail || '非桥接服务'}），请关闭占用程序或在配置中更换端口`,
          'warn',
        );
      }
      return;
    }

    if (!(await this._installIfNeeded(e))) return;
    if (this._stopped || !e.managed) return;

    e.state = 'starting';
    e.detail = '启动中…';
    const agentCfg = this.config.agents?.[e.key] || {};
    e.spec.prepare?.(e.dir, agentCfg, e.port);
    const extraEnv = e.spec.buildEnv ? e.spec.buildEnv(agentCfg, e.port, e.dir, this.rootDir) : {};
    e.envSignature = JSON.stringify([e.port, extraEnv]);

    const runnerPath = typeof e.spec.runnerScript === 'function' ? e.spec.runnerScript(this.rootDir) : null;
    const spawnArgs = runnerPath && fs.existsSync(runnerPath) ? [runnerPath] : e.spec.args;

    logger.info('bridge', `启动 ${e.spec.label} (:${e.port})`, spawnArgs.join(' '));
    this._notify(e, `正在启动 ${e.spec.label} (:${e.port})…`);

    const child = spawn(process.execPath, spawnArgs, {
      cwd: e.dir,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    e.child = child;

    let lastLine = '';
    const logOut = (chunk, isErr) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        const s = line.trim();
        if (!s) continue;
        lastLine = s;
        logger.log(isErr ? 'warn' : 'debug', 'bridge', `[${e.spec.label}] ${s}`);
      }
    };
    child.stdout.on('data', (c) => logOut(c, false));
    child.stderr.on('data', (c) => logOut(c, true));

    child.on('error', (err) => {
      if (e.child !== child) return;
      clearInterval(e.probe);
      e.child = null;
      e.state = 'error';
      e.detail = `启动失败: ${err.message}`;
      logger.error('bridge', `${e.spec.label} 进程启动失败: ${err.message}`);
      this._notify(e, `${e.spec.label} 启动失败: ${err.message}`, 'error');
    });

    child.on('exit', (code) => {
      if (e.child !== child) return;
      clearInterval(e.probe);
      e.child = null;
      if (this._stopped) return;
      e.state = code === 0 ? 'stopped' : 'error';
      e.detail = code === 0 ? '已退出' : `异常退出 (${code})`;
      this._notify(
        e,
        `${e.spec.label} 已停止 (${e.detail})${lastLine ? ` · ${lastLine.slice(0, 100)}` : ''}`,
        code === 0 ? 'info' : 'warn',
      );
      this.bridges[e.key]?.checkHealth().then(() => this._notify(e));
    });

    let tries = 0;
    let probing = false;
    clearInterval(e.probe);
    e.probe = setInterval(async () => {
      if (probing) return;
      probing = true;
      tries += 1;
      try {
        if (this._stopped || e.child !== child) {
          clearInterval(e.probe);
          return;
        }
        const prevExt = this.bridges[e.key]?.lastHealth?.extensionConnected;
        const h = await this.bridges[e.key]?.checkHealth();
        if (this._stopped || e.child !== child) {
          clearInterval(e.probe);
          return;
        }
        if (h?.ok && e.state !== 'running') {
          e.state = 'running';
          e.detail = '运行中';
          this._notify(e, `${e.spec.label} 已就绪`);
        } else if (h?.extensionConnected !== prevExt) {
          this._notify(e);
        }
        if (h?.ok && h.extensionConnected !== false) {
          clearInterval(e.probe);
        } else if (tries >= 20) {
          clearInterval(e.probe);
          if (e.state === 'starting') {
            e.state = 'error';
            e.detail = '启动超时，请查看日志';
            this._notify(e, `${e.spec.label} 启动超时，请检查日志`, 'warn');
          }
        }
      } finally {
        probing = false;
      }
    }, 2000);
    e.probe.unref();
  }

  _stopEntrySync(e) {
    clearInterval(e.probe);
    e.probe = null;
    const pid = e.child && e.child.exitCode === null ? e.child.pid : e.terminatingPid;
    e.child = null;
    e.terminatingPid = null;
    if (pid) killTreeSync(pid);
  }

  _stopEntryAsync(e) {
    clearInterval(e.probe);
    e.probe = null;
    const pid = e.child && e.child.exitCode === null ? e.child.pid : null;
    e.child = null;
    if (!pid) return Promise.resolve();
    e.terminatingPid = pid;
    return killTreeAsync(pid).finally(() => {
      if (e.terminatingPid === pid) e.terminatingPid = null;
    });
  }

  refreshConfig(config) {
    this.config = config;
    for (const [key, e] of this._entries) {
      const cfg = config.agents?.[key];
      if (!cfg) continue;

      const localPort = parseLocalPort(cfg.openai_base_url);
      const nextManaged = localPort != null && (e.spec.allowAnyLocalPort || localPort === e.spec.defaultPort);
      const nextPort = localPort || e.spec.defaultPort;
      const nextSig = this._computeEnvSignature(e.spec, cfg, nextPort, e.dir);
      const needsRestart = nextSig !== e.envSignature;

      e.managed = nextManaged;
      e.port = nextPort;
      e.envSignature = nextSig;
      e.spec.prepare?.(e.dir, cfg, e.port);

      if (!nextManaged) {
        if (e.child) this._stopEntryAsync(e);
        e.state = 'external';
        e.detail = '自定义端点';
        this._notify(e);
      } else if (needsRestart && e.child && e.child.exitCode === null) {
        e.state = 'stopped';
        this._stopEntryAsync(e).then(() => {
          if (!this._stopped && e.managed) this._ensure(e);
        });
      }
    }
  }

  stopAll() {
    this._stopped = true;
    for (const e of this._entries.values()) {
      this._stopEntrySync(e);
    }
  }
}
