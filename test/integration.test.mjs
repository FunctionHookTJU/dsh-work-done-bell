/**
 * Integration test: load the host half into a REAL cordis application.
 *
 * The state-machine suite drives the plugin through a fake context, which
 * proves the decisions but proves nothing about cordis itself. This file
 * covers what the fake cannot: that `apply` runs at all, that `ctx.inject`
 * really fires when a service appears, that `ctx.get` resolves, that the timer
 * mixin is live, and that both HTTP routes get registered.
 *
 * That distinction matters here: the previous version of this plugin captured
 * `ctx.get('webServer')` once at apply time, registered nothing, and looked
 * perfectly healthy to unit tests while doing nothing in production.
 *
 *   node test/integration.test.mjs
 */

import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import * as bell from '../lib/index.js'

const SESSION = 'session-real-1111-2222-3333-444444444444'
const CUSTOM_MP3 = fileURLToPath(new URL('../assets/complete.mp3', import.meta.url))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log('  ok  ' + label)
}

/** Build a booted cordis app whose services are stubs we can inspect. */
async function boot() {
  const routes = new Map()
  const sounds = []
  const configEdits = []
  const treeRoots = new Map()
  let configValue = {
    enabled: true,
    volume: 100,
    soundPath: '',
    windowsNotification: true,
    muteWhenForeground: false,
  }

  const specs = []
  const policyRequests = []

  const world = {
    routes,
    sounds,
    specs,
    policyRequests,
    configEdits,
    agents: [],
    jobs: new Map(),
    jobListener: null,
    jobFilter: null,
    treeRoots,
    workspaceTitle: 'dsh-work-done-bell',
    sessionTitle: '修复完成提醒名称',
    get configValue() {
      return configValue
    },
  }

  // `apply` receives the resolved Config: `enabled` is a volatile reference
  // with `.get()`. This harness supplies the same shape, backed by the mutable
  // `configValue` the stub config editor commits into.
  const configRef = { get: () => configValue.enabled }
  const volumeRef = { get: () => configValue.volume }
  const soundPathRef = { get: () => configValue.soundPath }
  const windowsNotificationRef = { get: () => configValue.windowsNotification }
  const muteWhenForegroundRef = { get: () => configValue.muteWhenForeground }
  const config = {
    enabled: configRef,
    volume: volumeRef,
    soundPath: soundPathRef,
    windowsNotification: windowsNotificationRef,
    muteWhenForeground: muteWhenForegroundRef,
  }
  const configEditor = {
    edit: async (_entry, change) => {
      const next = change({ ...configValue })
      configEdits.push(next)
      configValue = { ...configValue, ...next }
    },
  }

  const app = new Context()
  app.plugin(TimerService)
  app.provide('agents', {
    list: () => world.agents,
    get: (id) => world.agents.find((agent) => agent.id === id),
  })
  app.provide('subagents', {
    rootOf: (agent) => world.treeRoots.get(agent.id) ?? agent,
  })
  app.provide('jobs', {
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
  })
  app.provide('shell', {
    resolve: (request) => ({ ...request, command: request.command }),
    execute: (spec) => {
      specs.push(spec)
      sounds.push(spec.command)
      return Promise.resolve({
        result: () => Promise.resolve({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' }, timedOut: false, aborted: false }),
      })
    },
  })
  app.provide('sandboxPolicy', {
    defaultMode: 'workspace-write',
    workspaceRoot: '/tmp',
    resolve: (request) => {
      policyRequests.push(request)
      return { mode: 'danger-full-access', workspaceRoot: '/tmp' }
    },
  })
  app.provide('webServer', {
    register: (route) => {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  })
  app.provide('settings', { configure: () => () => {} })
  app.provide('workspaceRegistry', {
    resolveBySession: (id) => (id === SESSION ? { title: world.workspaceTitle } : undefined),
  })
  app.provide('sessionTitle', {
    get: (session) => ({ title: world.sessionTitle }),
  })
  app.provide('configEditor', configEditor)
  // The Loader entry a real composition carries; without it the plugin
  // deliberately refuses to write and keeps the switch session-only.
  const ownEntry = { id: 'work-done-bell', name: 'dsh-work-done-bell', options: { id: 'work-done-bell', name: 'dsh-work-done-bell' } }
  app.provide('loader', { entries: () => [ownEntry] })

  // A bare cordis app passes the raw config to a plugin without a Config
  // schema, which keeps this harness's live reference as the one `apply` reads.
  app.plugin({
    name: bell.name,
    inject: bell.inject,
    apply(ctx, resolved) {
      return bell.apply(ctx, resolved)
    },
  }, config)
  // `ctx.inject` callbacks settle on the service-ready microtask, one turn
  // after the plugin promise resolves.
  await sleep(50)
  assert.equal(routes.size, 7, 'the plugin must activate and register its routes')
  return { app, world, config }
}

const soundName = (command) => {
  const match = /SystemSounds\]::(\w+)\.Play/.exec(command)
  if (match !== null) return match[1]
  if (command.includes('mciSendString') && command.includes('WDB_SOUND_FILE')) return 'custom'
  return command
}

/** Minimal IncomingMessage/ServerResponse pair for a registered web route. */
function callRoute(handler, { method = 'GET', url, body }) {
  const res = { status: 0, body: '' }
  res.writeHead = (status) => {
    res.status = status
  }
  res.end = (payload) => {
    res.body = payload
  }
  const req = {
    method,
    url,
    on(name, fn) {
      if (name === 'data' && body !== undefined) fn(Buffer.from(body))
      if (name === 'end') fn()
      return req
    },
    destroy() {},
  }
  return Promise.resolve(handler(req, res)).then(() => ({ status: res.status, json: JSON.parse(res.body) }))
}

console.log('dsh-work-done-bell integration (real cordis)')

await check('the plugin activates and all HTTP routes register', async () => {
  const { world } = await boot()
  assert.equal(
    world.routes.size,
    7,
    'expected state, enabled, volume, sound, windows-notification, mute-when-foreground and preview routes',
  )
  assert.ok(world.routes.has('/dsh-work-done-bell/state'))
  assert.ok(world.routes.has('/dsh-work-done-bell/enabled'))
  assert.ok(world.routes.has('/dsh-work-done-bell/volume'))
  assert.ok(world.routes.has('/dsh-work-done-bell/sound'))
  assert.ok(world.routes.has('/dsh-work-done-bell/windows-notification'))
  assert.ok(world.routes.has('/dsh-work-done-bell/mute-when-foreground'))
  assert.ok(world.routes.has('/dsh-work-done-bell/preview'))
  assert.deepEqual(bell.inject, ['std:timer'], '0.4.0-alpha.2 moved the timer service key to std:timer')
})

await check('the exported Config exposes a live enabled reference', async () => {
  const resolved = bell.Config({})
  assert.equal(typeof resolved.enabled.get, 'function')
  assert.equal(resolved.enabled.get(), true)
  assert.equal(typeof resolved.volume.get, 'function')
  assert.equal(resolved.volume.get(), 100)
  assert.equal(typeof resolved.soundPath.get, 'function')
  assert.equal(resolved.soundPath.get(), '', 'the default cue is the system sound')
  assert.equal(typeof resolved.windowsNotification.get, 'function')
  assert.equal(resolved.windowsNotification.get(), true, 'native Windows notifications default on')
  assert.equal(typeof resolved.muteWhenForeground.get, 'function')
  assert.equal(resolved.muteWhenForeground.get(), false, 'foreground muting defaults off')
  assert.equal(bell.Config({ enabled: false }).enabled.get(), false)
  assert.equal(bell.Config({ volume: 40 }).volume.get(), 40)
  assert.equal(bell.Config({ soundPath: CUSTOM_MP3 }).soundPath.get(), CUSTOM_MP3)
  assert.equal(bell.Config({ windowsNotification: false }).windowsNotification.get(), false)
  assert.equal(bell.Config({ muteWhenForeground: true }).muteWhenForeground.get(), true)
})

await check('a completed turn rings the system Asterisk cue through the real timer mixin', async () => {
  const { app, world } = await boot()
  const agent = { id: SESSION, session: { id: SESSION, header: { id: SESSION } } }
  world.agents = [agent]

  app.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  app.emit('agent/status', { agent, status: 'idle' })

  assert.equal(world.sounds.length, 0, 'must not ring before the settle delay elapses')
  await sleep(400)
  assert.equal(world.sounds.length, 1)
  assert.equal(soundName(world.sounds[0]), 'Asterisk')
  assert.equal(world.specs[0].env, undefined, 'the system cue carries no MCI environment')
})

await check('an error turn rings Hand, a user stop stays silent', async () => {
  const errorRun = await boot()
  const errorAgent = { id: SESSION, session: { id: SESSION, header: { id: SESSION } } }
  errorRun.world.agents = [errorAgent]
  errorRun.app.emit('session/event', errorAgent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  errorRun.app.emit('agent/status', { agent: errorAgent, status: 'idle' })
  await sleep(400)
  assert.equal(errorRun.world.sounds.length, 1)
  assert.equal(soundName(errorRun.world.sounds[0]), 'Hand')

  const stopRun = await boot()
  const stopAgent = { id: SESSION, session: { id: SESSION, header: { id: SESSION } } }
  stopRun.world.agents = [stopAgent]
  stopRun.app.emit('session/event', stopAgent.session, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
  })
  stopRun.app.emit('agent/status', { agent: stopAgent, status: 'idle' })
  await sleep(400)
  assert.equal(stopRun.world.sounds.length, 0, 'your own stop must be silent')
})

await check('a confining executor is handed a resolved policy, for the announcing session', async () => {
  const { app, world } = await boot()
  const agent = { id: SESSION, session: { id: SESSION, header: { id: SESSION } } }
  world.agents = [agent]

  const session = { id: SESSION }
  app.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  app.emit('agent/status', { agent, status: 'idle' })
  await sleep(400)

  assert.equal(world.specs.length, 1, 'the command must have been dispatched')
  const spec = world.specs[0]
  assert.ok(spec.sandboxPolicy, 'a confining executor must receive a policy, not a bare command')
  assert.equal(spec.sandboxPolicy.mode, 'danger-full-access')
  assert.equal(world.policyRequests.length, 1)
  assert.equal(
    world.policyRequests[0].session,
    session,
    'the policy must be resolved for the session whose work the bell announces',
  )
})

await check('the state route reports the completion, and the switch persists', async () => {
  const { app, world, config } = await boot()
  const agent = { id: SESSION, session: { id: SESSION, header: { id: SESSION } } }
  world.agents = [agent]

  app.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  app.emit('agent/status', { agent, status: 'idle' })
  await sleep(400)

  const stateHandler = world.routes.get('/dsh-work-done-bell/state')
  const reading = await callRoute(stateHandler, { method: 'GET', url: '/dsh-work-done-bell/state?since=0&verbose=1' })
  assert.equal(reading.status, 200)
  assert.equal(reading.json.rev, 1)
  assert.equal(reading.json.enabled, true, 'the route must report the Config value')
  assert.equal(reading.json.volume, 100, 'the route must report the Config volume')
  assert.equal(reading.json.soundPath, '', 'the route must report the configured sound path')
  assert.equal(reading.json.windowsNotification, true, 'the route must report the Windows notification toggle')
  assert.equal(reading.json.muteWhenForeground, false, 'the route must report the foreground-mute toggle')
  assert.equal(reading.json.foreground, false, 'no focused page has reported yet')
  assert.equal(reading.json.events.length, 1)
  assert.equal(reading.json.events[0].sessionId, SESSION)
  assert.equal(reading.json.events[0].workspaceTitle, 'dsh-work-done-bell')
  assert.equal(reading.json.events[0].sessionTitle, '修复完成提醒名称')
  assert.equal(reading.json.diagnostics.services.shell, 'present')
  assert.equal(reading.json.diagnostics.services.subagents, 'present')
  assert.equal(reading.json.diagnostics.services.settings, 'present')
  assert.equal(reading.json.diagnostics.services.configEditor, 'present')
  assert.deepEqual(reading.json.diagnostics.rootSessions, [SESSION])
  assert.equal(reading.json.diagnostics.lastError, '')

  const enabledHandler = world.routes.get('/dsh-work-done-bell/enabled')
  const writing = await callRoute(enabledHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/enabled',
    body: JSON.stringify({ on: false }),
  })
  assert.equal(writing.json.enabled, false)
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

  const after = await callRoute(stateHandler, { method: 'GET', url: '/dsh-work-done-bell/state' })
  assert.equal(after.json.enabled, false, 'the browser half must see the committed value')
})

await check('the volume route persists a value and preview plays the system cue', async () => {
  const { world } = await boot()
  const volumeHandler = world.routes.get('/dsh-work-done-bell/volume')
  const previewHandler = world.routes.get('/dsh-work-done-bell/preview')

  const invalid = await callRoute(volumeHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/volume',
    body: JSON.stringify({ volume: null }),
  })
  assert.equal(invalid.status, 400)

  const writing = await callRoute(volumeHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/volume',
    body: JSON.stringify({ volume: 42 }),
  })
  assert.equal(writing.status, 200)
  assert.equal(writing.json.volume, 42)
  assert.deepEqual(world.configEdits, [{
    enabled: true,
    volume: 42,
    soundPath: '',
    windowsNotification: true,
    muteWhenForeground: false,
  }])

  const state = await callRoute(world.routes.get('/dsh-work-done-bell/state'), { method: 'GET', url: '/dsh-work-done-bell/state' })
  assert.equal(state.json.volume, 42)

  const preview = await callRoute(previewHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/preview',
    body: JSON.stringify({ volume: 20 }),
  })
  assert.equal(preview.status, 200)
  assert.equal(preview.json.ok, true)
  assert.equal(preview.json.soundPath, '')
  assert.equal(world.specs.length, 1)
  assert.equal(world.specs[0].env, undefined)
  assert.equal(soundName(world.specs[0].command), 'Asterisk')
  const afterPreview = await callRoute(world.routes.get('/dsh-work-done-bell/state'), { method: 'GET', url: '/dsh-work-done-bell/state' })
  assert.equal(afterPreview.json.soundCount, 0, 'preview must not count as a session chime')
})

