/**
 * dsh-work-done-bell — HOST half.
 *
 * Watches every root session and rings when one has *actually* finished, not
 * merely when its agent went idle:
 *
 *   agent/status -> idle   + no running/stopping background job owned by it
 *                          + no running agent owned by it (subagent)
 *                          => quiescent => chime
 *
 * `idle` alone is not completion: a background job keeps running after the
 * turn closes and its settlement opens another turn, so chiming on raw `idle`
 * rings two or three times per task. A 90s deadline bounds the wait so a long
 * job cannot swallow the notification entirely; once the deadline has rung,
 * the later true quiescence stays silent for the same episode.
 *
 * The reason comes from the durable log, not from a guess: `session/event`
 * carrying `turn/end` gives `completed | blocked | max-tokens | error |
 * aborted | interrupted`, which decides normal sound vs error sound vs
 * silence. A user-issued stop is `aborted`, and that stays silent.
 *
 * ## Service acquisition is the whole story of this file
 *
 * This is a HOST-composition row, so it is mounted *during boot*, when the
 * services it needs may not exist yet. Reading one with `ctx.get` once at
 * apply time and capturing the result silently produces a plugin that does
 * nothing at all. Two rules follow:
 *
 * 1. Services used per-operation (`agents`, `jobs`, `shell`) are resolved
 *    lazily at the moment of use, never captured at apply time.
 * 2. Services that need a standing subscription or registration (`jobs`,
 *    `settings`, `webServer`) are acquired through `ctx.inject([...], cb)` —
 *    the pattern the shipped `dsh-client-modules` uses for `webServer`:
 *    `if (ctx.get("webServer") === void 0) ctx.inject(["webServer"], ...)`.
 *
 * `@deepseek-ai/schemastery` is the only runtime import, and it is the only
 * one of the peer packages physically present in the profile — ESM resolution
 * ignores NODE_PATH, so `@deepseek-ai/dsh-tools` is deliberately not used and
 * introspection is an HTTP route rather than a model-facing tool.
 *
 * @module dsh-work-done-bell
 */

import z from '@deepseek-ai/schemastery'

/** The composition row's plugin name. */
export const name = 'work-done-bell'

/** Hard dependency: the settle delay and the quiescence deadline are timer effects. */
export const inject = ['timer']

/** Windows system sounds per chime kind. */
const SOUND_BY_KIND = { ok: 'Asterisk', error: 'Hand' }

/** How long a bounded wait is allowed before the bell rings anyway. */
const QUIET_MS = 90000
/** Let the durable log emit land before reading the turn's end reason. */
const SETTLE_MS = 60
/** Collapse simultaneous completions into one sound. */
const COALESCE_MS = 2500
/** Keep at most this many undelivered completion events for the browser half. */
const OUTBOX_LIMIT = 30

const ROUTE_STATE = '/dsh-work-done-bell/state'
const ROUTE_ENABLED = '/dsh-work-done-bell/enabled'
const SETTINGS_NS = 'work-done-bell'

/** @param {unknown} error @returns {string} a short human-readable cause. */
function errorText(error) {
  if (error === undefined || error === null) return 'unknown'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string') return error.message
  return String(error)
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

/** @param {import('node:http').IncomingMessage} req @returns {Promise<Record<string, unknown> | null>} */
function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => {
      chunks.push(chunk)
      if (chunks.length > 32) req.destroy()
    })
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(typeof parsed === 'object' && parsed !== null ? parsed : null)
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin's own context.
 */
