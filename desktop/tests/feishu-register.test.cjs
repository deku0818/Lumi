const test = require('node:test')
const assert = require('node:assert/strict')
const { loadRenderer } = require('./renderer-module.cjs')

const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const waiting = { status: 'waiting', auth_id: 'auth-a', qr_code: 'data:image/png;base64,AA',
  verification_url: 'https://open.feishu.cn/page/launcher?user_code=AB', expires_in: 600 }
const app = { app_id: 'cli_new', app_secret: 's3cret', name: '研发助手' }

function fixture(gateway) {
  const states = [], effects = [], done = []
  let index = 0
  const react = {
    useRef: value => ({ current: value }),
    useEffect: callback => effects.push(callback),
    useState: value => {
      const slot = index++
      states[slot] = value
      return [value, next => { states[slot] = next }]
    },
  }
  const { useFeishuRegister } = loadRenderer('src/components/useFeishuRegister.ts', {
    require: name => name === 'react' ? react : require(name),
  }, ['react'])
  const hook = useFeishuRegister(gateway, (mode, result) => done.push([mode, result]))
  return { hook, states, effects, done }
}

test('scanning without an app connects one and hands its credentials over once', async () => {
  const finish = deferred(), asked = []
  const { hook, states, done } = fixture({
    startFeishuRegister: async appId => { asked.push(appId); return waiting },
    finishFeishuRegister: () => finish.promise,
  })
  const pending = hook.start()
  assert.deepEqual({ ...states[0] }, { phase: 'preparing', mode: 'connect' })
  await tick()
  assert.equal(states[0].phase, 'waiting')
  assert.equal(states[0].url, waiting.verification_url)
  assert.deepEqual(done, [])
  finish.resolve({ status: 'ok', ...app })
  await pending
  assert.deepEqual(asked, [''])
  assert.equal(states[0].phase, 'idle')
  assert.deepEqual(done.map(([mode, result]) => [mode, result.app_id]), [['connect', 'cli_new']])
})

test('scanning for an existing app is a grant locked to that app', async () => {
  const asked = []
  const { hook, done } = fixture({
    startFeishuRegister: async appId => { asked.push(appId); return waiting },
    finishFeishuRegister: async () => ({ status: 'ok', ...app }),
  })
  await hook.start('cli_old')
  assert.deepEqual(asked, ['cli_old'])
  assert.equal(done[0][0], 'grant')
  assert.deepEqual(Object.keys(done[0][1]).sort(), ['app_id', 'app_secret', 'name'])
  await hook.retry()
  assert.deepEqual(asked, ['cli_old', 'cli_old'])
})

for (const status of ['denied', 'expired']) {
  test(`${status} keeps the mode for retry and never reports an app`, async () => {
    const { hook, states, done } = fixture({
      startFeishuRegister: async () => waiting,
      finishFeishuRegister: async () => ({ status }),
    })
    await hook.start('cli_old')
    assert.deepEqual({ ...states[0] }, { phase: status, mode: 'grant' })
    assert.deepEqual(done, [])
  })
}

test('cancelling during QR preparation discards and cancels the late response', async () => {
  const start = deferred(), cancelled = []
  const { hook, states, done } = fixture({
    startFeishuRegister: () => start.promise,
    cancelFeishuRegister: async id => cancelled.push(id),
    finishFeishuRegister: () => { throw Error('Must not poll a discarded QR') },
  })
  const pending = hook.start()
  hook.cancel()
  start.resolve(waiting)
  await pending
  assert.equal(states[0].phase, 'idle')
  assert.deepEqual(cancelled, ['auth-a'])
  assert.deepEqual(done, [])
})

test('closing the form cancels waiting and a late confirmation is dropped', async () => {
  const finish = deferred(), cancelled = []
  const { hook, effects, done } = fixture({
    startFeishuRegister: async () => waiting,
    cancelFeishuRegister: async id => cancelled.push(id),
    finishFeishuRegister: () => finish.promise,
  })
  const cleanup = effects[0]()
  const pending = hook.start()
  await tick()
  cleanup()
  finish.resolve({ status: 'ok', ...app })
  await pending
  assert.deepEqual(cancelled, ['auth-a'])
  assert.deepEqual(done, [])
})

test('gateway errors are shown and the pending flow is cancelled', async () => {
  const cancelled = []
  const { hook, states } = fixture({
    startFeishuRegister: async () => waiting,
    cancelFeishuRegister: async id => cancelled.push(id),
    finishFeishuRegister: async () => { throw Error('连接飞书失败') },
  })
  await hook.start()
  assert.deepEqual({ ...states[0] }, { phase: 'error', mode: 'connect', message: '连接飞书失败' })
  assert.deepEqual(cancelled, ['auth-a'])
})
