const test = require('node:test')
const assert = require('node:assert/strict')
const { loadRenderer } = require('./renderer-module.cjs')

function randomMath() {
  let seed = 27
  const math = Object.create(Math)
  math.random = () => {
    seed = seed * 16807 % 2147483647
    return (seed - 1) / 2147483646
  }
  return math
}

function backdropFixture(lightInitially = false) {
  const documentEvents = new Map(), windowEvents = new Map(), mediaEvents = new Map(), frames = new Map()
  const observers = [], offscreen = []
  let nextFrame = 0, clock = 0, light = lightInitially, width = 800, bottom = 430
  function context() {
    return new Proxy({
      globalAlpha: 1, messages: [], clips: [], path: [], pose: [0, 0, 0], stack: [], clears: [], texts: 0,
      save() { this.stack.push({ pose: this.pose.slice(), alpha: this.globalAlpha }) },
      restore() { const value = this.stack.pop(); this.pose = value.pose; this.globalAlpha = value.alpha },
      translate(x, y) { this.pose[0] += x; this.pose[1] += y },
      rotate(angle) { this.pose[2] += angle },
      fillText(glyph, x, y) { this.texts++; this.messages.push([glyph, x, y, this.globalAlpha]) },
      drawImage(image, ...args) { this.messages.push(['image', ...this.pose, ...args, image.getContext('2d').messages.length]) },
      clearRect() { this.messages = []; this.clears.push(clock) },
      beginPath() { this.path = [] }, rect(...args) { this.path.push(args) },
      clip(rule) { this.clips.push({ rule, rects: this.path.slice() }) },
      createRadialGradient: () => ({ addColorStop() {} }),
    }, { get: (object, key) => object[key] ?? (() => {}) })
  }
  function canvas() {
    const ctx = context(), values = { width: 300, height: 150 }
    const target = { writes: 0, getContext: () => ctx, getBoundingClientRect: () => ({ left: 100, top: 0, width, height: 600 }) }
    for (const name of ['width', 'height']) Object.defineProperty(target, name, { get: () => values[name], set(value) { target.writes++; values[name] = value } })
    return target
  }
  const background = canvas(), detail = canvas()
  const composer = { getBoundingClientRect: () => ({ left: 150, right: 850, top: 300, bottom }) }
  background.closest = () => ({ querySelector: () => composer })
  const reduced = { matches: false, addEventListener: (name, callback) => mediaEvents.set(name, callback), removeEventListener: name => mediaEvents.delete(name) }
  const document = {
    hidden: false, documentElement: { classList: { contains: () => light } },
    createElement: () => { const target = canvas(); offscreen.push(target); return target },
    addEventListener: (name, callback) => documentEvents.set(name, callback), removeEventListener: name => documentEvents.delete(name),
  }
  class Observer {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this) }
    observe() {} disconnect() { this.disconnected = true }
  }
  const { mountHomeBackdrop } = loadRenderer('src/lib/homeBackdrop.ts', {
    document, Math: randomMath(), devicePixelRatio: 2,
    window: { addEventListener: (name, callback) => windowEvents.set(name, callback), removeEventListener: name => windowEvents.delete(name) },
    getComputedStyle: () => ({ getPropertyValue: name => ({ '--color-accent': '#ffcc00', '--color-ink': '#ececea', '--color-muted': '#a4a19b', '--color-info': '#42a5f5' })[name] }),
    matchMedia: () => reduced, performance: { now: () => clock }, ResizeObserver: Observer, MutationObserver: Observer,
    requestAnimationFrame: callback => { const id = ++nextFrame; frames.set(id, callback); return id }, cancelAnimationFrame: id => frames.delete(id),
  })
  const dispose = mountHomeBackdrop(background, detail)
  return {
    background, detail, offscreen, observers, frames, reduced, document, documentEvents, windowEvents, mediaEvents, dispose,
    at(time) { clock = time; const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback(time)) },
    theme(value) { light = value; observers[1].callback() },
    width(value) { width = value; windowEvents.get('resize')() },
    composerBottom(value) { bottom = value; observers[0].callback() },
  }
}

for (const refresh of [60, 120]) {
  test(`30 FPS pacing retains fractional time on a ${refresh} Hz display`, () => {
    const env = backdropFixture(); env.at(0)
    const ctx = env.background.getContext('2d'); ctx.clears.length = 0
    for (let i = 1; i <= refresh * 5; i++) env.at(i * 1000 / refresh)
    assert.equal(ctx.clears.length, 150)
    for (let i = 1; i < ctx.clears.length; i++) assert(Math.abs(ctx.clears[i] - ctx.clears[i - 1] - 1000 / 30) < .001)
    env.dispose()
  })
}

test('the backdrop pauses when hidden or reduced, preserves inactive themes, and releases observers', () => {
  const env = backdropFixture(); env.at(0)
  assert.equal(env.background.width, 1600); assert.equal(env.frames.size, 1)
  env.document.hidden = true; env.documentEvents.get('visibilitychange')(); assert.equal(env.frames.size, 0)
  env.document.hidden = false; env.documentEvents.get('visibilitychange')(); env.at(0)
  env.reduced.matches = true; env.mediaEvents.get('change')(); env.at(0); assert.equal(env.frames.size, 0)
  env.theme(true); env.at(0); assert.equal(env.frames.size, 0)
  env.reduced.matches = false; env.mediaEvents.get('change')(); env.at(0); env.at(40)
  const snow = env.detail.getContext('2d').messages.slice(); assert(snow.length > 0)
  env.theme(false); env.at(40)
  for (let i = 1; i <= 30; i++) env.at(40 + i * 100)
  env.theme(true); env.at(3040); assert.deepEqual(env.detail.getContext('2d').messages, snow)
  env.width(0); env.at(3040); assert.equal(env.frames.size, 0)
  env.width(600); env.at(3040); assert.equal(env.background.width, 1200); assert.equal(env.frames.size, 1)
  env.dispose(); assert.equal(env.frames.size, 0)
  assert(env.observers.every(observer => observer.disconnected))
  assert.equal(env.documentEvents.size + env.windowEvents.size + env.mediaEvents.size, 0)
})
