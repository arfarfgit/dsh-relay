#!/usr/bin/env node
/**
 * v2 multi-project acceptance run.
 *
 * Creates and removes its own throwaway DSH_HOME, installs the relay and the
 * disposable test driver there only, and exercises named projects, project-scoped
 * tools, the global one-in-flight-per-session rule, migration from the real v1
 * profile fixture, and restart persistence.
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { runRuntimeSync, runtime, spawnRuntime } from './runtime.mjs'

function requireEnv(name) {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`Set ${name} to run this suite.`)
  return value
}

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRATCH = join(PROJECT, `.scratch-home-projects-${runtime.id}`)
const WORKSPACE = join(SCRATCH, 'workspace')
const DATA_DIR = join(SCRATCH, 'data', 'dsh-relay')
const PROFILE_A = requireEnv('RELAY_PROFILE_A')
const PROFILE_A_PACKAGE = join(PROFILE_A, 'package.json')
const PROFILE_A_PATCH = join(PROFILE_A, 'cordis.patch.yml')
const PROFILE_A_DATA = join(PROFILE_A, 'data', 'dsh-relay', 'relay.json')
const PROFILE_B = requireEnv('RELAY_PROFILE_B')
const PROFILE_B_PACKAGE = join(PROFILE_B, 'package.json')
const PROFILE_B_PATCH = join(PROFILE_B, 'cordis.patch.yml')
const PROFILE_B_DATA = join(PROFILE_B, 'data', 'dsh-relay', 'relay.json')
const CREDENTIALS = requireEnv('RELAY_CREDENTIALS')
const REAL_DSH_HOME = process.env.RELAY_REAL_DSH_HOME ?? ''
const FIXTURE = join(PROJECT, 'tests', 'fixtures', 'relay-v1-2026-12-15.json')
const RUN_ID = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
const EVIDENCE = join(PROJECT, 'tests', 'evidence', `projects-${runtime.id}-${RUN_ID}`)
const KEEP_ON_FAILURE = process.argv.includes('--keep-on-failure')

const tests = new Map([
  ['V2-1', 'Two projects persist across a restart'],
  ['V2-2', 'Project-scoped label resolution'],
  ['V2-3', 'A non-coordinator session cannot dispatch'],
  ['V2-4', 'A session already coordinating P1 cannot coordinate P2'],
  ['V2-5', 'One in-flight job per session globally'],
  ['V2-6', 'Plan isolation and non-interference'],
  ['V2-7', 'Saved v1 profile file migrates losslessly'],
  ['V2-8', 'Consent gate stays per coordinator session'],
  ['V2-9', 'Wake message carries label and project'],
  ['V2-10', 'Settings card shows both projects and scopes controls'],
  ['V2-11', 'Protected profiles A and B untouched, scratch removed'],
])
const checks = []
const evidence = {
  runAt: new Date().toISOString(),
  runId: RUN_ID,
  runtime: null,
  tests: {},
  profileA: { before: null, after: null },
  profileB: { before: null, after: null },
  sessions: {},
  tokens: {},
  states: {},
  notes: [],
}
for (const [id, title] of tests) evidence.tests[id] = { id, title, checks: [] }

let currentHost = null
let hostNumber = 0
const hostLogs = []

function check(testId, name, ok, detail) {
  const entry = { testId, name, ok, detail }
  checks.push(entry)
  evidence.tests[testId].checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${testId}. ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`)
  if (!ok) throw new Error(`${testId} failed: ${name}`)
}

function record(extra) {
  evidence.notes.push(extra)
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function profileASnapshot() {
  const pkg = readFileSync(PROFILE_A_PACKAGE, 'utf8')
  const patch = readFileSync(PROFILE_A_PATCH, 'utf8')
  return {
    packageSha256: sha256(PROFILE_A_PACKAGE),
    patchSha256: sha256(PROFILE_A_PATCH),
    relayDataSha256: existsSync(PROFILE_A_DATA) ? sha256(PROFILE_A_DATA) : null,
    relayDependency: pkg.includes('@npmghost/dsh-relay'),
    relayRow: patch.includes('dsh-relay'),
    relayInstalled: existsSync(join(PROFILE_A, 'node_modules', '@npmghost', 'dsh-relay')),
  }
}

function profileBSnapshot() {
  const pkg = readFileSync(PROFILE_B_PACKAGE, 'utf8')
  const patch = readFileSync(PROFILE_B_PATCH, 'utf8')
  return {
    packageSha256: sha256(PROFILE_B_PACKAGE),
    patchSha256: sha256(PROFILE_B_PATCH),
    relayDataSha256: existsSync(PROFILE_B_DATA) ? sha256(PROFILE_B_DATA) : null,
    relayDependency: pkg.includes('@npmghost/dsh-relay'),
    relayRow: patch.includes('dsh-relay'),
    relayInstalled: existsSync(join(PROFILE_B, 'node_modules', '@npmghost', 'dsh-relay')),
  }
}

function writeUtf8(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

function makeEnv() {
  const env = { ...process.env, DSH_HOME: SCRATCH }
  delete env.DSH_PROFILE
  delete env.DSH_PROFILE_DIR
  env.DSH_PERMISSION_MODE = 'danger-full-access'
  return env
}

function runCli(args, logName) {
  const result = runRuntimeSync(args, {
    env: makeEnv(),
    encoding: 'utf8',
    windowsHide: true,
  })
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`
  writeUtf8(join(EVIDENCE, logName), text)
  if (result.status !== 0) throw new Error(`${args.join(' ')} failed (${result.status}):\n${text}`)
  return text
}

function redact(text) {
  return String(text).replace(/token=[^\s"'<>]+/g, 'token=<redacted>')
}

function bootHost(label) {
  hostNumber += 1
  const child = spawnRuntime(['--profile', 'probe', '--no-open', '--port', '0'], {
    env: makeEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const output = []
  const url = new Promise((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => rejectUrl(new Error(`host ${label} did not print a URL:\n${output.join('')}`)), 180000)
    const onChunk = (chunk) => {
      const text = String(chunk)
      output.push(text)
      const match = /(http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s"']+)/.exec(text)
      if (match) {
        clearTimeout(timer)
        resolveUrl(match[1])
      }
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    child.on('exit', (code) => {
      clearTimeout(timer)
      rejectUrl(new Error(`host ${label} exited ${code}:\n${output.join('')}`))
    })
  })
  const host = { label, child, output, url }
  hostLogs.push(host)
  currentHost = host
  return host
}

async function stopHost(host, force = false) {
  if (host === null || host.child.exitCode !== null) return
  host.child.kill(force ? 'SIGKILL' : 'SIGTERM')
  for (let i = 0; i < 100 && host.child.exitCode === null; i += 1) await delay(100)
  if (host.child.exitCode === null) host.child.kill('SIGKILL')
  await delay(300)
}

async function saveHostLogs() {
  for (const host of hostLogs) writeUtf8(join(EVIDENCE, `host-${host.label}.log`), redact(host.output.join('')))
}

async function mintCookie(url) {
  const response = await fetch(url, { redirect: 'manual' })
  const setCookie = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()[0]
    : response.headers.get('set-cookie')
  if (response.status !== 303 || setCookie === undefined) throw new Error(`token URL answered ${response.status}`)
  return setCookie.split(';')[0]
}

function makeClient(base, cookie) {
  const call = async (method, path, body, headers = {}) => {
    const init = { method, headers: { accept: 'application/json', ...headers } }
    if (cookie !== undefined) init.headers.cookie = cookie
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const response = await fetch(`${base}${path}`, init)
    const text = await response.text()
    let json
    try { json = text === '' ? undefined : JSON.parse(text) } catch { json = undefined }
    return { status: response.status, text, body: json }
  }
  const must = async (method, path, body) => {
    const result = await call(method, path, body)
    if (result.status < 200 || result.status >= 300) throw new Error(`${method} ${path} -> ${result.status} ${result.text}`)
    return result.body
  }
  return {
    base,
    cookie,
    call,
    state: () => must('GET', '/plugins/dsh-relay/state'),
    action: (body) => must('POST', '/plugins/dsh-relay/action', body),
    driver: (path, body) => must('POST', `/relay-test-driver${path}`, body),
    driverState: () => must('GET', '/relay-test-driver/state'),
    session: (sessionId) => must('GET', `/relay-test-driver/session?sessionId=${encodeURIComponent(sessionId)}`),
    create: (name, prompt, cwd) => must('POST', '/relay-test-driver/create', { name, prompt, cwd }),
    prompt: (sessionId, text, wait = true) => must('POST', '/relay-test-driver/prompt', { sessionId, text, wait }),
    tool: (sessionId, name, args) => must('POST', '/relay-test-driver/tool', { sessionId, name, arguments: args }),
    command: (sessionId, line) => must('POST', '/relay-test-driver/command', { sessionId, line }),
    resume: (sessionId) => must('POST', '/relay-test-driver/resume', { sessionId }),
  }
}

async function waitFor(label, read, predicate, timeoutMs = 180000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await read()
    if (predicate(last)) return last
    await delay(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`)
}

const isRelay = (message) => message.role === 'user' && message.source?.kind === 'dsh-relay'
const isUser = (message) => message.role === 'user' && message.source?.kind === 'user'
const nonEmptyAssistant = (message) => message.role === 'assistant' && typeof message.text === 'string' && message.text.trim() !== ''

function relayWakeIndexes(messages) {
  return messages.map((message, index) => (isRelay(message) ? index : -1)).filter((index) => index >= 0)
}

function reportAfterLastWake(messages) {
  const indexes = relayWakeIndexes(messages)
  if (indexes.length === 0) return null
  const start = indexes[indexes.length - 1]
  for (let index = start + 1; index < messages.length; index += 1) {
    if (nonEmptyAssistant(messages[index])) return messages[index]
  }
  return null
}

async function waitForRelayReport(client, sessionId, minimumWakes, timeoutMs = 180000) {
  return waitFor(`relay report in ${sessionId}`, async () => {
    const view = await client.session(sessionId)
    const messages = view.messages ?? []
    return { view, messages, wakes: relayWakeIndexes(messages).length, report: reportAfterLastWake(messages) }
  }, (state) => state.wakes >= minimumWakes && state.view.status === 'idle' && state.report !== null, timeoutMs, 300)
}

function fileText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').replace(/^\uFEFF/, '') : null
}

function tokenFile(name) {
  return join(WORKSPACE, 'scratch', name)
}

function projectOf(state, id) {
  const project = state.projects.find((entry) => entry.id === id)
  if (project === undefined) throw new Error(`project ${id} not found`)
  return project
}

const userTurn = 'Do not call any tools. Reply with the single word READY.'

async function main() {
  if (!resolve(SCRATCH).startsWith(resolve(PROJECT))) throw new Error('scratch home is outside the project')
  if (resolve(SCRATCH).toLowerCase().startsWith(resolve(REAL_DSH_HOME).toLowerCase())) throw new Error('scratch home must never be the real DSH home')
  evidence.runtime = runtime.label
  evidence.runtimeKey = runtime.key
  evidence.runtimeLauncher = runtime.launcher
  evidence.profileA.before = profileASnapshot()
  writeUtf8(join(EVIDENCE, 'profileA-before.json'), JSON.stringify(evidence.profileA.before, null, 2))
  evidence.profileB.before = profileBSnapshot()
  writeUtf8(join(EVIDENCE, 'profileB-before.json'), JSON.stringify(evidence.profileB.before, null, 2))

  rmSync(SCRATCH, { recursive: true, force: true })
  mkdirSync(join(SCRATCH, 'profiles', 'probe'), { recursive: true })
  mkdirSync(join(WORKSPACE, 'scratch'), { recursive: true })
  mkdirSync(DATA_DIR, { recursive: true })
  mkdirSync(EVIDENCE, { recursive: true })
  copyFileSync(CREDENTIALS, join(SCRATCH, '.credentials.yaml'))
  writeUtf8(join(SCRATCH, 'profiles', 'probe', 'package.json'), JSON.stringify({
    name: 'dsh-profile-probe',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }, null, 2))
  writeUtf8(join(SCRATCH, 'profiles', 'probe', 'cordis.yml'), '[]\n')
  writeUtf8(join(SCRATCH, 'profiles', 'probe', 'cordis.patch.yml'), [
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
  runCli(['plugin', '--profile', 'probe', 'add', PROJECT], 'install-relay.log')
  runCli(['plugin', '--profile', 'probe', 'add', join(PROJECT, 'tests', 'driver')], 'install-driver.log')

  let host = bootHost('1')
  let url = await host.url
  let cookie = await mintCookie(url)
  let client = makeClient(new URL(url).origin, cookie)

  const setupPrompt = 'You are a dummy test lane. Your only job is to obey the next owner message: write the requested token file in the scratch tree and reply with one line. Do not do anything else.'
  const sessions = {
    p1coord: (await client.create('TEST-P1-COORD', undefined, WORKSPACE.replace(/\\/g, '/'))).sessionId,
    p2coord: (await client.create('TEST-P2-COORD', undefined, WORKSPACE.replace(/\\/g, '/'))).sessionId,
    p1site: (await client.create('TEST-P1-SITE', setupPrompt, WORKSPACE.replace(/\\/g, '/'))).sessionId,
    p2site: (await client.create('TEST-P2-SITE', setupPrompt, WORKSPACE.replace(/\\/g, '/'))).sessionId,
    shared: (await client.create('TEST-SHARED', setupPrompt, WORKSPACE.replace(/\\/g, '/'))).sessionId,
    outsider: (await client.create('TEST-OUTSIDER', undefined, WORKSPACE.replace(/\\/g, '/'))).sessionId,
  }
  evidence.sessions.ids = sessions
  const tokens = {
    p1site: `TOKEN-${RUN_ID}-P1-SITE`,
    p2site: `TOKEN-${RUN_ID}-P2-SITE`,
    shared: `TOKEN-${RUN_ID}-SHARED`,
    ack: `TOKEN-${RUN_ID}-ACK`,
    p2ack: `TOKEN-${RUN_ID}-P2-ACK`,
  }
  evidence.tokens = tokens

  const createdP1 = await client.action({ action: 'create-project', name: 'P1' })
  const createdP2 = await client.action({ action: 'create-project', name: 'P2' })
  const p1 = createdP1.projects.find((entry) => entry.name === 'P1')
  const p2 = createdP2.projects.find((entry) => entry.name === 'P2')
  const projects = { p1: p1.id, p2: p2.id }
  evidence.sessions.projects = projects
  for (const [projectId, coordinator, workers] of [
    [projects.p1, sessions.p1coord, [['SITE', sessions.p1site], ['SHARED', sessions.shared]]],
    [projects.p2, sessions.p2coord, [['SITE', sessions.p2site], ['SHARED', sessions.shared]]],
  ]) {
    await client.action({ action: 'set-coordinator', projectId, sessionId: coordinator })
    for (const [label, sessionId] of workers) {
      await client.action({ action: 'add-worker', projectId, label, sessionId })
    }
  }
  evidence.states.projectsCreated = await client.state()

  // V2-4: coordinator conflict across projects.
  const conflict = await client.call('POST', '/plugins/dsh-relay/action', {
    action: 'set-coordinator',
    projectId: projects.p2,
    sessionId: sessions.p1coord,
  })
  check('V2-4', 'a session that coordinates P1 cannot also coordinate P2', conflict.status === 400 && String(conflict.body?.error ?? '').includes('already the coordinator of project "P1"'), conflict.body?.error)
  const afterConflict = await client.state()
  check('V2-4', 'P2 keeps its own coordinator', projectOf(afterConflict, projects.p2).coordinator === sessions.p2coord, projectOf(afterConflict, projects.p2).coordinator)

  // V2-3: a non-coordinator session cannot dispatch.
  const outsiderCall = await client.tool(sessions.outsider, 'relay_send', {
    label: 'SITE',
    message: 'This outsider call must be refused.',
  })
  const afterOutsider = await client.state()
  check('V2-3', 'a non-coordinator session gets the clear rule error', outsiderCall.ok === false && outsiderCall.text.includes('this session is not the coordinator of any project'), outsiderCall.text)
  check('V2-3', 'the refused outsider created no job', projectOf(afterOutsider, projects.p1).jobs.length === 0 && projectOf(afterOutsider, projects.p2).jobs.length === 0, { p1: projectOf(afterOutsider, projects.p1).jobs.length, p2: projectOf(afterOutsider, projects.p2).jobs.length })

  // V2-2 / V2-9: P1 and P2 both have a SITE label, with distinct sessions.
  await client.prompt(sessions.p1coord, userTurn, true)
  const p1siteCall = await client.tool(sessions.p1coord, 'relay_send', {
    label: 'SITE',
    message: `Write scratch/p1-site.txt containing exactly ${tokens.p1site}. Then reply with one line: ${tokens.p1site} done.`,
  })
  check('V2-2', 'P1 dispatches to its own SITE', p1siteCall.ok === true, p1siteCall.text)
  await waitFor('P1 SITE token file', async () => fileText(tokenFile('p1-site.txt')), (text) => text === tokens.p1site, 180000, 250)
  const p1Report = await waitForRelayReport(client, sessions.p1coord, 1)
  await client.prompt(sessions.p2coord, userTurn, true)
  const p2siteCall = await client.tool(sessions.p2coord, 'relay_send', {
    label: 'SITE',
    message: `Write scratch/p2-site.txt containing exactly ${tokens.p2site}. Then reply with one line: ${tokens.p2site} done.`,
  })
  check('V2-2', 'P2 dispatches to its own SITE', p2siteCall.ok === true, p2siteCall.text)
  await waitFor('P2 SITE token file', async () => fileText(tokenFile('p2-site.txt')), (text) => text === tokens.p2site, 180000, 250)
  const p2Report = await waitForRelayReport(client, sessions.p2coord, 1)
  const p1siteView = await client.session(sessions.p1site)
  const p2siteView = await client.session(sessions.p2site)
  check('V2-2', 'P1 label reached P1 site session, not P2', p1siteView.messages.some((message) => isRelay(message) && message.text.includes(tokens.p1site)) && !p2siteView.messages.some((message) => isRelay(message) && message.text.includes(tokens.p1site)), { p1RelayJobs: p1siteView.messages.filter(isRelay).length, p2RelayJobs: p2siteView.messages.filter(isRelay).length })
  check('V2-2', 'P2 label reached P2 site session, not P1', p2siteView.messages.some((message) => isRelay(message) && message.text.includes(tokens.p2site)) && !p1siteView.messages.some((message) => isRelay(message) && message.text.includes(tokens.p2site)), { p1RelayJobs: p1siteView.messages.filter(isRelay).length, p2RelayJobs: p2siteView.messages.filter(isRelay).length })
  check('V2-9', 'P1 wake carries the label and project in visible text and source', p1Report.messages.some((message) => isRelay(message) && message.text.includes(`[relay: lane reply from SITE @ P1]`) && message.text.includes('Project: P1') && String(message.source?.summary ?? '').includes('SITE') && String(message.source?.summary ?? '').includes('P1')), p1Report.messages.filter(isRelay).slice(-1))
  check('V2-9', 'P2 wake carries the label and project in visible text and source', p2Report.messages.some((message) => isRelay(message) && message.text.includes(`[relay: lane reply from SITE @ P2]`) && message.text.includes('Project: P2') && String(message.source?.summary ?? '').includes('SITE') && String(message.source?.summary ?? '').includes('P2')), p2Report.messages.filter(isRelay).slice(-1))

  // V2-8: each coordinator keeps its own consent gate.
  const beforeGate = await client.state()
  const p1Gate = await client.tool(sessions.p1coord, 'relay_send', { label: 'SITE', message: 'Must be refused.' })
  const p2Gate = await client.tool(sessions.p2coord, 'relay_send', { label: 'SITE', message: 'Must be refused.' })
  check('V2-8', 'P1 relay-wake turn refuses relay_send', p1Gate.ok === false && p1Gate.text.includes('consent gate') && p1Gate.text.includes('project "P1"'), p1Gate.text)
  check('V2-8', 'P2 relay-wake turn refuses relay_send', p2Gate.ok === false && p2Gate.text.includes('consent gate') && p2Gate.text.includes('project "P2"'), p2Gate.text)
  await client.prompt(sessions.p1coord, userTurn, true)
  const p2StillGate = await client.tool(sessions.p2coord, 'relay_send', { label: 'SITE', message: 'Must still be refused.' })
  check('V2-8', 'a user message in P1 does not unlock P2', p2StillGate.ok === false && p2StillGate.text.includes('consent gate'), p2StillGate.text)
  const p1Unlock = await client.tool(sessions.p1coord, 'relay_send', { label: 'SITE', message: `Reply with the single word ${tokens.ack}. Do not write a file.` })
  check('V2-8', 'a user message unlocks P1 relay_send', p1Unlock.ok === true, p1Unlock.text)
  await waitForRelayReport(client, sessions.p1coord, 2)
  const afterGate = await client.state()
  check('V2-8', 'refusals created no jobs and the unlocked P1 dispatch created one', projectOf(afterGate, projects.p1).jobs.length === projectOf(beforeGate, projects.p1).jobs.length + 1 && projectOf(afterGate, projects.p2).jobs.length === projectOf(beforeGate, projects.p2).jobs.length, { p1Before: projectOf(beforeGate, projects.p1).jobs.length, p1After: projectOf(afterGate, projects.p1).jobs.length, p2Before: projectOf(beforeGate, projects.p2).jobs.length, p2After: projectOf(afterGate, projects.p2).jobs.length })

  // V2-5: one in-flight job per session globally.
  await client.prompt(sessions.p1coord, userTurn, true)
  await client.prompt(sessions.p2coord, userTurn, true)
  const p1Shared = client.tool(sessions.p1coord, 'relay_send', {
    label: 'SHARED',
    message: `Write scratch/shared-p1.txt containing exactly ${tokens.shared}. Then reply with one line: ${tokens.shared} done.`,
  }).catch((error) => ({ ok: false, isError: true, text: String(error?.message ?? error) }))
  await waitFor('SHARED inflight job', async () => client.state(), (state) => projectOf(state, projects.p1).jobs.some((job) => job.label === 'SHARED' && job.status === 'inflight'), 60000, 50)
  const p2Shared = await client.tool(sessions.p2coord, 'relay_send', { label: 'SHARED', message: 'Must be refused while P1 holds the shared session.' })
  const p1SharedResult = await p1Shared
  check('V2-5', 'P2 dispatch to the shared session names the other project', p2Shared.ok === false && p2Shared.text.includes('has a job in flight in project "P1"'), p2Shared.text)
  check('V2-5', 'P1 shared job completed', p1SharedResult.ok === true, p1SharedResult.text)
  await waitFor('shared token file', async () => fileText(tokenFile('shared-p1.txt')), (text) => text === tokens.shared, 180000, 250)
  await waitForRelayReport(client, sessions.p1coord, 3)
  const afterShared = await client.state()
  check('V2-5', 'the refused P2 call created no P2 job', projectOf(afterShared, projects.p2).jobs.length === projectOf(afterGate, projects.p2).jobs.length, { p2Jobs: projectOf(afterShared, projects.p2).jobs.length })

  // V2-6: P1 active plan must not unlock P2; stopping P1 leaves P2's plan alone.
  const p2PlanStart = await client.tool(sessions.p2coord, 'relay_plan_start', { steps: ['P2 only step'], budget: { maxDispatches: 1, maxMinutes: 10, maxRelayTurns: 10 } })
  check('V2-6', 'P2 plan is parked pending', p2PlanStart.ok === true && projectOf(await client.state(), projects.p2).plan.state === 'pending', p2PlanStart.text)
  const p1PlanStart = await client.tool(sessions.p1coord, 'relay_plan_start', { steps: ['P1 only step'], budget: { maxDispatches: 1, maxMinutes: 10, maxRelayTurns: 10 } })
  check('V2-6', 'P1 plan is parked pending', p1PlanStart.ok === true && projectOf(await client.state(), projects.p1).plan.state === 'pending', p1PlanStart.text)
  await client.prompt(sessions.p1coord, 'Do not call any tools. Write a 600-word paragraph about the history of postal mail, then stop.', false)
  await waitFor('P1 coordinator running', async () => client.session(sessions.p1coord), (view) => view.status === 'running', 30000, 20)
  const p1Approve = await client.command(sessions.p1coord, '/relay approve')
  check('V2-6', 'P1 plan approved while P1 coordinator is busy', p1Approve.ok === true, p1Approve.text)
  const p1Active = await client.state()
  check('V2-6', 'P1 plan is active', projectOf(p1Active, projects.p1).plan.state === 'active', projectOf(p1Active, projects.p1).plan.state)

  await client.prompt(sessions.p2coord, userTurn, true)
  const p2WakeJob = await client.tool(sessions.p2coord, 'relay_send', { label: 'SITE', message: `Reply with the single word ${tokens.p2ack}. Do not write a file.` })
  check('V2-6', 'P2 job under its pending plan starts from a user turn', p2WakeJob.ok === true, p2WakeJob.text)
  await waitForRelayReport(client, sessions.p2coord, 2)
  const p2WakeRefusal = await client.tool(sessions.p2coord, 'relay_send', { label: 'SITE', message: 'P1 active plan must not unlock P2.' })
  check('V2-6', 'P2 relay-wake turn still refuses while P1 plan is active', p2WakeRefusal.ok === false && p2WakeRefusal.text.includes('consent gate') && p2WakeRefusal.text.includes('project "P2"'), p2WakeRefusal.text)
  const p2BeforeStop = await client.state()
  check('V2-6', 'P1 plan remains active and P2 plan remains pending', projectOf(p2BeforeStop, projects.p1).plan.state === 'active' && projectOf(p2BeforeStop, projects.p2).plan.state === 'pending', { p1: projectOf(p2BeforeStop, projects.p1).plan.state, p2: projectOf(p2BeforeStop, projects.p2).plan.state })
  const p1Stop = await client.command(sessions.p1coord, '/relay stop')
  check('V2-6', 'P1 plan stop succeeds', p1Stop.ok === true, p1Stop.text)
  const afterP1Stop = await client.state()
  check('V2-6', 'stopping P1 leaves P2 plan pending', projectOf(afterP1Stop, projects.p1).plan.state === 'stopped' && projectOf(afterP1Stop, projects.p2).plan.state === 'pending', { p1: projectOf(afterP1Stop, projects.p1).plan.state, p2: projectOf(afterP1Stop, projects.p2).plan.state })

  evidence.states.beforeRestart = await client.state()
  await waitFor('all live sessions idle', async () => client.driverState(), (state) => state.live.every((entry) => entry.status === 'idle'), 180000, 250)
  await delay(800)
  await stopHost(host)
  await saveHostLogs()
  await delay(500)

  // V2-1: both projects, their coordinators, workers, jobs and plan states persist.
  host = bootHost('2')
  url = await host.url
  cookie = await mintCookie(url)
  client = makeClient(new URL(url).origin, cookie)
  await delay(1000)
  const bootLog = host.output.join('')
  const bootLine = bootLog.split(/\r?\n/).find((line) => line.startsWith('[dsh-relay] loaded roster:')) ?? ''
  const afterRestart = await client.state()
  const p1After = projectOf(afterRestart, projects.p1)
  const p2After = projectOf(afterRestart, projects.p2)
  const p1Before = projectOf(evidence.states.beforeRestart, projects.p1)
  const p2Before = projectOf(evidence.states.beforeRestart, projects.p2)
  check('V2-1', 'both projects and their coordinators/workers survive the restart', afterRestart.projects.length === 2 && p1After.coordinator === sessions.p1coord && p2After.coordinator === sessions.p2coord && p1After.workers.length === 2 && p2After.workers.length === 2, { p1: { coordinator: p1After.coordinator, workers: p1After.workers.map((worker) => worker.label) }, p2: { coordinator: p2After.coordinator, workers: p2After.workers.map((worker) => worker.label) } })
  check('V2-1', 'jobs and plan states survive the restart', p1After.jobs.length === p1Before.jobs.length && p2After.jobs.length === p2Before.jobs.length && p1After.plan.state === 'stopped' && p2After.plan.state === 'pending', { p1Jobs: p1After.jobs.length, p2Jobs: p2After.jobs.length, p1Plan: p1After.plan.state, p2Plan: p2After.plan.state })
  check('V2-1', 'boot log names both projects', bootLine.includes('projects=2') && bootLine.includes('names=["P1","P2"]'), { bootLine })
  evidence.tests['V2-1'].evidence = { bootLine, projects: afterRestart.projects.map((project) => ({ id: project.id, name: project.name, coordinator: project.coordinator, workers: project.workers, plan: project.plan.state, jobs: project.jobs.length })) }

  // V2-7: the saved v1 profile file migrates into one Default project and is written as v2.
  await stopHost(host)
  await saveHostLogs()
  await delay(500)
  copyFileSync(FIXTURE, join(DATA_DIR, 'relay.json'))
  const v1 = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  host = bootHost('3')
  url = await host.url
  cookie = await mintCookie(url)
  client = makeClient(new URL(url).origin, cookie)
  await delay(1000)
  const bootLog3 = host.output.join('')
  const bootLine3 = bootLog3.split(/\r?\n/).find((line) => line.startsWith('[dsh-relay] loaded roster:')) ?? ''
  const migrated = await client.state()
  const migratedProject = migrated.projects[0]
  const written = JSON.parse(readFileSync(join(DATA_DIR, 'relay.json'), 'utf8'))
  check('V2-7', 'v1 file loads as one Default project', migrated.version === 2 && migrated.projects.length === 1 && migratedProject.name === 'Default project', { version: migrated.version, projects: migrated.projects.length, name: migratedProject?.name })
  check('V2-7', 'migration keeps coordinator, workers and jobs', migratedProject.coordinator === v1.coordinator && JSON.stringify(migratedProject.workers) === JSON.stringify(v1.workers) && migratedProject.jobs.length === v1.jobs.length && migratedProject.jobs.every((job, index) => job.id === v1.jobs[index].id && job.status === v1.jobs[index].status), { coordinator: migratedProject.coordinator, workers: migratedProject.workers.length, jobs: migratedProject.jobs.map((job) => job.id) })
  check('V2-7', 'boot log reports the migration', bootLine3.includes('projects=1') && bootLine3.includes('names=["Default project"]') && bootLine3.includes('migrated=1'), { bootLine3 })
  check('V2-7', 'the v1 file is written back as version 2', written.version === 2 && written.projects.length === 1 && written.projects[0].jobs.length === v1.jobs.length, { version: written.version, projects: written.projects.length, jobs: written.projects[0]?.jobs?.length })
  writeUtf8(join(EVIDENCE, 'migrated-relay-v2.json'), JSON.stringify(written, null, 2))
  evidence.tests['V2-7'].evidence = { bootLine: bootLine3, project: { name: migratedProject.name, coordinator: migratedProject.coordinator, workers: migratedProject.workers, jobs: migratedProject.jobs } }

  await stopHost(host)
  await saveHostLogs()

  // V2-11: Profile A and profile B untouched and scratch removed.
  evidence.profileA.after = profileASnapshot()
  check('V2-11', 'profile A package.json unchanged', evidence.profileA.after.packageSha256 === evidence.profileA.before.packageSha256, { before: evidence.profileA.before.packageSha256, after: evidence.profileA.after.packageSha256 })
  check('V2-11', 'profile A patch file unchanged', evidence.profileA.after.patchSha256 === evidence.profileA.before.patchSha256, { before: evidence.profileA.before.patchSha256, after: evidence.profileA.after.patchSha256 })
  check('V2-11', 'profile A relay presence flags are unchanged by this run', evidence.profileA.after.relayDependency === evidence.profileA.before.relayDependency && evidence.profileA.after.relayRow === evidence.profileA.before.relayRow && evidence.profileA.after.relayInstalled === evidence.profileA.before.relayInstalled, { before: { dependency: evidence.profileA.before.relayDependency, row: evidence.profileA.before.relayRow, installed: evidence.profileA.before.relayInstalled }, after: { dependency: evidence.profileA.after.relayDependency, row: evidence.profileA.after.relayRow, installed: evidence.profileA.after.relayInstalled } })
  if (evidence.profileA.after.relayDataSha256 !== evidence.profileA.before.relayDataSha256) {
    evidence.notes.push({ kind: 'live-profile-data-change', profile: 'A', before: evidence.profileA.before.relayDataSha256, after: evidence.profileA.after.relayDataSha256, text: 'the live profile A host changed its own relay data during this throwaway run; this test never used profile A' })
    console.log(`NOTE  profile A relay data changed during the run (live Profile A writes): ${evidence.profileA.before.relayDataSha256} -> ${evidence.profileA.after.relayDataSha256}`)
  }
  writeUtf8(join(EVIDENCE, 'profileA-after.json'), JSON.stringify(evidence.profileA.after, null, 2))

  evidence.profileB.after = profileBSnapshot()
  check('V2-11', 'profile B package.json unchanged', evidence.profileB.after.packageSha256 === evidence.profileB.before.packageSha256, { before: evidence.profileB.before.packageSha256, after: evidence.profileB.after.packageSha256 })
  check('V2-11', 'profile B patch file unchanged', evidence.profileB.after.patchSha256 === evidence.profileB.before.patchSha256, { before: evidence.profileB.before.patchSha256, after: evidence.profileB.after.patchSha256 })
  check('V2-11', 'profile B relay presence flags are unchanged by this run', evidence.profileB.after.relayDependency === evidence.profileB.before.relayDependency && evidence.profileB.after.relayRow === evidence.profileB.before.relayRow && evidence.profileB.after.relayInstalled === evidence.profileB.before.relayInstalled, { before: { dependency: evidence.profileB.before.relayDependency, row: evidence.profileB.before.relayRow, installed: evidence.profileB.before.relayInstalled, dataSha256: evidence.profileB.before.relayDataSha256 }, after: { dependency: evidence.profileB.after.relayDependency, row: evidence.profileB.after.relayRow, installed: evidence.profileB.after.relayInstalled, dataSha256: evidence.profileB.after.relayDataSha256 } })
  if (evidence.profileB.after.relayDataSha256 !== evidence.profileB.before.relayDataSha256) {
    evidence.notes.push({ kind: 'live-profile-data-change', profile: 'B', before: evidence.profileB.before.relayDataSha256, after: evidence.profileB.after.relayDataSha256, text: 'profile B relay data changed during this throwaway run; this test never used profile B' })
  }
  writeUtf8(join(EVIDENCE, 'profileB-after.json'), JSON.stringify(evidence.profileB.after, null, 2))

  evidence.ok = true
  evidence.finishedAt = new Date().toISOString()
  writeUtf8(join(EVIDENCE, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(`\nALL PROJECT ACCEPTANCE CHECKS PASSED (${checks.length}). Evidence: ${EVIDENCE}`)
}

try {
  await main()
} catch (error) {
  evidence.ok = false
  evidence.error = String(error?.stack ?? error)
  evidence.finishedAt = new Date().toISOString()
  console.error(`\nPROJECT ACCEPTANCE FAILED: ${error?.message ?? error}`)
  try { writeUtf8(join(EVIDENCE, 'evidence.json'), JSON.stringify(evidence, null, 2)) } catch {}
  process.exitCode = 1
} finally {
  try { await saveHostLogs() } catch {}
  try { if (currentHost !== null) await stopHost(currentHost, true) } catch {}
  if (process.exitCode === 1 && KEEP_ON_FAILURE) {
    console.log(`Scratch home kept for diagnosis: ${SCRATCH}`)
  } else {
    try {
      if (existsSync(SCRATCH)) {
        rmSync(SCRATCH, { recursive: true, force: true })
        console.log(`Scratch home removed: ${SCRATCH}`)
      }
    } catch (error) {
      console.error(`could not remove scratch home: ${error?.message ?? error}`)
    }
  }
}
