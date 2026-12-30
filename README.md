# dsh-work-done-bell

**English** | [简体中文](README.zh-CN.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that
plays a **bundled completion chime** when a session has *actually finished*, and
shows a **bottom-right toast** naming the session that finished. A persistent
bottom-right switch turns both off, and that preference is stored in the active
profile's Cordis patch, so it survives a restart. This release targets
DSH 0.4.0-rc.1 and newer 0.4.x releases.

## Why "idle" is not "done"

`agent/status -> idle` means only that the agent's driver has nothing scheduled.
Work routinely outlives it:

- a `run_in_background` job keeps running and its settlement opens **another**
  turn, and
- a delegated subagent keeps running while its parent sits idle.

Chiming on raw `idle` therefore rings two or three times per task. This plugin
waits for **quiescence**: `idle` *and* no `running`/`stopping` job owned by the
session *and* no running subagent in its runtime tree (`subagents.rootOf`). A
90-second deadline bounds that wait, so a long build cannot swallow the
notification; once the deadline has rung, the later true quiescence stays silent
for the same episode.

## What it sounds like

The reason comes from the durable session log (`turn/end`), not from a guess:

| `turn/end` reason | Sound | Toast |
| --- | --- | --- |
| `completed` | `assets/complete.mp3` (bundled cue) | yes |
| `blocked` (a plugin rejected the step) | `assets/complete.mp3` | yes |
| `max-tokens` (output ceiling hit) | `assets/complete.mp3` | yes |
| `error` | `Hand` (critical stop) | yes |
| `aborted` — including your own Esc/Stop | silent | no |
| `interrupted` (crash-orphaned turn) | silent | no |

Normal completion plays `assets/complete.mp3`.

Simultaneous completions within 2.5 s collapse into one sound, so five sessions
finishing together do not stack five players.

## Install

Clone the repository, then install it from the directory you cloned into:

```sh
git clone https://github.com/FunctionHookTJU/dsh-work-done-bell
dsh plugin --profile web add file:/absolute/path/to/dsh-work-done-bell
```

then add the package name to the profile's bundle list, in
`<DSH_HOME>/profiles/web/package.json`:

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "...", "dsh-work-done-bell"]
    }
  }
}
```

(`dsh plugin add` reconciles that list itself when the installed package
declares `dsh.bundle`. Restart DSH afterwards; nothing else in the composition
needs editing.)

> **Use `file:`, not `link:`.** The plugin resolves
> `@deepseek-ai/schemastery` by walking up from its own directory into the
> profile's `node_modules`. A `link:` install keeps the real path outside the
> profile and the import fails at load.

## Uninstall

```sh
dsh plugin --profile web remove dsh-work-done-bell
```

Remove it from `dsh.profile.bundles` (which `dsh plugin remove` also reconciles),
then restart. The `work-done-bell` row left in the profile's `cordis.patch.yml` is
inert once the plugin is gone and can be deleted by hand.

## The switch and volume

Bottom-right, always visible: *完成提示已开 / 完成提示已关*. It writes the
`enabled` field of this row's own `Config` through `configEditor`, and both halves
read it — the host half stops the sound, the browser half stops the toast. The
value lands in the active profile's `cordis.patch.yml`, so it survives a restart.

On the `dsh-work-done-bell` **Plugins** page, under **Settings**, a
**完成提示音音量** slider and a **试听** button adjust the cue. The slider writes
`volume` (0-100, default 100) into the same `Config` through `configEditor`; the
change applies immediately and persists across restarts. `试听` plays the cue at
the current slider value without touching session state. Error turns still use
the system `Hand` sound.

`Config.enabled` and `Config.volume` are declared `volatile()`, which needs
`@deepseek-ai/schemastery` 3.18.4; on an older parser the switch still persists
and still works, it just costs one remount of the row.

## Introspection

There is no model-facing tool, on purpose: `@deepseek-ai/dsh-tools` is not
present in the profile, and a plugin may only import what the profile already
carries (ESM resolution ignores `NODE_PATH`). The state route carries the same
information instead:

```sh
curl "http://127.0.0.1:3080/dsh-work-done-bell/state?verbose=1"
```

That returns tracked statuses, the last `turn/end` reason per session, open
quiescence episodes with their deadlines, the last sound exit code, and any
error the plugin swallowed. Without `?verbose=1` it returns only what the
browser half needs.

## Requirements and known limits

- **DSH 0.4.0-rc.1 or newer 0.4.x.** The manifest declares `engines.dsh` as
  `^0.4.0-rc.1`. The 0.4.0 runtime moved the timer service to `std:timer`,
  replaced `agents.roots()`/`agents.isOwnedBy()` with session origin plus
  `subagents.rootOf()`, replaced `jobs.onJobsChanged()` with
  `jobs.events.subscribe()`, and replaced `shell.run()` with `shell.execute()`.
  Those are the surfaces this release uses; on an older DSH it is refused by
  `engines.dsh` instead of failing at runtime.
- **Windows only** for the sound: normal completion is played with
  `mciSendString` and the `mpegvideo` device via the composed `shell` service,
  which is what lets every chime carry its own volume. An errored turn still
  uses `[System.Media.SystemSounds]::Hand`. On other platforms the plugin loads
  and toasts, but stays silent. Porting it means changing the command in
  `play()` to `afplay` / `paplay`.
- **The sound command carries a resolved sandbox policy.** A confining shell
  service refuses a command that arrives without one, and the deployment
  default may be a mode the host cannot enforce at all — on the machine this
  was built on, `workspace-write` fails because the Windows ACL runner wants a
  temp root outside the workspace while the workspace is the user profile, so
  *nothing* runs confined and an unpolicied command is simply refused. The
  policy is therefore resolved per chime for the session being announced
  (`sandboxPolicy.resolve({ session })`), which is that session's own
  authority, never a widening of it. On such a host a session confined to
  `workspace-write` stays silent; `?verbose=1` reports the reason in
  `lastError` and the resolved mode in `lastPolicy`.
- The toast requires an open page; the sound does not.
- The browser half polls the host every second over
  `/dsh-work-done-bell/state`. There is no push channel: the sanctioned
  direction of package communication is browser -> host.
- Toasts show the workspace name and the session title; the short session id
  appears only as a fallback when those names are unavailable.

## Development

Four suites, all runnable with no harness running:

```sh
npm test                           # all four
node test/state-machine.test.mjs   # the decision table, on a manual clock
node test/integration.test.mjs     # the plugin inside a REAL cordis app
node test/client-bundle.test.mjs   # the browser bundle's contract
node test/docs-parity.test.mjs     # the two readmes' shared skeleton
```

A fifth is opt-in, because it needs an installed profile rather than a plain
checkout, and it skips cleanly when there is none:

```sh
npm run test:profile               # load the plugin as INSTALLED, from its profile
```

`integration.test.mjs` is the one that matters most: it boots a real
`@deepseek-ai/cordis` application with stub services and asserts that `apply`
runs, that `ctx.inject` fires, and that both HTTP routes register. An earlier
version of this plugin read `ctx.get('webServer')` once at apply time and
called a lifecycle hook unguarded; it looked healthy while registering
nothing in production, because a host-composition row mounts *during boot*,
before its services exist.

The suites need `@deepseek-ai/cordis` 4.3.0,
`@deepseek-ai/cordis-plugin-timer` 1.4.0, `@deepseek-ai/schemastery` 3.21.0 and
`@deepseek-ai/cosmokit` 1.11.0, resolvable from the repository. `node_modules`
is gitignored, so these links stay local. The timer version matters: 1.4.0
registers the `std:timer` service the plugin injects, while an older timer
registers `timer` and the plugin never activates. On DSH Desktop the packages
live inside `app.asar`; link to copies extracted from the installation, or
matching releases, rather than a stale global npm copy:

```powershell
$repo  = (Get-Location).Path   # this checkout
$dsh   = "<extracted DSH 0.4.0-rc.1>\node_modules\@deepseek-ai"
New-Item -ItemType Directory -Force -Path "$repo\node_modules\@deepseek-ai" | Out-Null
foreach ($p in 'cordis','cordis-plugin-timer','schemastery','cosmokit') {
  New-Item -ItemType Junction -Path "$repo\node_modules\@deepseek-ai\$p" -Target "$dsh\$p"
}
```

`docs-parity.test.mjs` guards the two readmes against drift: the same heading
skeleton, the same code blocks, the same tables, the same inline technical
terms. It cannot judge the prose, but it fails the moment one language grows a
section the other lacks.

## Layout

```
lib/index.js      host half  — quiescence state machine, sound, HTTP route
client/client.js  client half — shell.overlay toast stack and switch
cordis.patch.yml  the composition row this package contributes
test/             decision table, real-cordis integration, client + readme contracts
```

## License

MIT
