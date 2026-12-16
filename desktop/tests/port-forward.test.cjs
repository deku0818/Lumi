const test = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const { PortForwardManager } = require('../electron/port-forward.cjs')

function listenDummyBelow32k(start = 15180) {
  return new Promise((resolve, reject) => {
    let port = start
    function attempt() {
      if (port >= 32000) {
        reject(new Error('No free port < 32000 found'))
        return
      }
      const current = port++
      const srv = net.createServer()
      srv.once('error', err => {
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') attempt()
        else reject(err)
      })
      srv.listen(current, '127.0.0.1', () => resolve({ server: srv, port: current }))
    }
    attempt()
  })
}

test('baseline ports become candidates, new ports auto-forward with conflict increment and exit cleanup, manual ports persist', async () => {
  const occupied = await listenDummyBelow32k()
  const store = {}
  let connected = true
  const events = []
  const manager = new PortForwardManager({
    sshManager: {
      isConnected: () => connected,
      send: async () => {},
      requestConnected: async () => ({}),
    },
    readMachineConfig: id => store[id] || null,
    writeMachineConfig: (id, cfg) => { store[id] = cfg },
    emit: state => events.push(state),
  })

  try {
    await manager.onMachineReady('gpu1')
    await manager.addRule('gpu1', { remotePort: 5432 })
    assert.deepEqual(store.gpu1.forwardedPorts, [{ remotePort: 5432, localPort: 5432 }])

    const baseSnap = await manager.syncListening('gpu1', [
      { port: 22, pid: 1, process: 'sshd (1)' },
      { port: 6379, pid: 100, process: 'redis-server (100)' },
    ])
    assert.deepEqual(baseSnap.candidates.map(c => c.port), [6379])
    assert.equal(baseSnap.forwards.length, 1)
    assert.equal(baseSnap.forwards[0].remotePort, 5432)
    assert.equal(baseSnap.forwards[0].active, false)

    const conflictPort = occupied.port
    const nextSnap = await manager.syncListening('gpu1', [
      { port: 22, pid: 1, process: 'sshd (1)' },
      { port: 6379, pid: 100, process: 'redis-server (100)' },
      { port: 5432, pid: 201, process: 'postgres (201)' },
      { port: conflictPort, pid: 305, process: `python3 -m http.server ${conflictPort} (305)` },
      { port: 45000, pid: 400, process: 'ephemeral-worker (400)' },
    ])

    const manual = nextSnap.forwards.find(f => f.remotePort === 5432)
    assert.equal(manual.active, true)
    assert.equal(manual.source, 'manual')

    const auto = nextSnap.forwards.find(f => f.remotePort === conflictPort)
    assert.ok(auto, 'New listening port < 32768 should be auto-forwarded')
    assert.equal(auto.source, 'auto')
    assert.equal(auto.active, true)
    assert.notEqual(auto.localPort, conflictPort, 'Local port conflict must increment to a free port')
    assert.equal(nextSnap.forwards.some(f => f.remotePort === 45000), false)
    assert.equal(nextSnap.addedAuto.remotePort, conflictPort)

    // Renderer reload re-syncing current listening ports must preserve baseline and active auto-forward.
    const reloadSnap = await manager.syncListening('gpu1', [
      { port: 22, pid: 1, process: 'sshd (1)' },
      { port: 6379, pid: 100, process: 'redis-server (100)' },
      { port: conflictPort, pid: 305, process: `python3 -m http.server ${conflictPort} (305)` },
    ])
    assert.equal(reloadSnap.forwards.find(f => f.remotePort === conflictPort)?.active, true)
    assert.deepEqual(reloadSnap.candidates.map(c => c.port), [6379])

    const afterExit = await manager.syncListening('gpu1', [
      { port: 22, pid: 1, process: 'sshd (1)' },
      { port: 6379, pid: 100, process: 'redis-server (100)' },
    ])
    assert.equal(afterExit.forwards.some(f => f.remotePort === conflictPort), false, 'Auto-forwarded port must be cleaned up when process exits')
    assert.equal(afterExit.forwards.find(f => f.remotePort === 5432).active, false, 'Manual port stays persisted in idle state')

    connected = false
    await manager.onMachineOffline('gpu1')
  } finally {
    await manager.closeAll()
    await new Promise(resolve => occupied.server.close(resolve))
  }
})

test('PortForwardManager relays bidirectional TCP stream bytes over SSH tunnel frames', async () => {
  const sent = []
  let activeStream = null
  const manager = new PortForwardManager({
    sshManager: {
      isConnected: () => true,
      requestConnected: async (_id, msg) => {
        assert.equal(msg.op, 'tcp_open')
        activeStream = msg.stream
        return { stream: msg.stream }
      },
      send: async (_id, msg) => {
        sent.push(msg)
        if (msg.op === 'tcp_data') {
          const text = Buffer.from(msg.data, 'base64').toString('utf8')
          manager.handleTunnelFrame('gpu1', {
            type: 'tcp_data',
            stream: msg.stream,
            data: Buffer.from('ECHO:' + text, 'utf8').toString('base64'),
          })
          manager.handleTunnelFrame('gpu1', { type: 'tcp_eof', stream: msg.stream })
        }
      },
    },
    readMachineConfig: () => null,
    writeMachineConfig: () => {},
    emit: () => {},
  })

  try {
    await manager.onMachineReady('gpu1')
    const snap = await manager.addRule('gpu1', { remotePort: 18080 })
    const localPort = snap.forwards[0].localPort

    const reply = await new Promise((resolve, reject) => {
      const client = net.createConnection({ host: '127.0.0.1', port: localPort }, () => {
        client.write('hello-lumi-tunnel')
      })
      let chunks = ''
      client.setEncoding('utf8')
      client.on('data', d => { chunks += d })
      client.on('end', () => resolve(chunks))
      client.on('error', reject)
    })

    assert.equal(reply, 'ECHO:hello-lumi-tunnel')
    assert.ok(activeStream)
  } finally {
    await manager.closeAll()
  }
})
