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
 *    `configEditor`, `settings`, `webServer`) are acquired through
 *    `ctx.inject([...], cb)` — the pattern the shipped `dsh-client-modules`
 *    uses for `webServer`: `if (ctx.get("webServer") === void 0)
 *    ctx.inject(["webServer"], ...)`.
 *
 * The persisted switch rides this version's configuration model instead of a
 * bespoke settings namespace: `Config.enabled` is `volatile()`, so the value is
 * a live reference the Loader commits edits into, and `configEditor` is the one
 * writer that reaches the active profile's Cordis patch.
 *
 * The runtime contracts this file is written against (DSH 0.4.0):
 *
 * - The timer service key is `std:timer`, not `timer` (changed in 0.4.0-alpha.2).
 *   The mixed-in `ctx.timeout()` helper stays on the context.
 * - `agents` has no `roots()` or `isOwnedBy()`. Ordinary live agents are
 *   `agents.list()` entries whose `agent.session.header.origin` is not
 *   `'subagent'`; subagent tree membership is `ctx.subagents.rootOf(agent)`.
 * - `jobs` has no `onJobsChanged()`; live lifecycle changes are
 *   `jobs.events.subscribe(filter, listener)`.
 * - `shell` has `resolve(request)` then `execute(spec)` returning a handle whose
 *   `result()` resolves to the run result; there is no `run()`.
 *
 * `@deepseek-ai/schemastery` is the only runtime import, and it is the only
 * one of the peer packages physically present in the profile — ESM resolution
 * ignores NODE_PATH, so `@deepseek-ai/dsh-tools` is deliberately not used and
 * introspection is an HTTP route rather than a model-facing tool.
 *
 * @module dsh-work-done-bell
 */

import { extname, basename, isAbsolute } from 'node:path'
import { statSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'

/** The composition row's plugin name. */
export const name = 'work-done-bell'

/** Hard dependency: the settle delay and the quiescence deadline are timer effects. */
export const inject = ['std:timer']

/**
 * The persisted preferences.
 *
 * `volatile()` is what makes a field survive without remounting the row:
 * the Loader commits an edit into the running reference in place and emits
 * `loader/volatile-update`, so `config.enabled.get()` and
 * `config.volume.get()` always read the live values. `Config` is also the
 * schema the `settings` service projects, which is why the plugin needs no
 * bespoke settings namespace.
 *
 * `.volatile()` arrived in `@deepseek-ai/schemastery` 3.18.4. An older copy
 * (3.18.2, the version some profiles still link) parses this row, persists the
 * edit, and calls `apply` again instead, so the switch and volume still work —
 * they just cost a remount rather than an in-place update.
 */
function volatileField(schema) {
  return typeof schema.volatile === 'function' ? schema.volatile() : schema
}

export const Config = z.object({
  enabled: volatileField(z.boolean().default(true)),
  /** Completion cue volume, 0-100; applies when a custom sound file is used. */
  volume: volatileField(z.number().min(0).max(100).step(1).default(100)),
  /**
   * Absolute path to a custom .mp3 or .wav completion cue. Empty (the default)
   * uses the Windows system Asterisk sound; an error turn always uses Hand.
   */
  soundPath: volatileField(z.string().default('')),
  /**
   * On Windows clients, show a native system notification for a completion
   * instead of the in-page bottom-right toast. Turning this off, using another
   * platform, or lacking notification permission keeps the in-page toast.
   */
  windowsNotification: volatileField(z.boolean().default(true)),
  /**
   * Suppress the completion chime while a DSH client reports that its window
   * is focused and visible. Off by default: the chime still plays in the
   * foreground unless the user enables this option in Settings.
   */
  muteWhenForeground: volatileField(z.boolean().default(false)),
})

/**
 * Play a custom .mp3 or .wav through Windows MCI. MCI is used instead of
 * SoundPlayer because SoundPlayer has no volume control; `setaudio ... volume
 * to` takes 0-1000. The path, device type and volume travel as environment
 * variables so no quoting of a filesystem path is needed in the script.
 */
const MCI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "if (-not ('WorkDoneBell.Mci' -as [type])) { Add-Type -Namespace WorkDoneBell -Name Mci -MemberDefinition @'",
  '[DllImport("winmm.dll", CharSet = CharSet.Unicode)]',
  'public static extern int mciSendString(string command, System.Text.StringBuilder returnValue, int returnLength, System.IntPtr callback);',
  "'@ }",
  'function Invoke-WdbMci([string]$command) {',
  '  $buffer = New-Object System.Text.StringBuilder 256',
  '  $code = [WorkDoneBell.Mci]::mciSendString($command, $buffer, $buffer.Capacity, [IntPtr]::Zero)',
  '  if ($code -ne 0) {',
  '    $errorBuffer = New-Object System.Text.StringBuilder 256',
  '    [void][WorkDoneBell.Mci]::mciSendString("error $code", $errorBuffer, 256, [IntPtr]::Zero)',
  '    throw ("mciSendString failed ({0}): {1}" -f $code, $errorBuffer.ToString())',
  '  }',
  '}',
  "$alias = 'wdbsound'",
  '$opened = $false',
  'try {',
  "  [void](Invoke-WdbMci ('open \"' + $env:WDB_SOUND_FILE + '\" type mpegvideo alias ' + $alias))",
  '  $opened = $true',
  "  [void](Invoke-WdbMci ('setaudio ' + $alias + ' volume to ' + $env:WDB_VOLUME))",
  "  [void](Invoke-WdbMci ('play ' + $alias + ' wait'))",
  '} finally {',
  '  if ($opened) {',
  '    try { [void](Invoke-WdbMci (\'close \' + $alias)) } catch {}',
  '  }',
  '}',
].join('\n')

