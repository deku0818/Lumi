const assert = require('node:assert/strict')
const test = require('node:test')
const path = require('node:path')
const { ESLint } = require('eslint')

test('Gateway lint checks required and unknown keys through spreads, variables and union branches', async () => {
  const cwd = path.resolve(__dirname, '..')
  const [result] = await new ESLint({ cwd }).lintText(`
    class Gateway {
      private request(method: string, params: object = {}) {}
      check(flag: boolean, wide: Record<string, unknown>, id: string | undefined, value: unknown) {
        const resume = 'resume'
        this.request(resume, { approval_id: 'id', value: [] })
        this.request('stop')
        this.request('list_commands', flag ? { workspace: '/' } : {})
        this.request('resume')
        this.request('resume', { approvalId: 'id', value: [] })
        this.request('stop', { ...{ bogus: 1 } })
        this.request('resume', flag ? { approval_id: 'id', value: [] } : { value: [] })
        this.request('stop', wide)
        this.request('resume', { approval_id: undefined, value: 'answer' })
        this.request('resume', { ...{ approval_id: id }, value })
        this.request('resume', { approval_id: id ?? 'id', value: 'answer' })
        this.request('list_commands', { workspace: undefined })
      }
    }
  `, { filePath: path.join(cwd, 'src/gateway.ts') })
  const messages = result.messages.map(message => message.message)
  assert.equal(messages.length, 7, messages.join('\n'))
  assert.match(messages[0], /missing approval_id, missing value/)
  assert.match(messages[1], /missing approval_id, unknown approvalId/)
  assert.match(messages[2], /unknown bogus/)
  assert.match(messages[3], /missing approval_id/)
  assert.match(messages[4], /statically known keys/)
  assert.match(messages[5], /approval_id may be undefined/)
  assert.match(messages[6], /approval_id may be undefined, value may be undefined/)
})

test('RPC parameter spreads check the objects that actually supply wire fields', async () => {
  const cwd = path.resolve(__dirname, '..')
  const setup = `
    const fromHelper = (extra: Record<string, unknown>) => ({ value: 'ok', ...extra })
    class Gateway {
      private request(method: string, params: object) {}
      check(flag: boolean, wide: Record<string, unknown>, partial: Partial<Record<'approval_id', string>>) {
        const params = { approval_id: 'id', value: 'ok', ...wide }
        const annotated: { approval_id?: string } = {}
        annotated.approval_id = undefined
        const either = flag ? { approval_id: 'other' } : { value: [] }
  `
  const openSpread = 'spread only objects with statically known keys'
  const cases = [
    ["{ approval_id: 'id', value: 'ok', ...wide }", openSpread],
    ["flag ? params : { approval_id: 'id', value: [] }", openSpread],
    ["{ approval_id: 'id', value: { ...wide } }"],
    ["{ approval_id: 'id', value: [], ...partial }", 'approval_id may be undefined'],
    ["{ approval_id: 'id', value: [], ...annotated }", 'approval_id may be undefined'],
    ["{ approval_id: 'id', value: [], ...either }"],
    ["{ ...partial, approval_id: 'id', value: [] }"],
    ["{ approval_id: 'id', value: [], ...(flag && params) }", openSpread],
    ["{ approval_id: 'id', value: [], ...(flag ? { approval_id: 'other' } : {}) }"],
    ["{ approval_id: 'id', value: [], ...((flag ? params : {})!) }", openSpread],
    ["{ approval_id: 'id', ...fromHelper(wide) }", openSpread],
    ["{ approval_id: 'id', value: [], ...(params && { value: 'ok' }) }"],
  ]
  const calls = cases.map(([params]) => `this.request('resume', ${params})`)
  const [result] = await new ESLint({ cwd }).lintText(setup + calls.join('\n') + '\n}}', {
    filePath: path.join(cwd, 'src/gateway.ts'),
  })
  const firstLine = setup.split('\n').length
  assert.deepEqual(result.messages.map(({ line, message }) => [calls[line - firstLine], message]),
    cases.flatMap(([, problem], i) => problem
      ? [[calls[i], `resume RPC parameters: ${problem}. See protocol/events.json.`]] : []))
})