await check('the sound route validates, persists a custom cue, and previews it at its volume', async () => {
  const { world } = await boot()
  const soundHandler = world.routes.get('/dsh-work-done-bell/sound')
  const previewHandler = world.routes.get('/dsh-work-done-bell/preview')

  const invalidType = await callRoute(soundHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/sound',
    body: JSON.stringify({ soundPath: 7 }),
  })
  assert.equal(invalidType.status, 400)

  const invalidPath = await callRoute(soundHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/sound',
    body: JSON.stringify({ soundPath: 'relative\\complete.mp3' }),
  })
  assert.equal(invalidPath.status, 400)

  const missingFile = await callRoute(soundHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/sound',
    body: JSON.stringify({ soundPath: 'G:\\no-such-dir\\missing.mp3' }),
  })
  assert.equal(missingFile.status, 400)

  const writing = await callRoute(soundHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/sound',
    body: JSON.stringify({ soundPath: CUSTOM_MP3 }),
  })
  assert.equal(writing.status, 200)
  assert.equal(writing.json.soundPath, CUSTOM_MP3)
  assert.equal(writing.json.persisted, true)
  assert.deepEqual(world.configEdits, [
    {
      enabled: true,
      volume: 100,
      soundPath: CUSTOM_MP3,
      windowsNotification: true,
      muteWhenForeground: false,
    },
  ])

  const state = await callRoute(world.routes.get('/dsh-work-done-bell/state'), { method: 'GET', url: '/dsh-work-done-bell/state' })
  assert.equal(state.json.soundPath, CUSTOM_MP3)

  const customPreview = await callRoute(previewHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/preview',
    body: JSON.stringify({ volume: 30, soundPath: CUSTOM_MP3 }),
  })
  assert.equal(customPreview.status, 200)
  assert.equal(customPreview.json.ok, true)
  assert.equal(world.specs.length, 1)
  assert.equal(world.specs[0].env.WDB_SOUND_FILE, CUSTOM_MP3)
  assert.equal(world.specs[0].env.WDB_VOLUME, '300')
  assert.equal(soundName(world.specs[0].command), 'custom')

  // Previewing the system cue explicitly ignores the custom file and volume.
  const systemPreview = await callRoute(previewHandler, {
    method: 'POST',
    url: '/dsh-work-done-bell/preview',
    body: JSON.stringify({ volume: 30, soundPath: '' }),
  })
  assert.equal(systemPreview.status, 200)
  assert.equal(world.specs.length, 2)
  assert.equal(world.specs[1].env, undefined)
  assert.equal(soundName(world.specs[1].command), 'Asterisk')

  const afterPreview = await callRoute(world.routes.get('/dsh-work-done-bell/state'), {
    method: 'GET',
    url: '/dsh-work-done-bell/state',
  })
  assert.equal(afterPreview.json.soundCount, 0, 'preview must not count as a session chime')
})

