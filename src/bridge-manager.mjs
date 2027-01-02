import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { logger, diagnostic, diagnosticError } from './logger.mjs';

const CHILD_EVENT = /(?:^|\s)(BRIDGE_STATE|RPC_DIAG|TURN_DIAG|DELIVERY_RECEIPT|IMAGE_CAPTURE|STARTUP_ERROR|WS_CONNECTION|WS_UPGRADE|WS_AUTH)\s+(\{[^\r\n]*\})\s*$/;
const CHILD_STAGES = new Set([
  'daemon_dispatched','daemon_done','daemon_error','daemon_timeout','socket_lost','worker_received','worker_error',
  'native_focus_attached','native_focus_released','native_focus_skipped','native_focus_detached','native_focus_error',
  'tab_selected','keepalive_ready','content_dispatched','worker_tick_gap','tick_stalled','tick_resumed',
  'content_received','chat_selected','composer_checked','composer_ready','input_prepared','submit_attempt',
  'submit_observed','submit_unconfirmed','generation_observed','generation_state','anchor_observed',
  'native_send_state','pending_wake','pending_wake_result','late_media_registration','assistant_observed','delivery_confirmed','approval_wait','approval_resumed','media_captured',
  'reply_deadline','reply_timeout','reply_finished','first_fresh_reply','pass_candidate','pass_quiet_wait',
  'image_wait','image_settle_wait','image_fetch','image_source_state','image_source_wake','image_source_wake_blocked','image_source_wake_result','image_source_wait_finished','content_done','content_error','hello','socket_closed','approval_count_changed',
  'status_changed','tab_lifecycle','reload_recovery','requested','precheck_refused','dispatch_failed','timeout','ack','store_rejected','expired','closing'
]);
const CHILD_CODES = new Set([
  'FOCUS_PERMISSION','FOCUS_OCCUPIED','FOCUS_ATTACH_FAILED','FOCUS_ENABLE_FAILED','FOCUS_DETACH_FAILED','FOCUS_DETACH_RESET','FOCUS_BINDING_CHANGED','FOCUS_NAVIGATION','FOCUS_TARGET_CLOSED','FOCUS_USER_STOP','FOCUS_FINISHED','FOCUS_CANCELLED','FOCUS_DISCONNECTED','FOCUS_APPROVAL','FOCUS_RELOAD','FOCUS_ERROR','FOCUS_EXPIRED','FOCUS_SETUP_TIMEOUT',
  'FOCUS_DISABLED','FOCUS_FOREGROUND','FOCUS_INVALID_BINDING','FOCUS_STALE_TASK','FOCUS_TARGET_UNAVAILABLE','FOCUS_CLEANUP_PENDING','FOCUS_SESSION_REUSED',
  'TASK_ERROR','EXTENSION_EXEC_ERROR','TAB_FROZEN','KEEPALIVE_INJECTION_TIMEOUT','KEEPALIVE_NOT_READY','CONTENT_PING_TIMEOUT',
  'CONTENT_NOT_READY','INPUT_NOT_READY','SEND_FAILED','SEND_UNCONFIRMED','TIMEOUT','CANCELLED','AUTH_REQUIRED','MUSE_BLOCKED',
  'MUSE_ERROR','CHAT_NOT_FOUND','EMPTY_PROMPT','COMPOSER_DRAFT','RELOAD_BUSY','RELOAD_UNAVAILABLE','RELOAD_MANUAL_REFRESH','RELOAD_BOUND_MISSING','RELOAD_BOUND_CHANGED','RELOAD_TAB_FROZEN','RELOAD_TAB_DISCARDED','RELOAD_TAB_LOADING','RELOAD_CONTENT_UNKNOWN','RELOAD_CONTENT_NOT_READY','RELOAD_DRAFT','RELOAD_ACTIVE_TURN','RELOAD_APPROVAL','RELOAD_GENERATING','RELOAD_PENDING','RELOAD_BINDING_RECOVERY','RELOAD_CHECK_TIMEOUT','RELOAD_RPC_REFUSED','RELOAD_RPC_TIMEOUT','RELOAD_DAEMON_BUSY','RELOAD_EXTENSION_DISCONNECTED','RELOAD_RECEIVER_MISSING','RELOAD_RECOVERY_EXPIRED','RELOAD_RECOVERY_ALREADY_ATTEMPTED','RELOAD_RECOVERY_INJECTED','RELOAD_RECOVERY_READY','RELOAD_RECOVERY_FAILED',
  'EXTENSION_DISCONNECTED','EXTENSION_TIMEOUT','RECEIPT_UNAVAILABLE','GEMINI_BLOCKED','SCOPE','PERMISSION','SOURCE',
  'FETCH','LIMIT','OK','ATTACHMENT_STORE_ERROR','INVALID_REQUEST','INVALID_ID','DUPLICATE','CAPACITY','SOCKET_ERROR',
  'PAYLOAD_LIMIT','PROTOCOL_ERROR','CLOSED','INVALID_HANDSHAKE','INVALID_TOKEN','STARTUP_ERROR','EADDRINUSE','EACCES','ENOENT',
  'FETCH_HTTP_401','FETCH_HTTP_403','FETCH_HTTP_404','FETCH_HTTP_429','FETCH_HTTP_5XX','FETCH_HTTP_OTHER','FETCH_NETWORK','FETCH_TIMEOUT','FETCH_TRANSPORT','FETCH_EMPTY','FETCH_FORMAT','FETCH_RETRY','FETCH_REDIRECT','DIAG_BUSY','DIAG_NOT_READY','DIAG_NO_IMAGE','DIAG_AMBIGUOUS','DIAG_STALE','FETCH_REDIRECT_OK','FETCH_REDIRECT_UNOBSERVED','FETCH_REDIRECT_AMBIGUOUS','FETCH_REDIRECT_REJECTED','FETCH_REDIRECT_PERMISSION','FETCH_REDIRECT_STALE','FETCH_REDIRECT_CHAIN','WAKE_NO_NEW_USER','WAKE_USER_PENDING','WAKE_NO_FRESH_CARD','WAKE_NEXT_USER','WAKE_FOREGROUND','WAKE_INACTIVE','WAKE_APPROVAL','WAKE_GENERATING','WAKE_PASS_OR_DEADLINE','WAKE_BUDGET','WAKE_COOLDOWN','WAKE_SETTLING','WAKE_USER_STATE_UNAVAILABLE','WAKE_CARD_REMOVED','WAKE_SOURCE_READY','WAKE_SOURCE_NOT_READABLE','WAKE_WAIT_EXPIRED','LATE_MEDIA_REGISTRATION_REJECTED'
]);
const CHILD_STATUS = new Set(['dispatching','anchored','not_sent','unknown','connected','closed']);
const CHILD_RESULT = new Set(['accepted','rejected','error','success','closed']);
const CHILD_AUTH = new Set(['READY','LOADING','UNKNOWN','UNAUTHENTICATED','BLOCKED']);
const CHILD_REASON = new Set(['disconnected','heartbeat_timeout','replaced_by_new_connection','socket_error','socket_closed','daemon_shutdown']);
const CHILD_RPC = new Set(['RELOAD_EXTENSION','RESPOND_APPROVAL']);
const RELOAD_CHECK_STAGES = new Set(['preflight','first','confirm','accepted','recovery','release']);
export function sanitizeBridgeChildLine(line, agent) {
  const raw=String(line);
  const fatal=/^\[(?:muse|gemini)-agent-bridge\] fatal: (STARTUP_ERROR|EADDRINUSE|EACCES|ENOENT)$/.exec(raw.trim());
  if (fatal) return diagnostic('STARTUP_ERROR',{agent,result:'error',reasonCode:fatal[1]});
  const match=CHILD_EVENT.exec(raw);
  if (!match) return null;
  try {
    const data=JSON.parse(match[2]);
    if (!data || Array.isArray(data) || typeof data !== 'object') return null;
    const event=match[1], fields={agent};
    if (['TURN_DIAG','RPC_DIAG','BRIDGE_STATE'].includes(event) && !CHILD_STAGES.has(data.stage)) return null;
    for (const [key,value] of Object.entries(data)) {
      if (typeof value==='boolean') {
        if (['draftText','tabLoading'].includes(key) && (event !== 'RPC_DIAG' || data.action !== 'RELOAD_EXTENSION')) continue;
        if (key === 'expectedReload' && (event !== 'BRIDGE_STATE' || data.stage !== 'socket_closed')) continue;
        if (['focusReset','focusDetached','focusCleanupFailed'].includes(key) && (event !== 'TURN_DIAG' || !data.stage?.startsWith('native_focus_'))) continue;
        fields[key]=value;
      }
      else if (Number.isSafeInteger(value) && value>=0) {
        const max=['at','workerStartedAt'].includes(key)?Date.now()+86400000:key==='tabId'?2147483647:
          ['elapsedMs','stableMs','queueWaitMs','timeoutMs'].includes(key)?86400000:
          ['bytes','inputChars','replyChars','textLength'].includes(key)?16*1024*1024:100000;
        if (['draftFiles','draftPreviews','editorCount'].includes(key) && (event !== 'RPC_DIAG' || data.action !== 'RELOAD_EXTENSION' || value > 1000)) continue;
        if(value<=max && key!=='source') fields[key]=value;
      }
    }
    if (CHILD_STAGES.has(data.stage)) fields.stage=data.stage;
    if (CHILD_STATUS.has(data.status||data.state)) fields.status=data.status||data.state;
    if (CHILD_RESULT.has(data.result)) fields.result=data.result;
    if (['native','observed'].includes(data.wakeAckMode)) fields.wakeAckMode=data.wakeAckMode;
    if (CHILD_AUTH.has(data.authState)) fields.authState=data.authState;
    if (CHILD_REASON.has(data.reason)) fields.reason=data.reason;
    if (event==='RPC_DIAG' && CHILD_RPC.has(data.action)) fields.action=data.action;
    if (event==='RPC_DIAG' && data.action==='RELOAD_EXTENSION' && RELOAD_CHECK_STAGES.has(data.checkStage)) fields.checkStage=data.checkStage;
    if (CHILD_CODES.has(data.reasonCode||data.code)) fields.reasonCode=data.reasonCode||data.code;
    if (['BRIDGE_STATE','TURN_DIAG'].includes(event)) for (const key of ['version','extensionVersion','contentVersion','expectedExtensionVersion']) {
      if (typeof data[key]==='string' && /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(data[key])) fields[key]=data[key];
    }
    // Shared formatter validates these *internal* IDs (UUID/turn_/rpc_) and drops all other strings.
    fields.requestId=data.requestId||data.request_id||data.reqId;
    fields.taskId=data.taskId||data.task_id;
    fields.connectionId=data.connectionId;
    if (event==='IMAGE_CAPTURE' && Number.isSafeInteger(data.source) && data.source>=0 && data.source<=10000) fields.sourceFailures=data.source;
    return diagnostic(event,fields);
  } catch { return null; }
}

