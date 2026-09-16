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
 * silence. A user-issued stop is `aborted` with cause `user` — that is the
 * "I did that on purpose" case and stays silent.
 *
 * The browser half reaches this half over a plain HTTP route registered on the
 * composed web server (the shipped client plugins do the same); no Typert
 * Remote service is involved. The on/off preference is a real settings
 * namespace, so it survives a restart.
 *
 * @module dsh-work-done-bell
 */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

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
  const agents = ctx.get('agents')
  const jobs = ctx.get('jobs')
  const shell = ctx.get('shell')
  const webServer = ctx.get('webServer')
  const settingsService = ctx.get('settings')

  /** @type {Map<string, string>} session id -> last seen agent status. */
  const status = new Map()
  /** @type {Map<string, {kind: string, cause: string | undefined}>} session id -> last turn/end reason. */
  const lastReason = new Map()
  /** @type {Map<string, {fired: boolean, armed: boolean, startedAt: number, dispose: (() => void) | undefined}>} */
  const episodes = new Map()
  /** @type {Array<{rev: number, sessionId: string, kind: string, at: number}>} */
  const outbox = []

  let rev = 0
  let soundCount = 0
  let lastSoundAt = 0
  let lastError = ''
  let lastOutcome = null

  // ── the persisted preference ──────────────────────────────────────────────
  // A failure here must not take the whole profile boot down with it, so the
  // bell degrades to an in-memory preference rather than throwing.
  let settings = null
  try {
    if (settingsService !== undefined) {
      settings = settingsService.register(
        SETTINGS_NS,
        z.object({ enabled: z.boolean().default(true) }),
        { base: { enabled: true } },
      )
    }
  } catch (error) {
    lastError = 'settings.register failed: ' + errorText(error)
    settings = null
  }

  /** @returns {boolean} whether the bell is currently allowed to ring. */
  function readEnabled() {
    if (settings === null) return true
    let value
    try {
      value = settings.get()
    } catch (error) {
      lastError = 'settings.get failed: ' + errorText(error)
      return true
    }
    if (value === undefined || value === null) return true
    return value.enabled !== false
  }

  let enabled = readEnabled()

  if (settings !== null) {
    ctx.effect(() => settings.watch(() => {
      enabled = readEnabled()
    }))
  }

  // ── sound ─────────────────────────────────────────────────────────────────
  /** @param {'ok' | 'error'} kind */
  function play(kind) {
    if (!enabled) return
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
      const spec = shell.resolve({
        command: '[System.Media.SystemSounds]::' + sound + '.Play(); Start-Sleep -Milliseconds 900',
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
    if (agents === undefined) return []
    try {
      const list = agents.roots()
      return Array.isArray(list) ? list : []
    } catch (error) {
      lastError = 'agents.roots threw: ' + errorText(error)
      return []
    }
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
    play(kind)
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
    beginEpisode(agent)
    sweep()
  })

  ctx.on('session/event', (session, event) => {
    if (session === undefined || session === null) return
    if (event === undefined || event === null) return
    if (event.type !== 'turn/end') return
    const data = event.data === undefined || event.data === null ? {} : event.data
    const reason = data.reason === undefined || data.reason === null ? {} : data.reason
    const cause = reason.reason === undefined || reason.reason === null ? undefined : reason.reason.kind
    lastReason.set(session.id, { kind: reason.kind, cause })
  })

  if (jobs !== undefined) {
    ctx.effect(() => jobs.onJobsChanged(() => sweep()))
  }

  // ── the browser half's transport ──────────────────────────────────────────
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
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
        const events = []
        for (const entry of outbox) if (entry.rev > since) events.push(entry)
        sendJson(res, 200, { enabled, rev, soundCount, events })
      },
    }))

    ctx.effect(() => webServer.register({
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
        if (settings !== null) {
          try {
            await settings.update({ enabled: on })
          } catch (error) {
            lastError = 'settings.update failed: ' + errorText(error)
          }
        }
        sendJson(res, 200, { enabled })
      },
    }))
  }

  // ── agent-side introspection ──────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: 'chime_state',
    description:
      'Report work-done-bell internals: services resolved, tracked agent statuses, last turn-end reasons, open quiet episodes and their 90s deadline, delivered chime events, the persisted on/off preference, and the last sound outcome.',
    parameters: {
      verbose: { type: 'boolean', description: 'Include every tracked session rather than only root sessions.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(args) {
      const verbose = args !== undefined && args !== null && args.verbose === true
      const rootIds = roots().map((agent) => String(agent.id))
      const inScope = (id) => verbose === true || rootIds.includes(id)

      const statuses = []
      for (const [key, value] of status) if (inScope(String(key))) statuses.push({ session: String(key), status: value })

      const reasons = []
      for (const [key, value] of lastReason) {
        if (!inScope(String(key))) continue
        reasons.push({ session: String(key), kind: value.kind, cause: value.cause === undefined ? null : value.cause })
      }

      const open = []
      for (const [key, value] of episodes) {
        open.push({ session: String(key), armed: value.armed === true, startedAt: value.startedAt })
      }

      return {
        enabled,
        rev,
        soundCount,
        settingsNamespace: settings === null ? 'unavailable (in-memory fallback)' : SETTINGS_NS,
        routes: webServer === undefined ? 'absent' : [ROUTE_STATE, ROUTE_ENABLED],
        services: {
          agents: agents === undefined ? 'absent' : 'present',
          jobs: jobs === undefined ? 'absent' : 'present',
          shell: shell === undefined ? 'absent' : 'present',
          webServer: webServer === undefined ? 'absent' : 'present',
          settings: settingsService === undefined ? 'absent' : 'present',
        },
        rootSessions: rootIds,
        statuses,
        lastTurnEnd: reasons,
        openEpisodes: open,
        delivered: outbox.slice(-10),
        lastOutcome,
        lastError,
      }
    },
  }))
}
