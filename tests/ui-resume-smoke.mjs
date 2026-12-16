#!/usr/bin/env node
/**
 * Browser regression: a worker session resumed by the relay must stay visible in
 * the sidebar after the job reply. The worker is created in a real workspace,
 * the host is restarted so it is closed, the relay resumes it, and the page must
 * still show its session row in the sessions list.
 */
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { runRuntimeSync, runtime, spawnRuntime } from './runtime.mjs'

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRATCH = join(PROJECT, `.ui-resume-home-${runtime.id}`)
const WORKSPACE = join(SCRATCH, 'workspace')
const DATA_DIR = join(SCRATCH, 'data', 'dsh-relay')
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const RUN_ID = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
const TOKEN = `TOKEN-RESUME-${RUN_ID}`
const EVIDENCE = join(PROJECT, 'tests', 'evidence', `ui-resume-${runtime.id}-${RUN_ID}`)
const CREDENTIALS = process.env.RELAY_CREDENTIALS
if (CREDENTIALS === undefined || CREDENTIALS === '') throw new Error('Set RELAY_CREDENTIALS to run this suite.')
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

function boot(label) {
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
    child.on('exit', (code) => { clearTimeout(timer); rejectUrl(new Error(`host ${label} exited ${code}:\n${output.join('')}`)) })
  })
  return { child, output, url }
}

async function mintCookie(url) {
  const response = await fetch(url, { redirect: 'manual' })
  const setCookie = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie()[0] : response.headers.get('set-cookie')
  if (response.status !== 303 || setCookie === undefined) throw new Error(`token URL answered ${response.status}`)
  return setCookie.split(';')[0]
}

