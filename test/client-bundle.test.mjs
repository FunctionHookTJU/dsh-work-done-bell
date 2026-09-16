/**
 * Client-bundle test: evaluate client/client.js under a simulated boot loader.
 *
 * The browser half cannot run in Node (there is no React here and no DOM), but
 * its *contract* can still be checked, and that contract is what the boot graph
 * depends on:
 *
 *   1. the file is a single `window.__ModuleLoader__.load({ id, factory })`
 *      registration, and nothing else runs at load time;
 *   2. the id is the package name, which is how the boot graph addresses it;
 *   3. the factory returns `{ apply, inject }`;
 *   4. `apply(ctx)` registers into `shell.overlay` under an id of its own;
 *   5. the component builds a tree without throwing.
 *
 * `useEffect` is left as a no-op on purpose, so no polling or fetch happens.
 *
 *   node test/client-bundle.test.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bundlePath = join(here, '..', 'client', 'client.js')
const source = readFileSync(bundlePath, 'utf8')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log('  ok  ' + label)
}

/** The loader envelope: record what a bundle registers instead of executing it. */
const registered = new Map()
const fakeWindow = {
  __ModuleLoader__: {
    load(record) {
      registered.set(record.id, record.factory)
    },
  },
}

/** Just enough React to build a tree without a reconciler. */
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity) }
  },
  useState(initial) {
    return [initial, () => {}]
  },
  useEffect() {},
  useRef(initial) {
    return { current: initial }
  },
}

/** Collect the text content of a fake element tree. */
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.children)
}

console.log('dsh-work-done-bell client bundle')

// Evaluate the bundle with only `window` in scope, exactly as the loader does.
// eslint-disable-next-line no-new-func
new Function('window', source)(fakeWindow)

check('the file registers exactly one module under the package name', () => {
  assert.equal(registered.size, 1, 'a bundle must register one module')
  assert.ok(registered.has('dsh-work-done-bell'), 'the id must be the package name')
})

const factory = registered.get('dsh-work-done-bell')

check('the factory requires only react and exports apply/inject', () => {
  const required = []
  const exports_ = factory((name) => {
    required.push(name)
    if (name === 'react') return fakeReact
    throw new Error('unexpected require: ' + name)
  })
  assert.deepEqual(required, ['react'], 'react must be the only runtime import')
  assert.equal(typeof exports_.apply, 'function')
  assert.deepEqual(exports_.inject, ['slots'])
})

const exports_ = factory(() => fakeReact)

check('apply inserts a stylesheet and fills shell.overlay with its own id', () => {
  const inserted = []
  const registrations = []
  const doc = {
    createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
    head: { appendChild: (tag) => inserted.push(tag) },
  }
  globalThis.document = doc

  const ctx = {
    effect(fn) {
      const disposer = fn()
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
    slots: {
      inject(key, callback) {
        assert.equal(key, 'shell.overlay')
        return callback()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }

  exports_.apply(ctx)
  assert.equal(inserted.length, 1, 'the bundle owns one stylesheet')
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].options.name, 'shell.overlay')
  assert.equal(registrations[0].options.id, 'work-done-bell', 'a fresh id is additive, never a replacement')
  assert.equal(typeof registrations[0].component, 'function')
})

check('the component builds the switch without throwing', () => {
  const captured = []
  const ctx = {
    effect: () => () => {},
    slots: {
      inject: (_key, callback) => callback(),
      register: (_options, component) => {
        captured.push(component)
        return () => {}
      },
    },
  }
  exports_.apply(ctx)

  const tree = captured[0]({})
  const text = textOf(tree)
  assert.ok(text.includes('完成提示已开'), 'the switch must render its on-state label, got: ' + text)
})