await check('the Windows notification route validates and persists the toggle', async () => {
  const { world } = await boot()
  const handler = world.routes.get('/dsh-work-done-bell/windows-notification')

  const invalidType = await callRoute(handler, {
    method: 'POST',
    url: '/dsh-work-done-bell/windows-notification',
    body: JSON.stringify({ on: 'yes' }),
  })
  assert.equal(invalidType.status, 400)

  const missing = await callRoute(handler, {
    method: 'POST',
    url: '/dsh-work-done-bell/windows-notification',
    body: JSON.stringify({}),
  })
  assert.equal(missing.status, 400)

  const writing = await callRoute(handler, {
    method: 'POST',
    url: '/dsh-work-done-bell/windows-notification',
    body: JSON.stringify({ on: false }),
  })
  assert.equal(writing.status, 200)
  assert.equal(writing.json.windowsNotification, false)
  assert.equal(writing.json.persisted, true)
  assert.deepEqual(world.configEdits, [
    {
      enabled: true,
      volume: 100,
      soundPath: '',
      windowsNotification: false,
      muteWhenForeground: false,
    },
  ])

  const state = await callRoute(world.routes.get('/dsh-work-done-bell/state'), {
    method: 'GET',
    url: '/dsh-work-done-bell/state',
  })
  assert.equal(state.json.windowsNotification, false)
})

