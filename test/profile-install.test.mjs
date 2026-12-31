/**
 * Installed-profile test: proves the plugin is loadable *as installed*, which
 * the other suites cannot — they resolve `../lib/index.js` from the checkout.
 *
 * The two failure modes this catches are profile-specific:
 *
 * - the profile resolves bundles by `dsh.bundle` and serves client halves by
 *   `exports["./client"]`, so a package installed without either loads nothing;
 * - `@deepseek-ai/schemastery` is the host half's only runtime import, and ESM
 *   resolution ignores `NODE_PATH`, so a profile that does not carry it next to
 *   the plugin produces a row that throws on import.
 *
 * It is opt-in because it needs an installed profile, which a plain checkout
 * does not have. Point it at one with `DSH_PROFILE_DIR`, or let it find
 * `~/.dsh/profiles/desktop`:
 *
 *   node test/profile-install.test.mjs
 *   DSH_PROFILE_DIR=/path/to/profile node test/profile-install.test.mjs
 *
 * A missing profile, or a profile without this plugin, prints `skip` and exits
 * 0, so the suite stays runnable on a machine that never installed it.
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const PACKAGE = 'dsh-work-done-bell'

const profileDir =
  process.env.DSH_PROFILE_DIR ??
  join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'profiles', process.env.DSH_PROFILE ?? 'desktop')

const installed = join(profileDir, 'node_modules', PACKAGE)
if (!existsSync(join(installed, 'package.json'))) {
  console.log(`dsh-work-done-bell installed profile\n  skip  ${PACKAGE} is not installed in ${profileDir}`)
  process.exit(0)
}

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log('  ok  ' + label)
}

console.log('dsh-work-done-bell installed profile')

const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))

await check('the installed manifest declares the bundle patch that activates it', () => {
  assert.equal(typeof manifest.dsh?.bundle?.patch, 'string', 'dsh.bundle.patch is required')
  assert.ok(existsSync(join(installed, manifest.dsh.bundle.patch)), 'the patch file must ship with the package')
})

await check('the installed manifest declares the browser half the profile serves', () => {
  assert.equal(manifest.dsh?.client?.platform, 'web')
  assert.equal(typeof manifest.exports?.['./client'], 'string')
  assert.ok(existsSync(join(installed, manifest.exports['./client'])), 'the client bundle must ship with the package')
})

const host = await import(pathToFileURL(join(installed, manifest.main ?? 'lib/index.js')).href)

await check('the host half imports from its installed location', () => {
  assert.equal(host.name, 'work-done-bell')
  assert.equal(typeof host.apply, 'function')
  assert.ok(Array.isArray(host.inject) && host.inject.includes('std:timer'), 'the timer key moved to std:timer in DSH 0.4.0-alpha.2')
  assert.ok(host.Config !== undefined, 'the row needs its Config schema to carry the switch')
})

await check('the installed manifest declares the DSH versions it is built for', () => {
  assert.equal(typeof manifest.engines?.dsh, 'string', 'engines.dsh declares the supported DSH range')
})

await check('its only runtime import resolves from the installed package', () => {
  // Resolve the bare specifier from the plugin's own directory, which is
  // exactly what the Loader's import does.
  const require = createRequire(join(installed, 'package.json'))
  const entry = require.resolve('@deepseek-ai/schemastery')
  assert.ok(existsSync(entry), `schemastery must resolve from ${installed}`)
})

await check('apply registers all HTTP routes on a boot-time context', () => {
  const routes = []
  const listeners = new Map()
  const ctx = {
    on(event, handler) {
      listeners.set(event, handler)
    },
    get() {
      return undefined
    },
    inject(names, callback) {
      if (!names.includes('webServer')) return
      callback({
        effect: (fn) => fn(),
        webServer: {
          register(route) {
            routes.push(route.path)
            return () => {}
          },
        },
      })
    },
    timeout() {
      return () => {}
    },
  }
  host.apply(ctx, undefined)
  assert.ok(listeners.has('agent/status'))
  assert.ok(listeners.has('session/event'))
  assert.deepEqual(routes, [
    '/dsh-work-done-bell/state',
    '/dsh-work-done-bell/enabled',
    '/dsh-work-done-bell/volume',
    '/dsh-work-done-bell/sound',
    '/dsh-work-done-bell/windows-notification',
    '/dsh-work-done-bell/mute-when-foreground',
    '/dsh-work-done-bell/preview',
  ])
})

await check('the profile activates it as a bundle', () => {
  const profile = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  assert.ok(
    Array.isArray(profile.dsh?.profile?.bundles) && profile.dsh.profile.bundles.includes(PACKAGE),
    `${PACKAGE} must be in dsh.profile.bundles`,
  )
  assert.ok(profile.dependencies?.[PACKAGE] !== undefined, `${PACKAGE} must be a profile dependency`)
  assert.ok(resolve(profileDir).length > 0)
})

console.log(`\n${passed} checks passed`)
