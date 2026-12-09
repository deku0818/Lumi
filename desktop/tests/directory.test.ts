import test from 'node:test'
import assert from 'node:assert/strict'
import { directoryCrumbs, resolveWorkspaceLink } from '../src/lib/directory.ts'

test('POSIX breadcrumbs preserve spaces, unicode and repeated separators', () => {
  assert.deepEqual(directoryCrumbs('/home/用户/My project'), [
    { label: '/', path: '/' }, { label: 'home', path: '/home' },
    { label: '用户', path: '/home/用户' }, { label: 'My project', path: '/home/用户/My project' },
  ])
  assert.equal(directoryCrumbs('/home//work')[2].path, '/home//work')
})
test('drive and UNC breadcrumbs keep navigable roots and server separators', () => {
  assert.deepEqual(directoryCrumbs('C:\\Users\\demo').map(item => item.path), ['C:\\', 'C:\\Users', 'C:\\Users\\demo'])
  assert.deepEqual(directoryCrumbs('C:/Users/demo').map(item => item.path), ['C:/', 'C:/Users', 'C:/Users/demo'])
  assert.deepEqual(directoryCrumbs('\\\\server\\share\\folder').map(item => item.path), ['\\\\server\\share\\', '\\\\server\\share\\folder'])
  assert.deepEqual(directoryCrumbs(''), [])
})

test('Markdown file destinations resolve against the session filesystem', () => {
  assert.deepEqual(resolveWorkspaceLink('/repo %', './docs/../%E6%8C%87%E5%8D%97%20%231.md#intro'), { path: '/repo %/指南 #1.md' })
  assert.deepEqual(resolveWorkspaceLink('C:\\project', 'docs/file.md'), { path: 'C:\\project\\docs\\file.md' })
  assert.deepEqual(resolveWorkspaceLink('\\\\server\\share\\project', '../file.md'), { path: '\\\\server\\share\\file.md' })
  assert.deepEqual(resolveWorkspaceLink('', '/tmp/file.md'), { path: '/tmp/file.md' })
  for (const href of ['#heading', '//example.com/doc', '%00.md', 'bad%2']) {
    assert.equal(resolveWorkspaceLink('/repo', href), null)
  }
  assert.equal(resolveWorkspaceLink('', 'relative.md'), null)
})

test('a literal line suffix is separate from the filesystem path', () => {
  assert.deepEqual(resolveWorkspaceLink('', '/project/contracts/active_amendments.py:187'), {
    path: '/project/contracts/active_amendments.py', line: 187,
  })
  assert.deepEqual(resolveWorkspaceLink('/repo', 'docs/notes.md%3A187'), { path: '/repo/docs/notes.md:187' })
  assert.deepEqual(resolveWorkspaceLink('C:\\repo', '/D:/src/file.tsx:52'), { path: 'D:\\src\\file.tsx', line: 52 })
})