// Severity follows the sanitized event semantics, not stdout versus stderr.
const WARNING_STAGES = new Set(['daemon_error','daemon_timeout','socket_lost','worker_error','tick_stalled',
  'submit_unconfirmed','reply_timeout','content_error','native_focus_error','dispatch_failed','timeout','store_rejected']);
const SAFE_RELOAD_REFUSALS = new Set(['RELOAD_BUSY','RELOAD_DRAFT','RELOAD_DAEMON_BUSY','RELOAD_ACTIVE_TURN','RELOAD_APPROVAL',
  'RELOAD_GENERATING','RELOAD_PENDING','RELOAD_BINDING_RECOVERY','RELOAD_TAB_LOADING']);
const FOCUS_FAILURES = new Set(['FOCUS_ATTACH_FAILED','FOCUS_ENABLE_FAILED','FOCUS_DETACH_FAILED','FOCUS_ERROR','FOCUS_SETUP_TIMEOUT','FOCUS_CLEANUP_PENDING']);
export function bridgeChildLogLevel(record) {
  const split = record.indexOf(' ');
  const event = record.slice(0, split), data = JSON.parse(record.slice(split + 1));
  const { stage, reasonCode, reason, status, result } = data;
  if (event === 'STARTUP_ERROR') return 'error';
  if (event === 'BRIDGE_STATE' && stage === 'socket_closed') {
    const idle = data.activeTurn === false && data.pendingRpc === 0 && data.queuedTurns === 0;
    return idle && ((data.expectedReload === true && ['socket_closed','disconnected','replaced_by_new_connection'].includes(reason)) ||
      ['daemon_shutdown','replaced_by_new_connection'].includes(reason)) ? 'info' : 'warn';
  }
  if (result === 'error' || result === 'rejected' || WARNING_STAGES.has(stage)) return 'warn';
  if (event === 'DELIVERY_RECEIPT') return status === 'anchored' ? 'info' : ['not_sent','unknown'].includes(status) ? 'warn' : 'debug';
  if (event === 'RPC_DIAG') {
    if (stage === 'ack' && data.ok === false) return 'warn';
    if (stage === 'precheck_refused' || (stage === 'ack' && data.accepted === false))
      return SAFE_RELOAD_REFUSALS.has(reasonCode) ? 'info' : 'warn';
    return stage === 'ack' ? 'info' : 'debug';
  }
  if (event === 'WS_CONNECTION' && stage === 'closing' && ![1000,1001].includes(data.statusCode)) return 'warn';
  if (event === 'IMAGE_CAPTURE') {
    const captured = data.captured ?? 0, stored = data.stored ?? 0;
    return stored < captured || data.fetch > 0 || data.sourceFailures > 0 || data.limit > 0 || data.unready > 0 ||
      (data.imageExpected === 1 && !stored && !data.lateMediaWait) ? 'warn' : 'info';
  }
  if (event === 'TURN_DIAG') {
    // Gemini may return a usable final reply at its deadline; Muse emits this only on timeout.
    if (stage === 'reply_deadline') return data.agent === 'gemini' ? 'info' : 'warn';
    if (stage === 'image_fetch' && reasonCode && !['OK','FETCH_REDIRECT_OK','FETCH_RETRY'].includes(reasonCode)) return 'warn';
    if (stage === 'late_media_registration' && data.lateMediaRegistered === false) return 'warn';
    if (stage === 'media_captured' && (data.fetch > 0 || data.sourceFailures > 0 || data.limit > 0)) return 'warn';
    if (stage === 'image_source_wait_finished' && reasonCode === 'WAKE_WAIT_EXPIRED') return 'warn';
    if (stage === 'tab_selected' && (data.frozen || data.discarded)) return 'warn';
    if (stage?.startsWith('native_focus_')) return FOCUS_FAILURES.has(reasonCode) || data.focusCleanupFailed ? 'warn' : 'info';
    if (['daemon_done','reply_finished','content_done','delivery_confirmed','media_captured'].includes(stage)) return 'info';
  }
  if (event === 'BRIDGE_STATE') {
    if (stage === 'reload_recovery') return ['RELOAD_RECEIVER_MISSING','RELOAD_RECOVERY_INJECTED','RELOAD_RECOVERY_READY'].includes(reasonCode) ? 'info' : 'warn';
    if (['UNAUTHENTICATED','BLOCKED'].includes(data.authState)) return 'warn';
    if (['hello','status_changed'].includes(stage)) return 'info';
  }
  return 'debug';
}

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
 * Pre-configures the built-in Gemini Agent browser extension (`config.js`) so it
 * auto-enables and connects directly to our local port & token without manual popup setup.
 */
