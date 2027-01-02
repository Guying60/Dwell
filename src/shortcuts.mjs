import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function isShortcutsSupported(rootDir) {
  return process.platform === 'win32' && fs.existsSync(path.join(rootDir, 'Dwell.exe'));
}

async function runLauncherJson(rootDir, args) {
  const exe = path.join(rootDir, 'Dwell.exe');
  if (process.platform !== 'win32' || !fs.existsSync(exe)) {
    return { ok: true, supported: false, desktop: { exists: false, valid: false }, startMenu: { exists: false, valid: false } };
  }
  const { stdout } = await execFileAsync(exe, [...args, '--root', rootDir, '--json'], {
    windowsHide: true,
    timeout: 10000,
  });
  const line = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
  const parsed = JSON.parse(line);
  if (!parsed.ok) throw new Error(parsed.error || '快捷方式操作失败');
  return parsed;
}

export async function getShortcutsStatus(rootDir) {
  if (!isShortcutsSupported(rootDir)) {
    return { ok: true, supported: false, desktop: { exists: false, valid: false }, startMenu: { exists: false, valid: false } };
  }
  try {
    return await runLauncherJson(rootDir, ['--shortcut-status']);
  } catch {
    return { ok: true, supported: true, desktop: { exists: false, valid: false }, startMenu: { exists: false, valid: false } };
  }
}

export async function installShortcuts(rootDir, { desktop = true, startMenu = true } = {}) {
  if (!isShortcutsSupported(rootDir)) {
    throw new Error('当前环境未检测到 Dwell.exe，无法创建快捷方式');
  }
  const args = ['--install-shortcuts'];
  if (desktop && !startMenu) args.push('--desktop-only');
  if (!desktop && startMenu) args.push('--start-menu-only');
  return runLauncherJson(rootDir, args);
}

export async function uninstallShortcuts(rootDir) {
  if (!isShortcutsSupported(rootDir)) {
    throw new Error('当前环境未检测到 Dwell.exe，无法移除快捷方式');
  }
  return runLauncherJson(rootDir, ['--uninstall-shortcuts']);
}
