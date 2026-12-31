/**
 * Icon contract: the manifest exposes the plugin logo, and the SVG stays a
 * self-contained vector that Plugin Manager can decode at row size. The mark
 * is the official DeepSeek whale path from DSH's favicon, recolored to brand
 * blue, with a vector bell-emoji badge at the lower right.
 *
 *   node test/icon.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log('  ok  ' + label)
}

const declared = typeof manifest.icon === 'string' ? manifest.icon : manifest.exports?.['./icon']
const iconPath = resolve(root, typeof declared === 'string' ? declared : '')
const source = typeof declared === 'string' && existsSync(iconPath) ? readFileSync(iconPath, 'utf8') : ''
const bytes = typeof declared === 'string' && existsSync(iconPath) ? statSync(iconPath).size : 0

console.log('dsh-work-done-bell icon')

check('the manifest declares the icon and ships it in the package', () => {
  assert.equal(typeof declared, 'string', 'package.json must expose an icon path')
  assert.ok(!/^(?:[a-z]+:|\/|[A-Za-z]:)/i.test(declared), 'the icon path must stay package-relative')
  assert.ok(!declared.split('/').includes('..'), 'the icon path must stay inside the package')
  assert.ok(
    typeof manifest.exports?.['./icon'] === 'string' &&
      manifest.exports['./icon'].replace(/^\.\//, '') === declared.replace(/^\.\//, ''),
    'the ./icon export must name the same file',
  )
  assert.ok(existsSync(iconPath), 'the declared icon file must exist')
  assert.ok(Array.isArray(manifest.files) && manifest.files.includes(declared), 'files must include the icon')
})

check('the icon is a small 36-unit square SVG', () => {
  assert.ok(bytes > 0, 'the icon file must not be empty')
  assert.ok(bytes <= 256 * 1024, 'Plugin Manager limits icons to 256 KiB')
  assert.match(source, /<svg\b[^>]*\swidth="36"[^>]*\sheight="36"[^>]*\sviewBox="0 0 36 36"/)
})

check('the icon is self-contained vector geometry', () => {
  assert.ok(!/<(?:script|style|image|text|foreignObject|iframe|object|embed|animate|animateTransform|set)\b/i.test(source))
  assert.ok(!/\son[a-z]+\s*=/i.test(source), 'icons must not carry event handlers')
  assert.ok(!/<rect\b/i.test(source), 'the icon must not draw a tile or background')
  assert.ok(!/(?:href|src)\s*=\s*["']\s*(?:https?:|data:)/i.test(source), 'icons must not pull in external or embedded assets')
  assert.ok(!/url\(\s*["']?\s*https?:/i.test(source), 'icons must not reference remote resources')
  assert.ok(!/@import\b|@keyframes\b/i.test(source), 'icons must not import or animate')
})

check('the icon carries the DeepSeek whale mark and the bell-emoji badge', () => {
  assert.ok(source.includes('M48.8354 10.0479C48.3232'), 'the official DeepSeek whale path must be preserved')
  assert.ok(source.includes('fill="#4D6BFE"'), 'the whale must use DeepSeek brand blue')
  assert.ok(source.includes('fill="#FFC83D"'), 'the bell must be drawn in emoji gold')
  assert.ok(source.includes('fill="#FFF8E1"'), 'the bell badge must keep its warm disc')
  assert.ok(source.includes('stroke="#5B3A00"'), 'the bell needs its dark emoji outline')
})

console.log('\n' + passed + ' checks passed')
