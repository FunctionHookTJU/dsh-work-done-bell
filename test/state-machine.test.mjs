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
import { fileURLToPath } from 'node:url'
import * as plugin from '../lib/index.js'

const SESSION = 'session-aaaaaaaa-1111-2222-3333-444444444444'
const SETTLE_MS = 60
const QUIET_MS = 90000
const CUSTOM_MP3 = fileURLToPath(new URL('../assets/complete.mp3', import.meta.url))

/** A Cordis-context stand-in with a manual clock and a scriptable world. */
function makeWorld() {
  const listeners = new Map()
  const timers = []
  const routes = new Map()
  const sounds = []
  const specs = []
  const workspaces = new Map()
  const sessionTitles = new Map()
  /** @type {Map<string, object>} agent id -> the root Agent of its runtime tree */
  const treeRoots = new Map()

  const world = {
    now: 0,
    sounds,
    specs,
    routes,
    agents: [],
    /** @type {Map<string, Array<{id: string, status: string, owner?: string}>>} */
    jobs: new Map(),
    /** @type {((event: { type: string }) => void) | null} */
    jobListener: null,
    /** The filter the plugin subscribed with. */
    jobFilter: null,
    /** The Config reference the Loader would commit a volatile edit into. */
    configValue: {
      enabled: true,
      volume: 100,
      soundPath: '',
      windowsNotification: true,
      muteWhenForeground: false,
    },
    /** Every config the switch asked the profile editor to persist. */
    configEdits: [],
    treeRoots,
    workspaces,
    sessionTitles,
  }

  // The DSH 0.4 contract: the preference is this row's own Config, a live
  // reference, and `configEditor` is the writer that reaches the profile patch.
  const config = {
    enabled: {
      get: () => world.configValue.enabled,
    },
    volume: {
      get: () => world.configValue.volume,
    },
    soundPath: {
      get: () => world.configValue.soundPath,
    },
    windowsNotification: {
      get: () => world.configValue.windowsNotification,
    },
    muteWhenForeground: {
      get: () => world.configValue.muteWhenForeground,
    },
  }
  const configEditor = {
    edit: async (_entry, change) => {
      const next = change({ ...world.configValue })
      world.configEdits.push(next)
      world.configValue = { ...world.configValue, ...next }
    },
  }

  const services = {
    agents: {
      list: () => world.agents,
      get: (id) => world.agents.find((agent) => agent.id === id),
    },
    subagents: {
      // Ordinary roots resolve to themselves; children resolve to their tree root.
      rootOf: (agent) => world.treeRoots.get(agent.id) ?? agent,
    },
    jobs: {
      list: (caller) => world.jobs.get(caller) ?? [],
      events: {
        subscribe: (filter, fn) => {
          world.jobFilter = filter
          world.jobListener = fn
          return () => {
            world.jobListener = null
          }
        },
      },
    },
    shell: {
      resolve: (request) => ({ ...request }),
      execute: (spec) => {
        specs.push(spec)
        sounds.push(spec.command)
        return Promise.resolve({
          result: () => Promise.resolve({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' }, timedOut: false, aborted: false }),
        })
      },
    },
    webServer: {
      register: (route) => {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    settings: { configure: () => () => {} },
    workspaceRegistry: {
      resolveBySession: (id) => world.workspaces.get(id),
    },
    sessionTitle: {
      get: (session) => world.sessionTitles.get(session.id),
    },
    configEditor,
  }

  const entry = { id: 'work-done-bell', options: { name: 'dsh-work-done-bell' } }

  const ctx = {
    fiber: { entry },
    config,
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

  return { ctx, world, advance, emit, config }
}

/** Mirror of the plugin's own reason mapping, as raw session events. */
const endTurn = (emit, reason, cause) =>
  emit('session/event', { id: SESSION }, {
    type: 'turn/end',
    data: { turn: 1, reason: cause === undefined ? { kind: reason } : { kind: reason, reason: { kind: cause } } },
  })

const agent = { id: SESSION, session: { id: SESSION, header: { id: SESSION } } }
const goIdle = (emit) => emit('agent/status', { agent, status: 'idle' })

const soundName = (command) => {
  const match = /SystemSounds\]::(\w+)\.Play/.exec(command)
  if (match !== null) return match[1]
  if (command.includes('mciSendString') && command.includes('WDB_SOUND_FILE')) return 'custom'
  return command
}

/** Synchronously read the plain-GET state route. */
function readState(world, query = '') {
  const res = { status: 0, body: '' }
  res.writeHead = (status) => {
    res.status = status
  }
  res.end = (body) => {
    res.body = body
  }
  world.routes.get('/dsh-work-done-bell/state')({ method: 'GET', url: '/dsh-work-done-bell/state' + query }, res)
  return JSON.parse(res.body)
}

/** POST a JSON body to one route handler and parse its response. */
async function postTo(handler, path, payload) {
  const res = { status: 0, body: '' }
  res.writeHead = (status) => {
    res.status = status
  }
  res.end = (body) => {
    res.body = body
  }
  const req = {
    method: 'POST',
    url: path,
    on(name, fn) {
      if (name === 'data') fn(Buffer.from(JSON.stringify(payload)))
      if (name === 'end') fn()
      return req
    },
    destroy() {},
  }
  await handler(req, res)
  return { status: res.status, json: JSON.parse(res.body) }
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
  harness.world.workspaces.set(SESSION, { title: 'dsh-work-done-bell' })
  harness.world.sessionTitles.set(SESSION, { title: '修复完成提醒名称' })
  plugin.apply(harness.ctx, harness.config)
  return harness
}

console.log('dsh-work-done-bell state machine')

await check('a completed turn with nothing pending plays the system Asterisk cue once', () => {
  const { world, advance, emit } = boot()
  endTurn(emit, 'completed')
  goIdle(emit)
  assert.equal(world.sounds.length, 0, 'must wait for the settle delay')
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 1)
  assert.equal(soundName(world.sounds[0]), 'Asterisk')
  assert.equal(world.specs[0].env, undefined, 'the system cue carries no MCI environment')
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

await check('a switch turned off in Config silences the bell and the state route', async () => {
  const { world, advance, emit } = boot()
  // The row's live reference is what `play()` reads, so a value committed by
  // the config editor takes effect without re-applying the plugin.
  world.configValue = { enabled: false }

  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 0, 'a disabled bell must not sound')

  const stateRes = { status: 0, body: '' }
  stateRes.writeHead = (status) => {
    stateRes.status = status
  }
  stateRes.end = (body) => {
    stateRes.body = body
  }
  world.routes.get('/dsh-work-done-bell/state')({ method: 'GET', url: '/dsh-work-done-bell/state' }, stateRes)
  assert.equal(JSON.parse(stateRes.body).enabled, false, 'the browser half must see the same value')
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
  assert.deepEqual(world.jobFilter, { owners: 'all' }, 'the plugin must subscribe to job lifecycle changes')
  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'running', owner: SESSION }])

  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 0, 'busy session must not ring yet')

  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'completed', owner: SESSION }])
  world.jobListener({ type: 'settled' })
  advance(0)
  assert.equal(world.sounds.length, 1)
  assert.equal(soundName(world.sounds[0]), 'Asterisk')
})

