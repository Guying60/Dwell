import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { detectMuseChannel, findChromiumExe, prepareGeminiExtension } from './bridge-manager.mjs';
import { LlbotDockerHelper } from './llbot-docker.mjs';
import { logger } from './logger.mjs';

const MUSE_LOGIN_SCRIPT = [
  "import fs from 'node:fs';",
  "import { driver } from './muse-driver.mjs';",
  'const r = await driver.login(300000);',
  'if (r && r.loggedIn) {',
  "  fs.writeFileSync('.muse-logged-in', JSON.stringify({ loggedIn: true, at: Date.now() }));",
  '  await driver.close();',
  '  process.exit(0);',
  '}',
  'await driver.close().catch(() => {});',
  'process.exit(1);',
].join(' ');

/**
 * Encapsulates onboarding environment inspection and local environment actions
 * (Muse login, Gemini Agent extension bootstrap, Docker LuckyLilliaBot lifecycle).
 */
export class SetupService {
  constructor({
    rootDir,
    config,
    onebot,
    bridges,
    bridgeManager = null,
    onStateChange = () => {},
    onNotice = () => {},
    onEnableDockerBind = null,
  }) {
    this.rootDir = rootDir;
    this.config = config;
    this.onebot = onebot;
    this.bridges = bridges;
    this.bridgeManager = bridgeManager;
    this.onStateChange = onStateChange;
    this.onNotice = onNotice;
    this.onEnableDockerBind = onEnableDockerBind;

    this.paths = {
      museDir: path.join(rootDir, 'vendor', 'Muse-Chat-MCP'),
      geminiExtDir: path.join(rootDir, 'src', 'gemini-agent-bridge', 'extension'),
      llbotDir: path.join(rootDir, 'llbot-configs'),
    };
    this.llbotDocker = new LlbotDockerHelper(this.paths.llbotDir);
    this._geminiPollTimer = null;
    this._timers = new Set();
    this._museLoginChild = null;
  }