/** The default completion cue: the Windows system notification sound. */
const SYSTEM_OK_SOUND = '[System.Media.SystemSounds]::Asterisk.Play(); Start-Sleep -Milliseconds 900'
/** An errored turn is always the critical-stop system sound. */
const SYSTEM_ERROR_SOUND = '[System.Media.SystemSounds]::Hand.Play(); Start-Sleep -Milliseconds 900'
/** Audio extensions the MCI fallback player opens reliably. */
const CUSTOM_SOUND_EXTENSIONS = new Set(['.mp3', '.wav'])

/**
 * Validate a configured cue path. An empty value selects the system sound.
 *
 * @param {unknown} value
 * @returns {{ok: true, path: string} | {ok: false, error: string}}
 */
function checkSoundPath(value) {
  if (typeof value !== 'string') return { ok: false, error: 'soundPath must be a string' }
  const path = value.trim()
  if (path === '') return { ok: true, path: '' }
  if (path.length > 4096 || /[\r\n\0"]/.test(path)) {
    return { ok: false, error: 'soundPath contains unsupported characters' }
  }
  if (!isAbsolute(path)) return { ok: false, error: 'soundPath must be an absolute path' }
  if (!CUSTOM_SOUND_EXTENSIONS.has(extname(path).toLowerCase())) {
    return { ok: false, error: 'soundPath must be a .mp3 or .wav file' }
  }
  try {
    if (!statSync(path).isFile()) return { ok: false, error: 'soundPath is not a file' }
  } catch {
    return { ok: false, error: 'soundPath does not exist or cannot be read' }
  }
  return { ok: true, path }
}

/** Clamp a volume value to the integer 0-100 range the Config accepts. */
function clampVolume(value) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return 100
  return Math.max(0, Math.min(100, Math.round(number)))
}

/**
 * The PowerShell command for one chime. An errored turn keeps the system Hand
 * sound; a normal completion plays the custom file through MCI when one is
 * configured, and the system Asterisk sound otherwise.
 * @param {'ok' | 'error'} kind
 * @param {string} customPath - validated absolute path, or '' for the system cue.
 * @returns {string}
 */
function soundCommand(kind, customPath) {
  if (kind === 'error') return SYSTEM_ERROR_SOUND
  return customPath === '' ? SYSTEM_OK_SOUND : MCI_SCRIPT
}

/** Environment for the MCI script; MCI's volume range is 0-1000. */
function soundEnv(kind, volume, customPath) {
  if (kind === 'error' || customPath === '') return undefined
  return {
    WDB_SOUND_FILE: customPath,
    WDB_VOLUME: String(Math.round(clampVolume(volume) * 10)),
  }
}

