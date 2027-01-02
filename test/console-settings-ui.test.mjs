import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { OneBotManager } from '../src/onebot.mjs';
import { GroupOrchestrator } from '../src/orchestrator.mjs';

test('slash command replies are marked commandReply while background system notices are not', async (t) => {
  const config = JSON.parse(await fs.readFile(new URL('../config.example.json', import.meta.url), 'utf8'));
  const onebot = new OneBotManager(config);
  const bridges = {};
  const orchestrator = new GroupOrchestrator({ config, onebot, bridges });
  t.after(() => {
    orchestrator.stop();
    onebot.stop();
  });

  orchestrator.recordSystemNotice('后台运行提示', 'info');
  const bg = orchestrator.transcript.at(-1);
  assert.equal(bg.role, 'system');
  assert.notEqual(bg.commandReply, true);

  await orchestrator.handleSimulatedOwnerMessage('/status');
  const cmdReply = orchestrator.transcript.findLast((m) => m.role === 'system');
  assert.match(cmdReply.text, /\[中枢状态\]/);
  assert.equal(cmdReply.commandReply, true);
});

test('console UI removes header system toggle and hop chip, unifies settings center and member clicks', async () => {
  const html = await fs.readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
  const js = await fs.readFile(new URL('../src/web/app.js', import.meta.url), 'utf8');
  const css = await fs.readFile(new URL('../src/web/styles.css', import.meta.url), 'utf8');

  // Removed redundant header elements and fragmented modals
  assert.doesNotMatch(html, /id="logToggle"|id="hopChip"|id="cfgModal"|id="setupModal"|id="avatarModal"|id="logModal"/);
  assert.doesNotMatch(js + css, /logToggle|hopChip|hub-logs|hide-logs/);

  // Chat header actions only contain search (and responsive right drawer toggle)
  const headActions = html.match(/<div class="head-actions">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(headActions, /id="searchBtn"/);
  assert.doesNotMatch(headActions, /id="openLogsBtn"/);

  // Logs button moved to left rail footer alongside explicit Settings button
  const railFoot = html.match(/<div class="rail-foot">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(railFoot, /id="settingsBtn"/);
  assert.match(railFoot, />设置</);
  assert.match(railFoot, /id="openLogsBtn"/);
  assert.match(railFoot, /id="themeBtn"/);
  assert.doesNotMatch(js, /WebSocket<\/small>|modeText/);

  // Unified settings modal exists
  assert.match(html, /id="settingsModal"/);
  assert.match(html, /id="settingsNav"/);
  assert.match(html, /id="settingsSaveBar"/);

  // Clicking members opens member settings rather than @mentioning
  const renderMembers = js.slice(js.indexOf('function renderMembers()'), js.indexOf('function renderLinks()'));
  assert.match(renderMembers, /data-open-member="owner"/);
  assert.match(renderMembers, /data-open-member="\$\{esc\(k\)\}"/);
  assert.doesNotMatch(renderMembers, /data-insert=/);

  // Chat feed only displays non-system entries or explicit command replies
  assert.match(js, /const isVisibleEntry = \(m\) => Boolean\(m\) && \(m\.role !== 'system' \|\| m\.commandReply === true\)/);
});
