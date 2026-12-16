import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  allGroups,
  findTool,
  geometry,
  initial,
  moveTab,
  open,
  remove,
  restoreLayout,
} from '../src/lib/dockLayout.ts'

test('tabs merge, split within their own group and survive restart', () => {
  const start = initial(),
    files = findTool(start, 'files')!
  const merged = moveTab(start, 'term', files.id, 'center')
  assert.deepEqual(findTool(merged, 'term')?.tabs, ['files', 'term'])
  const split = moveTab(merged, 'files', files.id, 'right')
  assert.equal(allGroups(split).length, 3)
  assert.deepEqual(restoreLayout(JSON.stringify({ ...split, portsMigrated: true })), split)
  assert.equal(geometry(split.root, { x: 0, y: 0, w: 520, h: 800 }).leaves.length, 3)
  assert.deepEqual(findTool(start, 'term')?.tabs, ['term', 'ports', 'activity'])
})
test('restoring detached groups preserves their active tab and order, and migrates pre-ports layouts', () => {
  const detached = { kind: 'group', id: 'old', tabs: ['activity', 'term'], active: 'term' }
  const files = { kind: 'group', id: 'files', tabs: ['files'], active: 'files' }
  const floats = [{ x: 40, y: 80, w: 320, h: 200, group: detached }]
  const restored = restoreLayout(JSON.stringify({ root: files, floats }))
  const migratedDetached = { ...detached, tabs: ['activity', 'term', 'ports'] }
  assert.deepEqual(allGroups(restored), [files, migratedDetached])
  assert.deepEqual(restoreLayout(JSON.stringify({ ...restored, portsMigrated: true })), restored)
  assert.deepEqual(restoreLayout(JSON.stringify({ root: null, floats })), { root: migratedDetached })
  assert(!('floats' in restored))
})
test('closing the last tab leaves a reopenable dock; invalid stored layouts reset', () => {
  let dock = initial()
  for (const tool of ['files', 'term', 'ports', 'activity'] as const) dock = remove(dock, tool)
  assert.deepEqual(dock, { root: null })
  assert.equal(findTool(open(dock, 'agent'), 'agent')?.active, 'agent')
  for (const stored of [
    'null',
    '{}',
    'invalid',
    '{"root":{"id":"bad","kind":"group","tabs":["f"],"active":"f"},"floats":[]}',
  ]) {
    assert.deepEqual(
      allGroups(restoreLayout(stored)).map((g) => g.tabs),
      [['files'], ['term', 'ports', 'activity']],
    )
  }
})
