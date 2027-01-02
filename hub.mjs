import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AvatarStore } from './src/avatar-store.mjs';
import { BridgeManager } from './src/bridge-manager.mjs';
import { ConfigStore } from './src/config-store.mjs';
import { logger, diagnostic, diagnosticError } from './src/logger.mjs';
import { MediaStore } from './src/media-store.mjs';
import { OneBotManager } from './src/onebot.mjs';
import { OpenAIBridgeClient } from './src/openai-bridge.mjs';
import { GroupOrchestrator } from './src/orchestrator.mjs';
import { createHubServer } from './src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(process.env.HUB_CONFIG || path.join(__dirname, 'config.json'));
const EXAMPLE_PATH = path.join(__dirname, 'config.example.json');
logger.enableFile(path.join(__dirname, 'logs'));

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

const configStore = ConfigStore.load(CONFIG_PATH, EXAMPLE_PATH);
const { config } = configStore;
const mediaStore = new MediaStore(path.join(__dirname, 'data', 'media'));
const avatarStore = new AvatarStore(path.join(__dirname, 'data', 'avatars'));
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
  mirrorLegacyTranscript: false,
});
const bridgeManager = new BridgeManager({ rootDir: __dirname, config, bridges });
const server = createHubServer({
  rootDir: __dirname,
  simulationLedgerPath: path.join(__dirname, 'data', 'simulate-receipts.json'),
  configStore,
  onebot,
  bridges,
  orchestrator,
  bridgeManager,
  mediaStore,
  avatarStore,
  onShutdown: shutdown,
  onEnableDockerBind: rebindAllInterfaces,
});

const host = config.server.host;
const port = config.server.port;
const uiUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
const shouldOpen = process.argv.includes('--open');
let trayProc = null;
let rebinding = false;
let shuttingDown = false;

function rebindAllInterfaces() {
  if (config.server.host === '0.0.0.0' || rebinding) return;
  rebinding = true;
  configStore.setServerHost('0.0.0.0');
  logger.info('hub', `为接入 Docker LuckyLilliaBot，切换监听地址到 0.0.0.0:${port}`);
  setTimeout(() => {
    server.closeAllConnections();
    server.close(() => {
      server.listen(port, '0.0.0.0', () => {
        rebinding = false;
      });
    });
  }, 150);
}

function startTray() {
  if (process.platform !== 'win32' || process.argv.includes('--no-tray') || process.env.HUB_NO_TRAY === '1') return;
  const logDir = path.join(__dirname, 'logs');
  const launcherExe = path.join(__dirname, 'Dwell.exe');
  if (fs.existsSync(launcherExe)) {
    trayProc = spawn(
      launcherExe,
      ['--tray', '--parent-pid', String(process.pid), '--url', uiUrl, '--log-dir', logDir, '--root', __dirname],
      { detached: false, stdio: 'ignore', windowsHide: true },
    );
    trayProc.on('error', () => {});
    trayProc.unref();
    return;
  }
  const script = path.join(__dirname, 'src', 'tray.ps1');
  if (!fs.existsSync(script)) return;
  trayProc = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-ParentPid',
      String(process.pid),
      '-Url',
      uiUrl,
      '-LogDir',
      logDir,
    ],
    { detached: false, stdio: 'ignore', windowsHide: true },
  );
  trayProc.on('error', () => {});
  trayProc.unref();
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && !rebinding) {
    logger.warn('hub', diagnostic('HUB_STARTUP', { result: 'existing_instance', port, errorCode: 'EADDRINUSE' }));
    if (shouldOpen) openBrowser(uiUrl);
    process.exit(0);
  }
  logger.error('hub', diagnostic('HUB_STARTUP', { result: 'failed', port, errorCode: diagnosticError(err) }));
  process.exit(1);
});

server.listen(port, host, () => {
  logger.info('hub', diagnostic('HUB_STARTUP', { result: 'listening', port }));
  console.log('======================================================');
  console.log('  Dwell 已启动 (零第三方依赖)');
  console.log(`  本地控制台:     ${uiUrl}`);
  console.log(`  日志文件:       ${logger.getCurrentLogFile()}`);
  for (const [key, agentCfg] of Object.entries(config.agents)) {
    console.log(`  OneBot ${agentCfg.display_name} WS: ws://${host}:${port}/onebot/${key}`);
  }
  console.log('======================================================');

  if (shouldOpen) openBrowser(uiUrl);
  startTray();
  onebot.startForwardClients();
  orchestrator.startProactivePollers();
  orchestrator.startApprovalMonitor();

  if (!process.argv.includes('--no-bridges')) {
    bridgeManager.ensureAll();
  }
});

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('hub', '收到退出信号，正在关闭中枢与本地桥接');
  try { trayProc?.kill(); } catch {}
  server.dispose();
  bridgeManager.stopAll();
  orchestrator.stop();
  onebot.stop();
  server.closeAllConnections();
  server.close(() => process.exit(exitCode));
  setTimeout(() => process.exit(exitCode), 1500).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('uncaughtException', (err) => {
  logger.error('hub', diagnostic('HUB_FATAL', { operation: 'uncaught_exception', errorCode: diagnosticError(err) }));
  shutdown(1);
});
process.on('unhandledRejection', (err) => {
  logger.error('hub', diagnostic('HUB_FATAL', { operation: 'unhandled_rejection', errorCode: diagnosticError(err) }));
});
