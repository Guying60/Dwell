import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { logger } from './logger.mjs';

const execFileAsync = promisify(execFile);

const DOCKER_BOTS = [
  { key: 'muse', webPort: 6099, envVar: 'MUSE_QQ' },
  { key: 'gemini', webPort: 6100, envVar: 'GEMINI_QQ' },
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

function readWebuiToken(cfgDir) {
  const file = path.join(cfgDir, 'webui.json');
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j?.token ? String(j.token) : '';
  } catch {
    return '';
  }
}

function ensureNapCatConfigs(napcatDir, config) {
  const port = Number(config.server?.port || 18765);
  const accessToken = String(config.qq?.onebot_access_token || '');
  const webUrls = {};

  for (const bot of DOCKER_BOTS) {
    const qq = Number(config.agents?.[bot.key]?.qq || 0);
    const cfgDir = path.join(napcatDir, 'data', bot.key, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });

    const onebotCfg = {
      network: {
        httpServers: [],
        httpSseServers: [],
        httpClients: [],
        websocketServers: [],
        websocketClients: [
          {
            name: `qq-agent-hub-${bot.key}`,
            enable: true,
            url: `ws://host.docker.internal:${port}/onebot/${bot.key}`,
            messagePostFormat: 'array',
            reportSelfMessage: false,
            reconnectInterval: 5000,
            heartInterval: 30000,
            token: accessToken,
            debug: false,
          },
        ],
      },
      musicSignUrl: '',
      enableLocalFile2Url: false,
      parseMultMsg: false,
      imageDownloadProxy: '',
    };

    const json = JSON.stringify(onebotCfg, null, 2) + '\n';
    fs.writeFileSync(path.join(cfgDir, 'onebot11.json'), json, 'utf8');
    if (qq > 0) {
      fs.writeFileSync(path.join(cfgDir, `onebot11_${qq}.json`), json, 'utf8');
    }

    const webuiPath = path.join(cfgDir, 'webui.json');
    let webToken = readWebuiToken(cfgDir);
    if (!webToken) {
      webToken = crypto.randomBytes(6).toString('hex');
      fs.writeFileSync(
        webuiPath,
        JSON.stringify({ host: '0.0.0.0', port: 6099, token: webToken, loginRate: 10 }, null, 2) + '\n',
        'utf8',
      );
    }
    webUrls[bot.key] = `http://127.0.0.1:${bot.webPort}/webui?token=${encodeURIComponent(webToken)}`;
  }

  return webUrls;
}

function runDockerCompose(args, napcatDir, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', '-f', 'docker-compose.napcat.yml', ...args], {
      cwd: napcatDir,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let errTail = '';
    child.stdout.on('data', (c) => {
      for (const l of c.toString('utf8').split(/\r?\n/)) {
        if (l.trim()) logger.debug('napcat', l.trim());
      }
    });
    child.stderr.on('data', (c) => {
      const s = c.toString('utf8');
      errTail = (errTail + s).slice(-500);
      for (const l of s.split(/\r?\n/)) {
        if (l.trim()) logger.info('napcat', l.trim());
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(errTail.trim().split(/\r?\n/).at(-1) || `docker compose 退出码 ${code}`));
    });
  });
}

export class NapCatDockerHelper {
  constructor(napcatDir) {
    this.napcatDir = napcatDir;
    this.hasDocker = false;
    this.state = 'idle'; // 'idle' | 'starting' | 'running' | 'stopping' | 'error'
    this.detail = '';
    this.webUrls = this._readExistingWebUrls();
    this._busy = null;
    this._probeInitialAsync();
  }

  async _probeInitialAsync() {
    this.hasDocker = await hasDockerCli();
    if (!this.hasDocker) return;
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['ps', '--filter', 'name=napcat-', '--format', '{{.Names}}'],
        { windowsHide: true, timeout: 4000 },
      );
      if (/napcat-(muse|gemini)/.test(stdout) && this.state === 'idle') {
        this.state = 'running';
        this.detail = 'Docker 双 NapCat 容器运行中';
        this.webUrls = this._readExistingWebUrls();
      }
    } catch {}
  }

  _readExistingWebUrls() {
    const out = {};
    for (const bot of DOCKER_BOTS) {
      const tok = readWebuiToken(path.join(this.napcatDir, 'data', bot.key, 'config'));
      out[bot.key] = tok
        ? `http://127.0.0.1:${bot.webPort}/webui?token=${encodeURIComponent(tok)}`
        : `http://127.0.0.1:${bot.webPort}/webui`;
    }
    return out;
  }

  getStatus() {
    return {
      hasDocker: this.hasDocker,
      state: this.state,
      detail: this.detail,
      webUrls: this.webUrls,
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
      throw new Error('本机未安装 Docker，请直接使用「方式一 · Windows 桌面版」');
    }
    if (!(await isDockerRunning())) {
      const started = launchDockerDesktop();
      throw new Error(
        started
          ? 'Docker Desktop 未运行，已为你自动启动！请等右下角鲸鱼图标就绪后（约 15 秒）再点一次'
          : 'Docker 服务未运行，请先打开 Docker Desktop 后再点一次',
      );
    }

    this.state = 'starting';
    this.detail = '正在写入配置并拉起双 NapCat 容器（首次需拉取镜像）…';
    onUpdate?.();

    this.webUrls = ensureNapCatConfigs(this.napcatDir, config);
    const env = Object.fromEntries(
      DOCKER_BOTS.map((bot) => [bot.envVar, String(config.agents?.[bot.key]?.qq || '')]),
    );

    try {
      await runDockerCompose(['up', '-d'], this.napcatDir, env);
      this.state = 'running';
      this.detail = '双 NapCat 容器已运行，点击下方两个扫码入口登录即可';
      logger.info('napcat', 'Docker 双 NapCat 容器启动成功', 'muse=:6099 gemini=:6100');
      onUpdate?.();
      return this.getStatus();
    } catch (err) {
      this.state = 'error';
      this.detail = err.message;
      logger.error('napcat', `Docker 启动 NapCat 失败: ${err.message}`);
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
      await runDockerCompose(['down'], this.napcatDir, {});
      this.state = 'idle';
      this.detail = '容器已停止';
      logger.info('napcat', 'Docker 双 NapCat 容器已停止');
    } catch (err) {
      this.state = 'error';
      this.detail = err.message;
      logger.error('napcat', `Docker 停止 NapCat 失败: ${err.message}`);
      throw err;
    } finally {
      onUpdate?.();
    }
  }
}
