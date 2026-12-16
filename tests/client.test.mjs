import test from 'node:test'
import assert from 'node:assert/strict'

async function loadClientPlugin() {
  let entry
  globalThis.window = { __ModuleLoader__: { load: (value) => { entry = value } } }
  await import(new URL('../src/client.js', import.meta.url).href)
  assert.notEqual(entry, undefined)
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: Symbol('Fragment'),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
  }
  const plugin = entry.factory((id) => {
    if (id === 'react') return react
    throw new Error(`unexpected module request: ${id}`)
  })
  return plugin
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node === 'object') {
    return [
      ...(Array.isArray(node.children) ? node.children.map(textOf) : [textOf(node.children)]),
      ...(node.type === 'div' || node.type === 'h2' ? [] : []),
    ].join(' ')
  }
  return ''
}

test('the browser half registers the Relay settings section', async () => {
  const plugin = await loadClientPlugin()
  assert.deepEqual(plugin.inject, ['slots', 'locale'])
  const registrations = []
  const injections = []
  let locale
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    locale: {
      register: (ns, dictionaries) => {
        locale = { ns, dictionaries }
        return () => {}
      },
      bind: (ns) => (key) => locale?.dictionaries?.en?.[key] ?? key,
    },
    slots: {
      inject: (name, callback) => {
        injections.push(name)
        callback()
      },
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.ok(injections.includes('settings.section'))
  assert.equal(registrations.length, 1)
  const { options, component } = registrations[0]
  assert.equal(options.name, 'settings.section')
  assert.equal(options.id, 'relay')
  assert.equal(options.label(), 'Relay')
  assert.equal(locale.ns, 'relay')
  assert.equal(typeof component, 'function')

  const t = (key, values) => {
    let text = locale.dictionaries.en[key] ?? key
    if (values !== undefined) text = text.replace(/\{(\w+)\}/g, (match, name) => values[name] === undefined ? match : String(values[name]))
    return text
  }
  const tree = component({ t })
  const text = textOf(tree)
  assert.match(text, /Session relay/)
  assert.match(text, /Loading relay/)
})