export function prepareGeminiExtension(extDir, port, token) {
  const cfgPath = path.join(extDir, 'config.js');
  if (!fs.existsSync(cfgPath)) return false;

  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const tok = String(token || 'gemini-bridge');
  const next = [
    '// Auto-managed by Dwell BridgeManager / SetupService.',
    `export const DEFAULT_BRIDGE_CONFIG = ${JSON.stringify({ enabled: true, wsUrl, token: tok, preferMode: 'agent' }, null, 2)};`,
    '',
  ].join('\n');
  const orig = fs.readFileSync(cfgPath, 'utf8');
  if (next !== orig) fs.writeFileSync(cfgPath, next, 'utf8');
  return true;
}

/**
 * Pre-configures the built-in Meta Muse browser extension (`config.js`) so it
 * auto-enables and connects directly to our local port & token without manual popup setup.
 */
export function prepareMuseExtension(extDir, port, token) {
  const cfgPath = path.join(extDir, 'config.js');
  if (!fs.existsSync(cfgPath)) return false;

  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const tok = String(token || 'muse-local');
  const next = [
    '// Auto-managed by Dwell BridgeManager / SetupService.',
    `export const DEFAULT_BRIDGE_CONFIG = ${JSON.stringify({ enabled: true, wsUrl, token: tok }, null, 2)};`,
    '',
  ].join('\n');
  const orig = fs.readFileSync(cfgPath, 'utf8');
  if (next !== orig) fs.writeFileSync(cfgPath, next, 'utf8');
  return true;
}

