const crypto = require('node:crypto')
const net = require('node:net')

const CHUNK_BYTES = 32 * 1024
const EPHEMERAL_PORT_MIN = 32768
const HINT_TTL_MS = 15_000
const INTERNAL_IDE_PROCESS_RE =
  /(?:^|[\s/])(?:\.vscode-server(?:-insiders)?|\.cursor-server|\.windsurf-server|\.gemini\/antigravity)\//i

function isInternalIdeProcess(processText) {
  return INTERNAL_IDE_PROCESS_RE.test(String(processText || ''))
}

function validPort(value) {
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null
}

function createRule(remotePort, desiredLocalPort, source) {
  return {
    remotePort,
    desiredLocalPort,
    localPort: desiredLocalPort,
    source,
    server: null,
    sockets: new Set(),
    binding: null,
  }
}

function tryListen(createServer, targetPort) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    const onError = err => {
      server.close()
      reject(err)
    }
    server.once('error', onError)
    server.listen(targetPort, '127.0.0.1', () => {
      server.removeListener('error', onError)
      const address = server.address()
      resolve({ server, localPort: typeof address === 'object' && address ? address.port : targetPort })
    })
  })
}

async function listenLoopback(createServer, preferredPort) {
  const base = preferredPort < 1024 ? Math.max(1024, preferredPort + 8000) : preferredPort
  const candidates = [preferredPort]
  for (let i = 0; i < 48; i++) {
    const candidate = base + i
    if (candidate <= 65535 && candidate !== preferredPort) candidates.push(candidate)
  }
  candidates.push(0)

  let lastError
  for (const targetPort of candidates) {
    try {
      return await tryListen(createServer, targetPort)
    } catch (err) {
      lastError = err
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err
    }
  }
  throw lastError || new Error('无法在本机 127.0.0.1 分配可用转发端口。')
}

class PortForwardManager {
  constructor({ sshManager, readMachineConfig, writeMachineConfig, emit, createServer = () => net.createServer() }) {
    Object.assign(this, { sshManager, readMachineConfig, writeMachineConfig, emit, createServer })
    this.machines = new Map()
    this.streams = new Map()
  }

  entry(machine) {
    let current = this.machines.get(machine)
    if (current) return current
    const saved = this.readMachineConfig(machine) || {}
    const rules = new Map()
    for (const item of saved.forwardedPorts || []) {
      const remotePort = validPort(item.remotePort)
      const desiredLocalPort = validPort(item.localPort) || remotePort
      if (remotePort) rules.set(remotePort, createRule(remotePort, desiredLocalPort, 'manual'))
    }
    current = {
      machine,
      autoForward: saved.autoForward !== false,
      rules,
      listening: new Map(),
      baseline: null,
      dismissed: new Map(),
      hinted: new Map(),
    }
    this.machines.set(machine, current)
    return current
  }

  persist(state) {
    const forwardedPorts = []
    for (const rule of state.rules.values()) {
      if (rule.source === 'manual') {
        forwardedPorts.push({ remotePort: rule.remotePort, localPort: rule.desiredLocalPort })
      }
    }
    this.writeMachineConfig(state.machine, { autoForward: state.autoForward, forwardedPorts })
  }

  snapshot(machine, addedAuto = null) {
    const state = this.entry(machine)
    const connected = this.sshManager.isConnected(machine)
    const forwards = [...state.rules.values()]
      .sort((a, b) => a.remotePort - b.remotePort)
      .map(rule => {
        const remote = state.listening.get(rule.remotePort)
        return {
          remotePort: rule.remotePort,
          localPort: rule.localPort,
          active: connected && Boolean(rule.server) && Boolean(remote),
          process: remote?.process || '',
          source: rule.source,
        }
      })
      .filter(entry => entry.source === 'manual' || entry.active)
    const candidates = [...state.listening.values()]
      .filter(item => item.port !== 22 && !state.rules.has(item.port) && !isInternalIdeProcess(item.process))
      .sort((a, b) => a.port - b.port)
    return { machine, autoForward: state.autoForward, forwards, candidates, addedAuto }
  }

  notify(machine, addedAuto = null) {
    const snap = this.snapshot(machine, addedAuto)
    this.emit(snap)
    return snap
  }

  async ensureBound(state, rule) {
    if (rule.server || !this.sshManager.isConnected(state.machine)) return
    if (rule.binding) return rule.binding
    rule.binding = (async () => {
      try {
        const { server, localPort } = await listenLoopback(
          () => {
            const srv = this.createServer()
            srv.on('connection', socket => this.handleConnection(state.machine, rule, socket))
            return srv
          },
          rule.desiredLocalPort,
        )
        if (!state.rules.has(rule.remotePort) || !this.sshManager.isConnected(state.machine)) {
          server.close()
          return
        }
        rule.server = server
        rule.localPort = localPort
      } catch {
        /* Unbound rules stay inactive and retry on subsequent syncs. */
      } finally {
        rule.binding = null
      }
    })()
    return rule.binding
  }