function makeApi(origin, cookie) {
  return async (method, path, body) => {
    const init = { method, headers: { accept: 'application/json', cookie } }
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const response = await fetch(`${origin}${path}`, init)
    const text = await response.text()
    let json
    try { json = text === '' ? undefined : JSON.parse(text) } catch { json = undefined }
    if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text}`)
    return json
  }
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
  mkdirSync(join(WORKSPACE, 'scratch'), { recursive: true })
  mkdirSync(DATA_DIR, { recursive: true })
  mkdirSync(EVIDENCE, { recursive: true })
  copyFileSync(CREDENTIALS, join(SCRATCH, '.credentials.yaml'))
  write(join(SCRATCH, 'profiles', 'probe', 'package.json'), JSON.stringify({
    name: 'dsh-profile-ui-resume',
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
    '    reasoningEffort: high',
    '- id: dsh-relay',
    '  config:',
    `    dataDir: ${DATA_DIR.replace(/\\/g, '/')}`,
    '',
  ].join('\n'))
  for (const [target, label] of [[PROJECT, 'install-relay.log'], [join(PROJECT, 'tests', 'driver'), 'install-driver.log']]) {
    const result = runRuntimeSync(['plugin', '--profile', 'probe', 'add', target], { env: env(), encoding: 'utf8', windowsHide: true })
    write(join(EVIDENCE, label), `${result.stdout ?? ''}${result.stderr ?? ''}`)
    if (result.status !== 0) throw new Error(`plugin install failed: ${result.stdout}${result.stderr}`)
  }

  let host = boot('1')
  let url = await host.url
  let cookie = await mintCookie(url)
  let origin = new URL(url).origin
  let api = makeApi(origin, cookie)
  const setupPrompt = 'You are TEST-RESUME-WORKER, a dummy test lane. Your only job is to obey the next owner message: write the requested token file in the scratch tree and reply with one line. Do not do anything else.'
  const worker = await api('POST', '/relay-test-driver/create', {
    name: 'TEST-RESUME-WORKER',
    prompt: setupPrompt,
    cwd: WORKSPACE.replace(/\\/g, '/'),
    workspace: 'TEST WORKSPACE',
  })
  const workerId = worker.sessionId
  await api('GET', '/plugins/dsh-relay/state')
  host.child.kill('SIGTERM')
  for (let i = 0; i < 100 && host.child.exitCode === null; i += 1) await delay(100)
  if (host.child.exitCode === null) host.child.kill('SIGKILL')
  await delay(600)

  host = boot('2')
  url = await host.url
  cookie = await mintCookie(url)
  origin = new URL(url).origin
  api = makeApi(origin, cookie)
  const coordinator = await api('POST', '/relay-test-driver/create', {
    name: 'TEST-RESUME-COORD',
    prompt: 'Do not call any tools. Reply with the single word READY.',
    cwd: WORKSPACE.replace(/\\/g, '/'),
    workspace: 'TEST WORKSPACE',
  })
  const createdProject = await api('POST', '/plugins/dsh-relay/action', { action: 'create-project', name: 'Resume' })
  const project = createdProject.projects.find((entry) => entry.name === 'Resume')
  await api('POST', '/plugins/dsh-relay/action', { action: 'set-coordinator', projectId: project.id, sessionId: coordinator.sessionId })
  await api('POST', '/plugins/dsh-relay/action', { action: 'add-worker', projectId: project.id, label: 'WORKER', sessionId: workerId })
  const workerBefore = await api('GET', `/relay-test-driver/session?sessionId=${encodeURIComponent(workerId)}`)

  let edge
  let cdp
  try {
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
    await delay(1500)

    const rowSelector = `[data-row-key="session:${workerId}"]`
    const readRow = () => evaluate(cdp, `(() => {
      const row = document.querySelector(${JSON.stringify(rowSelector)})
      const text = document.body.innerText
      return {
        rowPresent: row !== null,
        rowText: row?.innerText ?? '',
        pageHasWorkerTitle: text.includes('TEST-RESUME-WORKER'),
        pageHasWorkspace: text.includes('TEST WORKSPACE'),
        workspaceCollapsed: !text.includes('TEST-RESUME-WORKER'),
      }
    })()`)
    let before = await readRow()
    if (DUMP) {
      console.log(JSON.stringify({
        before,
        body: await evaluate(cdp, 'document.body.innerText.slice(0, 5000)'),
        rows: await evaluate(cdp, `JSON.stringify([...document.querySelectorAll('[data-row-key]')].map((n) => n.getAttribute('data-row-key')))`),
      }, null, 2))
      return
    }
    if (!before.rowPresent) {
      // A collapsed workspace can hide its session rows; click the workspace
      // header once and retry.
      await evaluate(cdp, `(() => {
        const header = [...document.querySelectorAll('button,[role="button"]')].find((candidate) => {
          const text = (candidate.innerText ?? '').trim()
          return text === 'TEST WORKSPACE' || text.startsWith('TEST WORKSPACE')
        })
        if (header !== undefined) header.click()
        return header !== undefined
      })()`)
      await delay(1000)
      before = await readRow()
    }

    const tokenFile = join(WORKSPACE, 'scratch', 'token-resume.txt')
    const send = await api('POST', '/relay-test-driver/tool', {
      sessionId: coordinator.sessionId,
      name: 'relay_send',
      arguments: {
        label: 'WORKER',
        message: `Write scratch/token-resume.txt containing exactly ${TOKEN}. Then reply with one line: ${TOKEN} done.`,
      },
    })
    let fileContent = null
    for (let i = 0; i < 600; i += 1) {
      if (existsSync(tokenFile)) {
        fileContent = readFileSync(tokenFile, 'utf8').replace(/^\uFEFF/, '')
        if (fileContent === TOKEN) break
      }
      await delay(250)
    }
    for (let i = 0; i < 40; i += 1) {
      const state = await api('GET', '/plugins/dsh-relay/state')
      const p = state.projects.find((entry) => entry.id === project.id)
      const job = p?.jobs?.find((entry) => entry.label === 'WORKER')
      if (job?.status === 'replied') break
      await delay(250)
    }
    await delay(2000)
    const after = await readRow()
    const workerAfter = await api('GET', `/relay-test-driver/session?sessionId=${encodeURIComponent(workerId)}`)
    const stateAfter = await api('GET', '/plugins/dsh-relay/state')
    const projectAfter = stateAfter.projects.find((entry) => entry.id === project.id)
    const job = projectAfter?.jobs?.find((entry) => entry.label === 'WORKER')
    const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    write(join(EVIDENCE, 'ui-resume-session-row.png'), Buffer.from(screenshot.data, 'base64'))
    const relayErrors = cdp.errors.filter((entry) => /dsh-relay|\brelay\b/i.test(entry))
    const ok = send?.ok === true
      && fileContent === TOKEN
      && job?.status === 'replied'
      && before.rowPresent === true
      && after.rowPresent === true
      && after.pageHasWorkerTitle === true
      && workerBefore.live === false
      && workerAfter.live === true
      && relayErrors.length === 0
    write(join(EVIDENCE, 'ui-resume-smoke.json'), JSON.stringify({
      ok,
      runtime: runtime.label,
      runtimeKey: runtime.key,
      runtimeLauncher: runtime.launcher,
      workerId,
      coordinatorId: coordinator.sessionId,
      workspaceId: worker.workspaceId,
      projectId: project.id,
      token: TOKEN,
      send,
      job,
      workerBeforeLive: workerBefore.live,
      workerAfterLive: workerAfter.live,
      before,
      after,
      relayErrors,
      consoleErrors: cdp.errors,
    }, null, 2))
    if (!ok) {
      throw new Error(`resume sidebar regression failed ${JSON.stringify({ send, fileContent, job, workerBeforeLive: workerBefore.live, workerAfterLive: workerAfter.live, before, after, relayErrors })}`)
    }
    console.log(`UI resume smoke PASS on ${runtime.label}: resumed worker row stayed in the sidebar after the reply (worker=${workerId}); evidence=${EVIDENCE}`)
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
        // Edge can hold its profile briefly after its process tree is killed.
      }
      await delay(300)
    }
  }
}

main().catch((error) => {
  console.error(`UI resume smoke failed: ${error?.message ?? error}`)
  try { if (existsSync(SCRATCH)) rmSync(SCRATCH, { recursive: true, force: true }) } catch {}
  process.exitCode = 1
})
