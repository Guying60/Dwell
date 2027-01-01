import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { diagnostic, logger } from './logger.mjs';

const execFileAsync = promisify(execFile);

const COMPOSE_FILE = 'docker-compose.llbot.yml';
const EXAMPLE_BOT_QQ = { muse: 200000001, gemini: 200000002 };

const DOCKER_BOTS = [
  { key: 'muse', webPort: 3081, envVar: 'MUSE_QQ' },
  { key: 'gemini', webPort: 3082, envVar: 'GEMINI_QQ' },
];

async function hasDockerCli() {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    await execFileAsync(cmd, ['docker'], { windowsHide: true, timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

async function isDockerRunning() {
  try {
    await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      windowsHide: true,
      timeout: 4000,
    });
    return true;
  } catch {
    return false;
  }
}

function launchDockerDesktop() {
  if (process.platform !== 'win32') return false;
  const exe = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe');
  if (!fs.existsSync(exe)) return false;
  const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return true;
}

function readTrimmedFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

export function extractDockerError(stderrText, exitCode) {
  const lines = String(stderrText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const specific = lines.find(
    (l) =>
      /pull access denied|unauthorized|manifest unknown|failed to resolve|dial tcp|connection refused|no matching manifest|timeout/i.test(
        l,
      ),
  );
  if (specific) return specific;
  const daemonErr = lines.find((l) => /^Error response from daemon:/i.test(l) && !/No such image:/i.test(l));
  if (daemonErr) return daemonErr;
  return lines.at(-1) || `docker compose 退出码 ${exitCode}`;
}

export function ensureLlbotDataFiles(llbotDir, config) {
  const authToken = String(config.qq?.llbot_auth_token || '').trim();
  let webuiPassword = '';
  for (const bot of DOCKER_BOTS) {
    webuiPassword = readTrimmedFile(path.join(llbotDir, 'data', bot.key, 'webui_token.txt'));
    if (webuiPassword) break;
  }
  if (!webuiPassword) {
    webuiPassword = crypto.randomBytes(6).toString('hex');
  }

  const webUrls = {};
  let hasAuthToken = Boolean(authToken);
  for (const bot of DOCKER_BOTS) {
    const dataDir = path.join(llbotDir, 'data', bot.key);
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'webui_token.txt'), `${webuiPassword}\n`, 'utf8');

    const authFile = path.join(dataDir, 'auth_token.txt');
    if (authToken) {
      fs.writeFileSync(authFile, `${authToken}\n`, 'utf8');
    } else if (readTrimmedFile(authFile)) {
      hasAuthToken = true;
    }
    webUrls[bot.key] = `http://127.0.0.1:${bot.webPort}`;
  }

  return { webUrls, webuiPassword, hasAuthToken };
}

function runDockerCompose(args, llbotDir, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', '-f', COMPOSE_FILE, ...args], {
      cwd: llbotDir,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let errBuf = '';
    // Compose output may contain resolved environment values or local paths.
    // Drain stdout, retain bounded stderr only for the existing UI error classifier.
    child.stdout.resume();
    child.stderr.on('data', (c) => {
      const s = c.toString('utf8');
      errBuf = (errBuf + s).slice(-2000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(extractDockerError(errBuf, code)));
    });
  });
}