const DEFAULT_SPECS = {
  muse: {
    label: 'Meta Muse 桥',
    builtin: true,
    builtinDir: (rootDir) => path.join(rootDir, 'src', 'muse-agent-bridge'),
    entry: 'daemon.mjs',
    args: ['daemon.mjs'],
    defaultPort: 8787,
    allowAnyLocalPort: true,
    buildEnv: (cfg, port, _entryDir, rootDir) => ({
      MUSE_BRIDGE_PORT: String(port),
      MUSE_BRIDGE_TOKEN: cfg.api_key || 'muse-local',
      MUSE_BRIDGE_ATTACHMENTS_DIR: path.join(rootDir, 'data', 'muse-attachments'),
    }),
    prepare: (dir, cfg, port) => prepareMuseExtension(path.join(dir, 'extension'), port, cfg.api_key || 'muse-local'),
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
        logger.info('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'install',operation:'clone'}));
        this._notify(e, `首次启动：正在拉取 ${e.spec.label}…`);
        fs.rmSync(e.dir, { recursive: true, force: true });
        await runCmd('git', ['clone', '--depth', '1', e.spec.repo, e.dir], this.rootDir);
        installDeps = !fs.existsSync(nodeModulesPath) && needsDependencies(e.dir, hasBuild);
      }
      if (installDeps) {
        e.detail = '正在安装依赖…';
        logger.info('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'install',operation:'dependencies'}));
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
        logger.info('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'install',operation:'build'}));
        this._notify(e, `正在编译 ${e.spec.label} 扩展…`);
        await runCmd(npmBin, e.spec.buildArgs || ['run', 'build'], e.dir);
      }
      return true;
    } catch (err) {
      e.state = 'error';
      e.detail = '安装失败';
      logger.error('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'install',result:'error',reasonCode:diagnosticError(err)}));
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
        logger.info('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,port:e.port,mode:'external',status:'running'}));
        this._notify(e);
      } else {
        e.state = 'port_conflict';
        e.detail = `端口 ${e.port} 被其他程序占用`;
        logger.warn('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,port:e.port,result:'error',reasonCode:'PORT_CONFLICT'}));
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

    logger.info('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,port:e.port,mode:'managed',stage:'starting'}));
    this._notify(e, `正在启动 ${e.spec.label} (:${e.port})…`);

    const child = spawn(process.execPath, spawnArgs, {
      cwd: e.dir,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    e.child = child;

    let unclassifiedStderr = false;
    const pendingLines = { stdout: '', stderr: '' };
    const logLine = (line,isErr) => {
      if (!line.trim()) return;
      const record=sanitizeBridgeChildLine(line,e.key);
      if (record) logger.log(bridgeChildLogLevel(record),'bridge',record);
      else if (isErr&&!unclassifiedStderr) {
        unclassifiedStderr=true;
        logger.warn('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'child_stderr',reasonCode:'UNCLASSIFIED_STDERR'}));
      }
    };
    const logOut = (chunk, isErr) => {
      const key=isErr?'stderr':'stdout';
      const lines=(pendingLines[key]+chunk.toString('utf8')).split(/\r?\n/);
      pendingLines[key]=lines.pop()||'';
      if(pendingLines[key].length>65536) { pendingLines[key]=''; logLine('oversized stream line',isErr); }
      for(const line of lines) if(line.length<=65536) logLine(line,isErr);
    };
    child.stdout.on('data', (c) => logOut(c, false));
    child.stderr.on('data', (c) => logOut(c, true));

    child.on('error', (err) => {
      if (e.child !== child) return;
      clearInterval(e.probe);
      e.child = null;
      e.state = 'error';
      e.detail = `启动失败: ${diagnosticError(err)}`;
      logger.error('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'spawn',result:'error',reasonCode:diagnosticError(err)}));
      this._notify(e, `${e.spec.label} 启动失败: ${diagnosticError(err)}`, 'error');
    });

    child.on('exit', (code) => {
      logLine(pendingLines.stdout,false);logLine(pendingLines.stderr,true);
      logger.log(code===0?'info':'warn','bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,status:'exited',result:code===0?'success':'error',statusCode:code}));
      if (e.child !== child) return;
      clearInterval(e.probe);
      e.child = null;
      if (this._stopped) return;
      e.state = code === 0 ? 'stopped' : 'error';
      e.detail = code === 0 ? '已退出' : `异常退出 (${code})`;
      this._notify(
        e,
        `${e.spec.label} 已停止 (${e.detail})`,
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
        const previous = this.bridges[e.key]?.lastHealth;
        const prevExt = previous?.extensionConnected;
        const h = await this.bridges[e.key]?.checkHealth();
        if (this._stopped || e.child !== child) {
          clearInterval(e.probe);
          return;
        }
        const pageChanged = h?.ok && (previous?.tabFrozen !== h.tabFrozen || previous?.tabDiscarded !== h.tabDiscarded);
        if (pageChanged) logger.log(h.tabFrozen || h.tabDiscarded ? 'warn' : 'debug','bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'page_state',tabFrozen:h.tabFrozen,tabDiscarded:h.tabDiscarded}));
        if (h?.ok && e.state !== 'running') {
          e.state = 'running';
          e.detail = '运行中';
          logger.info('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,status:'running',port:e.port,retryCount:tries}));
          this._notify(e, `${e.spec.label} 已就绪`);
        } else if (h?.extensionConnected !== prevExt || pageChanged) {
          if (h?.extensionConnected !== prevExt) logger.debug('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'extension_state',connected:h?.extensionConnected}));
          this._notify(e);
        }
        if (h?.ok && h.extensionConnected !== false) {
          clearInterval(e.probe);
        } else if (tries >= 20) {
          clearInterval(e.probe);
          if (e.state === 'starting') {
            e.state = 'error';
            e.detail = '启动超时，请查看日志';
            logger.warn('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,result:'error',reasonCode:'STARTUP_TIMEOUT',retryCount:tries}));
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
    if (pid) { logger.info('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'stop_requested'})); killTreeSync(pid); }
  }

  _stopEntryAsync(e) {
    clearInterval(e.probe);
    e.probe = null;
    const pid = e.child && e.child.exitCode === null ? e.child.pid : null;
    e.child = null;
    if (!pid) return Promise.resolve();
    e.terminatingPid = pid;
    logger.info('bridge',diagnostic('BRIDGE_PROCESS',{agent:e.key,stage:'stop_requested'}));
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
