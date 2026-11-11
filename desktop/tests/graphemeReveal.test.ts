import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Element, Root, RootContent } from 'hast'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkRehype from 'remark-rehype'
import { visit } from 'unist-util-visit'
import { revealNewText } from '../src/lib/graphemeReveal.ts'

function tree(value: string, tagName = 'p', offset = 0): Root {
  return { type: 'root', children: [{ type: 'element', tagName, properties: {}, children: [{
    type: 'text', value,
    position: { start: { line: 1, column: offset + 1, offset }, end: { line: 1, column: offset + value.length + 1, offset: offset + value.length } },
  }] }] }
}
function text(node: Root | RootContent): string {
  return node.type === 'text' ? node.value : 'children' in node ? node.children.map(text).join('') : ''
}
function spans(root: Root): Element[] {
  return (root.children[0] as Element).children.filter((n): n is Element => n.type === 'element')
}

test('CJK emphasis reparsing preserves source offsets and only reveals appended text', () => {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly).use(remarkRehype)
  const source = '已显示。\n\n**优惠结束后：**输入 $4。'
  const boundary = source.indexOf('输入')
  for (const { end, from, expected } of [
    { end: boundary, from: boundary - 1, expected: '' }, // 闭合加粗时不重播旧文字
    { end: source.length, from: boundary, expected: '输入 $4。' },
    { end: source.length, from: source.length, expected: '' }, // 历史加载不播放动效
  ]) {
    const root = processor.runSync(processor.parse(source.slice(0, end)))
    revealNewText(root, from)
    const revealed: string[] = []
    visit(root, 'element', node => {
      if (node.tagName !== 'span') return
      const offset = node.position!.start.offset!
      assert.ok(offset >= from, `old text animated at source offset ${from}`)
      assert.equal(source.slice(offset, offset + text(node).length), text(node))
      revealed.push(text(node))
    })
    assert.equal(revealed.join(''), expected)
  }
})
test('new Unicode graphemes remain whole, including joined emoji and combining marks', () => {
  const root = tree('Hi 👩‍💻 e\u0301 中')
  revealNewText(root, 3)
  assert.deepEqual(spans(root).map(text), ['👩‍💻', ' ', 'e\u0301', ' ', '中'])
})
test('a streaming delta that extends an existing joined emoji never drops the cluster', () => {
  const root = tree('👩‍💻')
  revealNewText(root, 2)
  assert.equal(text(root), '👩‍💻')
  assert.equal(spans(root).length, 0)
})
test('code and preformatted highlighter trees remain unchanged', () => {
  for (const tag of ['code', 'pre']) {
    const root = tree('const x = 1', tag)
    const before = structuredClone(root)
    revealNewText(root, 0)
    assert.deepEqual(root, before)
  }
})