/** How long a bounded wait is allowed before the bell rings anyway. */
const QUIET_MS = 90000
/** Let the durable log emit land before reading the turn's end reason. */
const SETTLE_MS = 60
/** Collapse simultaneous completions into one sound. */
const COALESCE_MS = 2500
/** A foreground report older than this no longer suppresses the chime. */
const FOREGROUND_TTL_MS = 5000
/** Keep at most this many undelivered completion events for the browser half. */
const OUTBOX_LIMIT = 30

const ROUTE_STATE = '/dsh-work-done-bell/state'
const ROUTE_ENABLED = '/dsh-work-done-bell/enabled'
const ROUTE_VOLUME = '/dsh-work-done-bell/volume'
const ROUTE_SOUND = '/dsh-work-done-bell/sound'
const ROUTE_WINDOWS_NOTIFICATION = '/dsh-work-done-bell/windows-notification'
const ROUTE_MUTE_WHEN_FOREGROUND = '/dsh-work-done-bell/mute-when-foreground'
const ROUTE_PREVIEW = '/dsh-work-done-bell/preview'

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
 * @param {{enabled?: boolean | {get: () => boolean}} | undefined} config - the
 *   resolved Config handed to `apply`: the live value normally, or the volatile
 *   reference itself when a caller mounted the plugin without a Loader entry.
 */
