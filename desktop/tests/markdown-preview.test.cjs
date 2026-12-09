const test = require('node:test')
const assert = require('node:assert/strict')
const { loadRenderer } = require('./renderer-module.cjs')

const { renderMarkdown, renderReply } = loadRenderer('tests/fixtures/markdown.tsx', {
  process, Buffer, TextEncoder, TextDecoder, setImmediate, clearImmediate,
  localStorage: { getItem: () => 'zh' }, navigator: { language: 'zh' },
}, ['react', 'react/*', 'react-dom', 'react-dom/*'])

test('CJK punctuation closes bold labels without bolding the following prices', () => {
  const source = '**截至 2026 年 11 月 30 日：**输入 $2、输出 $10 / 百万 tokens。\n\n**优惠结束后：**输入 $4、输出 $20 / 百万 tokens。'
  const expected = '<p><strong>截至 2026 年 11 月 30 日：</strong>输入 $2、输出 $10 / 百万 tokens。</p>\n<p><strong>优惠结束后：</strong>输入 $4、输出 $20 / 百万 tokens。</p>'
  assert.equal(renderMarkdown(source), expected)
  assert.equal(renderMarkdown(source, true, true), expected)
})

test('CJK compatibility preserves literal asterisks in escapes and code', () => {
  assert.equal(renderMarkdown('\\*\\*优惠结束后：\\*\\*输入 $4'), '<p>**优惠结束后：**输入 $4</p>')
  assert.equal(renderMarkdown('`**优惠结束后：**输入 $4`'), '<p><code>**优惠结束后：**输入 $4</code></p>')
  const code = renderMarkdown('```text\n**优惠结束后：**输入 $4\n```').match(/<pre>([\s\S]*?)<\/pre>/)?.[1]
  assert.ok(code.includes('**优惠结束后：**输入 $4'))
  assert.doesNotMatch(code, /<strong>/)
  assert.equal(renderMarkdown('普通 **bold** 和 *italic*。'), '<p>普通 <strong>bold</strong> 和 <em>italic</em>。</p>')
})

test('resource previews preserve single newlines and separate paragraphs', () => {
  const html = renderMarkdown('第一行\n第二行\n\n新段落', true)
  assert.match(html, /<p>第一行<br\/>\n第二行<\/p>/)
  assert.match(html, /<p>新段落<\/p>/)
  assert.doesNotMatch(renderMarkdown('第一行\n第二行'), /<br/)
})

test('resource previews keep Markdown structure, code highlighting and literal code newlines', () => {
  const html = renderMarkdown('# 标题\n\n- **重点**\n  补充说明\n\n> 引用\n> 第二行\n\n```js\nconst a = 1\nconst b = 2\n```\n\n| 文件 |\n| --- |\n| SOUL.md |', true)
  assert.match(html, /<h1>标题<\/h1>/)
  assert.match(html, /<li><strong>重点<\/strong><br\/>\n补充说明<\/li>/)
  assert.match(html, /<blockquote>\n<p>引用<br\/>\n第二行<\/p>/)
  assert.match(html, /<table>/)
  assert.match(html, /<td>SOUL.md<\/td>/)
  const code = html.match(/<pre>([\s\S]*?)<\/pre>/)?.[1]
  assert.ok(code)
  assert.match(code, /hljs-keyword/)
  assert.match(code, /\n/)
  assert.doesNotMatch(code, /<br/)
})

test('chat file links retain their labels and targets while code and web links keep their semantics', () => {
  const html = renderReply('[示例](docs/demo.html) 和 `docs/demo.html`，[网站](https://example.com)', '/project')
  assert.match(html, /<a href="docs\/demo.html" title="\/project\/docs\/demo.html">示例<\/a>/)
  assert.match(html, /<code>docs\/demo.html<\/code>/)
  assert.match(html, /<a href="https:\/\/example.com" target="_blank"/)
})

test('Windows drive links open the specified drive and unsafe URL schemes remain inert', () => {
  const html = renderReply('[文件](D:/docs/file.md) [无效](javascript:noop)', 'C:\\repo')
  assert.ok(html.includes('title="D:\\docs\\file.md"'))
  assert.ok(html.includes('<span>无效</span>'))
})

test('a bare filename with a line suffix remains an internal Markdown link', () => {
  const html = renderReply('[第 187 行](active_amendments.py:187) 和 `active_amendments.py:187`', '/repo')
  assert.match(html, /<a href="\.\/active_amendments\.py:187" title="\/repo\/active_amendments\.py:187">第 187 行<\/a>/)
  assert.match(html, /<code>active_amendments\.py:187<\/code>/)
})

test('bare extensionless build files retain line numbers and URI schemes keep their semantics', () => {
  for (const name of ['Makefile', 'Dockerfile']) {
    const html = renderReply(`[定位](${name}:12) 和 \`${name}:12\``, '/repo')
    assert.ok(html.includes(`<a href="./${name}:12" title="/repo/${name}:12">定位</a>`))
    assert.ok(html.includes(`<code>${name}:12</code>`))
  }
  const html = renderReply('[协议](https:12) [无效](javascript:12) [路径](./Makefile:12)', '/repo')
  assert.ok(html.includes('<a href="https:12" target="_blank"'))
  assert.ok(html.includes('<span>无效</span>'))
  assert.ok(html.includes('title="/repo/Makefile:12"'))
})