  getStatus(bridgeProcs = this.bridgeManager ? this.bridgeManager.getStatus() : {}) {
    const { museDir, geminiExtDir } = this.paths;
    const museInstalled = fs.existsSync(path.join(museDir, 'muse-server.mjs'));
    const museVerifiedMarker = fs.existsSync(path.join(museDir, '.muse-logged-in'));
    const museLiveLoggedIn = this.bridges.muse?.lastHealth?.museLoggedIn;
    const museHasLogin = museLiveLoggedIn === true || (museLiveLoggedIn !== false && museVerifiedMarker);
    const geminiExtReady = fs.existsSync(path.join(geminiExtDir, 'manifest.json'));

    const configDone =
      this.config.qq.group_id > 0 &&
      this.config.qq.group_id !== 123456789 &&
      this.config.qq.owner_qq !== 100000001;

    const museOk = Boolean(this.bridges.muse?.lastHealth?.ok);
    const geminiOk = Boolean(this.bridges.gemini?.lastHealth?.ok);
    const geminiExtConn = this.bridges.gemini?.lastHealth?.extensionConnected;
    const geminiAuthState = this.bridges.gemini?.lastHealth?.authState || null;
    const museProc = bridgeProcs.muse;
    const geminiProc = bridgeProcs.gemini;
    const geminiPort = geminiProc?.port || 8765;
    const geminiWsUrl = `ws://127.0.0.1:${geminiPort}/ws`;
    const geminiToken = this.config.agents?.gemini?.api_key || 'gemini-bridge';

    const conflicts = [
      museProc?.state === 'port_conflict' ? `${museProc.port || 8787} (Muse)` : null,
      geminiProc?.state === 'port_conflict' ? `${geminiPort} (Gemini)` : null,
    ].filter(Boolean);
    const booting =
      ['installing', 'starting'].includes(museProc?.state) ||
      ['installing', 'starting'].includes(geminiProc?.state);
    const bridgesDone = museOk && geminiOk;

    const museCustom = museProc?.managed === false;
    const museLoginDone = museCustom ? museOk : museHasLogin && museOk;
    const geminiCustom = geminiProc?.managed === false;
    const geminiLoggedInOk = geminiAuthState !== 'UNAUTHENTICATED' && geminiAuthState !== 'BLOCKED';
    const geminiExtDone = geminiCustom
      ? geminiOk
      : geminiExtReady && geminiOk && geminiExtConn === true && geminiLoggedInOk;

    const qqMuse = this.onebot.isConnected('muse');
    const qqGemini = this.onebot.isConnected('gemini');
    const llbotDone = qqMuse && qqGemini;
    const dockerStatus = this.llbotDocker.getStatus(this.config);

    const steps = [
      {
        id: 'config',
        title: '填写 QQ 群与账号',
        status: configDone ? 'ok' : 'pending',
        done: configDone,
        summary: configDone
          ? `群 ${this.config.qq.group_id} · 主人 ${this.config.qq.owner_name}`
          : '目前还是示例群号，请填写你的真实 QQ 群号和两个小号',
      },
      {
        id: 'bridges',
        title: '本地桥接服务',
        status: bridgesDone ? 'ok' : conflicts.length ? 'error' : booting || museOk || geminiOk ? 'warn' : 'pending',
        done: bridgesDone,
        summary: bridgesDone
          ? 'Muse 桥接与内置 Gemini Agent 桥接均在线'
          : conflicts.length
            ? `端口被其他程序占用：${conflicts.join('、')}，请停止占用程序或改端口`
            : booting
              ? '正在后台准备或启动本地桥接…'
              : `已在线 ${(museOk ? 1 : 0) + (geminiOk ? 1 : 0)}/2 个桥接`,
        conflicts,
      },
      {
        id: 'muse_login',
        title: 'Meta Muse 账号登录',
        status: museLoginDone ? 'ok' : museHasLogin ? 'warn' : 'pending',
        done: museLoginDone,
        installed: museInstalled,
        hasProfile: museHasLogin,
        summary: museLoginDone
          ? '已验证 Muse 登录态且桥接在线（支持双向图片）'
          : !museInstalled && !museCustom
            ? '等待自动拉取 Muse-Chat-MCP（可点上方一键拉起）'
            : museLiveLoggedIn === false
              ? 'Muse 浏览器未登录，请点击下方按钮完成 Meta 登录'
              : museHasLogin
                ? '已有登录态，等待 Muse 桥接就绪'
                : '尚未完成登录：需在独立浏览器窗口登录一次 Meta Muse（或配置 CDP 复用当前浏览器）',
      },
      {
        id: 'gemini_ext',
        title: 'Gemini Agent 扩展与登录',
        status: geminiExtDone ? 'ok' : geminiExtReady ? 'warn' : 'pending',
        done: geminiExtDone,
        extReady: geminiExtReady,
        extPath: geminiExtDir,
        wsUrl: geminiWsUrl,
        token: geminiToken,
        extensionConnected: geminiExtConn,
        summary: geminiExtDone
          ? '内置 Gemini Agent 扩展已连通（支持 /agent 对话、双向图片与远程授权）'
          : geminiExtConn === true && geminiAuthState === 'UNAUTHENTICATED'
            ? '扩展已连通，请在浏览器打开 https://gemini.google.com/agent 并完成 Google 登录'
            : geminiExtConn === true && geminiAuthState === 'BLOCKED'
              ? '扩展已连通，但 Gemini 页面触发了人机验证，请在浏览器处理后重新检测'
              : geminiExtReady
                ? '内置零构建扩展已就绪，端口和 Token 已自动预填，选「主浏览器」或「独立窗口」加载即可连通'
                : '内置 Gemini Agent 扩展目录缺失',
      },
      {
        id: 'llbot',
        title: '接入两个 QQ 小号 (LuckyLilliaBot)',
        status: llbotDone
          ? 'ok'
          : qqMuse || qqGemini || dockerStatus.state === 'starting' || dockerStatus.state === 'running'
            ? 'warn'
            : 'pending',
        done: llbotDone,
        museConnected: qqMuse,
        geminiConnected: qqGemini,
        docker: dockerStatus,
        summary: llbotDone
          ? `${this.config.agents?.muse?.display_name || '八千代'}与 ${this.config.agents?.gemini?.display_name || 'Gemini'} 两个 QQ 小号均已连通`
          : qqMuse || qqGemini
            ? `已连入 ${(qqMuse ? 1 : 0) + (qqGemini ? 1 : 0)}/2 个小号`
            : dockerStatus.state === 'starting'
              ? dockerStatus.detail
              : dockerStatus.state === 'running'
                ? 'Docker 双小号已启动，复制 WebUI 密码后点下方扫码登录即可自动连通'
                : '未接 QQ 小号（支持 LuckyLilliaBot 桌面版或 Docker 一键拉起双小号）',
      },
    ];

    return {
      completed: steps.filter((s) => s.done).length,
      total: steps.length,
      steps,
      paths: this.paths,
    };
  }

  _requireGeminiExtReady() {
    if (!fs.existsSync(path.join(this.paths.geminiExtDir, 'manifest.json'))) {
      throw new Error('Gemini 扩展尚未编译完成，请先点「一键安装/拉起」稍等片刻');
    }
    const geminiPort = this.bridgeManager?.getStatus()?.gemini?.port || 8765;
    const geminiToken = this.config.agents?.gemini?.api_key || 'gemini-bridge';
    prepareGeminiExtension(this.paths.geminiExtDir, geminiPort, geminiToken);
    return geminiPort;
  }