await check('the foreground-mute route persists and a focused page silences the chime', async () => {
  const { app, world } = await boot()
  const agent = { id: SESSION, session: { id: SESSION, header: { id: SESSION } } }
  world.agents = [agent]
  const handler = world.routes.get('/dsh-work-done-bell/mute-when-foreground')

  const invalid = await callRoute(handler, {
    method: 'POST',
    url: '/dsh-work-done-bell/mute-when-foreground',
    body: JSON.stringify({ on: 'yes' }),
  })
  assert.equal(invalid.status, 400)

  const writing = await callRoute(handler, {
    method: 'POST',
    url: '/dsh-work-done-bell/mute-when-foreground',
    body: JSON.stringify({ on: true }),
  })
  assert.equal(writing.status, 200)
  assert.equal(writing.json.muteWhenForeground, true)
  assert.equal(writing.json.persisted, true)
  assert.equal(world.configEdits.at(-1).muteWhenForeground, true)

  const stateHandler = world.routes.get('/dsh-work-done-bell/state')
  const presence = await callRoute(stateHandler, {
    method: 'GET',
    url: '/dsh-work-done-bell/state?client=tab-real&foreground=1&seq=1',
  })
  assert.equal(presence.json.foreground, true, 'the state poll must register a focused page')

  app.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  app.emit('agent/status', { agent, status: 'idle' })
  await sleep(400)
  assert.equal(world.sounds.length, 0, 'a focused page must mute the chime when enabled')

  const after = await callRoute(stateHandler, {
    method: 'GET',
    url: '/dsh-work-done-bell/state?since=0',
  })
  assert.equal(after.json.events.length, 1, 'the completion event must still reach the page')
  assert.equal(after.json.suppressedCount, 1)
  assert.equal(after.json.soundCount, 0)
})

