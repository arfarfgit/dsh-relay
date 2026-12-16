#!/usr/bin/env node
/**
 * Browser smoke test for the Settings -> Relay card.
 *
 * Uses a throwaway home with no model turns. It seeds a pending plan so the card's
 * Approve/Reject controls are present, opens the real Web page in Edge, navigates
 * to Settings -> Relay, and checks the rendered text. The scratch home is removed.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { runRuntimeSync, runtime, spawnRuntime } from './runtime.mjs'

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRATCH = join(PROJECT, `.ui-scratch-home-${runtime.id}`)
const DATA_DIR = join(SCRATCH, 'data', 'dsh-relay')
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const RUN_ID = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
const EVIDENCE = join(PROJECT, 'tests', 'evidence', `ui-${runtime.id}-${RUN_ID}`)
const DUMP = process.argv.includes('--dump')

function env() {
  const value = { ...process.env, DSH_HOME: SCRATCH, DSH_PERMISSION_MODE: 'danger-full-access' }
  delete value.DSH_PROFILE
  delete value.DSH_PROFILE_DIR
  return value
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

function boot() {
  const child = spawnRuntime(['--profile', 'probe', '--no-open', '--port', '0'], {
    env: env(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const output = []
  const url = new Promise((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => rejectUrl(new Error(`no URL:\n${output.join('')}`)), 180000)
    const on = (chunk) => {
      output.push(String(chunk))
      const match = /(http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s"']+)/.exec(String(chunk))
      if (match) { clearTimeout(timer); resolveUrl(match[1]) }
    }
    child.stdout.on('data', on)
    child.stderr.on('data', on)
    child.on('exit', (code) => { clearTimeout(timer); rejectUrl(new Error(`host exited ${code}:\n${output.join('')}`)) })
  })
  return { child, output, url }
}

function connectCdp(wsUrl) {
  const socket = new WebSocket(wsUrl)
  const pending = new Map()
  const listeners = new Map()
  const errors = []
  let nextId = 1
  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve)
    socket.addEventListener('error', (event) => reject(new Error(String(event.message ?? 'socket'))))
  })
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id === undefined) {
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params?.exceptionDetails?.text ?? 'exception')
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        errors.push((message.params.args ?? []).map((arg) => arg.value ?? arg.description ?? '').join(' '))
      }
      for (const listener of listeners.get(message.method) ?? []) listener(message.params)
      return
    }
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  })
  return {
    errors,
    async send(method, params = {}) {
      await ready
      const id = nextId++
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
      socket.send(JSON.stringify({ id, method, params }))
      return result
    },
    close() { socket.close() },
  }
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text)
  return result.result.value
}

async function startEdge(userDataDir) {
  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${userDataDir}`, '--window-size=1440,1000', '--remote-debugging-port=0', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true })
  const portFile = join(userDataDir, 'DevToolsActivePort')
  for (let i = 0; i < 150; i += 1) {
    if (existsSync(portFile)) {
      const [port] = readFileSync(portFile, 'utf8').split('\n')
      if (port) return { child, port: Number(port) }
    }
    await delay(200)
  }
  child.kill()
  throw new Error('Edge did not start')
}

async function main() {
  rmSync(SCRATCH, { recursive: true, force: true })
  mkdirSync(join(SCRATCH, 'profiles', 'probe'), { recursive: true })
  mkdirSync(DATA_DIR, { recursive: true })
  write(join(SCRATCH, 'profiles', 'probe', 'package.json'), JSON.stringify({
    name: 'dsh-profile-ui',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }, null, 2))
  write(join(SCRATCH, 'profiles', 'probe', 'cordis.yml'), '[]\n')
  write(join(SCRATCH, 'profiles', 'probe', 'cordis.patch.yml'), [
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-account',
    '    model: deepseek-flash',
    '- id: dsh-relay',
    '  config:',
    `    dataDir: ${DATA_DIR.replace(/\\/g, '/')}`,
    '',
  ].join('\n'))
  const install = runRuntimeSync(['plugin', '--profile', 'probe', 'add', PROJECT], { env: env(), encoding: 'utf8', windowsHide: true })
  if (install.status !== 0) throw new Error(install.stdout + install.stderr)
  write(join(DATA_DIR, 'relay.json'), JSON.stringify({
    version: 2,
    projects: [
      {
        id: 'project-ui-1',
        name: 'UI Project 1',
        coordinator: 'session-ui-coord-1',
        workers: [
          { label: 'UI-LANE-A', sessionId: 'session-ui-lane-a' },
        ],
        plan: {
          id: 'ui-plan-1',
          state: 'pending',
          steps: ['First UI step', 'Second UI step'],
          budget: { maxDispatches: 2, maxMinutes: 10, maxRelayTurns: 10 },
          startedAt: null,
          dispatches: 0,
          relayTurns: 0,
        },
        jobs: [],
        notices: [],
      },
      {
        id: 'project-ui-2',
        name: 'UI Project 2',
        coordinator: 'session-ui-coord-2',
        workers: [
          { label: 'UI-LANE-B', sessionId: 'session-ui-lane-b' },
        ],
        plan: {
          id: 'ui-plan-2',
          state: 'pending',
          steps: ['Other project step'],
          budget: { maxDispatches: 2, maxMinutes: 10, maxRelayTurns: 10 },
          startedAt: null,
          dispatches: 0,
          relayTurns: 0,
        },
        jobs: [],
        notices: [],
      },
    ],
  }, null, 2))

  const host = boot()
  let edge
  let cdp
  try {
    const url = await host.url
    const cookieResponse = await fetch(url, { redirect: 'manual' })
    const setCookie = typeof cookieResponse.headers.getSetCookie === 'function' ? cookieResponse.headers.getSetCookie()[0] : cookieResponse.headers.get('set-cookie')
    const cookie = setCookie.split(';')[0]
    const origin = new URL(url).origin
    const state = await fetch(`${origin}/plugins/dsh-relay/state`, { headers: { cookie } }).then((r) => r.json())
    if (state.projects?.length !== 2 || state.projects.some((project) => project.plan.state !== 'pending')) {
      throw new Error(`seeded projects did not load: ${JSON.stringify(state.projects?.map((project) => [project.name, project.plan.state]))}`)
    }

    const userDataDir = join(SCRATCH, 'edge-profile')
    edge = await startEdge(userDataDir)
    const target = await fetch(`http://127.0.0.1:${edge.port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' }).then((r) => r.json())
    cdp = connectCdp(target.webSocketDebuggerUrl)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await delay(6000)
    await evaluate(cdp, `(() => {
      const button = [...document.querySelectorAll('button')].find((candidate) => /^(continue|got it|ok|dismiss)$/i.test((candidate.textContent ?? '').trim()))
      if (button !== undefined) button.click()
      return true
    })()`)
    await delay(1200)
    await evaluate(cdp, `(() => {
      const button = [...document.querySelectorAll('button')].find((candidate) => candidate.getAttribute('aria-label') === 'Account menu')
      if (button !== undefined) button.click()
      return true
    })()`)
    await delay(1200)
    await evaluate(cdp, `(() => {
      const button = [...document.querySelectorAll('button')].find((candidate) => /^Settings\\b/.test((candidate.innerText ?? '').trim()))
      if (button !== undefined) button.click()
      return true
    })()`)
    await delay(1500)
    if (DUMP) {
      const dump = await evaluate(cdp, `JSON.stringify({
        title: document.title,
        buttons: [...document.querySelectorAll('button,[role="button"]')].map((n) => ({ text: (n.innerText ?? '').trim().slice(0, 80), aria: n.getAttribute('aria-label'), title: n.getAttribute('title') })).filter((x) => x.text || x.aria || x.title),
        text: document.body.innerText.slice(0, 4000),
      })`)
      console.log(dump)
      return
    }
    await evaluate(cdp, `(() => {
      const button = [...document.querySelectorAll('button')].find((candidate) => (candidate.innerText ?? '').trim() === 'Relay')
      if (button !== undefined) button.click()
      return true
    })()`)
    await delay(2000)
    const readState = async () => fetch(`${origin}/plugins/dsh-relay/state`, { headers: { cookie } }).then((r) => r.json())
    const text = await evaluate(cdp, 'document.body.innerText')
    const buttons = await evaluate(cdp, `[...document.querySelectorAll('button')].map((b) => (b.innerText ?? '').trim()).filter(Boolean)`)
    const required = ['Session relay', 'Projects', 'UI Project 1', 'UI Project 2', 'UI-LANE-A', 'First UI step', 'Second UI step', 'Approve', 'Reject']
    const missing = required.filter((entry) => !text.includes(entry))
    const buttonMissing = ['Approve', 'Reject'].filter((entry) => !buttons.includes(entry))
    const stateBefore = await readState()
    const p1Before = stateBefore.projects.find((project) => project.id === 'project-ui-1')
    const p2Before = stateBefore.projects.find((project) => project.id === 'project-ui-2')
    const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    mkdirSync(EVIDENCE, { recursive: true })
    write(join(EVIDENCE, 'ui-settings-relay.png'), Buffer.from(screenshot.data, 'base64'))

    const rejectedClick = await evaluate(cdp, `(() => {
      const button = [...document.querySelectorAll('button')].find((candidate) => (candidate.innerText ?? '').trim() === 'Reject')
      if (button === undefined) return false
      button.click()
      return true
    })()`)
    if (!rejectedClick) throw new Error('the Reject button was not clickable')
    await delay(2000)
    const stateAfterReject = await readState()
    const p1After = stateAfterReject.projects.find((project) => project.id === 'project-ui-1')
    const p2After = stateAfterReject.projects.find((project) => project.id === 'project-ui-2')

    await evaluate(cdp, `(() => {
      const row = document.querySelector('[data-relay-project="project-ui-2"]')
      if (row === null) return false
      row.click()
      return true
    })()`)
    await delay(1500)
    const textP2 = await evaluate(cdp, 'document.body.innerText')
    const buttonsP2 = await evaluate(cdp, `[...document.querySelectorAll('button')].map((b) => (b.innerText ?? '').trim()).filter(Boolean)`)
    const requiredP2 = ['UI Project 2', 'UI-LANE-B', 'Other project step', 'Approve', 'Reject']
    const missingP2 = requiredP2.filter((entry) => !textP2.includes(entry))
    const buttonMissingP2 = ['Approve', 'Reject'].filter((entry) => !buttonsP2.includes(entry))
    const screenshotP2 = await cdp.send('Page.captureScreenshot', { format: 'png' })
    write(join(EVIDENCE, 'ui-settings-relay-p2.png'), Buffer.from(screenshotP2.data, 'base64'))

    const setInput = (placeholder, value) => evaluate(cdp, `(() => {
      const input = [...document.querySelectorAll('input')].find((element) => element.getAttribute('placeholder') === ${JSON.stringify(placeholder)})
      if (input === undefined) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    const clickWorkerAdd = () => evaluate(cdp, `(() => {
      const section = document.querySelector('[data-relay-worker-section]')
      if (section === null) return false
      const button = [...section.querySelectorAll('button')].find((candidate) => (candidate.innerText ?? '').trim() === 'Add')
      if (button === undefined || button.disabled) return false
      button.click()
      return true
    })()`)
    const readWorkerForm = () => evaluate(cdp, `(() => {
      const section = document.querySelector('[data-relay-worker-section]')
      const label = [...document.querySelectorAll('input')].find((element) => element.getAttribute('placeholder') === 'Label (for example SITE)')
      const session = [...document.querySelectorAll('input')].find((element) => element.getAttribute('placeholder') === 'Paste a session id')
      const error = document.querySelector('[data-relay-worker-error]')
      return {
        text: section?.innerText ?? '',
        labelValue: label?.value ?? '',
        sessionValue: session?.value ?? '',
        labelFocused: document.activeElement === label,
        errorText: error?.innerText ?? '',
        errorInSection: section !== null && error !== null && section.contains(error),
        errorVisible: error !== null,
      }
    })()`)

    // Install a delayed state poll. While that poll is in flight, add two
    // workers. The delayed response carries the old roster; the fixed card must
    // discard it rather than hide the newly added rows.
    await evaluate(cdp, `(() => {
      if (window.__relayTest?.installed === true) return true
      const original = window.fetch.bind(window)
      window.__relayTest = { installed: true, inFlight: 0, delayed: 0 }
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url ?? ''
        const method = (init?.method ?? 'GET').toUpperCase()
        if (url.includes('/plugins/dsh-relay/state') && method === 'GET') {
          window.__relayTest.inFlight += 1
          try {
            const response = await original(input, init)
            const body = await response.text()
            await new Promise((resolve) => setTimeout(resolve, 1500))
            window.__relayTest.delayed += 1
            return new Response(body, { status: response.status, headers: response.headers })
          } finally {
            window.__relayTest.inFlight -= 1
          }
        }
        return original(input, init)
      }
      return true
    })()`)
    let sawPoll = false
    for (let i = 0; i < 80; i += 1) {
      const inFlight = await evaluate(cdp, 'window.__relayTest?.inFlight ?? 0')
      if (inFlight > 0) {
        sawPoll = true
        break
      }
      await delay(100)
    }

    await setInput('Label (for example SITE)', 'UI-NEW-A')
    await setInput('Paste a session id', 'session-ui-new-a')
    await delay(150)
    const firstAddClicked = await clickWorkerAdd()
    await delay(700)
    const firstAdd = await readWorkerForm()
    await setInput('Label (for example SITE)', 'UI-NEW-B')
    await setInput('Paste a session id', 'session-ui-new-b')
    await delay(150)
    const secondAddClicked = await clickWorkerAdd()
    await delay(700)
    const secondAdd = await readWorkerForm()
    let stalePoll = { inFlight: -1, delayed: -1 }
    for (let i = 0; i < 60; i += 1) {
      stalePoll = await evaluate(cdp, '({ inFlight: window.__relayTest?.inFlight ?? -1, delayed: window.__relayTest?.delayed ?? -1 })')
      if (stalePoll.delayed >= 1 && stalePoll.inFlight === 0) break
      await delay(100)
    }
    await delay(300)
    const afterStalePoll = await readWorkerForm()
    const stateAfterWorkers = await readState()
    const workersAfter = stateAfterWorkers.projects.find((project) => project.id === 'project-ui-2')?.workers ?? []
    await evaluate(cdp, `(() => {
      const section = document.querySelector('[data-relay-worker-section]')
      if (section !== null) section.scrollIntoView({ block: 'center' })
      return section !== null
    })()`)
    await delay(400)
    const screenshotWorkers = await cdp.send('Page.captureScreenshot', { format: 'png' })
    write(join(EVIDENCE, 'ui-settings-relay-workers.png'), Buffer.from(screenshotWorkers.data, 'base64'))

    // A duplicate label must show beside the worker form and keep the values.
    await setInput('Label (for example SITE)', 'UI-NEW-A')
    await setInput('Paste a session id', 'session-ui-dup')
    await delay(150)
    const duplicateClicked = await clickWorkerAdd()
    await delay(900)
    const duplicateError = await readWorkerForm()
    await evaluate(cdp, `(() => {
      const section = document.querySelector('[data-relay-worker-section]')
      if (section !== null) section.scrollIntoView({ block: 'center' })
      return section !== null
    })()`)
    await delay(400)
    const screenshotError = await cdp.send('Page.captureScreenshot', { format: 'png' })
    write(join(EVIDENCE, 'ui-settings-relay-worker-error.png'), Buffer.from(screenshotError.data, 'base64'))

    const relayErrors = cdp.errors.filter((entry) => /dsh-relay|\brelay\b/i.test(entry))
    const ok = missing.length === 0 && buttonMissing.length === 0 && missingP2.length === 0 && buttonMissingP2.length === 0
      && p1Before?.plan?.state === 'pending' && p2Before?.plan?.state === 'pending'
      && p1After?.plan?.state === 'inactive' && p1After?.plan?.reason === 'rejected'
      && p2After?.plan?.state === 'pending'
      && sawPoll && firstAddClicked && secondAddClicked
      && firstAdd.text.includes('UI-NEW-A') && firstAdd.labelValue === '' && firstAdd.sessionValue === '' && firstAdd.labelFocused
      && secondAdd.text.includes('UI-NEW-A') && secondAdd.text.includes('UI-NEW-B') && secondAdd.labelValue === '' && secondAdd.sessionValue === '' && secondAdd.labelFocused
      && stalePoll.delayed >= 1 && stalePoll.inFlight === 0
      && afterStalePoll.text.includes('UI-NEW-A') && afterStalePoll.text.includes('UI-NEW-B')
      && workersAfter.some((worker) => worker.label === 'UI-NEW-A' && worker.sessionId === 'session-ui-new-a')
      && workersAfter.some((worker) => worker.label === 'UI-NEW-B' && worker.sessionId === 'session-ui-new-b')
      && duplicateClicked && duplicateError.errorVisible && duplicateError.errorInSection
      && duplicateError.errorText.includes('already exists in project')
      && duplicateError.labelValue === 'UI-NEW-A' && duplicateError.sessionValue === 'session-ui-dup'
      && relayErrors.length === 0
    write(join(EVIDENCE, 'ui-smoke.json'), JSON.stringify({
      ok,
      runtime: runtime.label,
      runtimeKey: runtime.key,
      runtimeLauncher: runtime.launcher,
      required,
      missing,
      buttons,
      buttonMissing,
      requiredP2,
      missingP2,
      buttonsP2,
      buttonMissingP2,
      plans: {
        before: { p1: p1Before?.plan?.state, p2: p2Before?.plan?.state },
        afterReject: { p1: p1After?.plan?.state, p1Reason: p1After?.plan?.reason, p2: p2After?.plan?.state },
      },
      workers: {
        sawPoll,
        firstAddClicked,
        secondAddClicked,
        firstAdd,
        secondAdd,
        stalePoll,
        afterStalePoll,
        hostWorkers: workersAfter,
        duplicateClicked,
        duplicateError,
      },
      relayErrors,
      consoleErrors: cdp.errors,
      textInitial: text.slice(0, 5000),
      textP2: textP2.slice(0, 5000),
    }, null, 2))
    if (!ok) {
      throw new Error(`Relay settings card check failed ${JSON.stringify({ missing, buttonMissing, missingP2, buttonMissingP2, plans: { p1Before: p1Before?.plan, p2Before: p2Before?.plan, p1After: p1After?.plan, p2After: p2After?.plan }, sawPoll, firstAdd, secondAdd, stalePoll, afterStalePoll, workersAfter, duplicateError, relayErrors })}`)
    }
    console.log(`UI smoke PASS on ${runtime.label}: Settings -> Relay shows both projects; Reject on UI Project 1 changed only that plan; two worker adds rendered immediately through a delayed stale poll; duplicate error appeared beside the worker form. Evidence: ${EVIDENCE}`)
  } finally {
    try { cdp?.close() } catch {}
    try { if (edge?.child?.pid !== undefined) spawnSync('taskkill', ['/PID', String(edge.child.pid), '/T', '/F'], { windowsHide: true }) } catch {}
    try { host.child.kill('SIGKILL') } catch {}
    await delay(1000)
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        if (existsSync(SCRATCH)) rmSync(SCRATCH, { recursive: true, force: true })
        if (!existsSync(SCRATCH)) break
      } catch {
        // Edge can hold its profile for a moment after the process tree is killed.
      }
      await delay(300)
    }
  }
}

main().catch((error) => {
  console.error(`UI smoke failed: ${error?.message ?? error}`)
  try { rmSync(SCRATCH, { recursive: true, force: true }) } catch {}
  process.exitCode = 1
})