  async closeRuleServer(rule) {
    for (const socket of rule.sockets) socket.destroy()
    rule.sockets.clear()
    const server = rule.server
    rule.server = null
    if (server) await new Promise(resolve => server.close(() => resolve()))
  }

  handleConnection(machine, rule, socket) {
    rule.sockets.add(socket)
    const stream = crypto.randomUUID()
    let opened = false
    let closed = false
    socket.pause()

    const cleanup = sendRemoteClose => {
      if (closed) return
      closed = true
      rule.sockets.delete(socket)
      this.streams.delete(stream)
      if (sendRemoteClose && opened) {
        void this.sshManager.send(machine, { op: 'tcp_close', stream }).catch(() => {})
      }
    }

    this.streams.set(stream, { machine, socket, cleanup })
    socket.on('error', () => {
      cleanup(true)
      socket.destroy()
    })
    socket.on('close', () => cleanup(true))

    this.sshManager
      .requestConnected(machine, { op: 'tcp_open', stream, port: rule.remotePort })
      .then(() => {
        opened = true
        if (closed || socket.destroyed) {
          void this.sshManager.send(machine, { op: 'tcp_close', stream }).catch(() => {})
          return
        }
        socket.on('data', chunk => {
          socket.pause()
          const writes = []
          for (let offset = 0; offset < chunk.length; offset += CHUNK_BYTES) {
            writes.push(
              this.sshManager.send(machine, {
                op: 'tcp_data',
                stream,
                data: chunk.subarray(offset, offset + CHUNK_BYTES).toString('base64'),
              }),
            )
          }
          Promise.all(writes)
            .then(() => {
              if (!closed && !socket.destroyed) socket.resume()
            })
            .catch(() => {
              cleanup(false)
              socket.destroy()
            })
        })
        socket.on('end', () => {
          if (!closed) void this.sshManager.send(machine, { op: 'tcp_eof', stream }).catch(() => {})
        })
        socket.resume()
      })
      .catch(() => {
        cleanup(false)
        socket.destroy()
      })
  }

  handleTunnelFrame(machine, frame) {
    const record = this.streams.get(frame.stream)
    if (!record || record.machine !== machine) return
    const { socket, cleanup } = record
    if (frame.type === 'tcp_data') {
      if (!socket.destroyed) socket.write(Buffer.from(frame.data, 'base64'))
    } else if (frame.type === 'tcp_eof') {
      if (!socket.destroyed) socket.end()
    } else if (frame.type === 'tcp_close') {
      cleanup(false)
      socket.destroy()
    }
  }

  async onMachineReady(machine) {
    const state = this.entry(machine)
    await Promise.all(
      [...state.rules.values()]
        .filter(rule => rule.source === 'manual')
        .map(rule => this.ensureBound(state, rule)),
    )
    this.notify(machine)
  }

  async onMachineOffline(machine) {
    const state = this.machines.get(machine)
    if (!state) return
    state.listening.clear()
    const removals = []
    for (const rule of state.rules.values()) {
      removals.push(this.closeRuleServer(rule))
      rule.localPort = rule.desiredLocalPort
    }
    await Promise.all(removals)
    this.notify(machine)
  }

  async removeMachine(machine) {
    await this.onMachineOffline(machine)
    this.machines.delete(machine)
  }

  async reconcileAutoRules(state) {
    const now = Date.now()
    for (const [hintedPort, expiresAt] of [...state.hinted]) {
      if (expiresAt <= now && !state.rules.has(hintedPort)) state.hinted.delete(hintedPort)
    }

    const addedRules = []
    if (state.baseline !== null && state.autoForward) {
      for (const [port, info] of state.listening) {
        const isHinted = (state.hinted.get(port) || 0) > now
        if (
          port !== 22 &&
          (port < EPHEMERAL_PORT_MIN || isHinted) &&
          !isInternalIdeProcess(info.process) &&
          !state.rules.has(port) &&
          !state.baseline.has(port) &&
          !state.dismissed.has(port)
        ) {
          const rule = createRule(port, port, 'auto')
          state.rules.set(port, rule)
          addedRules.push(rule)
        }
      }
    }
    await Promise.all(
      [...state.rules.values()].filter(rule => !rule.server).map(rule => this.ensureBound(state, rule)),
    )

    const latestBound = addedRules.findLast(rule => Boolean(rule.server))
    if (latestBound) {
      return {
        remotePort: latestBound.remotePort,
        localPort: latestBound.localPort,
        active: true,
        process: state.listening.get(latestBound.remotePort)?.process || '',
        source: 'auto',
      }
    }
    return null
  }