export function apply(ctx, config) {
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
  /**
   * Per-page foreground reports learned through the state poll. Each entry is
   * refreshed at least once a second by the browser half and expires after
   * FOREGROUND_TTL_MS, so a closed page cannot mute the bell forever.
   * @type {Map<string, {foreground: boolean, seenAt: number, seq: number}>}
   */
  const presence = new Map()

  let rev = 0
  let soundCount = 0
  let suppressedCount = 0
  let lastSoundAt = 0
  let lastError = ''
  let lastOutcome = null
  let lastPolicy = null
  /**
   * The in-memory fallback, used only when the row carries no live Config
   * reference (a direct `apply` call in a test) or when no config editor is
   * available to persist a switch change. A real composition reads the
   * volatile reference instead, so an edit made by `configEditor` is visible
   * immediately without touching this.
   */
  let fallbackEnabled = true
  let fallbackVolume = 100
  let fallbackSoundPath = ''
  let fallbackWindowsNotification = true
  let fallbackMuteWhenForeground = false
  /** Whether a session-only write has taken over from the Config reference. */
  let fallbackActive = false
  /** @type {{edit: (entry: object, change: () => object) => Promise<void>} | null} */
  let configEditor = null
  /** @type {object | undefined} the Loader entry this row owns, the config write target. */
  let ownEntry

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
    if (fallbackActive) return fallbackEnabled
    // `apply` receives the resolved Config: a volatile field is a stable live
    // reference whose `.get()` reflects every committed edit in place.
    const ref = config === undefined ? undefined : config.enabled
    if (ref === undefined) return fallbackEnabled
    if (typeof ref.get !== 'function') return ref !== false
    try {
      return ref.get() !== false
    } catch (error) {
      lastError = 'config.enabled.get failed: ' + errorText(error)
      return fallbackEnabled
    }
  }

  /** @returns {number} the configured completion cue volume, 0-100. */
  function readVolume() {
    if (fallbackActive) return fallbackVolume
    const ref = config === undefined ? undefined : config.volume
    if (ref === undefined) return fallbackVolume
    if (typeof ref.get !== 'function') return clampVolume(ref)
    try {
      return clampVolume(ref.get())
    } catch (error) {
      lastError = 'config.volume.get failed: ' + errorText(error)
      return fallbackVolume
    }
  }

  /** @returns {string} the configured custom cue path, or '' for the system cue. */
  function readSoundPath() {
    if (fallbackActive) return fallbackSoundPath
    const ref = config === undefined ? undefined : config.soundPath
    if (ref === undefined) return fallbackSoundPath
    if (typeof ref !== 'string' && typeof ref.get !== 'function') return fallbackSoundPath
    try {
      const value = typeof ref === 'string' ? ref : ref.get()
      return typeof value === 'string' ? value.trim() : ''
    } catch (error) {
      lastError = 'config.soundPath.get failed: ' + errorText(error)
      return fallbackSoundPath
    }
  }

  /** @returns {boolean} whether Windows clients should show a native notification. */
  function readWindowsNotification() {
    if (fallbackActive) return fallbackWindowsNotification
    const ref = config === undefined ? undefined : config.windowsNotification
    if (ref === undefined) return fallbackWindowsNotification
    if (typeof ref.get !== 'function') return ref !== false
    try {
      return ref.get() !== false
    } catch (error) {
      lastError = 'config.windowsNotification.get failed: ' + errorText(error)
      return fallbackWindowsNotification
    }
  }

  /** @returns {boolean} whether a foreground DSH window should mute the chime. */
  function readMuteWhenForeground() {
    if (fallbackActive) return fallbackMuteWhenForeground
    const ref = config === undefined ? undefined : config.muteWhenForeground
    if (ref === undefined) return fallbackMuteWhenForeground
    if (typeof ref.get !== 'function') return ref === true
    try {
      return ref.get() === true
    } catch (error) {
      lastError = 'config.muteWhenForeground.get failed: ' + errorText(error)
      return fallbackMuteWhenForeground
    }
  }

  /**
   * Fold a browser presence report into the table. `seq` orders reports from
   * one page so a delayed focus report cannot overwrite a newer blur report.
   *
   * @param {string} client
   * @param {boolean} foreground
   * @param {number} seq
   */
  function notePresence(client, foreground, seq) {
    const now = Date.now()
    for (const [id, entry] of presence) {
      if (now - entry.seenAt > FOREGROUND_TTL_MS) presence.delete(id)
    }
    const existing = presence.get(client)
    if (existing !== undefined && seq > 0 && existing.seq > 0 && seq < existing.seq) return
    presence.set(client, { foreground, seenAt: now, seq })
  }

  /**
   * @returns {boolean} whether any live page reports a focused, visible DSH
   * window. A report from one focused page wins even if another page is hidden.
   */
  function clientInForeground() {
    const now = Date.now()
    let active = false
    for (const [id, entry] of presence) {
      if (now - entry.seenAt > FOREGROUND_TTL_MS) {
        presence.delete(id)
        continue
      }
      if (entry.foreground) active = true
    }
    return active
  }

  /**
   * This row's own Loader entry, which `configEditor` addresses the profile
   * patch by. A Loader-mounted row exposes it on its fiber; a caller that
   * mounted the plugin directly (as the tests do) can supply it through the
   * `loader` service instead.
   *
   * @returns {object | undefined}
   */
  function ownLoaderEntry() {
    const fiberEntry = ctx.fiber === undefined ? undefined : ctx.fiber.entry
    if (fiberEntry !== undefined) return fiberEntry
    const loader = svc('loader')
    if (loader === undefined || typeof loader.entries !== 'function') return undefined
    try {
      for (const entry of loader.entries()) {
        if (entry !== undefined && entry !== null && entry.options?.name === 'dsh-work-done-bell') return entry
      }
    } catch (error) {
      lastError = 'loader.entries threw: ' + errorText(error)
    }
    return undefined
  }

  /**
   * Persist a Config patch into the active profile's Cordis patch.
   *
   * The write goes through `configEditor`, which validates against this row's
   * Config, commits the volatile references in place, and reloads the patch —
   * so preferences survive a restart and the running half never sees a stale
   * value. A deployment without an editor keeps the choice for this process
   * only, which the state route reports as `settings: 'session-only'`.
   *
   * @param {{enabled?: boolean, volume?: number, soundPath?: string, windowsNotification?: boolean, muteWhenForeground?: boolean}} patch
   * @returns {Promise<{ok: boolean, persisted: boolean, error?: string}>}
   */
  async function writeConfig(patch) {
    if (configEditor === null || ownEntry === undefined) {
      if (patch.enabled !== undefined) fallbackEnabled = patch.enabled
      if (patch.volume !== undefined) fallbackVolume = clampVolume(patch.volume)
      if (patch.soundPath !== undefined) fallbackSoundPath = patch.soundPath
      if (patch.windowsNotification !== undefined) fallbackWindowsNotification = patch.windowsNotification
      if (patch.muteWhenForeground !== undefined) fallbackMuteWhenForeground = patch.muteWhenForeground
      fallbackActive = true
      return { ok: true, persisted: false }
    }
    try {
      await configEditor.edit(ownEntry, (current) => ({ ...current, ...patch }))
      return { ok: true, persisted: true }
    } catch (error) {
      lastError = 'config persist failed: ' + errorText(error)
      return { ok: false, persisted: false, error: errorText(error) }
    }
  }

  /**
   * @param {boolean} on @returns {Promise<boolean>} the value now in effect.
   */
  async function writeEnabled(on) {
    await writeConfig({ enabled: on })
    return readEnabled()
  }

  // ── sound ─────────────────────────────────────────────────────────────────
  /**
   * The policy this command runs under.
   *
   * A confining shell executor carries a resolved policy with every command,
   * and the resolved policy is per call: it follows the session's mode and
   * working directory. The chime therefore resolves it for the session whose
   * work it announces — that session's own authority, never a widening of it —
   * and passes it to `shell.resolve()`. Without `sandboxPolicy`, the executor
   * would fall back to the deployment default rather than the announcing
   * session's mode.
   *
   * @param {object | undefined} session
   * @returns {object | undefined}
   */
  function resolvePolicy(session) {
    const policy = svc('sandboxPolicy')
    if (policy === undefined || typeof policy.resolve !== 'function') {
      lastError = 'sandboxPolicy service absent'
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
   * @param {{preview?: boolean, volume?: number, soundPath?: string}} [options]
   * @returns {boolean} whether a command was dispatched.
   */
  function play(kind, session, options) {
    const preview = options !== undefined && options.preview === true
    if (!preview && !readEnabled()) return false
    const shell = svc('shell')
    if (shell === undefined) {
      lastError = 'shell service absent'
      return false
    }
    const nowMs = Date.now()
    if (!preview && nowMs - lastSoundAt < COALESCE_MS) return false
    if (!preview) {
      lastSoundAt = nowMs
      soundCount += 1
    }
    const volume = options !== undefined && options.volume !== undefined ? clampVolume(options.volume) : readVolume()
    const requestedSoundPath =
      options !== undefined && options.soundPath !== undefined ? options.soundPath : readSoundPath()
    const checkedSound = checkSoundPath(requestedSoundPath)
    let customPath = ''
    if (checkedSound.ok) {
      customPath = checkedSound.path
    } else {
      lastError = 'soundPath ignored, using the system sound: ' + checkedSound.error
    }
    try {
      const policy = resolvePolicy(session)
      lastPolicy = policy === undefined ? null : { mode: policy.mode, workspaceRoot: policy.workspaceRoot }
      const normalizedKind = kind === 'error' ? 'error' : 'ok'
      const request = {
        command: soundCommand(normalizedKind, customPath),
        sandboxPolicy: policy,
      }
      const env = soundEnv(normalizedKind, volume, customPath)
      if (env !== undefined) request.env = env
      const spec = shell.resolve(request)
      // `execute()` resolves once the process is prepared; the handle's
      // `result()` settles when it closes. Both failures are contained here.
      void (async () => {
        try {
          const handle = await shell.execute(spec)
          const out = await handle.result()
          const stderr = out === undefined || out === null ? undefined : out.stderr
          lastOutcome = {
            exitCode: out === undefined || out === null || out.exitCode === undefined ? null : out.exitCode,
            stderr:
              stderr === undefined || stderr === null
                ? ''
                : typeof stderr === 'object'
                  ? stderr.text === undefined
                    ? ''
                    : String(stderr.text)
                  : String(stderr),
            timedOut: out !== undefined && out !== null && out.timedOut === true,
            aborted: out !== undefined && out !== null && out.aborted === true,
          }
        } catch (error) {
          lastOutcome = null
          lastError = 'sound execute failed: ' + errorText(error)
        }
      })()
      return true
    } catch (error) {
      lastError = 'sound resolve threw: ' + errorText(error)
      return false
    }
  }

  // ── quiescence ────────────────────────────────────────────────────────────
  /** @param {{id: string}} agent @returns {boolean} whether an owned job is still live. */
  function busyJobs(agent) {
    const jobs = svc('jobs')
    if (jobs === undefined) return false
    try {
      // `jobs.list(caller)` returns caller-owned and unowned jobs; only this
      // agent's own jobs should hold its bell back. Compare the owner id so an
      // unowned job does not defer every session.
      const list = jobs.list(agent.id)
      if (!Array.isArray(list)) return false
      for (const job of list) {
        if (job === undefined || job === null) continue
        if (job.owner !== agent.id) continue
        if (job.status === 'running' || job.status === 'stopping') return true
      }
    } catch (error) {
      lastError = 'jobs.list threw: ' + errorText(error)
    }
    return false
  }

  /**
   * @param {{id: string}} agent
   * @returns {boolean} whether a running subagent belongs to this root's tree.
   */
  function busyChildren(agent) {
    const agents = svc('agents')
    if (agents === undefined) return false
    try {
      const live = agents.list()
      if (!Array.isArray(live)) return false
      for (const child of live) {
        if (child === undefined || child === null) continue
        if (child.id === agent.id) continue
        if (!isSubagent(child)) continue
        const running = status.get(child.id) === 'running' || child.status === 'running'
        if (!running) continue
        if (belongsToRoot(child, agent)) return true
      }
    } catch (error) {
      lastError = 'agents scan threw: ' + errorText(error)
    }
    return false
  }

  /**
   * A subagent's session identifies itself through `session.header.origin`.
   * `parentSession` alone is not enough: ordinary forks may carry it too.
   * @param {object | undefined} agent
   * @returns {boolean}
   */
  function isSubagent(agent) {
    return agent !== undefined && agent !== null && agent.session?.header?.origin === 'subagent'
  }

  /** @param {object | undefined} agent @returns {boolean} whether it is an ordinary live root. */
  function isRootAgent(agent) {
    return agent !== undefined && agent !== null && !isSubagent(agent)
  }

  /**
   * Resolve a subagent's live tree root. The subagent service owns runtime tree
   * membership; it throws for unmanaged or stale agents, which simply are not
   * ours to defer. Without that service, the direct creator recorded in the
   * session header is the best available owner.
   *
   * @param {object} child @param {object} root
   * @returns {boolean}
   */
  function belongsToRoot(child, root) {
    const subagents = svc('subagents')
    if (subagents !== undefined && typeof subagents.rootOf === 'function') {
      try {
        return subagents.rootOf(child) === root
      } catch (error) {
        lastError = 'subagents.rootOf threw: ' + errorText(error)
        return false
      }
    }
    return child.session?.header?.parentSession === root.id
  }

  /** @returns {Array<object>} every ordinary live root agent, subagents excluded. */
  function roots() {
    const agents = svc('agents')
    if (agents === undefined) return []
    try {
      const list = agents.list()
      if (!Array.isArray(list)) return []
      const result = []
      for (const agent of list) if (isRootAgent(agent)) result.push(agent)
      return result
    } catch (error) {
      lastError = 'agents.list threw: ' + errorText(error)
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

  /**
   * A short display name for the workspace accounting a session. The workspace
   * registry owns the user-visible title; when a session is not accounted (or
   * the service is absent) fall back to the working directory's basename.
   *
   * @param {string} id
   * @param {object | undefined} session
   * @returns {string}
   */
  function workspaceNameFor(id, session) {
    const registry = svc('workspaceRegistry')
    if (registry !== undefined && typeof registry.resolveBySession === 'function') {
      try {
        const workspace = registry.resolveBySession(id)
        if (workspace !== undefined && workspace !== null && typeof workspace.title === 'string') {
          const title = workspace.title.trim()
          if (title !== '') return title
        }
      } catch (error) {
        lastError = 'workspaceRegistry.resolveBySession failed: ' + errorText(error)
      }
    }
    let cwd
    const workingDirectory = svc('workingDirectory')
    if (workingDirectory !== undefined && typeof workingDirectory.get === 'function' && session !== undefined) {
      try {
        cwd = workingDirectory.get(session)
      } catch (error) {
        lastError = 'workingDirectory.get failed: ' + errorText(error)
      }
    }
    if (typeof cwd !== 'string' || cwd === '') cwd = session?.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') {
      const name = basename(cwd.replace(/[\\/]+$/, ''))
      if (name !== '') return name
    }
    return ''
  }

  /**
   * The session's current accepted title, read from the session-title fold.
   * A missing title stays empty so the browser can choose its fallback.
   *
   * @param {object | undefined} session
   * @returns {string}
   */
  function sessionTitleFor(session) {
    if (session === undefined || session === null) return ''
    const service = svc('sessionTitle')
    if (service === undefined || typeof service.get !== 'function') return ''
    try {
      const snapshot = service.get(session)
      if (snapshot !== undefined && snapshot !== null && typeof snapshot.title === 'string') {
        return snapshot.title.trim()
      }
    } catch (error) {
      lastError = 'sessionTitle.get failed: ' + errorText(error)
    }
    return ''
  }

  /** @param {string} id @returns {object | undefined} the live session for an id, when available. */
  function liveSessionFor(id, session) {
    if (session !== undefined && session !== null) return session
    const agents = svc('agents')
    if (agents === undefined || typeof agents.get !== 'function') return undefined
    try {
      const agent = agents.get(id)
      return agent === undefined || agent === null ? undefined : agent.session
    } catch (error) {
      lastError = 'agents.get failed: ' + errorText(error)
      return undefined
    }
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
    const session = liveSessionFor(id, sessionRefs.get(id))
    if (readMuteWhenForeground() && clientInForeground()) {
      suppressedCount += 1
    } else {
      play(kind, session)
    }
    rev += 1
    outbox.push({
      rev,
      sessionId: String(id),
      kind,
      at: Date.now(),
      workspaceTitle: workspaceNameFor(id, session),
      sessionTitle: sessionTitleFor(session),
    })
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
    // A subagent is delegation inside one session's work, not a session of its
    // own: it defers its parent's bell and never rings one itself.
    if (isRootAgent(agent)) beginEpisode(agent)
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
    try {
      scoped.effect(() => scoped.jobs.events.subscribe({ owners: 'all' }, (event) => {
        // Output and progress events do not change ownership or liveness;
        // registered/stopping/settled/removed/detached do.
        if (event !== undefined && event !== null && (event.type === 'output' || event.type === 'progress')) return
        sweep()
      }))
    } catch (error) {
      lastError = 'jobs.events.subscribe failed: ' + errorText(error)
    }
  })

  /**
   * The config write target, and the settings-page policy.
   *
   * `configEditor` is the only writer that reaches the active profile's Cordis
   * patch, and it needs this row's own Loader entry, which exists from the
   * moment `apply` runs. `settings.configure({ auto: false })` tells the
   * settings service this row ships its own switch, so it is not also rendered
   * as a generated form.
   */
  ctx.inject(['configEditor', 'settings'], (scoped) => {
    try {
      ownEntry = ownLoaderEntry()
      configEditor = scoped.configEditor === undefined ? null : scoped.configEditor
      scoped.effect(() => scoped.settings.configure({ auto: false }, ctx.fiber))
    } catch (error) {
      lastError = 'settings.configure failed: ' + errorText(error)
    }
  })

  // ── the browser half's transport, and the introspection surface ───────────
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_STATE,
      auth: 'required',
      handler: (req, res) => {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'use GET' })
          return
        }
        const url = new URL(req.url === undefined ? ROUTE_STATE : req.url, 'http://127.0.0.1')
        const raw = Number(url.searchParams.get('since'))
        const since = Number.isFinite(raw) && raw > 0 ? raw : 0
        const verbose = url.searchParams.get('verbose') === '1'
        const client = url.searchParams.get('client')
        const foregroundRaw = url.searchParams.get('foreground')
        const seqRaw = Number(url.searchParams.get('seq'))
        const seq = Number.isFinite(seqRaw) && seqRaw > 0 ? Math.floor(seqRaw) : 0
        if (
          client !== null &&
          client.length > 0 &&
          client.length <= 128 &&
          (foregroundRaw === '0' || foregroundRaw === '1')
        ) {
          notePresence(client, foregroundRaw === '1', seq)
        }
        const events = []
        for (const entry of outbox) if (entry.rev > since) events.push(entry)

        const payload = {
          enabled: readEnabled(),
          volume: readVolume(),
          soundPath: readSoundPath(),
          windowsNotification: readWindowsNotification(),
          muteWhenForeground: readMuteWhenForeground(),
          foreground: clientInForeground(),
          rev,
          soundCount,
          suppressedCount,
          events,
        }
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
            settings: configEditor === null ? 'session-only (no config editor)' : 'persisted in the profile patch',
            services: {
              agents: svc('agents') === undefined ? 'absent' : 'present',
              subagents: svc('subagents') === undefined ? 'absent' : 'present',
              jobs: svc('jobs') === undefined ? 'absent' : 'present',
              shell: svc('shell') === undefined ? 'absent' : 'present',
              settings: svc('settings') === undefined ? 'absent' : 'present',
              configEditor: svc('configEditor') === undefined ? 'absent' : 'present',
            },
            rootSessions: rootIds,
            statuses,
            lastTurnEnd: reasons,
            openEpisodes: open,
            lastPolicy,
            lastOutcome,
            lastError,
            sound: readSoundPath() === '' ? 'system' : 'custom',
            foregroundClients: presence.size,
          }
        }
        sendJson(res, 200, payload)
      },
    }))

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_ENABLED,
      auth: 'required',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'use POST' })
          return
        }
        const body = await readJsonBody(req)
        const on = body !== null && body.on === true
        sendJson(res, 200, { enabled: await writeEnabled(on) })
      },
    }))

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_VOLUME,
      auth: 'required',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'use POST' })
          return
        }
        const body = await readJsonBody(req)
        const raw = body === null ? undefined : body.volume
        if (typeof raw !== 'number' || !Number.isFinite(raw)) {
          sendJson(res, 400, { error: 'volume must be a number from 0 to 100' })
          return
        }
        const outcome = await writeConfig({ volume: clampVolume(raw) })
        if (!outcome.ok) {
          sendJson(res, 500, { error: outcome.error === undefined ? 'save failed' : outcome.error, volume: readVolume() })
          return
        }
        sendJson(res, 200, { volume: readVolume(), persisted: outcome.persisted })
      },
    }))

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_SOUND,
      auth: 'required',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'use POST' })
          return
        }
        const body = await readJsonBody(req)
        if (body === null || typeof body.soundPath !== 'string') {
          sendJson(res, 400, { error: 'soundPath must be a string (empty uses the system sound)' })
          return
        }
        const checked = checkSoundPath(body.soundPath)
        if (!checked.ok) {
          sendJson(res, 400, { error: checked.error })
          return
        }
        const outcome = await writeConfig({ soundPath: checked.path })
        if (!outcome.ok) {
          sendJson(res, 500, {
            error: outcome.error === undefined ? 'save failed' : outcome.error,
            soundPath: readSoundPath(),
          })
          return
        }
        sendJson(res, 200, { soundPath: readSoundPath(), persisted: outcome.persisted })
      },
    }))

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_WINDOWS_NOTIFICATION,
      auth: 'required',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'use POST' })
          return
        }
        const body = await readJsonBody(req)
        if (body === null || typeof body.on !== 'boolean') {
          sendJson(res, 400, { error: 'on must be a boolean' })
          return
        }
        const outcome = await writeConfig({ windowsNotification: body.on })
        if (!outcome.ok) {
          sendJson(res, 500, {
            error: outcome.error === undefined ? 'save failed' : outcome.error,
            windowsNotification: readWindowsNotification(),
          })
          return
        }
        sendJson(res, 200, {
          windowsNotification: readWindowsNotification(),
          persisted: outcome.persisted,
        })
      },
    }))

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_MUTE_WHEN_FOREGROUND,
      auth: 'required',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'use POST' })
          return
        }
        const body = await readJsonBody(req)
        if (body === null || typeof body.on !== 'boolean') {
          sendJson(res, 400, { error: 'on must be a boolean' })
          return
        }
        const outcome = await writeConfig({ muteWhenForeground: body.on })
        if (!outcome.ok) {
          sendJson(res, 500, {
            error: outcome.error === undefined ? 'save failed' : outcome.error,
            muteWhenForeground: readMuteWhenForeground(),
          })
          return
        }
        sendJson(res, 200, {
          muteWhenForeground: readMuteWhenForeground(),
          persisted: outcome.persisted,
        })
      },
    }))

    scoped.effect(() => scoped.webServer.register({
      kind: 'exact',
      path: ROUTE_PREVIEW,
      auth: 'required',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'use POST' })
          return
        }
        const body = await readJsonBody(req)
        const requested = body === null || body.volume === undefined ? readVolume() : clampVolume(body.volume)
        const requestedSound =
          body === null || body.soundPath === undefined ? readSoundPath() : body.soundPath
        const checked = checkSoundPath(requestedSound)
        if (!checked.ok) {
          sendJson(res, 400, { error: checked.error })
          return
        }
        const dispatched = play('ok', undefined, {
          preview: true,
          volume: requested,
          soundPath: checked.path,
        })
        sendJson(res, dispatched ? 200 : 503, {
          ok: dispatched,
          volume: requested,
          soundPath: checked.path,
          error: dispatched ? undefined : lastError || 'sound unavailable',
        })
      },
    }))
  })
}
