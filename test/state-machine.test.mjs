/**
 * State-machine tests for dsh-work-done-bell's host half.
 *
 * The interesting behaviour is all decisions, not I/O: which `turn/end`
 * reasons ring, which stay silent, and when a busy session is allowed to ring
 * anyway. So the plugin is driven against a fake Cordis context that owns a
 * manual clock, and the assertions are on the sounds it asked for.
 *
 * Run it against an installed copy, because that is where the plugin's one
 * runtime import resolves from:
 *
 *   DSH_WDB_MODULE=file:///.../profiles/web/node_modules/dsh-work-done-bell/lib/index.js \
 *     node test/state-machine.test.mjs
 */

import assert from 'node:assert/strict'

const target = process.env.DSH_WDB_MODULE
if (target === undefined || target.length === 0) {
  console.error('set DSH_WDB_MODULE to the installed lib/index.js URL')
  process.exit(2)
}

const plugin = await import(target)

const SESSION = 'session-aaaaaaaa-1111-2222-3333-444444444444'
const SETTLE_MS = 60
const QUIET_MS = 90000

/** A Cordis-context stand-in with a manual clock and a scriptable world. */
function makeWorld() {
  const listeners = new Map()
  const timers = []
  const routes = new Map()
  const sounds = []
  const world = {
    now: 0,
    sounds,
    routes,
    /** @type {Array<{id: string}>} */
    agents: [],
    roots: [],
    /** @type {Map<string, Array<{id: string, status: string}>>} */
    jobs: new Map(),
    /** @type {Map<string, {id: string, status: string}>} */
    jobTable: new Map(),
    /** @type {((owner: unknown) => void) | null} */
    jobsChanged: null,
    settingsValue: { enabled: true },
    childOwners: new Map(),
  }

  const scope = {
    get: () => ({ ...world.settingsValue }),
    watch: () => () => {},
    update: async (patch) => {
      world.settingsValue = { ...world.settingsValue, ...patch }
    },
  }

  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          list: () => world.agents,
          roots: () => world.roots,
          isOwnedBy: (id, owner) => world.childOwners.get(id) === owner.id,
        }
      }
      if (name === 'jobs') {
        return {
          list: (agent) => world.jobs.get(agent.id) ?? [],
          onJobsChanged: (fn) => {
            world.jobsChanged = fn
            return () => {
              world.jobsChanged = null
            }
          },
        }
      }
      if (name === 'shell') {
        return {
          resolve: (request) => ({ command: request.command }),
          run: (spec) => {
            sounds.push(spec.command)
            return Promise.resolve({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' } })
          },
        }
      }
      if (name === 'webServer') {
        return {
          register: (route) => {
            routes.set(route.path, route.handler)
            return () => routes.delete(route.path)
          },
        }
      }
      if (name === 'settings') return { register: () => scope }
      return undefined
    },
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
  }

  /** Run every timer due within `ms`, in time order. */
  const advance = (ms) => {
    const target_ = world.now + ms
    for (;;) {
      const due = timers
        .filter((timer) => timer.done === false && timer.at <= target_)
        .sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      due.done = true
      world.now = due.at
      due.fn()
    }
    world.now = target_
  }

  const emit = (name, ...args) => {
    for (const fn of listeners.get(name) ?? []) fn(...args)
  }

  return { ctx, world, advance, emit, scope }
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
const check = (label, fn) => {
  fn()
  passed += 1
  console.log('  ok  ' + label)
}

console.log('dsh-work-done-bell state machine')

check('a completed turn with nothing pending rings Asterisk once', () => {
  const { ctx, world, advance, emit } = makeWorld()
  world.agents = [agent]
  world.roots = [agent]
  plugin.apply(ctx)

  endTurn(emit, 'completed')
  goIdle(emit)
  assert.equal(world.sounds.length, 0, 'must wait for the settle delay')
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 1)
  assert.equal(soundName(world.sounds[0]), 'Asterisk')
})

check('an errored turn rings Hand instead', () => {
  const { ctx, world, advance, emit } = makeWorld()
  world.agents = [agent]
  world.roots = [agent]
  plugin.apply(ctx)

  endTurn(emit, 'error')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 1)
  assert.equal(soundName(world.sounds[0]), 'Hand')
})

check('your own stop is silent', () => {
  const { ctx, world, advance, emit } = makeWorld()
  world.agents = [agent]
  world.roots = [agent]
  plugin.apply(ctx)

  endTurn(emit, 'aborted', 'user')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 0)
})

check('blocked and max-tokens ring the normal sound', () => {
  for (const reason of ['blocked', 'max-tokens']) {
    const { ctx, world, advance, emit } = makeWorld()
    world.agents = [agent]
    world.roots = [agent]
    plugin.apply(ctx)
    endTurn(emit, reason)
    goIdle(emit)
    advance(SETTLE_MS)
    assert.equal(world.sounds.length, 1, reason + ' should ring')
    assert.equal(soundName(world.sounds[0]), 'Asterisk')
  }
})

check('a running background job defers the bell until the job settles', () => {
  const { ctx, world, advance, emit } = makeWorld()
  world.agents = [agent]
  world.roots = [agent]
  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'running' }])
  plugin.apply(ctx)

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

check('a job that never settles rings at the 90s deadline, and only once', () => {
  const { ctx, world, advance, emit } = makeWorld()
  world.agents = [agent]
  world.roots = [agent]
  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'running' }])
  plugin.apply(ctx)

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

check('a running subagent defers the bell; a subagent is not a chime target itself', () => {
  const { ctx, world, advance, emit } = makeWorld()
  const child = { id: 'session-child' }
  world.agents = [agent, child]
  world.roots = [agent]
  world.childOwners.set(child.id, SESSION)
  plugin.apply(ctx)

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

check('the HTTP route reports completions and persists the switch', async () => {
  const { ctx, world, advance, emit } = makeWorld()
  world.agents = [agent]
  world.roots = [agent]
  plugin.apply(ctx)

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
  const chunks = [Buffer.from(JSON.stringify({ on: false }))]
  const req = {
    method: 'POST',
    url: '/dsh-work-done-bell/enabled',
    on(name, fn) {
      if (name === 'data') for (const chunk of chunks) fn(chunk)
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
