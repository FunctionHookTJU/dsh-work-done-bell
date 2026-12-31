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
 *   4. `apply(ctx)` registers into `shell.overlay` and `plugins.bundle.settings`
 *      under ids of its own;
 *   5. both components build a tree without throwing.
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
  navigator: {
    platform: 'Win32',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  },
  __ModuleLoader__: {
    load(record) {
      registered.set(record.id, record.factory)
    },
  },
}

/** Just enough React to build a tree without a reconciler. */
const stateOverrides = []
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity) }
  },
  useState(initial) {
    if (stateOverrides.length > 0) return [stateOverrides.shift(), () => {}]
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

/** Find a node by its className in a fake element tree. */
const findByClass = (node, className) => {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByClass(child, className)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (node.props && node.props.className === className) return node
  return findByClass(node.children, className)
}

/** Find a node by its aria-label in a fake element tree. */
const findByAriaLabel = (node, label) => {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByAriaLabel(child, label)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (node.props && node.props['aria-label'] === label) return node
  return findByAriaLabel(node.children, label)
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
  assert.deepEqual(exports_.inject, ['slots', 'uiWorkspace'])
})

const exports_ = factory(() => fakeReact)

check('apply inserts a stylesheet and registers the overlay and settings entries', () => {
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
  assert.equal(registrations.length, 2)
  const overlay = registrations.find((registration) => registration.options.name === 'shell.overlay')
  const settings = registrations.find((registration) => registration.options.name === 'plugins.bundle.settings')
  assert.ok(overlay, 'the overlay entry must register')
  assert.ok(settings, 'the settings entry must register')
  assert.equal(overlay.options.id, 'work-done-bell', 'a fresh id is additive, never a replacement')
  assert.equal(settings.options.id, 'work-done-bell-volume')
  assert.equal(typeof overlay.component, 'function')
  assert.equal(typeof settings.component, 'function')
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

check('a completion toast shows the workspace and session names, falling back to the short id', () => {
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
  const overlay = captured[0]

  try {
    stateOverrides.push(true, [
      {
        rev: 1,
        sessionId: 'session-1234567890',
        kind: 'ok',
        workspaceTitle: 'dsh-work-done-bell',
        sessionTitle: '修复完成提醒名称',
      },
    ])
    const named = textOf(overlay({}))
    assert.ok(named.includes('dsh-work-done-bell · 修复完成提醒名称'), 'toast must show workspace + session, got: ' + named)
    assert.ok(!named.includes('…'), 'the session id fallback must not appear when names are present, got: ' + named)

    stateOverrides.push(true, [
      { rev: 2, sessionId: 'session-1234567890', kind: 'ok', workspaceTitle: '', sessionTitle: '' },
    ])
    const fallback = textOf(overlay({}))
    assert.ok(fallback.includes('…'), 'the short session id remains the last-resort fallback, got: ' + fallback)
  } finally {
    stateOverrides.length = 0
  }
})

check('clicking an in-page toast opens its session and dismisses the toast', () => {
  const opened = []
  const captured = []
  const ctx = {
    effect: () => () => {},
    uiWorkspace: { openSession: (sessionId) => opened.push(sessionId) },
    slots: {
      inject: (_key, callback) => callback(),
      register: (_options, component) => {
        captured.push(component)
        return () => {}
      },
    },
  }
  exports_.apply(ctx)
  const overlay = captured[0]

  try {
    stateOverrides.push(true, [
      {
        rev: 3,
        sessionId: 'session-click-123456',
        kind: 'ok',
        workspaceTitle: 'dsh-work-done-bell',
        sessionTitle: '点击打开会话',
      },
    ])
    const tree = overlay({})
    const toast = findByClass(tree, 'dsh-wdb-toast')
    assert.ok(toast, 'the in-page toast must render as a clickable element')
    assert.equal(toast.type, 'button')
    assert.equal(typeof toast.props.onClick, 'function')
    assert.equal(toast.props.title, '点击打开对应会话')
    toast.props.onClick()
    assert.deepEqual(opened, ['session-click-123456'], 'the click must open that session')
  } finally {
    stateOverrides.length = 0
  }
})

check('the settings entry renders the volume control only for this bundle', () => {
  const captured = []
  const ctx = {
    effect: () => () => {},
    slots: {
      inject: (_key, callback) => callback(),
      register: (options, component) => {
        captured.push({ options, component })
        return () => {}
      },
    },
  }
  exports_.apply(ctx)
  const entry = captured.find((item) => item.options.name === 'plugins.bundle.settings')
  assert.ok(entry)

  assert.equal(entry.component({ subject: { kind: 'bundle', pkg: { name: 'another-plugin' } } }), null)
  assert.equal(entry.component({ subject: { kind: 'row', pkg: { name: 'dsh-work-done-bell' } } }), null)

  const tree = entry.component({ subject: { kind: 'bundle', pkg: { name: 'dsh-work-done-bell' } } })
  // VolumeSettings returns `<VolumeControl />`; this fake React does not
  // reconcile function components, so evaluate that one level explicitly.
  const controlTree = typeof tree.type === 'function' ? tree.type(tree.props) : tree
  const text = textOf(controlTree)
  assert.ok(text.includes('完成提示音音量'), 'the volume control must render its title, got: ' + text)
  assert.ok(text.includes('系统默认音效'), 'the default badge must name the system cue, got: ' + text)
  assert.ok(text.includes('.mp3 / .wav'), 'the custom path field must explain accepted files, got: ' + text)
  assert.ok(text.includes('Windows 系统通知'), 'the settings must offer the Windows notification toggle, got: ' + text)
  assert.ok(text.includes('已开启'), 'the Windows notification toggle must default on, got: ' + text)
  assert.ok(text.includes('试听'), 'the volume control must offer a preview button, got: ' + text)
  assert.ok(text.includes('100%'), 'the slider must show its current value, got: ' + text)
})

check('the Windows notification toggle reports unavailable on another platform', () => {
  const originalNavigator = fakeWindow.navigator
  const captured = []
  const ctx = {
    effect: () => () => {},
    slots: {
      inject: (_key, callback) => callback(),
      register: (options, component) => {
        captured.push({ options, component })
        return () => {}
      },
    },
  }
  exports_.apply(ctx)
  const entry = captured.find((item) => item.options.name === 'plugins.bundle.settings')
  try {
    fakeWindow.navigator = { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' }
    const tree = entry.component({ subject: { kind: 'bundle', pkg: { name: 'dsh-work-done-bell' } } })
    const controlTree = typeof tree.type === 'function' ? tree.type(tree.props) : tree
    const text = textOf(controlTree)
    assert.ok(text.includes('仅 Windows 可用'), 'a non-Windows client must keep the in-page toast, got: ' + text)
    assert.ok(text.includes('当前系统继续使用 DSH 内右下角提示'), 'the fallback must be explained, got: ' + text)
  } finally {
    fakeWindow.navigator = originalNavigator
  }
})

check('the settings offer optional foreground muting, off by default', () => {
  const captured = []
  const ctx = {
    effect: () => () => {},
    slots: {
      inject: (_key, callback) => callback(),
      register: (options, component) => {
        captured.push({ options, component })
        return () => {}
      },
    },
  }
  exports_.apply(ctx)
  const entry = captured.find((item) => item.options.name === 'plugins.bundle.settings')
  const tree = entry.component({ subject: { kind: 'bundle', pkg: { name: 'dsh-work-done-bell' } } })
  const controlTree = typeof tree.type === 'function' ? tree.type(tree.props) : tree
  const text = textOf(controlTree)
  assert.ok(text.includes('DSH 在前台时不播放提示音'), 'the setting must name the foreground rule, got: ' + text)
  assert.ok(text.includes('默认关闭，保持播放'), 'the setting must explain that playback is the default, got: ' + text)
  const toggle = findByAriaLabel(controlTree, 'DSH 在前台时不播放提示音')
  assert.ok(toggle, 'the foreground-mute checkbox must render')
  assert.equal(toggle.type, 'input')
  assert.equal(toggle.props.type, 'checkbox')
  assert.equal(toggle.props.checked, false, 'foreground muting must default off')
  assert.ok(text.includes('照常播放'), 'the off state must read as normal playback, got: ' + text)
})

check('the settings show the foreground-mute state when it is enabled', () => {
  const captured = []
  const ctx = {
    effect: () => () => {},
    slots: {
      inject: (_key, callback) => callback(),
      register: (options, component) => {
        captured.push({ options, component })
        return () => {}
      },
    },
  }
  exports_.apply(ctx)
  const entry = captured.find((item) => item.options.name === 'plugins.bundle.settings')
  try {
    // useState order: volume, soundPath, ready, status, message, previewing,
    // savingPath, windowsOn, windowsBusy, muteForegroundOn, muteForegroundBusy.
    stateOverrides.push(100, '', true, '', '', false, false, true, false, true, false)
    const tree = entry.component({ subject: { kind: 'bundle', pkg: { name: 'dsh-work-done-bell' } } })
    const controlTree = typeof tree.type === 'function' ? tree.type(tree.props) : tree
    const toggle = findByAriaLabel(controlTree, 'DSH 在前台时不播放提示音')
    assert.equal(toggle.props.checked, true)
    assert.ok(textOf(controlTree).includes('前台静音'), 'the on state must read as foreground mute')
  } finally {
    stateOverrides.length = 0
  }
})

check('the state poll reports this tab, its focus state, and ordered heartbeats', () => {
  assert.match(source, /&client=/, 'the poll must identify the reporting tab')
  assert.match(source, /&foreground=/, 'the poll must send the current focus state')
  assert.match(source, /&seq=/, 'heartbeats must carry a sequence number')
  assert.match(source, /document\.hasFocus\(\)/, 'foreground must require actual window focus')
  assert.match(source, /addEventListener\('visibilitychange', refreshPresence\)/)
  assert.match(source, /targetWindow\.addEventListener\(name, refreshPresence\)/)
  assert.match(source, /let tickSeq = Date\.now\(\) \* 1000/)
})

check('the settings control shows a custom cue and enables its volume when a path is set', () => {
  const captured = []
  const ctx = {
    effect: () => () => {},
    slots: {
      inject: (_key, callback) => callback(),
      register: (options, component) => {
        captured.push({ options, component })
        return () => {}
      },
    },
  }
  exports_.apply(ctx)
  const entry = captured.find((item) => item.options.name === 'plugins.bundle.settings')
  try {
    // useState order in VolumeControl: volume, soundPath, ready, status,
    // message, previewing, savingPath.
    stateOverrides.push(35, 'G:\\Music\\done.mp3', true, '', '', false, false)
    const tree = entry.component({ subject: { kind: 'bundle', pkg: { name: 'dsh-work-done-bell' } } })
    const controlTree = typeof tree.type === 'function' ? tree.type(tree.props) : tree
    const text = textOf(controlTree)
    assert.ok(text.includes('自定义铃声'), 'a configured path must show the custom badge, got: ' + text)
    const pathInput = findByClass(controlTree, 'dsh-wdb-sound-path')
    assert.ok(pathInput, 'the custom path field must render')
    assert.equal(pathInput.props.value, 'G:\\Music\\done.mp3', 'the configured path must populate the field')
    const slider = findByClass(controlTree, 'dsh-wdb-volume')
    assert.equal(slider.props.disabled, false, 'the volume slider must be enabled for a custom cue')
    assert.ok(text.includes('35%'), 'the control must show the custom volume, got: ' + text)
    assert.ok(text.includes('仅对自定义铃声生效'), 'the hint must explain the volume applies to custom cues, got: ' + text)
  } finally {
    stateOverrides.length = 0
  }
})
