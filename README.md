# dsh-work-done-bell

**English** | [简体中文](README.zh-CN.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that
plays a **completion chime** when a session has *actually finished*, and shows a
**completion notification** naming the workspace and session that finished. On
Windows the notification is a native system toast (switchable in Settings);
elsewhere it is the in-page bottom-right toast. Clicking either opens that
session. The chime is the Windows system `Asterisk` sound by default, or a
custom audio file configured with `soundPath`; it can also be skipped while DSH
is in the foreground (off by default, so it keeps playing unless you enable
it). A persistent bottom-right switch turns both off, and those preferences are
stored in the active profile's Cordis patch, so they survive a restart. This
release targets DSH 0.4.0-rc.1 and newer 0.4.x releases.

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
| `completed` | `Asterisk` (default system cue) or `soundPath` file | yes |
| `blocked` (a plugin rejected the step) | `Asterisk` or `soundPath` file | yes |
| `max-tokens` (output ceiling hit) | `Asterisk` or `soundPath` file | yes |
| `error` | `Hand` (critical stop) | yes |
| `aborted` — including your own Esc/Stop | silent | no |
| `interrupted` (crash-orphaned turn) | silent | no |

By default a normal completion plays the system `Asterisk` sound. Set
`Config.soundPath` to an absolute path of a local `.mp3` or `.wav` file to use
your own cue instead; an empty value (the default) keeps the system sound. A
missing or unsupported file falls back to the system cue and the reason is
reported in `lastError`. The volume slider applies to a custom file only; the
system cue follows the system volume. An errored turn always uses `Hand`.

Simultaneous completions within 2.5 s collapse into one sound, so five sessions
finishing together do not stack five players.

## Install

Install the published package, then restart DSH:

```sh
dsh plugin --profile desktop add dsh-work-done-bell
```

`dsh plugin add` reconciles the profile's `dsh.profile.bundles` list itself when
the package declares `dsh.bundle`; nothing else in the composition needs
editing. To install from a source checkout instead, clone the repository and
pass a `file:` path:

```sh
git clone https://github.com/FunctionHookTJU/dsh-work-done-bell
dsh plugin --profile desktop add file:/absolute/path/to/dsh-work-done-bell
```

> **Use `file:` or npm, not `link:`.** The plugin resolves
> `@deepseek-ai/schemastery` by walking up from its own directory into the
> profile's `node_modules`. A `link:` install keeps the real path outside the
> profile and the import fails at load.

## Uninstall

```sh
dsh plugin --profile desktop remove dsh-work-done-bell
```

Remove it from `dsh.profile.bundles` (which `dsh plugin remove` also reconciles),
then restart. The `work-done-bell` row left in the profile's `cordis.patch.yml` is
inert once the plugin is gone and can be deleted by hand.

## The switch and sound

Bottom-right, always visible: *完成提示已开 / 完成提示已关*. It writes the
`enabled` field of this row's own `Config` through `configEditor`, and both halves
read it — the host half stops the sound, the browser half stops the toast. The
value lands in the active profile's `cordis.patch.yml`, so it survives a restart.

On the `dsh-work-done-bell` **Plugins** page, under **Settings**, the
**完成提示音** field sets the cue and the **试听** button auditions it. Leave the
field empty and save to use the Windows system `Asterisk` sound; enter an
absolute path to a local `.mp3` or `.wav` file and save to use a custom cue
(**用系统默认** clears it). The **完成提示音音量** slider writes `volume` (0-100,
default 100) and applies to a custom cue only; both values persist through
`configEditor`. `试听` plays the current value without touching session state.

Completions can also use a native Windows notification. On Windows the
`Notification` API (Electron in DSH Desktop, or the browser on DSH Web) shows
the system toast; clicking it opens the finished session. The **Windows 系统通知**
checkbox on the Settings page writes `windowsNotification` (default `true`) and
takes effect on the next poll. Turning it off, using another platform, or
lacking notification permission falls back to the in-page bottom-right toast.
The native toast is silent, so the configured chime remains the only sound.

Completion audio can also stay quiet while DSH is in the foreground. The
**DSH 在前台时不播放提示音** checkbox on the Settings page writes
`muteWhenForeground` (default `false`) and takes effect on the next poll. When
it is on, a completion that lands while a DSH page is both visible and focused
skips only the chime; the completion event and its toast or native notification
are still delivered. Switching to another window or minimizing DSH restores the
chime. The option is off by default, so the chime keeps playing unless you turn
it on. The page reports its focus state with the state poll and immediately on
focus, blur, pageshow and visibilitychange; a report expires after 5 seconds, so
a closed page cannot mute the bell forever.

`Config.enabled`, `Config.volume`, `Config.soundPath`,
`Config.windowsNotification` and `Config.muteWhenForeground` are declared
`volatile()`, which needs `@deepseek-ai/schemastery` 3.18.4; on an older parser
the fields still persist and work, they just cost one remount of the row.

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
- **Windows only** for the sound: the default completion cue plays
  `[System.Media.SystemSounds]::Asterisk` and an errored turn plays
  `[System.Media.SystemSounds]::Hand`, both through the composed `shell`
  service. A custom cue is played with `mciSendString` through the
  `mpegvideo` device for `.mp3` and `.wav`, which is what lets each custom cue
  carry its own volume. On other platforms the plugin loads and toasts, but
  stays silent. Porting it means changing the command in `play()` to `afplay` /
  `paplay`.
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
- **Windows system notifications use the browser/Electron `Notification` API.**
  DSH Desktop's application window grants notification permission; in a regular
  browser, allow notifications for the DSH origin or the completion falls back
  to the in-page toast. Non-Windows clients always use the in-page toast.
- The browser half polls the host every second over
  `/dsh-work-done-bell/state`, and that poll carries the tab's focused/visible
  state. There is no push channel: the sanctioned direction of package
  communication is browser -> host. Without a live page there is no foreground
  report, so the chime plays; stale reports expire after 5 seconds.
- Toasts show the workspace name and the session title; the short session id
  appears only as a fallback when those names are unavailable.

## Development

Five suites, all runnable with no harness running:

```sh
npm test                           # all five
node test/state-machine.test.mjs   # the decision table, on a manual clock
node test/integration.test.mjs     # the plugin inside a REAL cordis app
node test/client-bundle.test.mjs   # the browser bundle's contract
node test/icon.test.mjs            # the plugin icon's manifest + SVG contract
node test/docs-parity.test.mjs     # the two readmes' shared skeleton
```

A sixth is opt-in, because it needs an installed profile rather than a plain
checkout, and it skips cleanly when there is none:

```sh
npm run test:profile               # load the plugin as INSTALLED, from its profile
```

`integration.test.mjs` is the one that matters most: it boots a real
`@deepseek-ai/cordis` application with stub services and asserts that `apply`
runs, that `ctx.inject` fires, and that all seven HTTP routes register. An earlier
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
client/client.js  client half — shell.overlay toast stack, switch and settings
icon.svg          plugin logo — DeepSeek whale with a bell-emoji badge
cordis.patch.yml  the composition row this package contributes
test/             decision table, real-cordis integration, client, icon + readme contracts
```

## License

MIT