export function apply(ctx) {
  /** @type {Map<string, string>} session id -> last seen agent status. */
  const status = new Map()
  /** @type {Map<string, {kind: string, cause: string | undefined}>} session id -> last turn/end reason. */
  const lastReason = new Map()
  /** @type {Map<string, {fired: boolean, armed: boolean, startedAt: number, dispose: (() => void) | undefined}>} */
  const episodes = new Map()
  /** @type {Array<{rev: number, sessionId: string, kind: string, at: number}>} */
  const outbox = []
  /**
   * Session id -> Session, held only so a later chime can resolve that
   * session's own sandbox policy. Bounded, and references are dropped oldest
   * first.
   * @type {Map<string, object>}
   */
  const sessionRefs = new Map()

  let rev = 0
  let soundCount = 0
  let lastSoundAt = 0
  let lastError = ''
  let lastOutcome = null
  let lastPolicy = null
  let enabled = true
  /** @type {{get: () => {enabled?: boolean}, watch: (cb: () => void) => () => void, update: (patch: object) => Promise<void>} | null} */
  let settingsScope = null

  /** Resolve a service at the moment of use; a boot-time absence is not permanent. */
  const svc = (name) => {
    try {
      return ctx.get(name)
    } catch (error) {
      lastError = 'ctx.get("' + name + '") threw: ' + errorText(error)
      return undefined
    }
  }

  // ── the persisted preference ──────────────────────────────────────────────
  /** @returns {boolean} whether the bell is currently allowed to ring. */
  function readEnabled() {
    if (settingsScope === null) return true
    let value
    try {
      value = settingsScope.get()
    } catch (error) {
      lastError = 'settings.get failed: ' + errorText(error)
      return true
    }
    if (value === undefined || value === null) return true
    return value.enabled !== false
  }

  // ── sound ─────────────────────────────────────────────────────────────────
  /**
   * The policy this command runs under.
   *
   * A confining execution service refuses a command that arrives without a
   * policy, and the deployment default here is `workspace-write` — a mode this
   * host cannot actually enforce, so the refusal is total and the bell is
   * silent. The command must therefore carry a resolved policy, and it is
   * resolved for the session whose work it announces: the same authority that
   * session's own shell calls already have, never a widening of it. This is
   * exactly what the shipped shell tools do, per call.
   *
   * @param {object | undefined} session
   * @returns {object | undefined}
   */
  function resolvePolicy(session) {
    const shell = svc('shell')
    if (shell === undefined || shell.sandboxMode === undefined) return undefined
    const policy = svc('sandboxPolicy')
    if (policy === undefined || typeof policy.resolve !== 'function') {
      lastError = 'sandboxPolicy service absent while the shell executor confines'
      return undefined
    }
    try {
      return policy.resolve(session === undefined ? {} : { session })
    } catch (error) {
      lastError = 'sandboxPolicy.resolve failed: ' + errorText(error)
      return undefined
    }
  }

  /**
   * @param {'ok' | 'error'} kind
   * @param {object | undefined} session - the session this bell announces.
   */
  function play(kind, session) {
    if (!enabled) return
    const shell = svc('shell')
    if (shell === undefined) {
      lastError = 'shell service absent'
      return
    }
    const nowMs = Date.now()
    if (nowMs - lastSoundAt < COALESCE_MS) return
    lastSoundAt = nowMs
    soundCount += 1
    const sound = SOUND_BY_KIND[kind] === undefined ? SOUND_BY_KIND.ok : SOUND_BY_KIND[kind]
    try {
      const policy = resolvePolicy(session)
      lastPolicy = policy === undefined ? null : { mode: policy.mode, workspaceRoot: policy.workspaceRoot }
      const spec = shell.resolve({
        command: '[System.Media.SystemSounds]::' + sound + '.Play(); Start-Sleep -Milliseconds 900',
        sandboxPolicy: policy,
      })
      Promise.resolve(shell.run(spec)).then(
        (result) => {
          const out = result === undefined || result === null ? {} : result
          lastOutcome = {
            exitCode: out.exitCode === undefined ? null : out.exitCode,
            stderr: out.stderr === undefined || out.stderr === null ? '' : String(out.stderr.text),
            timedOut: out.timedOut === true,
            aborted: out.aborted === true,
          }
        },
        (error) => {
          lastOutcome = null
          lastError = 'sound run rejected: ' + errorText(error)
        },
      )
    } catch (error) {
      lastError = 'sound resolve threw: ' + errorText(error)
    }
  }

  // ── quiescence ────────────────────────────────────────────────────────────
  /** @param {{id: string}} agent @returns {boolean} whether an owned job is still live. */
  function busyJobs(agent) {
    const jobs = svc('jobs')
    if (jobs === undefined) return false
    try {
      const list = jobs.list(agent)
      if (!Array.isArray(list)) return false
      for (const job of list) {
        if (job === undefined || job === null) continue
        if (job.status === 'running' || job.status === 'stopping') return true
      }
    } catch (error) {
      lastError = 'jobs.list threw: ' + errorText(error)
    }
    return false
  }

  /** @param {{id: string}} agent @returns {boolean} whether a subagent it owns is still running. */
  function busyChildren(agent) {
    const agents = svc('agents')
    if (agents === undefined) return false
    try {
      const live = agents.list()
      if (!Array.isArray(live)) return false
      for (const child of live) {
        if (child === undefined || child === null) continue
        if (child.id === agent.id) continue
        if (status.get(child.id) !== 'running') continue
        if (agents.isOwnedBy(child.id, agent) === true) return true
      }
    } catch (error) {
      lastError = 'agents scan threw: ' + errorText(error)
    }
    return false
  }

  /** @returns {Array<{id: string}>} every root session, subagents excluded. */
  function roots() {
    const agents = svc('agents')
    if (agents === undefined) return []
    try {
      const list = agents.roots()
      return Array.isArray(list) ? list : []
    } catch (error) {
      lastError = 'agents.roots threw: ' + errorText(error)
      return []
    }
  }

  /**
   * A subagent is delegation inside one session's work, not a session of its
   * own: it defers its parent's bell and never rings one itself.
   * @param {string} id @returns {boolean}
   */
  function isRoot(id) {
    for (const root of roots()) {
      if (root !== undefined && root !== null && root.id === id) return true
    }
    return false
  }

  /** @param {string} id @returns {'ok' | 'error' | 'silent'} */
  function kindFor(id) {
    const entry = lastReason.get(id)
    if (entry === undefined) return 'silent'
    if (entry.kind === 'error') return 'error'
    if (entry.kind === 'aborted' || entry.kind === 'interrupted') return 'silent'
    if (entry.kind === 'completed' || entry.kind === 'blocked' || entry.kind === 'max-tokens') return 'ok'
    return 'silent'
  }

  /** @param {string} id */
  function endEpisode(id) {
    const episode = episodes.get(id)
    if (episode === undefined) return
    if (episode.dispose !== undefined) {
      try {
        episode.dispose()
      } catch (error) {
        lastError = 'timer dispose threw: ' + errorText(error)
      }
    }
    episodes.delete(id)
  }

  /** @param {string} id */
  function deliver(id) {
    const episode = episodes.get(id)
    if (episode === undefined || episode.fired === true) return
    episode.fired = true
    endEpisode(id)
    const kind = kindFor(id)
    // A user-issued stop (or a crash-orphaned turn) is not a completion: no
    // sound and nothing for the browser half to show.
    if (kind === 'silent') return
    play(kind, sessionRefs.get(id))
    rev += 1
    outbox.push({ rev, sessionId: String(id), kind, at: Date.now() })
    while (outbox.length > OUTBOX_LIMIT) outbox.shift()
  }

  /** @param {{id: string}} agent */
  function attempt(agent) {
    const id = agent.id
    const episode = episodes.get(id)
    if (episode === undefined || episode.fired === true) return
    if (status.get(id) !== 'idle') {
      endEpisode(id)
      return
    }
    if (busyJobs(agent) === false && busyChildren(agent) === false) {
      deliver(id)
      return
    }
    if (episode.armed === true) return
    episode.armed = true
    episode.startedAt = Date.now()
    episode.dispose = ctx.timeout(() => {
      episode.dispose = undefined
      const live = episodes.get(id)
      if (live === undefined || live.fired === true) return
      if (status.get(id) !== 'idle') return
      deliver(id)
    }, QUIET_MS)
  }

  /** @param {{id: string}} agent */
  function beginEpisode(agent) {
    const id = agent.id
    if (episodes.has(id)) return
    const episode = { fired: false, armed: false, startedAt: Date.now(), dispose: undefined }
    episodes.set(id, episode)
    // The append feed is fire-and-forget, so read the turn's reason one tick
    // later rather than racing this turn's own `turn/end`.
    episode.dispose = ctx.timeout(() => {
      episode.dispose = undefined
      attempt(agent)
    }, SETTLE_MS)
  }

  /** Re-test every idle root session that still has an open episode. */
  function sweep() {
    for (const agent of roots()) {
      if (agent === undefined || agent === null) continue
      if (status.get(agent.id) !== 'idle') continue
      if (episodes.has(agent.id)) attempt(agent)
    }
  }

  // ── observation ───────────────────────────────────────────────────────────
  ctx.on('agent/status', (payload) => {
    if (payload === undefined || payload === null) return
    const agent = payload.agent
    if (agent === undefined || agent === null) return
    status.set(agent.id, payload.status)
    if (payload.status === 'running') {
      endEpisode(agent.id)
      return
    }
    // Re-check episodes that already exist first — a parent waiting on this
    // agent may now be quiescent — and only then open this agent's own episode,
    // which must go through the settle delay rather than being swept straight
    // into `deliver()` with a turn reason the append feed has not published yet.
    sweep()
    if (isRoot(agent.id)) beginEpisode(agent)
  })

  ctx.on('session/event', (session, event) => {
    if (session === undefined || session === null) return
    if (event === undefined || event === null) return
    if (event.type !== 'turn/end') return
    const data = event.data === undefined || event.data === null ? {} : event.data
    const reason = data.reason === undefined || data.reason === null ? {} : data.reason
    const cause = reason.reason === undefined || reason.reason === null ? undefined : reason.reason.kind
    lastReason.set(session.id, { kind: reason.kind, cause })
    // Held only so the chime can resolve this session's own sandbox policy.
    sessionRefs.set(session.id, session)
    while (sessionRefs.size > 64) {
      const oldest = sessionRefs.keys().next()
      if (oldest.done === true) break
      sessionRefs.delete(oldest.value)
    }
  })

  // ── services that need a standing registration, acquired by waiting ───────
  ctx.inject(['jobs'], (scoped) => {
    scoped.effect(() => scoped.jobs.onJobsChanged(() => sweep()))
  })

  ctx.inject(['settings'], (scoped) => {
    try {
      settingsScope = scoped.settings.register(
        SETTINGS_NS,
        z.object({ enabled: z.boolean().default(true) }),
        { base: { enabled: true } },
      )
    } catch (error) {
      lastError = 'settings.register failed: ' + errorText(error)
      settingsScope = null
    }
    if (settingsScope === null) return
    enabled = readEnabled()
    scoped.effect(() => settingsScope.watch(() => {
      enabled = readEnabled()
    }))
  })

  // ── the browser half's transport, and the introspection surface ───────────
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_STATE,
      handler: (req, res) => {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'use GET' })
          return
        }
        const url = new URL(req.url === undefined ? ROUTE_STATE : req.url, 'http://127.0.0.1')
        const raw = Number(url.searchParams.get('since'))
        const since = Number.isFinite(raw) && raw > 0 ? raw : 0
        const verbose = url.searchParams.get('verbose') === '1'
        const events = []
        for (const entry of outbox) if (entry.rev > since) events.push(entry)

        const payload = { enabled, rev, soundCount, events }
        if (verbose) {
          const rootIds = roots().map((agent) => String(agent.id))
          const statuses = []
          for (const [key, value] of status) statuses.push({ session: String(key), status: value })
          const reasons = []
          for (const [key, value] of lastReason) {
            reasons.push({ session: String(key), kind: value.kind, cause: value.cause === undefined ? null : value.cause })
          }
          const open = []
          for (const [key, value] of episodes) {
            open.push({ session: String(key), armed: value.armed === true, startedAt: value.startedAt })
          }
          payload.diagnostics = {
            settingsNamespace: settingsScope === null ? 'unavailable (in-memory fallback)' : SETTINGS_NS,
            services: {
              agents: svc('agents') === undefined ? 'absent' : 'present',
              jobs: svc('jobs') === undefined ? 'absent' : 'present',
              shell: svc('shell') === undefined ? 'absent' : 'present',
              settings: svc('settings') === undefined ? 'absent' : 'present',
            },
            rootSessions: rootIds,
            statuses,
            lastTurnEnd: reasons,
            openEpisodes: open,
            lastPolicy,
            lastOutcome,
            lastError,
          }
        }
        sendJson(res, 200, payload)
      },
    }))

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_ENABLED,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'use POST' })
          return
        }
        const body = await readJsonBody(req)
        const on = body !== null && body.on === true
        enabled = on
        if (settingsScope !== null) {
          try {
            await settingsScope.update({ enabled: on })
          } catch (error) {
            lastError = 'settings.update failed: ' + errorText(error)
          }
        }
        sendJson(res, 200, { enabled })
      },
    }))
  })
}
