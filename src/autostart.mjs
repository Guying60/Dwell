import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const VALUE_NAME = 'Dwell';
const LEGACY_VALUE_NAME = 'QQAgentHub';

export function isAutoStartSupported() {
  return process.platform === 'win32';
}

export async function getAutoStartEnabled() {
  if (!isAutoStartSupported()) return false;
  for (const name of [VALUE_NAME, LEGACY_VALUE_NAME]) {
    try {
      await execFileAsync('reg.exe', ['query', REG_KEY, '/v', name], { windowsHide: true });
      return true;
    } catch {}
  }
  return false;
}

export async function setAutoStartEnabled(enabled, rootDir) {
  if (!isAutoStartSupported()) return false;
  if (enabled) {
    const vbsPath = path.join(rootDir, 'start.vbs');
    const cmd = `wscript.exe "${vbsPath}"`;
    try {
      await execFileAsync(
        'reg.exe',
        ['add', REG_KEY, '/v', VALUE_NAME, '/t', 'REG_SZ', '/d', cmd, '/f'],
        { windowsHide: true },
      );
    } catch {
      throw new Error('写入开机自启注册表失败');
    }
    await execFileAsync('reg.exe', ['delete', REG_KEY, '/v', LEGACY_VALUE_NAME, '/f'], { windowsHide: true }).catch(() => {});
    return true;
  }
  for (const name of [VALUE_NAME, LEGACY_VALUE_NAME]) {
    await execFileAsync('reg.exe', ['delete', REG_KEY, '/v', name, '/f'], { windowsHide: true }).catch(() => {});
  }
  return false;
}