await check('a session with a live background job is deferred, then rings on settlement', async () => {
  const { app, world } = await boot()
  const agent = { id: SESSION, session: { id: SESSION, header: { id: SESSION } } }
  world.agents = [agent]
  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'running', owner: SESSION }])

  app.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  app.emit('agent/status', { agent, status: 'idle' })
  await sleep(400)
  assert.equal(world.sounds.length, 0, 'a live job must hold the bell back')

  assert.equal(typeof world.jobListener, 'function', 'the plugin must subscribe to job changes')
  assert.deepEqual(world.jobFilter, { owners: 'all' }, 'the subscription must see every job owner')
  world.jobs.set(SESSION, [{ id: 'bash-1', status: 'completed', owner: SESSION }])
  world.jobListener({ type: 'settled' })
  await sleep(100)
  assert.equal(world.sounds.length, 1, 'the bell rings once the job has settled')
  assert.equal(soundName(world.sounds[0]), 'Asterisk')
})

await check('a running subagent defers the parent until the child is idle', async () => {
  const { app, world } = await boot()
  const parent = { id: SESSION, session: { id: SESSION, header: { id: SESSION } } }
  const child = {
    id: 'session-child',
    session: { id: 'session-child', header: { id: 'session-child', origin: 'subagent', parentSession: SESSION } },
  }
  world.agents = [parent, child]
  world.treeRoots.set(child.id, parent)

  app.emit('agent/status', { agent: child, status: 'running' })
  app.emit('session/event', parent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  app.emit('agent/status', { agent: parent, status: 'idle' })
  await sleep(400)
  assert.equal(world.sounds.length, 0, 'the running child delegates work inside the parent session')

  app.emit('session/event', child.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  app.emit('agent/status', { agent: child, status: 'idle' })
  await sleep(200)
  assert.equal(world.sounds.length, 1, 'the parent rings once its tree is quiescent')
  assert.equal(soundName(world.sounds[0]), 'Asterisk')
})

console.log('\n' + passed + ' checks passed')