  async syncListening(machine, ports) {
    const state = this.entry(machine)
    const nextListening = new Map()
    for (const item of ports || []) {
      const port = validPort(item?.port)
      if (port) nextListening.set(port, { port, pid: Number(item.pid) || 0, process: String(item.process || '') })
    }
    const now = Date.now()
    if (state.baseline === null) {
      state.baseline = new Map()
      for (const [port, info] of nextListening) {
        if ((state.hinted.get(port) || 0) <= now) {
          state.baseline.set(port, info.pid)
        }
      }
    } else {
      for (const [port, basePid] of [...state.baseline]) {
        const current = nextListening.get(port)
        if (!current || (current.pid > 0 && basePid > 0 && current.pid !== basePid)) {
          state.baseline.delete(port)
        }
      }
    }
    state.listening = nextListening

    for (const [dismissedPort, dismissedPid] of [...state.dismissed]) {
      const current = nextListening.get(dismissedPort)
      if (!current || (current.pid > 0 && dismissedPid > 0 && current.pid !== dismissedPid)) {
        state.dismissed.delete(dismissedPort)
      }
    }

    const closing = []
    for (const [remotePort, rule] of state.rules) {
      if (rule.source === 'auto' && !nextListening.has(remotePort)) {
        state.rules.delete(remotePort)
        state.hinted.delete(remotePort)
        closing.push(this.closeRuleServer(rule))
      }
    }
    await Promise.all(closing)

    const addedAuto = await this.reconcileAutoRules(state)
    return this.notify(machine, addedAuto)
  }

  async hintPort(machine, rawRemote) {
    const remotePort = validPort(rawRemote)
    if (!remotePort || remotePort === 22) return this.snapshot(machine)
    const state = this.entry(machine)
    state.baseline?.delete(remotePort)
    state.dismissed.delete(remotePort)
    state.hinted.set(remotePort, Date.now() + HINT_TTL_MS)
    const addedAuto = await this.reconcileAutoRules(state)
    return this.notify(machine, addedAuto)
  }

  async addRule(machine, { remotePort: rawRemote, localPort: rawLocal }) {
    const remotePort = validPort(rawRemote)
    if (!remotePort) throw new Error('请输入 1 ~ 65535 之间的有效端口号。')
    const desiredLocalPort = rawLocal !== undefined && rawLocal !== null && rawLocal !== ''
      ? validPort(rawLocal)
      : remotePort
    if (!desiredLocalPort) throw new Error('请输入 1 ~ 65535 之间的有效本地端口号。')

    const state = this.entry(machine)
    state.dismissed.delete(remotePort)
    let rule = state.rules.get(remotePort)
    if (rule) {
      const needRebind = rule.desiredLocalPort !== desiredLocalPort
      rule.source = 'manual'
      rule.desiredLocalPort = desiredLocalPort
      if (needRebind) {
        await this.closeRuleServer(rule)
        rule.localPort = desiredLocalPort
      }
    } else {
      rule = createRule(remotePort, desiredLocalPort, 'manual')
      state.rules.set(remotePort, rule)
    }
    this.persist(state)
    await this.ensureBound(state, rule)
    return this.notify(machine)
  }

  async removeRule(machine, rawRemote) {
    const remotePort = validPort(rawRemote)
    if (!remotePort) return this.snapshot(machine)
    const state = this.entry(machine)
    const rule = state.rules.get(remotePort)
    if (!rule) return this.snapshot(machine)
    state.rules.delete(remotePort)
    state.hinted.delete(remotePort)
    const listeningInfo = state.listening.get(remotePort)
    if (listeningInfo) state.dismissed.set(remotePort, listeningInfo.pid)
    await this.closeRuleServer(rule)
    if (rule.source === 'manual') this.persist(state)
    return this.notify(machine)
  }

  async setAutoForward(machine, enabled) {
    const state = this.entry(machine)
    state.autoForward = Boolean(enabled)
    this.persist(state)
    const addedAuto = state.autoForward ? await this.reconcileAutoRules(state) : null
    return this.notify(machine, addedAuto)
  }

  async closeAll() {
    await Promise.all([...this.machines.keys()].map(id => this.onMachineOffline(id)))
  }
}

module.exports = { PortForwardManager, listenLoopback }
