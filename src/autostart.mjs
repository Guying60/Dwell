import { spawnSync } from 'node:child_process';
import path from 'node:path';

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const VALUE_NAME = 'QQAgentHub';

export function isAutoStartSupported() {
  return process.platform === 'win32';
}

export function getAutoStartEnabled() {
  if (!isAutoStartSupported()) return false;
  const r = spawnSync('reg.exe', ['query', REG_KEY, '/v', VALUE_NAME], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return r.status === 0;
}

export function setAutoStartEnabled(enabled, rootDir) {
  if (!isAutoStartSupported()) return false;
  if (enabled) {
    const vbsPath = path.join(rootDir, 'start.vbs');
    const cmd = `wscript.exe "${vbsPath}"`;
    const r = spawnSync('reg.exe', ['add', REG_KEY, '/v', VALUE_NAME, '/t', 'REG_SZ', '/d', cmd, '/f'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (r.status !== 0) throw new Error('写入开机自启注册表失败');
    return true;
  }
  spawnSync('reg.exe', ['delete', REG_KEY, '/v', VALUE_NAME, '/f'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return false;
}
