import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAutoStartEnabled, isAutoStartSupported, setAutoStartEnabled } from './autostart.mjs';
import { detectMuseChannel, findChromiumExe, prepareGeminiExtension } from './bridge-manager.mjs';
import { logger } from './logger.mjs';
import { NapCatDockerHelper } from './napcat-docker.mjs';
import { acceptWebSocketUpgrade, verifyOneBotToken } from './ws-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, 'web');

function openFolder(dirPath) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['explorer.exe', [dirPath]]
      : process.platform === 'darwin'
        ? ['open', [dirPath]]
        : ['xdg-open', [dirPath]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * Serves a file from src/web (the dashboard UI). Returns false if not found / outside WEB_DIR.
 */
async function serveStatic(req, res, relPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    return false;
  }
  const filePath = path.resolve(WEB_DIR, decoded);
  if (!filePath.startsWith(WEB_DIR + path.sep)) return false;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return false;
    const etag = `W/"${stat.size}-${stat.mtimeMs}"`;
    const headers = { 'Cache-Control': 'no-cache', ETag: etag };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    const data = await fs.promises.readFile(filePath);
    res.writeHead(200, {
      ...headers,
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function saveConfigFile(configPath, config) {
  if (!configPath) return;
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
}

function applyConfigPatch(config, patch) {
  const num = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  };
  if (patch.qq && typeof patch.qq === 'object') {
    if (patch.qq.group_id !== undefined) config.qq.group_id = num(patch.qq.group_id, config.qq.group_id);
    if (patch.qq.owner_qq !== undefined) config.qq.owner_qq = num(patch.qq.owner_qq, config.qq.owner_qq);
    if (patch.qq.owner_name !== undefined) config.qq.owner_name = String(patch.qq.owner_name).trim() || config.qq.owner_name;
    if (patch.qq.onebot_access_token !== undefined) config.qq.onebot_access_token = String(patch.qq.onebot_access_token).trim();
  }
  if (patch.agents && typeof patch.agents === 'object') {
    for (const [k, a] of Object.entries(patch.agents)) {
      const target = config.agents[k];
      if (!target || !a || typeof a !== 'object') continue;
      if (a.display_name !== undefined) target.display_name = String(a.display_name).trim() || target.display_name;
      if (a.qq !== undefined) target.qq = num(a.qq, target.qq);
      if (a.openai_base_url !== undefined) target.openai_base_url = String(a.openai_base_url).trim();
      if (Array.isArray(a.aliases)) {
        target.aliases = a.aliases.map((s) => String(s).trim()).filter(Boolean);
      }
      if (a.muse_chat !== undefined) {
        target.extra_headers = { ...(target.extra_headers || {}), 'x-muse-chat': String(a.muse_chat).trim() };
      }
      if (a.muse_cdp !== undefined) {
        target.muse_cdp = String(a.muse_cdp).trim();
      }
      if (typeof a.proactive_poll_enabled === 'boolean') {
        target.proactive_poll = { ...(target.proactive_poll || {}), enabled: a.proactive_poll_enabled };
      }
    }
  }
}

function buildSetupStatus({ rootDir, config, onebot, bridges, bridgeProcs, napcatDocker }) {
  const museDir = path.join(rootDir, 'vendor', 'Muse-Chat-MCP');
  const museInstalled = fs.existsSync(path.join(museDir, 'muse-server.mjs'));
  const museVerifiedMarker = fs.existsSync(path.join(museDir, '.muse-logged-in'));
  const museLiveLoggedIn = bridges.muse?.lastHealth?.museLoggedIn;
  const museHasLogin = museLiveLoggedIn === true || (museLiveLoggedIn !== false && museVerifiedMarker);
  const geminiDir = path.join(rootDir, 'vendor', 'gemini-web-bridge');
  const geminiExtDir = path.join(geminiDir, 'dist');
  const geminiExtReady = fs.existsSync(path.join(geminiExtDir, 'manifest.json'));
  const napcatDir = path.join(rootDir, 'napcat-configs');

  const configDone =
    Number(config.qq.group_id) > 0 &&
    Number(config.qq.group_id) !== 123456789 &&
    Number(config.qq.owner_qq) !== 100000001;

  const museOk = Boolean(bridges.muse?.lastHealth?.ok);
  const geminiOk = Boolean(bridges.gemini?.lastHealth?.ok);
  const geminiExtConn = bridges.gemini?.lastHealth?.extensionConnected;
  const museProc = bridgeProcs.muse;
  const geminiProc = bridgeProcs.gemini;
  const geminiPort = geminiProc?.port || 8765;
  const geminiWsUrl = `ws://127.0.0.1:${geminiPort}/ws`;
  const geminiToken = config.agents?.gemini?.api_key || 'gemini-bridge';

  const conflicts = [
    museProc?.state === 'port_conflict' ? `${museProc.port || 8787} (Muse)` : null,
    geminiProc?.state === 'port_conflict' ? `${geminiPort} (Gemini)` : null,
  ].filter(Boolean);
  const booting = ['installing', 'starting'].includes(museProc?.state) || ['installing', 'starting'].includes(geminiProc?.state);
  const bridgesDone = museOk && geminiOk;

  const museCustom = museProc?.managed === false;
  const museLoginDone = museCustom ? museOk : museHasLogin && museOk;
  const geminiCustom = geminiProc?.managed === false;
  const geminiExtDone = geminiCustom
    ? geminiOk
    : geminiExtReady && geminiOk && (geminiExtConn === null || geminiExtConn === undefined || geminiExtConn === true);

  const ncMuse = onebot.isConnected('muse');
  const ncGemini = onebot.isConnected('gemini');
  const napcatDone = ncMuse && ncGemini;

  const steps = [
    {
      id: 'config',
      title: '填写 QQ 群与账号',
      status: configDone ? 'ok' : 'pending',
      done: configDone,
      summary: configDone
        ? `群 ${config.qq.group_id} · 主人 ${config.qq.owner_name}`
        : '目前还是示例群号，请填写你的真实 QQ 群号和两个小号',
    },
    {
      id: 'bridges',
      title: '本地桥接服务',
      status: bridgesDone ? 'ok' : conflicts.length ? 'error' : booting || museOk || geminiOk ? 'warn' : 'pending',
      done: bridgesDone,
      summary: bridgesDone
        ? 'Muse 与 Gemini 桥接均在线'
        : conflicts.length
          ? `端口被其他程序占用：${conflicts.join('、')}，请停止占用程序或改端口`
          : booting
            ? '正在后台自动安装、编译或启动桥接…'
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
      title: 'Gemini 网页连接与登录',
      status: geminiExtDone ? 'ok' : geminiExtReady ? 'warn' : 'pending',
      done: geminiExtDone,
      extReady: geminiExtReady,
      extPath: geminiExtDir,
      wsUrl: geminiWsUrl,
      token: geminiToken,
      extensionConnected: geminiExtConn,
      summary: geminiExtDone
        ? 'Gemini 浏览器扩展已连通（支持双向图片与固定对话）'
        : geminiExtReady
          ? '端口和 Token 已自动预填进扩展，选「主浏览器」或「独立窗口」任一方式即可连通'
          : '等待自动拉取并编译 gemini-web-bridge 扩展',
    },
    {
      id: 'napcat',
      title: '接入两个 NapCatQQ 小号',
      status: napcatDone ? 'ok' : ncMuse || ncGemini || napcatDocker?.state === 'starting' || napcatDocker?.state === 'running' ? 'warn' : 'pending',
      done: napcatDone,
      museConnected: ncMuse,
      geminiConnected: ncGemini,
      docker: napcatDocker || { hasDocker: false, state: 'idle', detail: '', webUrls: {} },
      summary: napcatDone
        ? '八千代与 Gemini 两个 QQ 小号均已连通'
        : ncMuse || ncGemini
          ? `已连入 ${(ncMuse ? 1 : 0) + (ncGemini ? 1 : 0)}/2 个小号`
          : napcatDocker?.state === 'starting'
            ? napcatDocker.detail
            : napcatDocker?.state === 'running'
              ? 'Docker 双小号已启动，分别点击下方扫码登录即可自动连通'
              : '未接 QQ 小号（支持 Windows 桌面版手动连，或 Docker 一键拉起免配置扫码）',
    },
  ];

  return {
    completed: steps.filter((s) => s.done).length,
    total: steps.length,
    steps,
    paths: { museDir, geminiExtDir, napcatDir },
  };
}

/**
 * Starts the local HTTP Dashboard + OneBot v11 Reverse WebSocket router.
 */
export function createHubServer({
  rootDir = path.resolve(__dirname, '..'),
  config,
  configPath = null,
  onebot,
  bridges,
  orchestrator,
  bridgeManager = null,
  mediaStore = null,
  onShutdown = null,
  onEnableDockerBind = null,
}) {
  const sseClients = new Map();
  const napcatDocker = new NapCatDockerHelper(path.join(rootDir, 'napcat-configs'));

  const buildState = (state = orchestrator.getState()) => {
    const bridgeProcs = bridgeManager ? bridgeManager.getStatus() : {};
    return {
      ...state,
      bridge_procs: bridgeProcs,
      setup: buildSetupStatus({ rootDir, config, onebot, bridges, bridgeProcs, napcatDocker: napcatDocker.getStatus() }),
    };
  };

  const sseFrame = (event) => `data: ${JSON.stringify(event)}\n\n`;
  const broadcastSse = (event) => {
    if (!sseClients.size) return;
    const state = event.type === 'state' ? buildState(event.payload) : null;
    // Compact subscribers get a snapshot on every connection, then individual
    // message events. An explicit [] synchronizes a clear across open tabs.
    let fullFrame, compactFrame;
    for (const [res, compact] of sseClients) {
      try {
        if (compact && state?.transcript?.length) {
          compactFrame ??= sseFrame({ type: 'state', payload: { ...state, transcript: undefined } });
          res.write(compactFrame);
        } else {
          fullFrame ??= sseFrame(state ? { type: 'state', payload: state } : event);
          res.write(fullFrame);
        }
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const broadcastState = () => broadcastSse({ type: 'state' });
  const onBridgeChange = ({ logMsg, level }) => {
    if (logMsg) orchestrator._logSystem(logMsg, level || 'info');
    broadcastState();
  };
  orchestrator.on('hub_event', broadcastSse);
  onebot.on('status_change', broadcastState);
  bridgeManager?.on('change', onBridgeChange);
  const onLogEntry = (entry) => broadcastSse({ type: 'log', payload: entry });
  logger.on('entry', onLogEntry);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (await serveStatic(req, res, rel)) return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/media/') && mediaStore) {
      const id = decodeURIComponent(url.pathname.slice('/api/media/'.length));
      const file = mediaStore.resolveFile(id);
      if (!file) {
        sendJson(res, 404, { ok: false, error: 'Media not found' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(file.buf);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/logs') {
      sendJson(res, 200, {
        ok: true,
        logs: logger.recent({
          level: url.searchParams.get('level') || '',
          scope: url.searchParams.get('scope') || '',
          limit: url.searchParams.get('limit') || 300,
        }),
        file: logger.getCurrentLogFile(),
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/logs/download') {
      const logFile = logger.getCurrentLogFile();
      const body =
        logFile && fs.existsSync(logFile)
          ? fs.readFileSync(logFile, 'utf8')
          : logger
              .recent({ limit: 600 })
              .map((e) => `[${new Date(e.ts).toISOString()}] [${e.level.toUpperCase()}] [${e.scope}] ${e.message}${e.detail ? ' | ' + e.detail : ''}`)
              .join('\n');
      const name = logFile ? path.basename(logFile) : 'hub.log';
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      sendJson(res, 200, buildState());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      const checks = Object.fromEntries(await Promise.all(
        Object.entries(bridges).map(async ([key, bridge]) => [key, await bridge.checkHealth()]),
      ));
      broadcastState();
      sendJson(res, 200, { ok: true, bridges: checks, onebot: onebot.getStatus() });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(sseFrame({ type: 'state', payload: buildState() }));
      sseClients.set(res, url.searchParams.get('compact') === '1');
      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 20000);
      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/simulate') {
      try {
        const body = await readJsonBody(req, 16 * 1024 * 1024);
        const text = String(body.text || '').trim();
        const rawImgs = Array.isArray(body.images) ? body.images : [];
        if (!text && rawImgs.length === 0) {
          sendJson(res, 400, { ok: false, error: 'text or images is required' });
          return;
        }
        const savedImages = [];
        if (mediaStore && rawImgs.length > 0) {
          for (const img of rawImgs.slice(0, 4)) {
            if (img?.dataUrl) savedImages.push(mediaStore.saveDataUrl(img.dataUrl, img.filename));
          }
        }
        orchestrator.handleSimulatedOwnerMessage(text, savedImages).catch((err) => {
          orchestrator._logSystem(`模拟发送异常: ${err.message}`, 'error');
        });
        sendJson(res, 200, { ok: true, images: savedImages });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/ping') {
      try {
        const { agent } = await readJsonBody(req);
        const b = bridges[agent];
        if (!b) {
          sendJson(res, 400, { ok: false, error: `未知 Agent: ${agent}` });
          return;
        }
        const result = await b.testConnection();
        broadcastState();
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/autostart') {
      sendJson(res, 200, { ok: true, supported: isAutoStartSupported(), enabled: getAutoStartEnabled() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/autostart') {
      try {
        const body = await readJsonBody(req);
        const enabled = setAutoStartEnabled(Boolean(body.enabled), rootDir);
        logger.info('http', enabled ? '已开启 Windows 开机自启' : '已关闭 Windows 开机自启');
        sendJson(res, 200, { ok: true, supported: isAutoStartSupported(), enabled });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/config') {
      sendJson(res, 200, {
        autostart: { supported: isAutoStartSupported(), enabled: getAutoStartEnabled() },
        qq: {
          group_id: config.qq.group_id,
          owner_qq: config.qq.owner_qq,
          owner_name: config.qq.owner_name,
          onebot_access_token: config.qq.onebot_access_token || '',
        },
        agents: Object.fromEntries(
          Object.entries(config.agents).map(([k, a]) => [
            k,
            {
              display_name: a.display_name,
              qq: a.qq,
              aliases: a.aliases || [],
              openai_base_url: a.openai_base_url || '',
              muse_chat: a.extra_headers?.['x-muse-chat'] || '',
              muse_cdp: a.muse_cdp || '',
              proactive_poll_enabled: Boolean(a.proactive_poll?.enabled),
            },
          ]),
        ),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/config') {
      try {
        const body = await readJsonBody(req);
        applyConfigPatch(config, body);
        saveConfigFile(configPath, config);
        if (typeof body.autostart === 'boolean' && isAutoStartSupported()) {
          setAutoStartEnabled(body.autostart, rootDir);
        }
        bridgeManager?.refreshConfig(config);
        orchestrator.startProactivePollers();
        for (const b of Object.values(bridges)) await b.checkHealth();
        logger.info('http', '前端保存配置并生效', `group=${config.qq.group_id}`);
        orchestrator._logSystem('已保存配置并即时生效', 'info');
        broadcastState();
        sendJson(res, 200, { ok: true, state: buildState() });
      } catch (err) {
        logger.error('http', `保存配置失败: ${err.message}`);
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/setup') {
      sendJson(res, 200, buildState().setup);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/setup/action') {
      try {
        const { action } = await readJsonBody(req);
        const paths = buildState().setup.paths;
        if (action === 'gemini_main_setup') {
          if (!fs.existsSync(path.join(paths.geminiExtDir, 'manifest.json'))) {
            sendJson(res, 400, { ok: false, error: 'Gemini 扩展尚未编译完成，请先点「一键安装/拉起」稍等片刻' });
            return;
          }
          const exe = findChromiumExe();
          const isEdge = /msedge/i.test(exe || '');
          const geminiPort = bridgeManager?.getStatus()?.gemini?.port || 8765;
          const geminiToken = config.agents?.gemini?.api_key || 'gemini-bridge';
          prepareGeminiExtension(paths.geminiExtDir, geminiPort, geminiToken);
          logger.info('http', '已预配置主浏览器 Gemini 扩展并开启连通监听', paths.geminiExtDir);
          // Poll up to 60s so the setup card turns green immediately once user loads dist/
          let polls = 0;
          const timer = setInterval(async () => {
            polls += 1;
            const h = await bridges.gemini?.checkHealth();
            broadcastState();
            if (h?.extensionConnected || polls >= 24) {
              clearInterval(timer);
              if (h?.extensionConnected) {
                orchestrator._logSystem('Gemini 主浏览器扩展已成功连通！', 'info');
              }
            }
          }, 2500);
          timer.unref?.();
          sendJson(res, 200, {
            ok: true,
            extPath: paths.geminiExtDir,
            extPage: isEdge ? 'edge://extensions/' : 'chrome://extensions/',
            browser: isEdge ? 'Edge' : 'Chrome',
          });
          return;
        }
        if (action === 'gemini_launch') {
          if (!fs.existsSync(path.join(paths.geminiExtDir, 'manifest.json'))) {
            sendJson(res, 400, { ok: false, error: 'Gemini 扩展尚未编译完成，请先点「一键安装/拉起」稍等片刻' });
            return;
          }
          const exe = findChromiumExe();
          if (!exe) {
            sendJson(res, 400, { ok: false, error: '未在本机找到 Edge 或 Chrome 浏览器' });
            return;
          }
          const geminiPort = bridgeManager?.getStatus()?.gemini?.port || 8765;
          const geminiToken = config.agents?.gemini?.api_key || 'gemini-bridge';
          prepareGeminiExtension(paths.geminiExtDir, geminiPort, geminiToken);
          const profileDir = path.join(path.dirname(paths.geminiExtDir), '.gemini-profile');
          spawn(
            exe,
            [
              `--user-data-dir=${profileDir}`,
              `--load-extension=${paths.geminiExtDir}`,
              '--no-first-run',
              '--no-default-browser-check',
              'https://gemini.google.com/app',
            ],
            { detached: true, stdio: 'ignore' },
          ).unref();
          logger.info('http', '已一键启动预装扩展的 Gemini 浏览器', `${path.basename(exe)} -> :${geminiPort}`);
          // Auto-refresh bridge health so Step 4 turns green as soon as extension connects
          for (const ms of [2500, 5000, 8500]) {
            const t = setTimeout(async () => {
              await bridges.gemini?.checkHealth();
              broadcastState();
            }, ms);
            t.unref?.();
          }
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === 'open_gemini_ext') {
          if (!fs.existsSync(paths.geminiExtDir)) {
            sendJson(res, 400, { ok: false, error: '扩展目录尚未生成，请先点击「一键拉起」等待自动安装完成' });
            return;
          }
          openFolder(paths.geminiExtDir);
          logger.info('http', '打开 Gemini 扩展目录', paths.geminiExtDir);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === 'open_napcat_dir') {
          openFolder(paths.napcatDir);
          logger.info('http', '打开 NapCat 配置目录', paths.napcatDir);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === 'open_muse_dir') {
          if (!fs.existsSync(paths.museDir)) {
            sendJson(res, 400, { ok: false, error: 'Muse 目录尚未生成，请先等待自动安装完成' });
            return;
          }
          openFolder(paths.museDir);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === 'muse_login') {
          if (!fs.existsSync(path.join(paths.museDir, 'muse-driver.mjs'))) {
            sendJson(res, 400, { ok: false, error: 'Muse-Chat-MCP 尚未安装，请先点击「一键拉起」完成首次拉取' });
            return;
          }
          const channel = detectMuseChannel();
          const markerFile = path.join(paths.museDir, '.muse-logged-in');
          const loginScript = [
            "import fs from 'node:fs';",
            "import { driver } from './muse-driver.mjs';",
            "const r = await driver.login(300000);",
            "if (r && r.loggedIn) {",
            "  fs.writeFileSync('.muse-logged-in', JSON.stringify({ loggedIn: true, at: Date.now() }));",
            "  await driver.close();",
            "  process.exit(0);",
            "}",
            "await driver.close().catch(() => {});",
            "process.exit(1);",
          ].join(' ');
          const loginEnv = {
            ...process.env,
            MUSE_CHANNEL: channel,
            ...(config.agents?.muse?.muse_cdp ? { MUSE_CDP: config.agents.muse.muse_cdp } : {}),
          };
          const child = spawn(process.execPath, ['--input-type=module', '-e', loginScript], {
            cwd: paths.museDir,
            env: loginEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          child.stderr?.on('data', (c) => logger.warn('bridge', `[Muse登录] ${c.toString('utf8').trim()}`));
          child.on('exit', async (code) => {
            if (code === 0 && fs.existsSync(markerFile)) {
              logger.info('bridge', 'Meta Muse 登录验证成功，登录态已保存');
              orchestrator._logSystem('Meta Muse 登录成功，登录态已保存！', 'info');
            } else {
              logger.warn('bridge', 'Meta Muse 登录窗口已关闭，未检测到登录成功');
            }
            await bridges.muse?.checkHealth();
            broadcastState();
          });
          logger.info('http', `已拉起 Muse 交互登录窗口 (channel=${channel})`, paths.museDir);
          sendJson(res, 200, { ok: true, channel });
          return;
        }
        if (action === 'napcat_docker_up') {
          if (napcatDocker.state === 'starting') {
            sendJson(res, 200, { ok: true, status: napcatDocker.getStatus() });
            return;
          }
          try {
            // Fast pre-flight: fail immediately if Docker missing or Docker Desktop not started
            if (!napcatDocker.hasDocker) {
              sendJson(res, 400, { ok: false, error: '本机未检测到 Docker，请使用「Windows 桌面版」方式接入' });
              return;
            }
            const upPromise = napcatDocker.start(config, broadcastState);
            // Wait briefly for instant pre-flight error (e.g. Docker Desktop not started), otherwise return right away while docker pulls/starts
            const race = await Promise.race([
              upPromise.then((st) => ({ settled: true, ok: true, st })).catch((err) => ({ settled: true, ok: false, error: err.message })),
              new Promise((r) => setTimeout(() => r({ settled: false }), 1500)),
            ]);
            if (race.settled && !race.ok) {
              sendJson(res, 400, { ok: false, error: race.error });
              return;
            }
            upPromise.catch((err) => orchestrator._logSystem(`NapCat Docker 启动失败: ${err.message}`, 'error'));
            onEnableDockerBind?.();
            sendJson(res, 200, { ok: true, status: napcatDocker.getStatus() });
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err.message });
          }
          return;
        }
        if (action === 'napcat_docker_down') {
          await napcatDocker.stop(broadcastState);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (action === 'clear_chat') {
          orchestrator.clearTranscript();
          sendJson(res, 200, { ok: true });
          return;
        }
        sendJson(res, 400, { ok: false, error: 'Unknown setup action' });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/routing') {
      try {
        const body = await readJsonBody(req);
        orchestrator.updateRouting(body);
        saveConfigFile(configPath, config);
        sendJson(res, 200, { ok: true, state: buildState() });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/bridges' && bridgeManager) {
      bridgeManager.ensureAll();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/shutdown' && onShutdown) {
      logger.info('http', '收到前端退出请求，准备关闭中枢');
      sendJson(res, 200, { ok: true });
      setTimeout(onShutdown, 120);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/action') {
      try {
        const body = await readJsonBody(req);
        if (body.action === 'reset') {
          orchestrator.resetConversation();
          sendJson(res, 200, { ok: true });
          return;
        }
        if (body.action === 'trigger' && body.agent) {
          orchestrator.manualTriggerAgent(body.agent, body.hint || '').catch((err) => {
            orchestrator._logSystem(`手动触发失败: ${err.message}`, 'error');
          });
          sendJson(res, 200, { ok: true });
          return;
        }
        sendJson(res, 400, { ok: false, error: 'Unknown action' });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  // OneBot v11 Reverse WebSocket endpoint:
  //   ws://127.0.0.1:18765/onebot/muse
  //   ws://127.0.0.1:18765/onebot/gemini
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const match = url.pathname.match(/^\/onebot\/([a-zA-Z0-9_-]+)\/?$/);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const botKey = match[1].toLowerCase();
    if (!config.agents[botKey]) {
      socket.write('HTTP/1.1 404 Unknown Bot\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!verifyOneBotToken(req, config.qq.onebot_access_token)) {
      logger.warn('http', `拒绝未授权的 NapCat WS 连接 (${botKey})`);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const conn = acceptWebSocketUpgrade(req, socket, head);
    if (!conn) return;

    const selfIdHeader = req.headers['x-self-id'];
    onebot.attachReverseSocket(botKey, conn, selfIdHeader);
    orchestrator._logSystem(`NapCat (${config.agents[botKey].display_name}) 反向 WS 已接入`, 'info');
  });

  server.on('close', () => {
    orchestrator.off('hub_event', broadcastSse);
    onebot.off('status_change', broadcastState);
    bridgeManager?.off('change', onBridgeChange);
    logger.off('entry', onLogEntry);
  });

  return server;
}