  _scheduleTimer(fn, delayMs) {
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      fn();
    }, delayMs);
    timer.unref();
    this._timers.add(timer);
  }

  async runAction(action) {
    if (action === 'gemini_main_setup') {
      this._requireGeminiExtReady();
      const exe = findChromiumExe();
      const isEdge = /msedge/i.test(exe || '');
      logger.info('setup', '已预配置主浏览器 Gemini 扩展并开启连通监听', this.paths.geminiExtDir);

      clearInterval(this._geminiPollTimer);
      let polls = 0;
      let checking = false;
      this._geminiPollTimer = setInterval(async () => {
        if (checking) return;
        checking = true;
        polls += 1;
        try {
          const h = await this.bridges.gemini?.checkHealth();
          this.onStateChange();
          if ((h?.extensionConnected && h?.authState !== 'UNAUTHENTICATED') || polls >= 60) {
            clearInterval(this._geminiPollTimer);
            this._geminiPollTimer = null;
            if (h?.extensionConnected) {
              this.onNotice('Gemini Agent 主浏览器扩展已成功连通！', 'info');
            }
          }
        } finally {
          checking = false;
        }
      }, 2500);
      this._geminiPollTimer.unref();

      return {
        ok: true,
        extPath: this.paths.geminiExtDir,
        extPage: isEdge ? 'edge://extensions/' : 'chrome://extensions/',
        browser: isEdge ? 'Edge' : 'Chrome',
      };
    }

    if (action === 'gemini_launch') {
      const geminiPort = this._requireGeminiExtReady();
      const exe = findChromiumExe();
      if (!exe) throw new Error('未在本机找到 Edge 或 Chrome 浏览器');

      const profileDir = path.join(this.rootDir, 'data', 'gemini-profile');
      const child = spawn(
        exe,
        [
          `--user-data-dir=${profileDir}`,
          `--load-extension=${this.paths.geminiExtDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          'https://gemini.google.com/agent',
        ],
        { detached: true, stdio: 'ignore' },
      );
      child.on('error', (err) => logger.warn('setup', `启动 Gemini 浏览器失败: ${err.message}`));
      child.unref();

      logger.info('setup', '已一键启动预装扩展的 Gemini 浏览器', `${path.basename(exe)} -> :${geminiPort}`);
      for (const ms of [2500, 5000, 8500]) {
        this._scheduleTimer(async () => {
          await this.bridges.gemini?.checkHealth();
          this.onStateChange();
        }, ms);
      }
      return { ok: true };
    }

    if (action === 'muse_login') {
      if (!fs.existsSync(path.join(this.paths.museDir, 'muse-driver.mjs'))) {
        throw new Error('Muse-Chat-MCP 尚未安装，请先点击「一键拉起」完成首次拉取');
      }
      if (this._museLoginChild && this._museLoginChild.exitCode === null) {
        throw new Error('Muse 登录窗口已在运行中，请在已打开的浏览器窗口完成登录');
      }

      const channel = detectMuseChannel();
      const markerFile = path.join(this.paths.museDir, '.muse-logged-in');
      const child = spawn(process.execPath, ['--input-type=module', '-e', MUSE_LOGIN_SCRIPT], {
        cwd: this.paths.museDir,
        env: {
          ...process.env,
          MUSE_CHANNEL: channel,
          ...(this.config.agents?.muse?.muse_cdp ? { MUSE_CDP: this.config.agents.muse.muse_cdp } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this._museLoginChild = child;

      child.stderr.on('data', (c) => {
        const msg = c.toString('utf8').trim();
        if (msg) logger.warn('bridge', `[Muse登录] ${msg}`);
      });
      child.on('error', (err) => {
        if (this._museLoginChild === child) this._museLoginChild = null;
        logger.error('bridge', `拉起 Muse 登录窗口失败: ${err.message}`);
      });
      child.on('exit', async (code) => {
        if (this._museLoginChild === child) this._museLoginChild = null;
        if (code === 0 && fs.existsSync(markerFile)) {
          logger.info('bridge', 'Meta Muse 登录验证成功，登录态已保存');
          this.onNotice('Meta Muse 登录成功，登录态已保存！', 'info');
        } else {
          logger.warn('bridge', 'Meta Muse 登录窗口已关闭，未检测到登录成功');
        }
        await this.bridges.muse?.checkHealth();
        this.onStateChange();
      });

      logger.info('setup', `已拉起 Muse 交互登录窗口 (channel=${channel})`, this.paths.museDir);
      return { ok: true, channel };
    }

    if (action === 'llbot_docker_up') {
      if (this.llbotDocker.state === 'starting') {
        return { ok: true, status: this.llbotDocker.getStatus(this.config) };
      }
      const upPromise = this.llbotDocker.start(this.config, this.onStateChange);
      const race = await Promise.race([
        upPromise
          .then(() => ({ settled: true, ok: true }))
          .catch((err) => ({ settled: true, ok: false, error: err.message })),
        new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 1500)),
      ]);
      if (race.settled && !race.ok) {
        throw new Error(race.error);
      }
      upPromise.catch((err) => this.onNotice(`LuckyLilliaBot Docker 启动失败: ${err.message}`, 'error'));
      this.onEnableDockerBind?.();
      return { ok: true, status: this.llbotDocker.getStatus(this.config) };
    }

    if (action === 'llbot_docker_down') {
      await this.llbotDocker.stop(this.onStateChange);
      return { ok: true };
    }

    throw new Error('Unknown setup action');
  }

  dispose() {
    clearInterval(this._geminiPollTimer);
    this._geminiPollTimer = null;
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
    if (this._museLoginChild && this._museLoginChild.exitCode === null) {
      try { this._museLoginChild.kill(); } catch {}
    }
    this._museLoginChild = null;
  }
}
