import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeManager } from './src/bridge-manager.mjs';
import { logger } from './src/logger.mjs';
import { MediaStore } from './src/media-store.mjs';
import { OneBotManager } from './src/onebot.mjs';
import { OpenAIBridgeClient } from './src/openai-bridge.mjs';
import { GroupOrchestrator } from './src/orchestrator.mjs';
import { createHubServer } from './src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(process.env.HUB_CONFIG || path.join(__dirname, 'config.json'));
const EXAMPLE_PATH = path.join(__dirname, 'config.example.json');
logger.enableFile(path.join(__dirname, 'logs'));

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.copyFileSync(EXAMPLE_PATH, CONFIG_PATH);
    console.log(`[初始化] 已从 config.example.json 生成 ${CONFIG_PATH}`);
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

const config = loadConfig();
const mediaStore = new MediaStore(path.join(__dirname, 'data', 'media'));
const onebot = new OneBotManager(config);
const bridges = Object.fromEntries(
  Object.entries(config.agents).map(([k, cfg]) => [k, new OpenAIBridgeClient(k, cfg, { mediaStore })]),
);
const orchestrator = new GroupOrchestrator({
  config,
  onebot,
  bridges,
  mediaStore,
  transcriptPath: path.join(__dirname, 'data', 'transcript.json'),
});
const bridgeManager = new BridgeManager({ rootDir: __dirname, config, bridges });
const server = createHubServer({
  rootDir: __dirname,
  config,
  configPath: CONFIG_PATH,
  onebot,
  bridges,
  orchestrator,
  bridgeManager,
  mediaStore,
  onShutdown: shutdown,
  onEnableDockerBind: rebindAllInterfaces,
});

const host = config.server?.host || '127.0.0.1';
const port = Number(config.server?.port || 18765);
const uiUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
const shouldOpen = process.argv.includes('--open');
let trayProc = null;

function rebindAllInterfaces() {
  if (config.server.host === '0.0.0.0') return;
  config.server.host = '0.0.0.0';
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', 'utf8');
  logger.info('hub', `为接入 Docker NapCat，切换监听地址到 0.0.0.0:${port}`);
  setTimeout(() => {
    server.closeAllConnections?.();
    server.close(() => server.listen(port, '0.0.0.0'));
  }, 150);
}

function startTray() {
  if (process.platform !== 'win32' || process.argv.includes('--no-tray') || process.env.HUB_NO_TRAY === '1') return;
  const script = path.join(__dirname, 'src', 'tray.ps1');
  if (!fs.existsSync(script)) return;
  trayProc = spawn(
    'powershell.exe',
    ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', script, '-ParentPid', String(process.pid), '-Url', uiUrl, '-LogDir', path.join(__dirname, 'logs')],
    { detached: false, stdio: 'ignore', windowsHide: true },
  );
  trayProc.unref?.();
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    logger.warn('hub', `端口 ${port} 已被占用，直接打开已有控制台`, uiUrl);
    if (shouldOpen) openBrowser(uiUrl);
    process.exit(0);
  }
  logger.error('hub', `中枢启动失败: ${err.message}`, err);
  process.exit(1);
});

server.listen(port, host, async () => {
  logger.info('hub', `QQ 三人 Agent 小群中枢已启动 (${uiUrl})`, `日志目录: ${path.join(__dirname, 'logs')}`);
  console.log('======================================================');
  console.log('  QQ 三人 Agent 小群中枢已启动 (零第三方依赖)');
  console.log(`  本地控制台:     ${uiUrl}`);
  console.log(`  日志文件:       ${logger.getCurrentLogFile()}`);
  console.log(`  NapCat Muse WS:   ws://${host}:${port}/onebot/muse`);
  console.log(`  NapCat Gemini WS: ws://${host}:${port}/onebot/gemini`);
  console.log('======================================================');

  if (shouldOpen) openBrowser(uiUrl);
  startTray();
  onebot.startForwardClients();
  orchestrator.startProactivePollers();

  if (!process.argv.includes('--no-bridges')) {
    bridgeManager.ensureAll();
  }
});

function shutdown() {
  logger.info('hub', '收到退出信号，正在关闭中枢与本地桥接');
  try { trayProc?.kill(); } catch {}
  bridgeManager.stopAll();
  orchestrator.stop();
  onebot.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (err) => logger.error('hub', `未捕获异常: ${err.message}`, err));
process.on('unhandledRejection', (err) => logger.error('hub', `未处理 Promise 拒绝: ${err?.message || err}`, err));
