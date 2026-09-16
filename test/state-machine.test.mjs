/**
 * State-machine tests for dsh-work-done-bell's host half.
 *
 * The interesting behaviour is all decisions, not I/O: which `turn/end`
 * reasons ring, which stay silent, and when a busy session is allowed to ring
 * anyway. Those need a controllable clock (the production deadline is 90s), so
 * the plugin is driven against a fake Cordis context that owns a manual clock
 * and asserts on the sounds it asked for.
 *
 * The real-cordis lifecycle, service acquisition and route registration are
 * covered separately by integration.test.mjs; this file owns the decision
 * table, including the two failure modes that need time travel to reach.
 *
 *   node test/state-machine.test.mjs
 */

import assert from 'node:assert/strict'
import * as plugin from '../lib/index.js'

const SESSION = 'session-aaaaaaaa-1111-2222-3333-444444444444'
const SETTLE_MS = 60
const QUIET_MS = 90000

/** A Cordis-context stand-in with a manual clock and a scriptable world. */
function makeWorld() {
  const listeners = new Map()
  const timers = []
  const routes = new Map()
  const sounds = []
  /** @type {Map<string, string>} child session id -> owning root session id */
  const childOwners = new Map()

  const world = {
    now: 0,
    sounds,
    routes,
    agents: [],
    roots: [],
    /** @type {Map<string, Array<{id: string, status: string}>>} */
    jobs: new Map(),
    /** @type {((owner: unknown) => void) | null} */
    jobsChanged: null,
    settingsValue: { enabled: true },
    settingsUpdates: [],
    childOwners,
  }

  const settingsScope = {
    get: () => ({ ...world.settingsValue }),
    watch: () => () => {},
    update: async (patch) => {
      world.settingsUpdates.push(patch)
      world.settingsValue = { ...world.settingsValue, ...patch }
    },
  }

  const services = {
    agents: {
      list: () => world.agents,
      roots: () => world.roots,
      isOwnedBy: (id, owner) => childOwners.get(id) === owner.id,
    },
    jobs: {
      list: (agent) => world.jobs.get(agent.id) ?? [],
      onJobsChanged: (fn) => {
        world.jobsChanged = fn
        return () => {
          world.jobsChanged = null
        }
      },
    },
    shell: {
      resolve: (request) => ({ command: request.command }),
      run: (spec) => {
        sounds.push(spec.command)
        return Promise.resolve({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' } })
      },
    },
    webServer: {
      register: (route) => {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    settings: { register: () => settingsScope },
  }

  const ctx = {
    get: (name) => services[name],
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => {}
    },
    effect(fn) {
      const disposer = fn()
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
    timeout(fn, ms) {
      const entry = { at: world.now + ms, fn, done: false }
      timers.push(entry)
      return () => {
        entry.done = true
      }
    },
    // Every stub service is permanently present here, so the callback runs
    // immediately against a context that also exposes them as properties —
    // mirroring how cordis hands an injected context to the callback.
    inject(_deps, callback) {
      return callback(ctx)
    },
  }
  Object.assign(ctx, services)

  /** Run every timer due within `ms`, in time order. */
  const advance = (ms) => {
    const target = world.now + ms
    for (;;) {
      const due = timers
        .filter((timer) => timer.done === false && timer.at <= target)
        .sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      due.done = true
      world.now = due.at
      due.fn()
    }
    world.now = target
  }

  const emit = (name, ...args) => {
    for (const fn of listeners.get(name) ?? []) fn(...args)
  }

  return { ctx, world, advance, emit }
}

/** Mirror of the plugin's own reason mapping, as raw session events. */
const endTurn = (emit, reason, cause) =>
  emit('session/event', { id: SESSION }, {
    type: 'turn/end',
    data: { turn: 1, reason: cause === undefined ? { kind: reason } : { kind: reason, reason: { kind: cause } } },
  })

const agent = { id: SESSION }
const goIdle = (emit) => emit('agent/status', { agent, status: 'idle' })

const soundName = (command) => {
  const match = /SystemSounds\]::(\w+)\.Play/.exec(command)
  return match === null ? command : match[1]
}

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log('  ok  ' + label)
}

/** Boot the plugin into a fresh world with one root session. */
function boot() {
  const harness = makeWorld()
  harness.world.agents = [agent]
  harness.world.roots = [agent]
  plugin.apply(harness.ctx)
  return harness
}

console.log('dsh-work-done-bell state machine')

await check('a completed turn with nothing pending rings Asterisk once', () => {
  const { world, advance, emit } = boot()
  endTurn(emit, 'completed')
  goIdle(emit)
  assert.equal(world.sounds.length, 0, 'must wait for the settle delay')
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 1)
  assert.equal(soundName(world.sounds[0]), 'Asterisk')
})

await check('an errored turn rings Hand instead', () => {
  const { world, advance, emit } = boot()
  endTurn(emit, 'error')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 1)
  assert.equal(soundName(world.sounds[0]), 'Hand')
})