await check('an unowned job does not hold back any session', () => {
  const { world, advance, emit } = boot()
  // jobs.list(caller) includes unowned jobs; only jobs owned by this session
  // belong to it.
  world.jobs.set(SESSION, [{ id: 'bash-unowned', status: 'running' }])

  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 1)
})

await check('a job that never settles rings at the 90s deadline, and only once', () => {
  const { world, advance, emit } = boot()
  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'running', owner: SESSION }])

  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 0)

  advance(QUIET_MS)
  assert.equal(world.sounds.length, 1, 'the deadline must ring')

  // The job finally finishes: the true quiescence must stay silent.
  world.jobs.set(SESSION, [])
  world.jobListener({ type: 'settled' })
  advance(QUIET_MS)
  assert.equal(world.sounds.length, 1, 'must not ring twice for one episode')
})

await check('a running subagent defers the bell; a subagent is not a chime target itself', () => {
  const { world, advance, emit } = boot()
  const child = {
    id: 'session-child',
    session: { id: 'session-child', header: { id: 'session-child', origin: 'subagent', parentSession: SESSION } },
  }
  world.agents = [agent, child]
  world.treeRoots.set(child.id, agent)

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
  assert.equal(payload.volume, 100)
  assert.equal(payload.windowsNotification, true)
  assert.equal(payload.muteWhenForeground, false)
  assert.equal(payload.foreground, false)
  assert.equal(payload.events.length, 1)
  assert.equal(payload.events[0].sessionId, SESSION)
  assert.equal(payload.events[0].kind, 'ok')
  assert.equal(payload.events[0].workspaceTitle, 'dsh-work-done-bell')
  assert.equal(payload.events[0].sessionTitle, '修复完成提醒名称')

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
  assert.deepEqual(
    world.configEdits,
    [{
      enabled: false,
      volume: 100,
      soundPath: '',
      windowsNotification: true,
      muteWhenForeground: false,
    }],
    'the switch must persist through the config editor',
  )
  assert.equal(world.configValue.enabled, false, 'the live Config reference must carry the new value')
})

