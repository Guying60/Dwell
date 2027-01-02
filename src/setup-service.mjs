import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findChromiumExe, prepareGeminiExtension, prepareMuseExtension } from './bridge-manager.mjs';
import { LlbotDockerHelper } from './llbot-docker.mjs';
import { diagnostic, logger } from './logger.mjs';
import { QqRecovery } from './qq-recovery.mjs';

/**
 * Encapsulates onboarding environment inspection and local environment actions
 * (Meta Muse & Gemini Agent browser extension bootstrap, Docker LuckyLilliaBot lifecycle).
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
      museExtDir: path.join(rootDir, 'src', 'muse-agent-bridge', 'extension'),
      geminiExtDir: path.join(rootDir, 'src', 'gemini-agent-bridge', 'extension'),
      llbotDir: path.join(rootDir, 'llbot-configs'),
    };
    this.llbotDocker = new LlbotDockerHelper(this.paths.llbotDir);
    this.qqRecovery = new QqRecovery({
      config, onebot, docker: this.llbotDocker, onChange: onStateChange,
      isBusy: key => Boolean(this.bridges[key]?.isBusy),
    });
    this.qqRecovery.start();
    this._musePollTimer = null;
    this._geminiPollTimer = null;
    this._timers = new Set();
  }

  getStatus(bridgeProcs = this.bridgeManager ? this.bridgeManager.getStatus() : {}) {
    const { museExtDir, geminiExtDir } = this.paths;
    const museExtReady = fs.existsSync(path.join(museExtDir, 'manifest.json'));
    const geminiExtReady = fs.existsSync(path.join(geminiExtDir, 'manifest.json'));

    const configDone =
      this.config.qq.group_id > 0 &&
      this.config.qq.group_id !== 123456789 &&
      this.config.qq.owner_qq !== 100000001;

    const museOk = Boolean(this.bridges.muse?.lastHealth?.ok);
    const museExtConn = this.bridges.muse?.lastHealth?.extensionConnected;
    const museAuthState = this.bridges.muse?.lastHealth?.authState || null;
    const museLiveLoggedIn = this.bridges.muse?.lastHealth?.museLoggedIn;
    const museOutdated = this.bridges.muse?.lastHealth?.extensionOutdated === true;

    const geminiOk = Boolean(this.bridges.gemini?.lastHealth?.ok);
    const geminiExtConn = this.bridges.gemini?.lastHealth?.extensionConnected;
    const geminiAuthState = this.bridges.gemini?.lastHealth?.authState || null;
    const geminiOutdated = this.bridges.gemini?.lastHealth?.extensionOutdated === true;
    const geminiTabBlocked = geminiExtConn === true && (this.bridges.gemini.lastHealth.tabFrozen === true || this.bridges.gemini.lastHealth.tabDiscarded === true);

    const museProc = bridgeProcs.muse;
    const geminiProc = bridgeProcs.gemini;
    const musePort = museProc?.port || 8787;
    const museWsUrl = `ws://127.0.0.1:${musePort}/ws`;
    const museToken = this.config.agents?.muse?.api_key || 'muse-local';

    const geminiPort = geminiProc?.port || 8765;
    const geminiWsUrl = `ws://127.0.0.1:${geminiPort}/ws`;
    const geminiToken = this.config.agents?.gemini?.api_key || 'gemini-bridge';

    const conflicts = [
      museProc?.state === 'port_conflict' ? `${musePort} (Muse)` : null,
      geminiProc?.state === 'port_conflict' ? `${geminiPort} (Gemini)` : null,
    ].filter(Boolean);
    const booting =
      ['installing', 'starting'].includes(museProc?.state) ||
      ['installing', 'starting'].includes(geminiProc?.state);
    const bridgesDone = museOk && geminiOk;

    const museCustom = museProc?.managed === false;
    const museLoggedInOk = museAuthState !== 'UNAUTHENTICATED' && museAuthState !== 'BLOCKED';
    const museLegacyOk = museExtConn == null && museLiveLoggedIn === true;
    const museLoginDone = museCustom
      ? museOk
      : !museOutdated && ((museExtReady && museOk && museExtConn === true && museLoggedInOk) || (museOk && museLegacyOk));

    const geminiCustom = geminiProc?.managed === false;
    const geminiLoggedInOk = geminiAuthState !== 'UNAUTHENTICATED' && geminiAuthState !== 'BLOCKED';
    const geminiExtDone = geminiCustom
      ? geminiOk
      : !geminiTabBlocked && !geminiOutdated && geminiExtReady && geminiOk && geminiExtConn === true && geminiLoggedInOk;

    const accounts = this.onebot.getStatus();
    const qqMuse = accounts.muse?.qqOnline === true;
    const qqGemini = accounts.gemini?.qqOnline === true;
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
          ? '内置 Meta Muse 桥接与 Gemini Agent 桥接均在线'
          : conflicts.length
            ? `端口被其他程序占用：${conflicts.join('、')}，请停止占用程序或改端口`
            : booting
              ? '正在后台准备或启动本地桥接…'
              : `已在线 ${(museOk ? 1 : 0) + (geminiOk ? 1 : 0)}/2 个桥接`,
        conflicts,
      },
      {
        id: 'muse_login',
        title: 'Meta Muse 扩展与登录',
        status: museLoginDone ? 'ok' : museExtReady ? 'warn' : 'pending',
        done: museLoginDone,
        extReady: museExtReady,
        extPath: museExtDir,
        wsUrl: museWsUrl,
        token: museToken,
        extensionConnected: museExtConn,
        summary: museLoginDone
          ? '内置 Meta Muse 扩展已连通。'
          : museOutdated ? this.bridges.muse.lastHealth.detail || '请重载 Meta Muse 扩展'
          : museExtConn === true && museAuthState === 'UNAUTHENTICATED'
            ? '扩展已连通，请在浏览器打开 https://muse.ai/ 并完成 Meta 登录'
            : museExtConn === true && museAuthState === 'BLOCKED'
              ? '扩展已连通，但 Muse 页面触发了人机验证，请在浏览器处理后重新检测'
              : museExtReady
                ? '内置零构建扩展已就绪，端口和 Token 已自动预填，选「主浏览器」或「独立窗口」加载即可连通'
                : '内置 Meta Muse 扩展目录缺失',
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
          ? '内置 Gemini Agent 扩展已连通。'
          : geminiTabBlocked ? this.bridges.gemini.lastHealth.detail || '扩展已连通，但 Gemini 标签页暂不可用'
          : geminiOutdated ? this.bridges.gemini.lastHealth.detail || '请重载 Gemini Agent 扩展'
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
        museConnected: Boolean(accounts.muse?.connected),
        geminiConnected: Boolean(accounts.gemini?.connected),
        docker: dockerStatus,
        recovery: this.qqRecovery?.getStatus() || {},
        summary: llbotDone
          ? '两个 QQ 小号均已在线'
          : accounts.muse?.connected || accounts.gemini?.connected
            ? `已确认 ${Number(qqMuse) + Number(qqGemini)}/2 个 QQ 小号在线，请查看各账号状态`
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

  _requireMuseExtReady() {
    if (!fs.existsSync(path.join(this.paths.museExtDir, 'manifest.json'))) {
      throw new Error('内置 Meta Muse 扩展目录缺失');
    }
    const musePort = this.bridgeManager?.getStatus()?.muse?.port || 8787;
    const museToken = this.config.agents?.muse?.api_key || 'muse-local';
    prepareMuseExtension(this.paths.museExtDir, musePort, museToken);
    return musePort;
  }

  _requireGeminiExtReady() {
    if (!fs.existsSync(path.join(this.paths.geminiExtDir, 'manifest.json'))) {
      throw new Error('内置 Gemini Agent 扩展目录缺失');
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
      logger.info('setup', diagnostic('EXTENSION_PREPARE', { agent: 'gemini', result: 'ready' }));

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
      child.on('error', () => logger.warn('setup', diagnostic('BROWSER_LAUNCH', { agent: 'gemini', result: 'failed', reasonCode: 'SPAWN_FAILED' })));
      child.unref();

      logger.info('setup', diagnostic('BROWSER_LAUNCH', { agent: 'gemini', result: 'started' }));
      for (const ms of [2500, 5000, 8500]) {
        this._scheduleTimer(async () => {
          await this.bridges.gemini?.checkHealth();
          this.onStateChange();
        }, ms);
      }
      return { ok: true };
    }

    if (action === 'muse_main_setup') {
      this._requireMuseExtReady();
      const exe = findChromiumExe();
      const isEdge = /msedge/i.test(exe || '');
      logger.info('setup', diagnostic('EXTENSION_PREPARE', { agent: 'muse', result: 'ready' }));

      clearInterval(this._musePollTimer);
      let polls = 0;
      let checking = false;
      this._musePollTimer = setInterval(async () => {
        if (checking) return;
        checking = true;
        polls += 1;
        try {
          const h = await this.bridges.muse?.checkHealth();
          this.onStateChange();
          if ((h?.extensionConnected && h?.authState !== 'UNAUTHENTICATED') || polls >= 60) {
            clearInterval(this._musePollTimer);
            this._musePollTimer = null;
            if (h?.extensionConnected) {
              this.onNotice('Meta Muse 主浏览器扩展已成功连通！', 'info');
            }
          }
        } finally {
          checking = false;
        }
      }, 2500);
      this._musePollTimer.unref();

      return {
        ok: true,
        extPath: this.paths.museExtDir,
        extPage: isEdge ? 'edge://extensions/' : 'chrome://extensions/',
        browser: isEdge ? 'Edge' : 'Chrome',
      };
    }

    if (action === 'muse_launch' || action === 'muse_login') {
      const musePort = this._requireMuseExtReady();
      const exe = findChromiumExe();
      if (!exe) throw new Error('未在本机找到 Edge 或 Chrome 浏览器');

      const profileDir = path.join(this.rootDir, 'data', 'muse-profile');
      const child = spawn(
        exe,
        [
          `--user-data-dir=${profileDir}`,
          `--load-extension=${this.paths.museExtDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          'https://muse.ai/',
        ],
        { detached: true, stdio: 'ignore' },
      );
      child.on('error', () => logger.warn('setup', diagnostic('BROWSER_LAUNCH', { agent: 'muse', result: 'failed', reasonCode: 'SPAWN_FAILED' })));
      child.unref();

      logger.info('setup', diagnostic('BROWSER_LAUNCH', { agent: 'muse', result: 'started' }));
      for (const ms of [2500, 5000, 8500]) {
        this._scheduleTimer(async () => {
          await this.bridges.muse?.checkHealth();
          this.onStateChange();
        }, ms);
      }
      return { ok: true };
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
    this.qqRecovery?.stop();
    clearInterval(this._musePollTimer);
    this._musePollTimer = null;
    clearInterval(this._geminiPollTimer);
    this._geminiPollTimer = null;
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
  }
}
