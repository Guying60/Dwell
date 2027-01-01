import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { md } from '../src/web/markdown.js';

// A small DOM fixture runs the real extension extractors without a logged-in browser.
class Element {
  constructor(tag, ...children) {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.childNodes = children.map(ch => typeof ch === 'string' ? { nodeType: 3, nodeValue: ch, textContent: ch } : ch);
  }
  get children() { return this.childNodes.filter(ch => ch instanceof Element); }
  get textContent() { return this.childNodes.map(ch => ch.textContent).join(''); }
  getAttribute() { return null; }
  cloneNode() { return this; }
  querySelectorAll() { return []; }
  querySelector(tag) { return tag === 'code' ? this.children.find(ch => ch.tagName === 'CODE') : null; }
}
const el = (tag, ...children) => new Element(tag, ...children);

for (const [agent, name, file] of [
  ['Gemini', 'extractBubbleText', 'gemini-agent-bridge/extension/content-agent.js'],
  ['Muse', 'extractMuseMessageText', 'muse-agent-bridge/extension/content-muse.js'],
]) {
  test(`${agent}: preserve formatted list & inline/fenced code through the renderer`, async () => {
    const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8');
    const from = source.indexOf(`function ${name}(`);
    assert.ok(from >= 0);
    const fn = source.slice(from, source.indexOf('\n  }', from) + 4);
    const root = el('div', el('p', '结果：'), el('ul',
      el('li', el('p', el('strong', '正常'), '：', el('code', 'worker.js')), el('ul', el('li', el('p', '子项')))),
      el('li', el('p', '第二项'))), el('ol', el('li', el('p', '第一步'))),
      el('pre', el('code', 'const x = 1;\n  x;')));
    const markdown = vm.runInNewContext(`${fn}\n${name}(root)`, { root, HTMLElement: Element, Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 } });
    assert.match(markdown, /- \*\*正常\*\*：`worker\.js`\n  - 子项\n- 第二项/);
    assert.match(markdown, /1\. 第一步/);
    assert.match(markdown, /const x = 1;\n  x;/);
    const rendered = md(markdown);
    assert.match(rendered, /<ul><li><strong>正常<\/strong>：<code>worker\.js<\/code><ul><li>子项<\/li><\/ul><\/li><li>第二项<\/li><\/ul>/);
    assert.match(rendered, /<ol><li>第一步<\/li><\/ol>/);
    assert.match(rendered, /<pre class="code"><code>const x = 1;\n  x;<\/code><\/pre>/);
  });
}

test('renders legacy detached markers & consecutive loose list items', () => {
  assert.equal(md('-\n\n第一项\n\n-\n\n第二项'), '<ul><li>第一项</li><li>第二项</li></ul>');
  assert.equal(md('3. first\n4. next'), '<ol start="3"><li>first</li><li>next</li></ol>');
});

test('raw HTML is always escaped; URLs remain HTTPS/http; code is never parsed recursively', () => {
  const html = md('<img src=x onerror=alert(1)> **<script>** `**plain** https://x.test` [danger](javascript:alert(1)) [ok](https://x.test) https://x.test/"onclick=alert(1)');
  assert.ok(!/<(?:img|script)\b/.test(html));
  assert.ok(!/href="javascript:/i.test(html));
  assert.match(html, /<strong>&lt;script&gt;<\/strong>/);
  assert.match(html, /<code>\*\*plain\*\* https:\/\/x\.test<\/code>/);
  assert.match(html, /href="https:\/\/x\.test"/);
  assert.match(html, /&quot;onclick=/);
});