await check('the volume route validates, persists, and changes the playback volume', async () => {
  const { world, advance, emit } = boot()
  world.configValue = { ...world.configValue, soundPath: CUSTOM_MP3 }
  const volumeHandler = world.routes.get('/dsh-work-done-bell/volume')
  assert.equal(typeof volumeHandler, 'function')

  const post = async (payload) => {
    const res = { status: 0, body: '' }
    res.writeHead = (status) => {
      res.status = status
    }
    res.end = (body) => {
      res.body = body
    }
    const req = {
      method: 'POST',
      url: '/dsh-work-done-bell/volume',
      on(name, fn) {
        if (name === 'data') fn(Buffer.from(JSON.stringify(payload)))
        if (name === 'end') fn()
        return req
      },
      destroy() {},
    }
    await volumeHandler(req, res)
    return { status: res.status, json: JSON.parse(res.body) }
  }

  const invalid = await post({ volume: 'loud' })
  assert.equal(invalid.status, 400)

  const saved = await post({ volume: 35 })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.volume, 35)
  assert.equal(world.configValue.volume, 35)
  assert.ok(world.configEdits.some((edit) => edit.volume === 35), 'the volume must persist through the config editor')

  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.specs.length, 1)
  assert.equal(world.specs[0].env.WDB_VOLUME, '350', 'the slider value maps to MCI 0-1000')
  assert.ok(world.specs[0].env.WDB_SOUND_FILE.endsWith('complete.mp3'))
  assert.equal(soundName(world.specs[0].command), 'custom')
})

await check('the sound route validates, persists, and switches between system and custom cues', async () => {
  const { world, advance, emit } = boot()
  const soundHandler = world.routes.get('/dsh-work-done-bell/sound')
  assert.equal(typeof soundHandler, 'function')

  const post = async (payload) => {
    const res = { status: 0, body: '' }
    res.writeHead = (status) => {
      res.status = status
    }
    res.end = (body) => {
      res.body = body
    }
    const req = {
      method: 'POST',
      url: '/dsh-work-done-bell/sound',
      on(name, fn) {
        if (name === 'data') fn(Buffer.from(JSON.stringify(payload)))
        if (name === 'end') fn()
        return req
      },
      destroy() {},
    }
    await soundHandler(req, res)
    return { status: res.status, json: JSON.parse(res.body) }
  }

  assert.equal((await post({ soundPath: 42 })).status, 400, 'a non-string must be refused')
  assert.equal((await post({ soundPath: 'relative/complete.mp3' })).status, 400, 'a relative path must be refused')
  assert.equal((await post({ soundPath: 'G:\\no-such-dir\\missing.mp3' })).status, 400, 'a missing file must be refused')
  assert.equal((await post({ soundPath: 'G:\\music\\note.txt' })).status, 400, 'only mp3 and wav are accepted')
  assert.equal((await post({ soundPath: CUSTOM_MP3.replace('complete.mp3', 'comp"lete.mp3') })).status, 400)

  const cleared = await post({ soundPath: '   ' })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.soundPath, '', 'whitespace clears back to the system sound')
  assert.equal(world.configValue.soundPath, '')

  const saved = await post({ soundPath: CUSTOM_MP3 })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.soundPath, CUSTOM_MP3)
  assert.equal(saved.json.persisted, true)
  assert.equal(world.configValue.soundPath, CUSTOM_MP3)
  assert.ok(world.configEdits.some((edit) => edit.soundPath === CUSTOM_MP3), 'the path must persist through the config editor')

  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.specs.length, 1)
  assert.equal(soundName(world.specs[0].command), 'custom')
  assert.equal(world.specs[0].env.WDB_SOUND_FILE, CUSTOM_MP3)
  assert.equal(world.specs[0].env.WDB_VOLUME, '1000')

  // Switching back to the system cue leaves the preview/volume settings intact.
  world.configValue = { ...world.configValue, soundPath: '' }
  const { world: w2, advance: advance2, emit: emit2 } = boot()
  endTurn(emit2, 'completed')
  goIdle(emit2)
  advance2(SETTLE_MS)
  assert.equal(soundName(w2.sounds[0]), 'Asterisk')
  assert.equal(w2.specs[0].env, undefined)
})

await check('a missing custom file falls back to the system cue instead of going silent', () => {
  const { world, advance, emit } = boot()
  world.configValue = { ...world.configValue, soundPath: 'G:\\no-such-dir\\missing.mp3' }
  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 1)
  assert.equal(soundName(world.sounds[0]), 'Asterisk')
  assert.equal(world.specs[0].env, undefined)
})

