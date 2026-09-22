/**
 * Docs-parity test: README.md and README.zh-CN.md must stay structurally equal.
 *
 * The two files are hand-written translations of each other, so the failure mode
 * is drift: a section, a code block or a caveat added to one language and
 * forgotten in the other. Whether the prose says the same thing cannot be
 * machine-checked, but the *skeleton* can, and drift shows up there first:
 *
 *   1. the same heading levels, section for section;
 *   2. the same fenced code blocks, in the same order and languages;
 *   3. the same tables, with the same line counts;
 *   4. the same inline code spans — those are the technical terms, and a term
 *      belongs in both languages verbatim;
 *   5. a language switcher at the top of each file, pointing at the other.
 *
 *   node test/docs-parity.test.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(here, '..', name), 'utf8')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log('  ok  ' + label)
}

/** Reduce a README to the shape both languages must share. */
const structure = (text) => {
  const headings = []
  const fences = []
  const tables = []
  const inlineCode = []
  let fence = null
  let table = 0

  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    const tick = /^\s*```(\S*)\s*$/.exec(line)
    if (tick) {
      if (fence === null) fence = tick[1] || 'text'
      else {
        fences.push(fence)
        fence = null
      }
      continue
    }
    if (fence !== null) continue

    const heading = /^(#{1,6})\s/.exec(line)
    if (heading) headings.push(heading[1].length)

    if (/^\s*\|/.test(line)) table += 1
    else if (table) {
      tables.push(table)
      table = 0
    }

    for (const span of line.matchAll(/`([^`]+)`/g)) inlineCode.push(span[1])
  }

  if (table) tables.push(table)
  if (fence !== null) throw new Error('an unclosed code fence would swallow the rest of the file')
  return { headings, fences, tables, inlineCode }
}

console.log('dsh-work-done-bell readme parity')

const en = structure(read('README.md'))
const zh = structure(read('README.zh-CN.md'))

check('both readmes have the same heading skeleton', () => {
  assert.equal(en.headings[0], 1, 'each readme opens with an H1')
  assert.deepEqual(zh.headings, en.headings, 'heading levels must line up section for section')
})

check('both readmes have the same code blocks, in the same languages', () => {
  assert.deepEqual(zh.fences, en.fences, 'a code block added to one language must be added to the other')
})

check('both readmes have the same tables', () => {
  assert.deepEqual(zh.tables, en.tables, 'a table row added to one language must be added to the other')
})

check('both readmes carry the same inline technical terms', () => {
  const counts = (list) => list.reduce((m, term) => m.set(term, (m.get(term) ?? 0) + 1), new Map())
  const missing = (from, to) =>
    [...from]
      .filter(([term, n]) => (to.get(term) ?? 0) !== n)
      .map(([term, n]) => `${term} x${n} (other readme: x${to.get(term) ?? 0})`)

  const inEn = counts(en.inlineCode)
  const inZh = counts(zh.inlineCode)
  assert.deepEqual(
    { missingFromZh: missing(inEn, inZh), missingFromEn: missing(inZh, inEn) },
    { missingFromZh: [], missingFromEn: [] },
    'inline code spans are the technical terms; they must appear in both readmes',
  )
})

check('each readme links to the other at the top', () => {
  const top = (name) => read(name).split('\n').slice(0, 6).join('\n')
  assert.ok(top('README.md').includes('](README.zh-CN.md)'), 'README.md needs a link to the Chinese one')
  assert.ok(top('README.zh-CN.md').includes('](README.md)'), 'README.zh-CN.md needs a link to the English one')
})

console.log('\n' + passed + ' checks passed')