export async function quickLoginViaWebui({ webPort, password, qq, canLogin, fetcher = fetch }) {
  if (![3081, 3082].includes(webPort) || !canLogin()) return 'cancelled';
  if (!password) return 'auth_required';
  const headers = { 'X-Webui-Token': crypto.createHash('sha256').update(password).digest('hex') };
  const call = async (route, body, timeout = 5000) => {
    const res = await fetcher(`http://127.0.0.1:${webPort}/api/${route}`, {
      headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    if (res.status === 401 || res.status === 403) return { authRequired: true };
    if (!res.ok) return {};
    return await res.json();
  };
  let stage = 'inspect_login';
  try {
    const inspectLogin = async () => {
      const info = await call('login-info');
      if (info.authRequired) return 'auth_required';
      const data = info.data;
      if (!info.success || data?.mode !== 'direct' || data.ntProtocol !== true || data.loginMethod !== 'qr' ||
          (data.uin && String(data.uin) !== qq)) return 'failed';
      return data.online === true ? 'already_online' : data.online === false ? 'offline' : 'failed';
    };
    const before = await inspectLogin();
    if (before !== 'offline') return before;
    stage = 'check_cache';
    const list = await call('quick-login-list');
    if (list.authRequired) return 'auth_required';
    if (!list.success || list.data?.ready !== true ||
        !Array.isArray(list.data.LocalLoginInfoList) ||
        !list.data.LocalLoginInfoList.some(a => String(a?.uin) === qq)) return 'no_cache';
    // A person may have signed in while these reads were in flight.
    stage = 'recheck_login';
    const after = await inspectLogin();
    if (after !== 'offline') return after;
    if (!canLogin()) return 'cancelled';
    stage = 'submit_login';
    const result = await call('quick-login', { uin: qq }, 65000);
    if (result.authRequired) return 'auth_required';
    return result.success === true && result.data?.result === '0' ? 'accepted' : 'failed';
  } catch { logger.warn('llbot', diagnostic('QQ_QUICK_LOGIN', { stage, result: 'failed', reasonCode: 'WEBUI_REQUEST_FAILED' })); return 'failed'; }
}

export class LlbotDockerHelper {
  constructor(llbotDir) {
    this.llbotDir = llbotDir;
    this.hasDocker = false;
    this.state = 'idle'; // 'idle' | 'starting' | 'running' | 'stopping' | 'error'
    this.detail = '';
    this.webUrls = Object.fromEntries(DOCKER_BOTS.map((b) => [b.key, `http://127.0.0.1:${b.webPort}`]));
    this.webuiPassword = this._readExistingWebuiPassword();
    this.hasAuthToken = this._hasStoredAuthToken();
    this._busy = null;
    this._probeInitialAsync();
  }

  // Only the project's own loopback Docker WebUI may receive its existing password hash.
  async quickLogin(key, qq, canLogin) {
    const bot = DOCKER_BOTS.find(item => item.key === key);
    if (!bot || !canLogin()) return 'cancelled';
    const format = '{{json .State.Running}}|{{json .NetworkSettings.Ports}}|{{json (index .Config.Labels "com.docker.compose.project.working_dir")}}|{{json (index .Config.Labels "com.docker.compose.service")}}';
    try {
      const { stdout } = await execFileAsync('docker', ['inspect', '--format', format, `llbot-${key}`], { windowsHide: true, timeout: 4000 });
      const [running, ports, dir, service] = stdout.trim().split('|').map(x => JSON.parse(x));
      const bindings = ports?.['3080/tcp'];
      // Resolve directory junctions so existing containers remain associated
      // with the same data after a Windows project directory rename.
      const sameDir = typeof dir === 'string' && (process.platform === 'win32'
        ? fs.realpathSync.native(dir).toLowerCase() === fs.realpathSync.native(this.llbotDir).toLowerCase()
        : path.resolve(dir) === path.resolve(this.llbotDir));
      if (!running || !sameDir || service !== `llbot-${key}` || bindings?.length !== 1 ||
          bindings[0].HostIp !== '127.0.0.1' || bindings[0].HostPort !== String(bot.webPort)) {
        logger.warn('llbot', diagnostic('QQ_QUICK_LOGIN', { agent: key, stage: 'container_check', result: 'failed', reasonCode: 'CONTAINER_MISMATCH' }));
        return 'failed';
      }
    } catch { logger.warn('llbot', diagnostic('QQ_QUICK_LOGIN', { agent: key, stage: 'container_check', result: 'failed', reasonCode: 'INSPECT_FAILED' })); return 'failed'; }
    if (!canLogin()) return 'cancelled';
    const password = readTrimmedFile(path.join(this.llbotDir, 'data', key, 'webui_token.txt'));
    if (!password) return 'auth_required';
    return quickLoginViaWebui({ webPort: bot.webPort, password, qq, canLogin });
  }

  _readExistingWebuiPassword() {
    for (const bot of DOCKER_BOTS) {
      const pw = readTrimmedFile(path.join(this.llbotDir, 'data', bot.key, 'webui_token.txt'));
      if (pw) return pw;
    }
    return '';
  }

  _hasStoredAuthToken() {
    return DOCKER_BOTS.some((bot) => Boolean(readTrimmedFile(path.join(this.llbotDir, 'data', bot.key, 'auth_token.txt'))));
  }

  async _probeInitialAsync() {
    this.hasDocker = await hasDockerCli();
    if (!this.hasDocker) return;
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['ps', '--filter', 'name=llbot-', '--format', '{{.Names}}'],
        { windowsHide: true, timeout: 4000 },
      );
      if (/llbot-(muse|gemini)/.test(stdout) && this.state === 'idle') {
        this.state = 'running';
        this.detail = 'Docker 双 LuckyLilliaBot 容器运行中';
        this.webuiPassword = this._readExistingWebuiPassword();
        this.hasAuthToken = this._hasStoredAuthToken();
      }
    } catch {}
  }

  getStatus(config = null) {
    const hasAuth = Boolean(config?.qq?.llbot_auth_token) || this.hasAuthToken || this._hasStoredAuthToken();
    return {
      hasDocker: this.hasDocker,
      state: this.state,
      detail: this.detail,
      webUrls: this.webUrls,
      webuiPassword: this.webuiPassword || this._readExistingWebuiPassword(),
      hasAuthToken: hasAuth,
    };
  }

  start(config, onUpdate) {
    if (this._busy) return this._busy;
    this._busy = this._startImpl(config, onUpdate).finally(() => {
      this._busy = null;
    });
    return this._busy;
  }

  async _startImpl(config, onUpdate) {
    if (!this.hasDocker) this.hasDocker = await hasDockerCli();
    if (!this.hasDocker) {
      throw new Error('本机未安装 Docker，请直接使用「Windows 桌面版」');
    }
    if (!(await isDockerRunning())) {
      const started = launchDockerDesktop();
      throw new Error(
        started
          ? 'Docker Desktop 未运行，已为你自动启动！请等右下角鲸鱼图标就绪后（约 15 秒）再点一次'
          : 'Docker 服务未运行，请先打开 Docker Desktop 后再点一次',
      );
    }

    const prep = ensureLlbotDataFiles(this.llbotDir, config);
    this.webUrls = prep.webUrls;
    this.webuiPassword = prep.webuiPassword;
    this.hasAuthToken = prep.hasAuthToken;

    this.state = 'starting';
    this.detail = '正在拉取并启动双 LuckyLilliaBot 容器（首次需拉取镜像与插件）…';
    onUpdate?.();

    const env = {
      HUB_PORT: String(config.server?.port || 18765),
      ONEBOT_ACCESS_TOKEN: String(config.qq?.onebot_access_token || ''),
    };
    for (const bot of DOCKER_BOTS) {
      const qq = Number(config.agents?.[bot.key]?.qq || 0);
      env[bot.envVar] = qq > 0 && qq !== EXAMPLE_BOT_QQ[bot.key] ? String(qq) : '';
    }

    try {
      await runDockerCompose(['up', '-d'], this.llbotDir, env);
      this.state = 'running';
      this.detail = '双 LuckyLilliaBot 容器已运行，复制 WebUI 密码后点下方两个扫码入口登录即可';
      logger.info('llbot', 'Docker 双 LuckyLilliaBot 容器启动成功', 'muse=:3081 gemini=:3082');
      onUpdate?.();
      return this.getStatus(config);
    } catch (err) {
      this.state = 'error';
      this.detail = err.message;
      logger.error('llbot', diagnostic('DOCKER_COMPOSE', { action: 'start', result: 'failed', reasonCode: 'COMPOSE_FAILED' }));
      onUpdate?.();
      throw err;
    }
  }

  stop(onUpdate) {
    if (this._busy) return this._busy;
    this._busy = this._stopImpl(onUpdate).finally(() => {
      this._busy = null;
    });
    return this._busy;
  }

  async _stopImpl(onUpdate) {
    if (!this.hasDocker || !(await isDockerRunning())) {
      this.state = 'idle';
      this.detail = '';
      onUpdate?.();
      return;
    }
    this.state = 'stopping';
    this.detail = '正在停止 Docker 容器…';
    onUpdate?.();
    try {
      await runDockerCompose(['down'], this.llbotDir, {});
      this.state = 'idle';
      this.detail = '容器已停止';
      logger.info('llbot', 'Docker 双 LuckyLilliaBot 容器已停止');
    } catch (err) {
      this.state = 'error';
      this.detail = err.message;
      logger.error('llbot', diagnostic('DOCKER_COMPOSE', { action: 'stop', result: 'failed', reasonCode: 'COMPOSE_FAILED' }));
      throw err;
    } finally {
      onUpdate?.();
    }
  }
}
