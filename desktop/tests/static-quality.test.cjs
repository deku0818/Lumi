const assert = require('node:assert/strict')
const path = require('node:path')
const test = require('node:test')
const { ESLint } = require('eslint')

const cwd = path.resolve(__dirname, '..')

test('event payload lint catches undeclared fields and required/optional drift', async () => {
  const [result] = await new ESLint({ cwd }).lintText(`
    type Start = { message_id?: string; files: string[]; typo: string }
    interface WireEventPayloads {
      'turn.start': Start
      'message.delta': { text: string; usage?: unknown }
      'message.retry': Record<string, never>
      'message.injected': {}
    }
  `, { filePath: path.join(cwd, 'src/types.ts') })
  assert.deepEqual(result.messages.map(issue => issue.message), [
    'turn.start payload: message_id must be required. See protocol/events.json.',
    'turn.start payload: files must be optional. See protocol/events.json.',
    'turn.start payload: unknown typo. See protocol/events.json.',
    'message.injected payload: missing message_ids. See protocol/events.json.',
  ])
})

test('main process lint follows imports into SSH helpers and leaves the standalone askpass process alone', async () => {
  const eslint = new ESLint({ cwd })
  const source = `
    const { execSync: run } = require('child_process')
    const child = require('node:child_process')
    run('echo')
    child.execFileSync('ssh')
    child.spawnSync('ssh')
    child.spawn('ssh')
    async function load() { (await import('node:child_process')).execSync('echo') }
    import('node:child_process').then(({ execFileSync: runFile }) => runFile('ssh'))
    const childImport = import('child_process')
    childImport.then(child => child.spawnSync('ssh'))
    childImport.then(({ default: child }) => child.execSync('ssh'))
    childImport.then(({ spawn }) => spawn('ssh'))
    childImport.then(child => {
      function unrelated(child) { child.spawnSync() }
      child.spawn('ssh')
    })
    const other = { spawnSync() {} }
    other.spawnSync()
  `
  for (const [file, expected] of [['ssh-manager.cjs', 7], ['ssh-askpass-preload.cjs', 0]]) {
    const [result] = await eslint.lintText(source, { filePath: path.join(cwd, 'electron', file) })
    assert.deepEqual(result.messages.map(issue => issue.ruleId), Array(expected).fill('lumi/no-sync-child-process'))
  }
})