await check('your own stop is silent', () => {
  const { world, advance, emit } = boot()
  endTurn(emit, 'aborted', 'user')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 0)
})

await check('blocked and max-tokens ring the normal sound', () => {
  for (const reason of ['blocked', 'max-tokens']) {
    const { world, advance, emit } = boot()
    endTurn(emit, reason)
    goIdle(emit)
    advance(SETTLE_MS)
    assert.equal(world.sounds.length, 1, reason + ' should ring')
    assert.equal(soundName(world.sounds[0]), 'Asterisk')
  }
})

await check('a running background job defers the bell until the job settles', () => {
  const { world, advance, emit } = boot()
  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'running' }])

  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 0, 'busy session must not ring yet')

  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'completed' }])
  world.jobsChanged(agent)
  advance(0)
  assert.equal(world.sounds.length, 1)
  assert.equal(soundName(world.sounds[0]), 'Asterisk')
})

await check('a job that never settles rings at the 90s deadline, and only once', () => {
  const { world, advance, emit } = boot()
  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'running' }])

  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 0)

  advance(QUIET_MS)
  assert.equal(world.sounds.length, 1, 'the deadline must ring')

  // The job finally finishes: the true quiescence must stay silent.
  world.jobs.set(SESSION, [])
  world.jobsChanged(agent)
  advance(QUIET_MS)
  assert.equal(world.sounds.length, 1, 'must not ring twice for one episode')
})

await check('a running subagent defers the bell; a subagent is not a chime target itself', () => {
  const { world, advance, emit } = boot()
  const child = { id: 'session-child' }
  world.agents = [agent, child]
  world.childOwners.set(child.id, SESSION)

  endTurn(emit, 'completed')
  goIdle(emit)
  // The child is running, so the parent stays quiet.
  emit('agent/status', { agent: child, status: 'running' })
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 0)

  // A subagent's own turn ends normally. That is delegation finishing, not the
  // user's work finishing, so it must not ring on its own — only the parent
  // ringing once, when its own work is finally quiescent, is correct.
  emit('session/event', { id: child.id }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  emit('agent/status', { agent: child, status: 'idle' })
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 1, 'exactly one ring, from the parent')
})

await check('the HTTP route reports completions and persists the switch', async () => {
  const { world, advance, emit } = boot()
  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)

  const stateHandler = world.routes.get('/dsh-work-done-bell/state')
  const enabledHandler = world.routes.get('/dsh-work-done-bell/enabled')
  assert.equal(typeof stateHandler, 'function')
  assert.equal(typeof enabledHandler, 'function')

  const readRes = { status: 0, body: '' }
  readRes.writeHead = (status) => {
    readRes.status = status
  }
  readRes.end = (body) => {
    readRes.body = body
  }
  stateHandler({ method: 'GET', url: '/dsh-work-done-bell/state?since=0' }, readRes)
  const payload = JSON.parse(readRes.body)
  assert.equal(payload.rev, 1)
  assert.equal(payload.soundCount, 1)
  assert.equal(payload.events.length, 1)
  assert.equal(payload.events[0].sessionId, SESSION)
  assert.equal(payload.events[0].kind, 'ok')

  const writeRes = { status: 0, body: '' }
  writeRes.writeHead = (status) => {
    writeRes.status = status
  }
  writeRes.end = (body) => {
    writeRes.body = body
  }
  const req = {
    method: 'POST',
    url: '/dsh-work-done-bell/enabled',
    on(name, fn) {
      if (name === 'data') fn(Buffer.from(JSON.stringify({ on: false })))
      if (name === 'end') fn()
      return req
    },
    destroy() {},
  }
  await enabledHandler(req, writeRes)
  assert.equal(JSON.parse(writeRes.body).enabled, false)
  assert.equal(world.settingsValue.enabled, false, 'the switch must persist through settings')
})

console.log('\n' + passed + ' checks passed')