await check('the Windows notification route validates and persists the toggle', async () => {
  const { world } = boot()
  const handler = world.routes.get('/dsh-work-done-bell/windows-notification')
  assert.equal(typeof handler, 'function')

  const post = async (payload) => {
    const res = { status: 0, body: '' }
    res.writeHead = (status) => {
      res.status = status
    }
    res.end = (body) => {
      res.body = body
    }
    const req = {
      method: 'POST',
      url: '/dsh-work-done-bell/windows-notification',
      on(name, fn) {
        if (name === 'data') fn(Buffer.from(JSON.stringify(payload)))
        if (name === 'end') fn()
        return req
      },
      destroy() {},
    }
    await handler(req, res)
    return { status: res.status, json: JSON.parse(res.body) }
  }

  assert.equal((await post({ on: 'yes' })).status, 400)
  assert.equal((await post({})).status, 400)

  const saved = await post({ on: false })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.windowsNotification, false)
  assert.equal(saved.json.persisted, true)
  assert.equal(world.configValue.windowsNotification, false)
  assert.equal(world.configEdits.at(-1).windowsNotification, false)

  const stateRes = { status: 0, body: '' }
  stateRes.writeHead = (status) => {
    stateRes.status = status
  }
  stateRes.end = (body) => {
    stateRes.body = body
  }
  world.routes.get('/dsh-work-done-bell/state')({ method: 'GET', url: '/dsh-work-done-bell/state' }, stateRes)
  assert.equal(JSON.parse(stateRes.body).windowsNotification, false)
})

await check('the foreground-mute route validates and persists the toggle', async () => {
  const { world } = boot()
  const handler = world.routes.get('/dsh-work-done-bell/mute-when-foreground')
  assert.equal(typeof handler, 'function')

  assert.equal((await postTo(handler, '/dsh-work-done-bell/mute-when-foreground', { on: 'yes' })).status, 400)
  assert.equal((await postTo(handler, '/dsh-work-done-bell/mute-when-foreground', {})).status, 400)

  const saved = await postTo(handler, '/dsh-work-done-bell/mute-when-foreground', { on: true })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.muteWhenForeground, true)
  assert.equal(saved.json.persisted, true)
  assert.equal(world.configValue.muteWhenForeground, true)
  assert.equal(world.configEdits.at(-1).muteWhenForeground, true)
  assert.equal(readState(world).muteWhenForeground, true)
})

await check('a focused DSH page still hears the chime by default', () => {
  const { world, advance, emit } = boot()
  const presence = readState(world, '?client=tab-default&foreground=1&seq=1')
  assert.equal(presence.muteWhenForeground, false, 'foreground muting must default off')
  assert.equal(presence.foreground, true, 'the route must see the focused page')

  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 1, 'default playback must not depend on page focus')
  assert.equal(readState(world).soundCount, 1)
  assert.equal(readState(world).suppressedCount, 0)
})

await check('foreground muting skips only the chime; blur and stale focus reports are respected', () => {
  const { world, advance, emit } = boot()
  world.configValue = { ...world.configValue, muteWhenForeground: true }

  assert.equal(readState(world, '?client=tab-a&foreground=1&seq=10').foreground, true)
  endTurn(emit, 'completed')
  goIdle(emit)
  advance(SETTLE_MS)
  assert.equal(world.sounds.length, 0, 'a focused page must mute the chime')
  const afterMuted = readState(world, '?since=0')
  assert.equal(afterMuted.events.length, 1, 'the completion event must still be delivered')
  assert.equal(afterMuted.events[0].kind, 'ok')
  assert.equal(afterMuted.soundCount, 0)
  assert.equal(afterMuted.suppressedCount, 1)

  // The user switches away. A delayed focus heartbeat with an older seq must
  // not undo that newer blur report.
  assert.equal(readState(world, '?client=tab-a&foreground=0&seq=11').foreground, false)
  assert.equal(readState(world, '?client=tab-a&foreground=1&seq=5').foreground, false)

  const { world: w2, advance: advance2, emit: emit2 } = boot()
  w2.configValue = { ...w2.configValue, muteWhenForeground: true }
  readState(w2, '?client=tab-b&foreground=0&seq=11')
  assert.equal(readState(w2, '?client=tab-b&foreground=1&seq=5').foreground, false)
  endTurn(emit2, 'completed')
  goIdle(emit2)
  advance2(SETTLE_MS)
  assert.equal(w2.sounds.length, 1, 'a background page must hear the chime')
  assert.equal(readState(w2).suppressedCount, 0)
})

await check('a foreground report expires when the page stops reporting', () => {
  const realNow = Date.now
  let clock = realNow()
  const { world, advance, emit } = boot()
  world.configValue = { ...world.configValue, muteWhenForeground: true }
  Date.now = () => clock
  try {
    assert.equal(readState(world, '?client=tab-gone&foreground=1&seq=1').foreground, true)
    clock += 5001
    assert.equal(readState(world).foreground, false, 'a stale presence report must expire')
    endTurn(emit, 'completed')
    goIdle(emit)
    advance(SETTLE_MS)
    assert.equal(world.sounds.length, 1, 'an abandoned foreground report must not mute forever')
  } finally {
    Date.now = realNow
  }
})

console.log('\n' + passed + ' checks passed')
