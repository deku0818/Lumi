import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptyPreviewState, previewReducer, type PreviewFile, type PreviewState } from '../src/lib/previewState.ts'

const owner = 'local\0thread-A'
const caster = { path: '/project/caster.html', name: 'caster.html' }
const drive = { path: '/project/drive.html', name: 'drive.html' }
const frame = { path: '/project/frame.html', name: 'frame.html' }
function open(state: PreviewState, file: PreviewFile, session = owner): PreviewState {
  return previewReducer(state, { type: 'open', owner: session, file })
}

test('reopening a file focuses its existing tab and refreshes metadata', () => {
  let state = open(open(emptyPreviewState, caster), drive)
  state = open(state, { ...caster, name: 'Updated caster' })
  assert.deepEqual(state.files.map(file => file.path), [caster.path, drive.path])
  assert.equal(state.files[0].name, 'Updated caster')
  assert.equal(state.activePath, caster.path)
})

test('line links keep the file metadata and the original Windows tab path', () => {
  const file = { path: 'C:\\repo\\App.vue', name: 'App.vue', kind: 'text', size: 970 }
  const first = open(emptyPreviewState, file)
  const link = { path: 'c:/repo/app.vue', location: { line: 32 } }
  const next = open(first, link)
  assert.equal(next.activePath, file.path)
  assert.deepEqual(next.files, [{ ...file, location: link.location }])
  assert.deepEqual(first.files, [file])
  const refreshed = open(next, { ...file, size: 1234 })
  assert.equal(refreshed.files[0].size, 1234)
  assert.equal(refreshed.files[0].location, undefined)
})

test('POSIX filenames that differ in case keep separate tabs', () => {
  const state = open(open(emptyPreviewState, { path: '/repo/App.vue' }), { path: '/repo/app.vue' })
  assert.deepEqual(state.files.map(file => file.path), ['/repo/App.vue', '/repo/app.vue'])
})

test('closing an inactive tab preserves the selected file', () => {
  const state = open(open(emptyPreviewState, caster), drive)
  const closed = previewReducer(state, { type: 'close', path: caster.path })
  assert.equal(closed.activePath, drive.path)
  assert.deepEqual(state.files, [caster, drive])
})

test('closing the selected tab selects its next neighbor, then the preceding tab at the end', () => {
  let state = open(open(open(emptyPreviewState, caster), drive), frame)
  state = previewReducer(state, { type: 'select', path: drive.path })
  state = previewReducer(state, { type: 'close', path: drive.path })
  assert.equal(state.activePath, frame.path)
  state = previewReducer(state, { type: 'close', path: frame.path })
  assert.equal(state.activePath, caster.path)
})

test('closing the last tab returns to the project tree', () => {
  const previous = open(emptyPreviewState, caster)
  assert.deepEqual(previewReducer(previous, { type: 'close', path: caster.path }), emptyPreviewState)
})

test('another machine or session cannot inherit tabs for the same absolute path', () => {
  const previous = open(open(emptyPreviewState, caster), drive)
  for (const session of ['remote\0thread-A', 'local\0thread-B']) {
    const next = open(previous, caster, session)
    assert.deepEqual(next.files, [caster])
    assert.equal(next.owner, session)
  }
})

test('closing the session clears all file tabs', () => {
  assert.deepEqual(previewReducer(open(emptyPreviewState, caster), {type:'close-all'}), emptyPreviewState)
})
